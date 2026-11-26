-- 本地记忆库：证据记录、记忆、关联、变更历史与证据清理待处理项。
-- 时间统一为 INTEGER 毫秒时间戳。

CREATE TABLE IF NOT EXISTS memory_evidence (
    id              TEXT PRIMARY KEY,
    dir             TEXT NOT NULL UNIQUE,
    prompt_hash     TEXT NOT NULL,
    prompt_excerpt  TEXT NOT NULL,
    files_json      TEXT NOT NULL DEFAULT '[]',
    status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','archived')),
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_evidence_prompt ON memory_evidence(prompt_hash, status);

CREATE TABLE IF NOT EXISTS memories (
    id                      TEXT PRIMARY KEY,
    content                 TEXT NOT NULL,
    category                TEXT NOT NULL DEFAULT 'other'
                            CHECK (category IN ('profile','preference','plan','procedure','fact','other')),
    source                  TEXT NOT NULL
                            CHECK (source IN ('dialog','document','manual','agent')),
    source_conversation_id  TEXT,
    source_node_id          TEXT,
    source_excerpt          TEXT,
    status                  TEXT NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active','archived')),
    hash                    TEXT NOT NULL,
    embedding               BLOB NOT NULL,
    embedding_model         TEXT NOT NULL,
    embedding_dim           INTEGER NOT NULL,
    metadata_json           TEXT NOT NULL DEFAULT '{}',
    created_at              INTEGER NOT NULL,
    updated_at              INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_hash ON memories(hash);
CREATE INDEX IF NOT EXISTS idx_memories_status_updated ON memories(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
CREATE INDEX IF NOT EXISTS idx_memories_source ON memories(source);

CREATE TABLE IF NOT EXISTS memory_evidence_link (
    memory_id       TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    evidence_id     TEXT NOT NULL REFERENCES memory_evidence(id) ON DELETE CASCADE,
    used_files_json TEXT NOT NULL DEFAULT '[]',
    created_at      INTEGER NOT NULL,
    PRIMARY KEY (memory_id, evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_evidence_link_evidence ON memory_evidence_link(evidence_id);

CREATE TABLE IF NOT EXISTS memory_history (
    id          TEXT PRIMARY KEY,
    memory_id   TEXT NOT NULL,
    event       TEXT NOT NULL CHECK (event IN ('ADD','UPDATE','DELETE')),
    old_content TEXT,
    new_content TEXT,
    source      TEXT,
    created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_history_memory ON memory_history(memory_id, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_evidence_cleanup (
    id          TEXT PRIMARY KEY,
    evidence_id TEXT NOT NULL UNIQUE,
    status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','deleted','archived')),
    created_at  INTEGER NOT NULL,
    resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memory_evidence_cleanup_status ON memory_evidence_cleanup(status);

-- 内置记忆库：随迁移预置且默认启用。
INSERT OR IGNORE INTO mcp_servers (
    id, name, transport_json, enabled, is_builtin, created_at, updated_at
) VALUES (
    'builtin-memory',
    '内置记忆库',
    '{"kind":"builtin","provider":"memory"}',
    1,
    1,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000
);

-- 除 delete_memory 外默认放行；delete_memory 强制逐次审批，不预置规则。
INSERT OR IGNORE INTO tool_approval_rules (model_name, policy, updated_at) VALUES
    ('builtin-memory__search_memory', 'allow', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    ('builtin-memory__list_memories', 'allow', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    ('builtin-memory__search_evidence', 'allow', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    ('builtin-memory__add_memory', 'allow', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    ('builtin-memory__update_memory', 'allow', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
