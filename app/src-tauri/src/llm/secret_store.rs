//! 钥匙串封装：API Key 的唯一权威是系统钥匙串，数据库只记录条目名。
//!
//! 任何日志、错误与命令返回值都不得包含明文 Key。

use crate::error::{AppError, AppResult};

pub const KEYRING_SERVICE: &str = "ai-bulter";

pub fn secret_ref_for_config(config_id: &str) -> String {
    format!("model_config:{config_id}")
}

pub struct SecretStore {
    service: String,
}

impl Default for SecretStore {
    fn default() -> Self {
        Self::new()
    }
}

impl SecretStore {
    pub fn new() -> Self {
        Self {
            service: KEYRING_SERVICE.to_string(),
        }
    }

    pub fn set_api_key(&self, config_id: &str, api_key: &str) -> AppResult<()> {
        self.entry(config_id)?
            .set_password(api_key)
            .map_err(|err| AppError::Secret(format!("写入钥匙串失败: {err}")))
    }

    pub fn get_api_key(&self, config_id: &str) -> AppResult<Option<String>> {
        match self.entry(config_id)?.get_password() {
            Ok(api_key) => Ok(Some(api_key)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(AppError::Secret(format!("读取钥匙串失败: {err}"))),
        }
    }

    pub fn delete_api_key(&self, config_id: &str) -> AppResult<()> {
        match self.entry(config_id)?.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(AppError::Secret(format!("删除钥匙串条目失败: {err}"))),
        }
    }

    fn entry(&self, config_id: &str) -> AppResult<keyring::Entry> {
        keyring::Entry::new(&self.service, &secret_ref_for_config(config_id))
            .map_err(|err| AppError::Secret(format!("创建钥匙串条目失败: {err}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_ref_uses_config_id() {
        assert_eq!(secret_ref_for_config("abc"), "model_config:abc");
    }
}
