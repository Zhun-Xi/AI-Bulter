-- 模型元信息缓存（5 层决策的第 4 层）。
--
-- 由网关 `{base_url}/models` 或 HuggingFace 探测到的结果按模型名落盘：下一次网关
-- 不声明元信息、或干脆没有网络时，可以直接复用上次结果，不必重复联网。
--
-- `source` 记录这份缓存最初来自哪一层（gateway / huggingFace），界面据此标注数据
-- 出处，避免把缓存值当成用户自己的设置。
CREATE TABLE IF NOT EXISTS model_metadata_cache (
    -- 归一化后的模型名，见 llm::model_metadata::normalize_model_key
    model_key TEXT PRIMARY KEY,
    -- 上下文窗口；NULL 表示该来源没有提供
    context_window INTEGER,
    -- 最大输出 token；NULL 表示没有任何可信来源（留空优于编造）
    max_output_tokens INTEGER,
    -- 输入模态 JSON 数组，如 ["text","image"]；空数组等价于只有文本
    input_types TEXT NOT NULL DEFAULT '[]',
    -- 该来源是否明确声明支持思考参数；NULL 表示它不表态
    supports_reasoning INTEGER,
    -- 最初来源：gateway / huggingFace
    source TEXT NOT NULL,
    -- 探测时间（毫秒时间戳），供界面显示「缓存于 …」
    fetched_at INTEGER NOT NULL
);
