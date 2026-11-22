-- 阶段三：会话文件夹与消息附件。

CREATE TABLE IF NOT EXISTS conversation_folders (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

ALTER TABLE conversations
    ADD COLUMN folder_id TEXT REFERENCES conversation_folders(id) ON DELETE SET NULL;

ALTER TABLE conversation_nodes
    ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_folders_name
    ON conversation_folders(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_conversations_folder
    ON conversations(folder_id);
