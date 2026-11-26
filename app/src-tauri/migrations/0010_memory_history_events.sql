-- 归档 / 恢复也需要在变更历史里留痕。
-- SQLite 无法直接修改 CHECK 约束，按 0002 的模式重建表再拷回。
-- memory_history 没有外键，不需要 defer_foreign_keys。

CREATE TABLE memory_history_new (
    id          TEXT PRIMARY KEY,
    memory_id   TEXT NOT NULL,
    event       TEXT NOT NULL
                CHECK (event IN ('ADD','UPDATE','DELETE','ARCHIVE','RESTORE')),
    old_content TEXT,
    new_content TEXT,
    source      TEXT,
    created_at  INTEGER NOT NULL
);

INSERT INTO memory_history_new (
    id, memory_id, event, old_content, new_content, source, created_at
)
SELECT id, memory_id, event, old_content, new_content, source, created_at
FROM memory_history;

DROP TABLE memory_history;

ALTER TABLE memory_history_new RENAME TO memory_history;

CREATE INDEX IF NOT EXISTS idx_memory_history_memory
    ON memory_history(memory_id, created_at DESC);
