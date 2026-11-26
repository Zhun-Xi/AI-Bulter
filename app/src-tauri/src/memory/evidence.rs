//! 原始依据：按来源提示词创建/复用证据记录目录，并复制被引用的附件。
//!
//! 目录约定：`<数据目录>/memory_records/<evidence_id>/{用户提示词.md, 原始依据/}`。
//! 本模块只负责文件系统与证据匹配，不写 `memories` / `memory_history`。

use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};
use crate::memory::hash::sha256_hex;
use crate::memory::store::{self, MemoryEvidenceRow};
use crate::store::db::Database;

pub const EVIDENCE_DIR_NAME: &str = "memory_records";
pub const PROMPT_FILE_NAME: &str = "用户提示词.md";
pub const EVIDENCE_FILES_DIR_NAME: &str = "原始依据";

/// 单条记忆单次最多引用 10 个附件。
const MAX_EVIDENCE_FILES: usize = 10;
/// 单条记忆单次引用的附件合计不超过 200MB。
const MAX_EVIDENCE_TOTAL_BYTES: u64 = 200 * 1024 * 1024;

/// 调用方指定的一个附件：优先复制源文件，缺失时退回已提取文本。
#[derive(Debug, Clone)]
pub struct EvidenceFileInput {
    pub name: String,
    pub source_path: Option<String>,
    pub fallback_text: Option<String>,
}

/// 一次证据准备请求：来源提示词原文 + 该提示词实际引用的附件。
#[derive(Debug, Clone)]
pub struct EvidenceInput {
    pub user_prompt: String,
    pub files: Vec<EvidenceFileInput>,
}

/// `memory_evidence.files_json` 的元素结构。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceFileMeta {
    pub name: String,
    pub hash: String,
    pub size: u64,
}

/// 证据准备结果。`created_new = false` 表示复用了已有证据记录。
#[derive(Debug, Clone)]
pub struct PreparedEvidence {
    pub evidence_id: String,
    /// 本次请求实际引用的文件名，用于 `memory_evidence_link.used_files_json`。
    pub used_files: Vec<String>,
    pub created_new: bool,
    pub warnings: Vec<String>,
    /// 本次新落盘文件的元数据；复用已有证据记录时为空。
    pub files: Vec<EvidenceFileMeta>,
}

/// 已计算哈希的待落盘附件。
struct HashedFile {
    name: String,
    hash: String,
    size: u64,
    source_path: Option<PathBuf>,
    fallback_text: Option<String>,
}

/// 准备证据记录：命中「同提示词 + 文件子集」的活跃证据时直接复用，否则新建目录。
pub async fn prepare_evidence(
    db: &Database,
    data_dir: &Path,
    input: EvidenceInput,
) -> AppResult<PreparedEvidence> {
    let prompt = input.user_prompt.trim().to_string();
    if prompt.is_empty() {
        return Err(AppError::InvalidInput("用户提示词不能为空".into()));
    }
    let prompt_hash = sha256_hex(&prompt);

    let files = input.files;
    let (hashed, mut warnings) = tokio::task::spawn_blocking(move || {
        collect_hashed_files(&files, MAX_EVIDENCE_FILES, MAX_EVIDENCE_TOTAL_BYTES)
    })
    .await
    .map_err(|error| AppError::Internal(format!("处理原始依据附件失败：{error}")))?;

    let new_hashes: HashSet<&str> = hashed.iter().map(|file| file.hash.as_str()).collect();
    let used_files: Vec<String> = hashed.iter().map(|file| file.name.clone()).collect();

    // 数据库查询在阻塞任务之外完成，子集匹配只允许活跃证据记录，
    // 且必须确认目录与 `用户提示词.md` 仍在：文件被手动删掉时不能复用空壳记录。
    let candidates = db.with_conn(|conn| store::list_active_evidence_by_prompt_hash(conn, &prompt_hash))?;
    let mut best: Option<(MemoryEvidenceRow, usize)> = None;
    for candidate in candidates {
        let metas = parse_files_json(&candidate.files_json);
        let candidate_hashes: HashSet<&str> = metas.iter().map(|meta| meta.hash.as_str()).collect();
        if !new_hashes.is_subset(&candidate_hashes) {
            continue;
        }
        if !evidence_dir_usable(data_dir, &candidate.id) {
            warnings.push(format!(
                "原证据目录 {} 已缺失，本次重新保存原始依据",
                candidate.id
            ));
            continue;
        }
        // 候选按 updated_at 降序返回，并列时保留更近更新的一个。
        let replace = match &best {
            Some((_, best_len)) => metas.len() > *best_len,
            None => true,
        };
        if replace {
            best = Some((candidate, metas.len()));
        }
    }

    if let Some((candidate, _)) = best {
        return Ok(PreparedEvidence {
            evidence_id: candidate.id,
            used_files,
            created_new: false,
            warnings,
            files: Vec::new(),
        });
    }

    let evidence_id = uuid::Uuid::new_v4().to_string();
    let abs_dir = evidence_abs_dir(data_dir, &evidence_id);
    let prompt_for_task = prompt.clone();
    let (files_meta, copy_warnings) = tokio::task::spawn_blocking(move || {
        land_evidence_files(&abs_dir, &prompt_for_task, hashed)
    })
    .await
    .map_err(|error| AppError::Internal(format!("保存原始依据失败：{error}")))??;
    warnings.extend(copy_warnings);

    Ok(PreparedEvidence {
        evidence_id,
        used_files,
        created_new: true,
        warnings,
        files: files_meta,
    })
}

