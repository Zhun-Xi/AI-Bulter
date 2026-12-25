-- 插件/服务器身份与加载策略（由远端 0017_mcp_server_identity 适配到 plugins 单一权威表）。
--
-- server_name 是「稳定的本地命名空间」，用于生成模型可见工具名
-- `mcp__<server_name>__<tool>`。允许为 NULL：内置行保持 NULL，命名时回退到 id，
-- 因此 builtin-memory__search_memory 等既有工具名、tool_approval_rules 的既有键
-- 以及历史 protocol_messages 全部继续有效，无需数据迁移。
--
-- tool_loading 抄 deepseek-harness 的 toolLoading：eager 直接进 tools 段，
-- on-demand 只登记为 Deferred，由 tool_search 按需提升。
--
-- 两个超时列抄 deepseek-harness 的 toolCallTimeoutMs / startupTimeoutMs；
-- NULL 表示沿用代码内默认值（60s / 15s）。
ALTER TABLE plugins ADD COLUMN server_name TEXT;
ALTER TABLE plugins ADD COLUMN tool_loading TEXT NOT NULL DEFAULT 'eager'
    CHECK (tool_loading IN ('eager', 'on-demand'));
ALTER TABLE plugins ADD COLUMN tool_timeout_ms INTEGER;
ALTER TABLE plugins ADD COLUMN startup_timeout_ms INTEGER;

-- 非内置服务器的 server_name 全局唯一；内置行保持 NULL，不参与唯一性。
CREATE UNIQUE INDEX IF NOT EXISTS idx_plugins_server_name
    ON plugins(server_name) WHERE server_name IS NOT NULL;

-- 外部 MCP 工具名从 `<uuid>__<tool>` 改为 `mcp__<server_name>__<tool>`，
-- 旧审批规则的键无法反查回新名字，统一清除，退回「每次都要确认」的默认。
-- 这是收紧而非放行：删掉的只是此前用户点过的「始终允许」。
-- 内置工具的 5+5 条 allow 规则完整保留。
DELETE FROM tool_approval_rules WHERE model_name NOT LIKE 'builtin-%';
