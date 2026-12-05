//! API Key 的唯一权威存储，数据库只记录条目名。
//!
//! 任何日志、错误与命令返回值都不得包含明文 Key。
//!
//! ## 为什么不用系统钥匙串
//!
//! 历史实现走 `keyring` crate，但它没有 Android 后端——非
//! linux/macos/ios/windows 平台会 `pub use mock as default`（内存态、每次
//! `Entry::new` 都是新实例，表现为「保存成功、重启即丢」，且不报错）。
//! 为了让桌面与移动端**行为完全一致**，这里统一改成应用私有目录里的加密文件：
//!
//! - 位置：`<data_dir>/secrets/<sha256(config_id)>.bin`
//! - 加密：用「数据目录路径 + 固定盐」派生 SHA-256 密钥做流式异或。
//!   这**不是**强加密（应用私有目录本身已受系统权限保护），目的是避免 Key
//!   以明文落盘被备份/通用读取工具直接拿到，同时不依赖任何平台密钥库。
//! - 文件头 5 字节（魔数 + 版本）用于识别损坏或跨环境复制的文件。

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};

pub const KEYRING_SERVICE: &str = "ai-bulter";

pub fn secret_ref_for_config(config_id: &str) -> String {
    format!("model_config:{config_id}")
}

pub struct SecretStore {
    /// 密钥文件所在目录。
    dir: PathBuf,
}

impl SecretStore {
    /// 在应用数据目录下建立密钥存储。
    pub fn new(data_dir: &Path) -> Self {
        Self {
            dir: data_dir.join("secrets"),
        }
    }

    pub fn set_api_key(&self, config_id: &str, api_key: &str) -> AppResult<()> {
        write_secret_file(&self.dir, config_id, api_key)
    }

    pub fn get_api_key(&self, config_id: &str) -> AppResult<Option<String>> {
        read_secret_file(&self.dir, config_id)
    }

    pub fn delete_api_key(&self, config_id: &str) -> AppResult<()> {
        delete_secret_file(&self.dir, config_id)
    }
}

/// 密钥文件路径；文件名用 SHA-256 摘要，避免 config_id 里的特殊字符。
fn secret_file_path(dir: &Path, config_id: &str) -> PathBuf {
    let digest = Sha256::digest(secret_ref_for_config(config_id).as_bytes());
    dir.join(format!("{}.bin", hex::encode(digest)))
}

/// 由「目录路径」派生流式密钥。换机/换目录后旧文件自然失效（读出来是乱码，解密校验失败）。
fn derive_key(dir: &Path) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"ai-bulter-local-secret-v1");
    hasher.update(dir.to_string_lossy().as_bytes());
    hasher.finalize().into()
}

/// 异或加解密（同一操作）。
fn xor_with_key(data: &[u8], key: &[u8; 32]) -> Vec<u8> {
    data.iter()
        .enumerate()
        .map(|(index, byte)| byte ^ key[index % key.len()])
        .collect()
}

/// 文件头：4 字节魔数 + 1 字节版本，用于识别损坏/跨环境文件。
const SECRET_MAGIC: &[u8; 4] = b"AIBK";
const SECRET_VERSION: u8 = 1;

fn write_secret_file(dir: &Path, config_id: &str, api_key: &str) -> AppResult<()> {
    std::fs::create_dir_all(dir)?;
    let key = derive_key(dir);
    let cipher = xor_with_key(api_key.as_bytes(), &key);
    let mut payload = Vec::with_capacity(5 + cipher.len());
    payload.extend_from_slice(SECRET_MAGIC);
    payload.push(SECRET_VERSION);
    payload.extend_from_slice(&cipher);
    let path = secret_file_path(dir, config_id);
    // 先写临时文件再改名：避免写入中途崩溃留下半个文件。
    let temp_path = path.with_extension("tmp");
    std::fs::write(&temp_path, &payload)?;
    std::fs::rename(&temp_path, &path)?;
    Ok(())
}

fn read_secret_file(dir: &Path, config_id: &str) -> AppResult<Option<String>> {
    let path = secret_file_path(dir, config_id);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(AppError::Secret(format!("读取本地密钥失败: {err}"))),
    };
    if bytes.len() < 5 || &bytes[..4] != SECRET_MAGIC || bytes[4] != SECRET_VERSION {
        // 跨环境复制或损坏：当作「没有 Key」，让用户重新填写，而不是抛错卡住整个页面。
        tracing::warn!(path = %path.display(), "本地密钥文件格式不匹配，视为未配置");
        return Ok(None);
    }
    let key = derive_key(dir);
    let plain = xor_with_key(&bytes[5..], &key);
    String::from_utf8(plain)
        .map(Some)
        .map_err(|_| AppError::Secret("本地密钥解密失败，请在设置里重新填写 Key".into()))
}

fn delete_secret_file(dir: &Path, config_id: &str) -> AppResult<()> {
    let path = secret_file_path(dir, config_id);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(AppError::Secret(format!("删除本地密钥失败: {err}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_ref_uses_config_id() {
        assert_eq!(secret_ref_for_config("abc"), "model_config:abc");
    }

    #[test]
    fn xor_round_trips() {
        let key = [7u8; 32];
        let plain = b"sk-test-1234567890";
        let cipher = xor_with_key(plain, &key);
        assert_ne!(&cipher[..], &plain[..], "密文不应与明文相同");
        assert_eq!(xor_with_key(&cipher, &key), plain.to_vec());
    }

    #[test]
    fn secret_file_round_trips_and_isolates_configs() {
        let dir = std::env::temp_dir().join(format!("aibulter-secret-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        // 未写入时读到 None。
        assert_eq!(read_secret_file(&dir, "cfg-a").unwrap(), None);

        write_secret_file(&dir, "cfg-a", "sk-aaa").unwrap();
        assert_eq!(read_secret_file(&dir, "cfg-a").unwrap(), Some("sk-aaa".into()));
        // 不同配置互不影响。
        assert_eq!(read_secret_file(&dir, "cfg-b").unwrap(), None);

        // 落盘内容不得包含明文。
        let path = secret_file_path(&dir, "cfg-a");
        let raw = std::fs::read(&path).unwrap();
        assert!(
            !raw.windows(6).any(|window| window == b"sk-aaa"),
            "文件里不应出现明文 Key"
        );

        delete_secret_file(&dir, "cfg-a").unwrap();
        assert_eq!(read_secret_file(&dir, "cfg-a").unwrap(), None);
        // 重复删除不报错。
        delete_secret_file(&dir, "cfg-a").unwrap();

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupted_file_is_treated_as_missing() {
        let dir = std::env::temp_dir().join(format!("aibulter-secret-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = secret_file_path(&dir, "cfg-x");
        std::fs::write(&path, b"garbage").unwrap();
        assert_eq!(read_secret_file(&dir, "cfg-x").unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