/// 证据记录目录相对路径（写入 `memory_evidence.dir`）。
pub fn evidence_rel_dir(evidence_id: &str) -> String {
    format!("{EVIDENCE_DIR_NAME}/{evidence_id}")
}

/// 证据目录是否可用：目录存在且 `用户提示词.md` 存在。
fn evidence_dir_usable(data_dir: &Path, evidence_id: &str) -> bool {
    evidence_abs_dir(data_dir, evidence_id)
        .join(PROMPT_FILE_NAME)
        .is_file()
}

/// 证据记录目录的绝对路径。
pub fn evidence_abs_dir(data_dir: &Path, evidence_id: &str) -> PathBuf {
    data_dir.join(EVIDENCE_DIR_NAME).join(evidence_id)
}

/// `memory_records/` 的磁盘占用快照。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceDirUsage {
    /// 所有文件字节数之和。
    pub bytes: u64,
    /// 文件总数（含 `用户提示词.md` 与 `原始依据/` 下的附件）。
    pub files: u64,
    /// 证据记录目录数（即 `memory_records/` 下的一级子目录）。
    pub records: u64,
}

/// 递归统计证据目录占用，用于在设置区显示「已占用 X MB」。
///
/// 目录不存在时返回全 0（首次使用、或用户从未保存过原始依据）。
/// 用 `symlink_metadata` 判定，软链不跟随也不计入，避免目录环导致无限递归。
pub fn evidence_dir_usage(data_dir: &Path) -> EvidenceDirUsage {
    let root = data_dir.join(EVIDENCE_DIR_NAME);
    let mut usage = EvidenceDirUsage::default();
    let Ok(entries) = fs::read_dir(&root) else {
        return usage;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            usage.records += 1;
            accumulate_dir(&path, &mut usage, 0);
        }
    }
    usage
}

/// 递归累加单层目录内的文件字节；`depth` 防止异常深的目录结构拖垮调用。
fn accumulate_dir(dir: &Path, usage: &mut EvidenceDirUsage, depth: usize) {
    const MAX_DEPTH: usize = 8;
    if depth > MAX_DEPTH {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            accumulate_dir(&path, usage, depth + 1);
        } else if meta.is_file() {
            usage.files += 1;
            usage.bytes = usage.bytes.saturating_add(meta.len());
        }
    }
}

/// 递归删除证据记录目录；目录不存在视为成功。
///
/// Windows 上刚写完的文件可能短暂被占用（杀毒软件/索引），因此失败时重试几次。
pub fn remove_evidence_dir(data_dir: &Path, evidence_id: &str) -> AppResult<()> {
    let dir = evidence_abs_dir(data_dir, evidence_id);
    let mut last_error = None;
    for attempt in 0..5 {
        match fs::remove_dir_all(&dir) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => {
                last_error = Some(error);
                if attempt < 4 {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
            }
        }
    }
    Err(AppError::Io(
        last_error.expect("删除证据目录至少尝试过一次"),
    ))
}

/// 读取 `用户提示词.md`；文件不存在返回 `None`。
pub fn read_user_prompt(data_dir: &Path, evidence_id: &str) -> AppResult<Option<String>> {
    let path = evidence_abs_dir(data_dir, evidence_id).join(PROMPT_FILE_NAME);
    match fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(AppError::Io(error)),
    }
}

