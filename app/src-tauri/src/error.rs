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
    /// 文档解析失败。信息由提取层给出，包含具体原因（格式不支持、结构损坏、超限等）。
    #[error("文档解析失败: {0}")]
    Document(String),
    /// 功能依赖的前置条件未就绪（如向量模型尚未下载）。这是可预期的环境状态，
    /// 不是程序故障；message 里必须包含用户可执行的下一步。
    #[error("{0}")]
    NotReady(String),
    #[error("文件读写失败: {0}")]
    Io(#[from] std::io::Error),
    #[error("数据库操作失败: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("钥匙串操作失败: {0}")]
    Secret(String),
    #[error("内部错误: {0}")]
    Internal(String),
    /// 软件更新（查询、下载、验签或安装）失败。
    #[error("{0}")]
    Update(String),
    /// 操作失败后补偿（如回滚钥匙串）也失败。保留原始错误码，消息中追加补偿说明，
    /// 保证前端仍按原错误类型分支，同时不会静默吞掉不一致状态。
    #[error("{message}")]
    WithNote {
        code: &'static str,
        message: String,
    },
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
            AppError::Document(_) => "documentError",
            AppError::NotReady(_) => "notReady",
            AppError::Io(_) => "ioError",
            AppError::Db(_) => "dbError",
            AppError::Secret(_) => "secretError",
            AppError::Internal(_) => "internalError",
            AppError::Update(_) => "updateError",
            AppError::WithNote { code, .. } => code,
        }
    }

    /// 在原错误消息后追加一条说明（保留原始错误码）。
    ///
    /// 典型用途：保存/删除模型配置失败后，补偿钥匙串也失败时，把「请检查系统钥匙串」
    /// 一并回传，避免只写日志导致界面静默。
    pub fn with_note(self, note: impl Into<String>) -> Self {
        AppError::WithNote {
            code: self.code(),
            message: format!("{}；{}", self, note.into()),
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

impl From<reqwest::Error> for AppError {
    fn from(err: reqwest::Error) -> Self {
        AppError::Llm(err.to_string())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn to_json(error: &AppError) -> Value {
        serde_json::to_value(error).expect("AppError 应可序列化")
    }

    #[test]
    fn document_error_serializes_with_document_code() {
        let value = to_json(&AppError::Document("文件为空".into()));
        assert_eq!(
            value,
            json!({ "code": "documentError", "message": "文档解析失败: 文件为空" })
        );
    }

    #[test]
    fn with_note_keeps_original_code_and_appends_message() {
        let error =
            AppError::Db(rusqlite::Error::InvalidQuery).with_note("钥匙串回滚失败，请检查系统钥匙串");
        let value = to_json(&error);
        assert_eq!(value["code"], "dbError");
        let message = value["message"].as_str().expect("message 应为字符串");
        assert!(message.contains("数据库操作失败"));
        assert!(message.contains("钥匙串回滚失败，请检查系统钥匙串"));
    }

    #[test]
    fn existing_error_codes_stay_unchanged() {
        let cases = [
            (AppError::NotFound("x".into()), "notFound"),
            (AppError::InvalidInput("x".into()), "invalidInput"),
            (AppError::NotConfigured, "notConfigured"),
            (AppError::GenerationInProgress, "generationInProgress"),
            (AppError::Llm("x".into()), "llmError"),
            (AppError::Mcp("x".into()), "mcpError"),
            (AppError::Io(std::io::Error::other("x")), "ioError"),
            (AppError::Db(rusqlite::Error::InvalidQuery), "dbError"),
            (AppError::Secret("x".into()), "secretError"),
            (AppError::Internal("x".into()), "internalError"),
            (AppError::Update("下载失败".into()), "updateError"),
            (
                AppError::NotReady("向量模型不可用".into()),
                "notReady",
            ),
        ];

        for (error, expected_code) in cases {
            let value = to_json(&error);
            assert_eq!(value["code"], expected_code);
            assert_eq!(value["message"], error.to_string());
        }
    }
}
