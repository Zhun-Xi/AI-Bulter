ALTER TABLE conversation_nodes ADD COLUMN blocks TEXT NOT NULL DEFAULT '[]';
ALTER TABLE conversation_nodes ADD COLUMN process_items TEXT NOT NULL DEFAULT '[]';