pub fn parse_files_json(files_json: &str) -> Vec<EvidenceFileMeta> {
    serde_json::from_str::<Vec<EvidenceFileMeta>>(files_json).unwrap_or_default()
}

pub fn parse_used_files(used_files_json: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(used_files_json).unwrap_or_default()
}

/// 计算附件的哈希与大小；不可用附件跳过并记录 warning。
fn collect_hashed_files(
    files: &[EvidenceFileInput],
    max_files: usize,
    max_total_bytes: u64,
) -> (Vec<HashedFile>, Vec<String>) {
    let mut hashed = Vec::new();
    let mut warnings = Vec::new();
    let mut total_bytes = 0_u64;

    for (index, file) in files.iter().enumerate() {
        if index >= max_files {
            warnings.push(format!("原始依据最多保留 {max_files} 个附件，已忽略后续附件"));
            break;
        }

        let name = file_basename(&file.name);
        let source = file
            .source_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        let source_readable = source.as_ref().map(|path| path.is_file()).unwrap_or(false);

        let (hash, size, fallback, kept_source) = if source_readable {
            let path = source.as_ref().expect("已确认源文件存在");
            match hash_file(path) {
                Ok((hash, size)) => (hash, size, None, source.clone()),
                Err(error) => {
                    warnings.push(format!("读取附件 {name} 失败：{error}"));
                    match file.fallback_text.as_ref() {
                        Some(text) => (sha256_hex(text), text.len() as u64, Some(text.clone()), None),
                        None => continue,
                    }
                }
            }
        } else if let Some(text) = file.fallback_text.as_ref() {
            (sha256_hex(text), text.len() as u64, Some(text.clone()), None)
        } else {
            warnings.push(format!("附件 {name} 缺少可用的源文件与提取文本，已跳过"));
            continue;
        };

        if total_bytes + size > max_total_bytes {
            warnings.push("原始依据附件合计超过大小上限，已忽略剩余附件".to_string());
            break;
        }
        total_bytes += size;

        hashed.push(HashedFile {
            name,
            hash,
            size,
            source_path: kept_source,
            fallback_text: fallback,
        });
    }

    (hashed, warnings)
}

fn file_basename(raw: &str) -> String {
    let candidate = Path::new(raw.trim())
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::trim)
        .unwrap_or("");
    if candidate.is_empty() {
        "附件".to_string()
    } else {
        candidate.to_string()
    }
}

fn hash_file(path: &Path) -> std::io::Result<(String, u64)> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    let mut size = 0_u64;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        size += read as u64;
    }
    Ok((hex::encode(hasher.finalize()), size))
}

/// 创建目录、写 `用户提示词.md`、复制/写回附件。目录或提示词写入失败时清理并返回内部错误。
fn land_evidence_files(
    abs_dir: &Path,
    prompt: &str,
    files: Vec<HashedFile>,
) -> AppResult<(Vec<EvidenceFileMeta>, Vec<String>)> {
    let existed = abs_dir.exists();
    let files_dir = abs_dir.join(EVIDENCE_FILES_DIR_NAME);

    if let Err(error) = fs::create_dir_all(&files_dir) {
        cleanup_created_dir(abs_dir, existed);
        return Err(AppError::Internal(format!(
            "创建原始依据目录失败：{error}"
        )));
    }
    if let Err(error) = fs::write(abs_dir.join(PROMPT_FILE_NAME), format!("{prompt}\n")) {
        cleanup_created_dir(abs_dir, existed);
        return Err(AppError::Internal(format!(
            "写入原始依据用户提示词失败：{error}"
        )));
    }

    let timestamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let mut used_names: HashSet<String> = HashSet::new();
    let mut metas = Vec::new();
    let mut warnings = Vec::new();

    for file in files {
        let base_name = match file.source_path {
            Some(_) => file.name.clone(),
            None => format!("{}.txt", file.name),
        };
        let target_name = if used_names.contains(&base_name) || files_dir.join(&base_name).exists() {
            format!("{timestamp}-{base_name}")
        } else {
            base_name
        };
        let target_path = files_dir.join(&target_name);

        let written = match (&file.source_path, &file.fallback_text) {
            (Some(source), _) => fs::copy(source, &target_path).map(|_| ()),
            (None, Some(text)) => fs::write(&target_path, text),
            (None, None) => {
                warnings.push(format!("附件 {} 没有可写入的内容，已跳过", file.name));
                continue;
            }
        };
        if let Err(error) = written {
            warnings.push(format!("保存附件 {} 失败：{error}", file.name));
            continue;
        }

        used_names.insert(target_name);
        metas.push(EvidenceFileMeta {
            name: file.name,
            hash: file.hash,
            size: file.size,
        });
    }

    Ok((metas, warnings))
}

