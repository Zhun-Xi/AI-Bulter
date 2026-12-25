-- 全历史列表排序索引：只存定位链接与排序元数据，不复制正文、附件、工具调用或标题。
-- 一行对应活跃分支上的一个用户节点；sort_at 是该用户节点 created_at 的副本。
-- 正文与结构化数据查询时仍从 conversation_nodes 读取，标题从 conversations 实时读取。

CREATE TABLE IF NOT EXISTS history_round_links (
    user_node_id    TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    sort_at         INTEGER NOT NULL,
    FOREIGN KEY (user_node_id) REFERENCES conversation_nodes(id) ON DELETE CASCADE,
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_history_round_links_order
    ON history_round_links(sort_at ASC, user_node_id ASC);
CREATE INDEX IF NOT EXISTS idx_history_round_links_conversation
    ON history_round_links(conversation_id);
