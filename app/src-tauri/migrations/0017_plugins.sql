-- 插件层：统一内置插件与外部 MCP 插件目录，替代旧 mcp_servers 表。
-- 时间统一为 INTEGER 毫秒时间戳；内置插件的名称/描述/版本以代码 manifest 为准，
-- 本表保存启用状态、系统标记与外部 MCP 传输配置（单一权威来源）。

CREATE TABLE IF NOT EXISTS plugins (
    id                 TEXT PRIMARY KEY,
    name               TEXT NOT NULL,
    description        TEXT NOT NULL DEFAULT '',
    version            TEXT NOT NULL DEFAULT '1.0.0',
    source             TEXT NOT NULL CHECK (source IN ('builtin', 'mcp')),
    enabled            INTEGER NOT NULL DEFAULT 1,
    is_system          INTEGER NOT NULL DEFAULT 0,
    mcp_transport_json TEXT,
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL
);

-- 迁移旧 mcp_servers：内置行（is_builtin=1）→ source='builtin'，外部行 → source='mcp'。
-- 保留 id / name / enabled / transport 与原始时间戳；description 与 version 用默认值，
-- 内置插件的展示名称/描述/版本在读取视图时按代码 manifest 覆盖。
INSERT OR IGNORE INTO plugins (
    id, name, description, version, source, enabled, is_system, mcp_transport_json,
    created_at, updated_at
)
SELECT
    id,
    name,
    '',
    '1.0.0',
    CASE WHEN is_builtin != 0 THEN 'builtin' ELSE 'mcp' END,
    enabled,
    0,
    transport_json,
    created_at,
    updated_at
FROM mcp_servers;

-- 极老库若缺少内置条目，按原迁移预置规则补齐（保留默认启用状态与内置 provider 语义）。
INSERT OR IGNORE INTO plugins (
    id, name, description, version, source, enabled, is_system, mcp_transport_json,
    created_at, updated_at
) VALUES (
    'builtin-echo',
    '内置 Echo（联调）',
    '',
    '1.0.0',
    'builtin',
    0,
    0,
    '{"kind":"builtin","provider":"echo"}',
    CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000
);
INSERT OR IGNORE INTO plugins (
    id, name, description, version, source, enabled, is_system, mcp_transport_json,
    created_at, updated_at
) VALUES (
    'builtin-memory',
    '内置记忆库',
    '',
    '1.0.0',
    'builtin',
    1,
    0,
    '{"kind":"builtin","provider":"memory"}',
    CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000
);
INSERT OR IGNORE INTO plugins (
    id, name, description, version, source, enabled, is_system, mcp_transport_json,
    created_at, updated_at
) VALUES (
    'builtin-schedule',
    '内置日程',
    '',
    '1.0.0',
    'builtin',
    1,
    0,
    '{"kind":"builtin","provider":"schedule"}',
    CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000
);

-- 预置/补齐 builtin-ui 系统插件：始终启用，不可禁用、不可删除；无 MCP 传输配置。
INSERT OR IGNORE INTO plugins (
    id, name, description, version, source, enabled, is_system, mcp_transport_json,
    created_at, updated_at
) VALUES (
    'builtin-ui',
    '内置交互工具',
    '',
    '1.0.0',
    'builtin',
    1,
    1,
    NULL,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000
);
UPDATE plugins
SET is_system = 1, enabled = 1, mcp_transport_json = NULL
WHERE id = 'builtin-ui';

-- 迁移完成后删除旧表，保持单一权威来源（无外键引用）。
DROP TABLE IF EXISTS mcp_servers;
