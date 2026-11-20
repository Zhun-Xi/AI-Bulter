//! 统一错误类型。错误序列化后形如 `{ "code": "...", "message": "..." }`，
//! 供前端按 `code` 做分支处理，`message` 直接展示。
//!
//! 安全约束：任何错误信息都不得包含 API Key 或完整消息内容。

use serde::ser::{Serialize, SerializeStruct, Serializer};

pub type AppResult<T> = Result<T, AppError>;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("未找到: {0}")]
    NotFound(String),
    #[error("参数错误: {0}")]
    InvalidInput(String),
    #[error("尚未配置可用的模型，请先在设置中完成模型配置")]
    NotConfigured,
    #[error("当前会话正在生成回复，无法执行该操作")]
    GenerationInProgress,
    #[error("模型请求失败: {0}")]
    Llm(String),
    /// MCP 连接、列工具或调工具失败。与 `Llm` 分开便于前端区分错误来源。
    #[error("MCP 操作失败: {0}")]
    Mcp(String),
    #[error("文件读写失败: {0}")]
    Io(#[from] std::io::Error),
    #[error("数据库操作失败: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("钥匙串操作失败: {0}")]
    Secret(String),
    #[error("内部错误: {0}")]
    Internal(String),
}

impl AppError {
    pub fn code(&self) -> &'static str {
        match self {
            AppError::NotFound(_) => "notFound",
            AppError::InvalidInput(_) => "invalidInput",
            AppError::NotConfigured => "notConfigured",
            AppError::GenerationInProgress => "generationInProgress",
            AppError::Llm(_) => "llmError",
            AppError::Mcp(_) => "mcpError",
            AppError::Io(_) => "ioError",
            AppError::Db(_) => "dbError",
            AppError::Secret(_) => "secretError",
            AppError::Internal(_) => "internalError",
        }
    }
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut state = serializer.serialize_struct("AppError", 2)?;
        state.serialize_field("code", self.code())?;
        state.serialize_field("message", &self.to_string())?;
        state.end()
    }
}

impl From<keyring::Error> for AppError {
    fn from(err: keyring::Error) -> Self {
        AppError::Secret(err.to_string())
    }
}

impl From<reqwest::Error> for AppError {
    fn from(err: reqwest::Error) -> Self {
        AppError::Llm(err.to_string())
    }
}
