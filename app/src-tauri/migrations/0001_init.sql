-- 阶段一初始结构：会话、会话节点、模型配置、应用设置。
-- 时间统一为 INTEGER 毫秒时间戳。

CREATE TABLE IF NOT EXISTS conversations (
    id              TEXT PRIMARY KEY,
    title           TEXT NOT NULL,
    is_pinned       INTEGER NOT NULL DEFAULT 0,
    active_node_id  TEXT,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    last_message_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_nodes (
    id                  TEXT PRIMARY KEY,
    conversation_id     TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    parent_id           TEXT REFERENCES conversation_nodes(id) ON DELETE CASCADE,
    role                TEXT NOT NULL,
    content             TEXT NOT NULL DEFAULT '',
    status              TEXT NOT NULL CHECK (status IN ('complete', 'streaming', 'interrupted', 'error')),
    origin              TEXT NOT NULL DEFAULT 'generated',
    copied_from_node_id TEXT,
    tool_calls          TEXT NOT NULL DEFAULT '[]',
    generation_meta     TEXT NOT NULL DEFAULT '{}',
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    seq                 INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS model_configs (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    base_url    TEXT NOT NULL,
    model       TEXT NOT NULL,
    secret_ref  TEXT,
    temperature REAL NOT NULL DEFAULT 0.7,
    max_tokens  INTEGER,
    is_default  INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conversation_nodes_parent
    ON conversation_nodes(conversation_id, parent_id);
CREATE INDEX IF NOT EXISTS idx_conversation_nodes_updated
    ON conversation_nodes(conversation_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_conversations_last_message
    ON conversations(last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_model_configs_default
    ON model_configs(is_default);
