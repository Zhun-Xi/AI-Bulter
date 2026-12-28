-- 统一工具集抽象：plugins 只存工具集通用条目（含内置/外部 MCP/脚本三类来源），
-- 各类型专属配置由对应管理器自管（外部 MCP 连接参数迁入 mcp_server_configs）。

CREATE TABLE IF NOT EXISTS mcp_server_configs (
    toolset_id TEXT PRIMARY KEY,
    transport_json TEXT NOT NULL
);

INSERT OR IGNORE INTO mcp_server_configs (toolset_id, transport_json)
SELECT id, mcp_transport_json FROM plugins
WHERE source = 'mcp' AND mcp_transport_json IS NOT NULL;

DROP INDEX IF EXISTS idx_plugins_server_name;
ALTER TABLE plugins RENAME TO plugins_before_0021;

CREATE TABLE plugins (
    id                 TEXT PRIMARY KEY,
    name               TEXT NOT NULL,
    description        TEXT NOT NULL DEFAULT '',
    version            TEXT NOT NULL DEFAULT '1.0.0',
    source             TEXT NOT NULL CHECK (source IN ('builtin', 'mcp', 'script')),
    enabled            INTEGER NOT NULL DEFAULT 1,
    is_system          INTEGER NOT NULL DEFAULT 0,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    server_name        TEXT,
    tool_loading       TEXT NOT NULL DEFAULT 'eager' CHECK (tool_loading IN ('eager', 'on-demand')),
    tool_timeout_ms    INTEGER,
    startup_timeout_ms INTEGER
);

INSERT INTO plugins (
    id, name, description, version, source, enabled, is_system, created_at, updated_at,
    server_name, tool_loading, tool_timeout_ms, startup_timeout_ms
)
SELECT
    id, name, description, version, source, enabled, is_system, created_at, updated_at,
    server_name, tool_loading, tool_timeout_ms, startup_timeout_ms
FROM plugins_before_0021;

DROP TABLE plugins_before_0021;

CREATE UNIQUE INDEX IF NOT EXISTS idx_plugins_server_name
    ON plugins(server_name) WHERE server_name IS NOT NULL;

-- 全部内置 provider 在总表里各有一行：条目 id 即内置 server_id（builtin-<provider_str>）。
INSERT OR IGNORE INTO plugins (
    id, name, description, version, source, enabled, is_system, created_at, updated_at, server_name
) VALUES
    ('builtin-echo', '内置 Echo（联调）', '', '1.0.0', 'builtin', 0, 0, 1, 1, NULL),
    ('builtin-memory', '内置记忆库', '', '1.0.0', 'builtin', 1, 0, 2, 2, NULL),
    ('builtin-schedule', '内置日程', '', '1.0.0', 'builtin', 1, 0, 3, 3, NULL),
    ('builtin-ui', '内置交互工具', '', '1.0.0', 'builtin', 1, 1, 4, 4, NULL),
    ('builtin-time', '当前时间', '', '1.0.0', 'builtin', 1, 1, 5, 5, NULL),
    ('builtin-tool_search', '工具检索', '', '1.0.0', 'builtin', 1, 1, 6, 6, NULL);

-- 系统内置工具集强制常开。
UPDATE plugins SET enabled = 1, is_system = 1
WHERE id IN ('builtin-ui', 'builtin-time', 'builtin-tool_search');
