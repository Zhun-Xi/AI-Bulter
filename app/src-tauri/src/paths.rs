//! 应用数据目录解析。数据库与阶段二预留的 `raw/` 目录都落在同一数据目录下。

use std::path::{Path, PathBuf};

use tauri::Manager;

use crate::error::AppResult;

pub const DB_FILE_NAME: &str = "ai-bulter.db";
pub const RAW_DIR_NAME: &str = "raw";

/// 解析应用数据目录。Tauri 解析失败时回退到当前工作目录，保证应用仍可启动。
pub fn resolve_app_data_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path().app_data_dir().unwrap_or_else(|err| {
        tracing::warn!(error = %err, "无法解析应用数据目录，回退到当前目录");
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    })
}

pub fn db_path(data_dir: &Path) -> PathBuf {
    data_dir.join(DB_FILE_NAME)
}

pub fn ensure_data_dir(data_dir: &Path) -> AppResult<()> {
    std::fs::create_dir_all(data_dir)?;
    Ok(())
}

/// 创建阶段二使用的 `raw/` 目录；阶段一只建目录，不写入内容。
pub fn ensure_raw_dir(data_dir: &Path) -> AppResult<PathBuf> {
    let raw_dir = data_dir.join(RAW_DIR_NAME);
    std::fs::create_dir_all(&raw_dir)?;
    Ok(raw_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn db_path_uses_fixed_file_name() {
        let path = db_path(Path::new("data"));
        assert_eq!(path, Path::new("data").join(DB_FILE_NAME));
    }

    #[test]
    fn ensure_raw_dir_creates_directory() {
        let base = std::env::temp_dir().join(format!("ai-bulter-paths-{}", uuid::Uuid::new_v4()));
        let raw_dir = ensure_raw_dir(&base).expect("raw 目录创建失败");
        assert!(raw_dir.is_dir());
        assert!(raw_dir.ends_with(RAW_DIR_NAME));
        let _ = std::fs::remove_dir_all(&base);
    }
}
