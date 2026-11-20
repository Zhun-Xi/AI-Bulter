-- 阶段二 Agent 内核：模型上下文窗口、MCP 服务器配置、工具审批规则。
-- 时间统一为 INTEGER 毫秒时间戳。

ALTER TABLE model_configs ADD COLUMN context_window INTEGER NOT NULL DEFAULT 65536;

CREATE TABLE IF NOT EXISTS mcp_servers (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    transport_json TEXT NOT NULL,
    enabled        INTEGER NOT NULL DEFAULT 0,
    is_builtin     INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_approval_rules (
    model_name TEXT PRIMARY KEY,
    policy     TEXT NOT NULL CHECK (policy IN ('allow', 'deny')),
    updated_at INTEGER NOT NULL
);

-- 内置 Echo：随迁移预置但默认停用，开启后走与外部 MCP 相同的注册与审批路径。
INSERT OR IGNORE INTO mcp_servers (
    id, name, transport_json, enabled, is_builtin, created_at, updated_at
) VALUES (
    'builtin-echo',
    '内置 Echo（联调）',
    '{"kind":"builtin","provider":"echo"}',
    0,
    1,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000
);
