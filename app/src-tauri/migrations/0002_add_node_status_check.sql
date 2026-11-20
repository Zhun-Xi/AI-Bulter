-- 为已存在的数据库补上节点状态 CHECK 约束。
-- 0001 已发布，不再修改；这里按「建新表 → 拷贝 → 删旧表 → 改名」重建。
-- 迁移在事务内执行，此时 PRAGMA foreign_keys 无效，改用 defer_foreign_keys 推迟自引用校验。

PRAGMA defer_foreign_keys = ON;

CREATE TABLE conversation_nodes_new (
    id                  TEXT PRIMARY KEY,
    conversation_id     TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    parent_id           TEXT REFERENCES conversation_nodes_new(id) ON DELETE CASCADE,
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

INSERT INTO conversation_nodes_new (
    id, conversation_id, parent_id, role, content, status, origin,
    copied_from_node_id, tool_calls, generation_meta, created_at, updated_at, seq
)
SELECT
    id, conversation_id, parent_id, role, content, status, origin,
    copied_from_node_id, tool_calls, generation_meta, created_at, updated_at, seq
FROM conversation_nodes;

DROP TABLE conversation_nodes;

ALTER TABLE conversation_nodes_new RENAME TO conversation_nodes;

CREATE INDEX IF NOT EXISTS idx_conversation_nodes_parent
    ON conversation_nodes(conversation_id, parent_id);
CREATE INDEX IF NOT EXISTS idx_conversation_nodes_updated
    ON conversation_nodes(conversation_id, updated_at);