fn cleanup_created_dir(abs_dir: &Path, existed: bool) {
    if !existed {
        let _ = fs::remove_dir_all(abs_dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::db::Database;
    use crate::store::migration;

    fn setup_db() -> Database {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        database
    }

    fn source_file(dir: &Path, name: &str, content: &str) -> EvidenceFileInput {
        let path = dir.join(name);
        fs::write(&path, content).expect("临时源文件写入失败");
        EvidenceFileInput {
            name: name.to_string(),
            source_path: Some(path.to_string_lossy().into_owned()),
            fallback_text: None,
        }
    }

    fn evidence_input(prompt: &str, files: Vec<EvidenceFileInput>) -> EvidenceInput {
        EvidenceInput {
            user_prompt: prompt.to_string(),
            files,
        }
    }

    fn count_dirs(path: &Path) -> usize {
        fs::read_dir(path)
            .map(|entries| {
                entries
                    .filter_map(|entry| entry.ok())
                    .filter(|entry| entry.path().is_dir())
                    .count()
            })
            .unwrap_or(0)
    }

    fn insert_existing_evidence(db: &Database, evidence_id: &str, prompt_hash: &str, files_json: &str) {
        db.with_conn(|conn| {
            store::insert_evidence_row(
                conn,
                &MemoryEvidenceRow {
                    id: evidence_id.to_string(),
                    dir: evidence_rel_dir(evidence_id),
                    prompt_hash: prompt_hash.to_string(),
                    prompt_excerpt: "已有证据".to_string(),
                    files_json: files_json.to_string(),
                    status: "active".to_string(),
                    created_at: 100,
                    updated_at: 100,
                },
            )
        })
        .expect("证据行写入失败");
    }

    #[tokio::test]
    async fn prepare_creates_directory_prompt_and_file_copies() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        let db = setup_db();
        let files = vec![
            source_file(temp.path(), "需求.docx", "需求正文"),
            source_file(temp.path(), "报价.xlsx", "报价内容"),
        ];

        let prepared = prepare_evidence(&db, &data_dir, evidence_input("分析这两份文件", files))
            .await
            .expect("证据准备应成功");

        assert!(prepared.created_new);
        assert_eq!(prepared.used_files, vec!["需求.docx", "报价.xlsx"]);
        assert!(prepared.warnings.is_empty());
        assert_eq!(prepared.files.len(), 2);

        let dir = evidence_abs_dir(&data_dir, &prepared.evidence_id);
        assert!(dir.is_dir());
        let prompt = fs::read_to_string(dir.join(PROMPT_FILE_NAME)).expect("提示词文件应存在");
        assert_eq!(prompt, "分析这两份文件\n");
        assert_eq!(
            fs::read_to_string(dir.join(EVIDENCE_FILES_DIR_NAME).join("需求.docx"))
                .expect("附件副本应存在"),
            "需求正文"
        );
        assert!(dir
            .join(EVIDENCE_FILES_DIR_NAME)
            .join("报价.xlsx")
            .is_file());
        assert_eq!(count_dirs(&data_dir.join(EVIDENCE_DIR_NAME)), 1);

        let files_json = serde_json::to_string(&prepared.files).expect("序列化失败");
        let metas = parse_files_json(&files_json);
        assert_eq!(metas.len(), 2);
        assert_eq!(metas[0].name, "需求.docx");
        assert_eq!(metas[0].size, "需求正文".len() as u64);
    }

    #[tokio::test]
    async fn same_prompt_with_file_subset_reuses_evidence() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        let db = setup_db();
        let first = prepare_evidence(
            &db,
            &data_dir,
            evidence_input(
                "分析这两份文件",
                vec![
                    source_file(temp.path(), "a.pdf", "aaa"),
                    source_file(temp.path(), "b.pdf", "bbb"),
                ],
            ),
        )
        .await
        .expect("首次证据准备应成功");
        insert_existing_evidence(
            &db,
            &first.evidence_id,
            &sha256_hex("分析这两份文件"),
            &serde_json::to_string(&first.files).expect("序列化失败"),
        );

        let second = prepare_evidence(
            &db,
            &data_dir,
            evidence_input(
                "  分析这两份文件  ",
                vec![source_file(temp.path(), "a.pdf", "aaa")],
            ),
        )
        .await
        .expect("子集证据准备应成功");

        assert!(!second.created_new);
        assert_eq!(second.evidence_id, first.evidence_id);
        assert_eq!(second.used_files, vec!["a.pdf"]);
        assert!(second.files.is_empty());
        assert_eq!(count_dirs(&data_dir.join(EVIDENCE_DIR_NAME)), 1);
    }

    #[tokio::test]
    async fn different_prompt_creates_another_directory() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        let db = setup_db();
        let first = prepare_evidence(
            &db,
            &data_dir,
            evidence_input("分析这份合同", vec![source_file(temp.path(), "a.pdf", "aaa")]),
        )
        .await
        .expect("首次证据准备应成功");
        insert_existing_evidence(
            &db,
            &first.evidence_id,
            &sha256_hex("分析这份合同"),
            &serde_json::to_string(&first.files).expect("序列化失败"),
        );

        let second = prepare_evidence(
            &db,
            &data_dir,
            evidence_input("整理这份合同", vec![source_file(temp.path(), "a.pdf", "aaa")]),
        )
        .await
        .expect("不同提示词证据准备应成功");

        assert!(second.created_new);
        assert_ne!(second.evidence_id, first.evidence_id);
        assert_eq!(count_dirs(&data_dir.join(EVIDENCE_DIR_NAME)), 2);
    }

    #[tokio::test]
    async fn missing_source_falls_back_to_extracted_text() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        let db = setup_db();

        let prepared = prepare_evidence(
            &db,
            &data_dir,
            evidence_input(
                "看看这个附件",
                vec![EvidenceFileInput {
                    name: "旧附件.pdf".to_string(),
                    source_path: Some(temp.path().join("已移动.pdf").to_string_lossy().into_owned()),
                    fallback_text: Some("提取后的正文".to_string()),
                }],
            ),
        )
        .await
        .expect("回退写文本应成功");

        assert_eq!(prepared.used_files, vec!["旧附件.pdf"]);
        assert_eq!(prepared.files.len(), 1);
        let dir = evidence_abs_dir(&data_dir, &prepared.evidence_id);
        let written = fs::read_to_string(dir.join(EVIDENCE_FILES_DIR_NAME).join("旧附件.pdf.txt"))
            .expect("回退文本应写盘");
        assert_eq!(written, "提取后的正文");
    }

    #[tokio::test]
    async fn unknown_file_is_skipped_with_warning() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        let db = setup_db();

        let prepared = prepare_evidence(
            &db,
            &data_dir,
            evidence_input(
                "提交附件",
                vec![
                    EvidenceFileInput {
                        name: "幽灵.pdf".to_string(),
                        source_path: None,
                        fallback_text: None,
                    },
                    EvidenceFileInput {
                        name: String::new(),
                        source_path: None,
                        fallback_text: Some("匿名附件正文".to_string()),
                    },
                ],
            ),
        )
        .await
        .expect("跳过未知附件后仍应成功");

        assert_eq!(prepared.used_files, vec!["附件"]);
        assert_eq!(prepared.warnings.len(), 1);
        assert!(prepared.warnings[0].contains("幽灵.pdf"));
        let dir = evidence_abs_dir(&data_dir, &prepared.evidence_id);
        assert!(dir.join(EVIDENCE_FILES_DIR_NAME).join("附件.txt").is_file());
    }

    #[test]
    fn collect_hashed_files_stops_when_total_size_exceeds_limit() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let files = vec![
            source_file(temp.path(), "a.txt", "12345"),
            source_file(temp.path(), "b.txt", "67890"),
        ];
        let (hashed, warnings) = collect_hashed_files(&files, 10, 6);
        assert_eq!(hashed.len(), 1);
        assert_eq!(hashed[0].name, "a.txt");
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("大小上限"));
    }

    #[test]
    fn collect_hashed_files_limits_file_count() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let files = vec![
            source_file(temp.path(), "a.txt", "1"),
            source_file(temp.path(), "b.txt", "2"),
            source_file(temp.path(), "c.txt", "3"),
        ];
        let (hashed, warnings) = collect_hashed_files(&files, 2, MAX_EVIDENCE_TOTAL_BYTES);
        assert_eq!(hashed.len(), 2);
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("最多保留 2 个附件"));
    }

    #[test]
    fn parse_json_helpers_tolerate_invalid_input() {
        assert!(parse_files_json("not-json").is_empty());
        assert!(parse_used_files("").is_empty());
        assert_eq!(
            parse_used_files(r#"["需求.docx"]"#),
            vec!["需求.docx".to_string()]
        );
    }

    #[test]
    fn empty_prompt_is_rejected() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let db = setup_db();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("测试运行时创建失败");
        let result = runtime.block_on(prepare_evidence(
            &db,
            temp.path(),
            evidence_input("   ", Vec::new()),
        ));
        assert!(matches!(result, Err(AppError::InvalidInput(_))));
    }
    #[tokio::test]
    async fn missing_evidence_directory_is_not_reused() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        let db = setup_db();

        let first = prepare_evidence(
            &db,
            &data_dir,
            evidence_input("分析这份合同", vec![source_file(temp.path(), "a.pdf", "aaa")]),
        )
        .await
        .expect("首次证据准备应成功");
        insert_existing_evidence(
            &db,
            &first.evidence_id,
            &sha256_hex("分析这份合同"),
            &serde_json::to_string(&first.files).expect("序列化失败"),
        );

        // 手动删掉目录，模拟用户在文件管理器里误删。
        std::fs::remove_dir_all(evidence_abs_dir(&data_dir, &first.evidence_id))
            .expect("删除证据目录失败");

        let second = prepare_evidence(
            &db,
            &data_dir,
            evidence_input("分析这份合同", vec![source_file(temp.path(), "a.pdf", "aaa")]),
        )
        .await
        .expect("证据准备应成功");

        assert!(second.created_new, "目录缺失时不应复用空壳记录");
        assert_ne!(second.evidence_id, first.evidence_id);
        assert!(
            second.warnings.iter().any(|warning| warning.contains("已缺失")),
            "应给出目录缺失警告：{:?}",
            second.warnings
        );
        assert!(evidence_abs_dir(&data_dir, &second.evidence_id).is_dir());
    }
    #[test]
    fn evidence_dir_usage_counts_files_and_bytes_recursively() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        let records = data_dir.join(EVIDENCE_DIR_NAME);

        // 目录不存在时全 0。
        assert_eq!(evidence_dir_usage(&data_dir), EvidenceDirUsage::default());

        let first = records.join("ev-1");
        let attachments = first.join(EVIDENCE_FILES_DIR_NAME);
        fs::create_dir_all(&attachments).expect("创建目录失败");
        fs::write(first.join(PROMPT_FILE_NAME), "用户提示词").expect("写文件失败");
        fs::write(attachments.join("a.pdf"), vec![0_u8; 1024]).expect("写文件失败");
        fs::write(attachments.join("b.pdf"), vec![0_u8; 512]).expect("写文件失败");

        let second = records.join("ev-2");
        fs::create_dir_all(&second).expect("创建目录失败");
        fs::write(second.join(PROMPT_FILE_NAME), "另一份提示词").expect("写文件失败");

        let usage = evidence_dir_usage(&data_dir);
        assert_eq!(usage.records, 2, "应统计两个一级证据目录");
        assert_eq!(usage.files, 4, "应递归统计嵌套的原始依据文件");
        let expected_bytes = "用户提示词".len() as u64
            + 1024
            + 512
            + "另一份提示词".len() as u64;
        assert_eq!(usage.bytes, expected_bytes);
    }

    #[test]
    fn evidence_dir_usage_ignores_stray_files_at_root() {
        let temp = tempfile::tempdir().expect("临时目录创建失败");
        let data_dir = temp.path().join("data");
        let records = data_dir.join(EVIDENCE_DIR_NAME);
        fs::create_dir_all(&records).expect("创建目录失败");
        // 根目录下的散落文件不属于任何证据记录，不应计入。
        fs::write(records.join("stray.txt"), "x").expect("写文件失败");

        let usage = evidence_dir_usage(&data_dir);
        assert_eq!(usage.records, 0);
        assert_eq!(usage.files, 0);
        assert_eq!(usage.bytes, 0);
    }
}
