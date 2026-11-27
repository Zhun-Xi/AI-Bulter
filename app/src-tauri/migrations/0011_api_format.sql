-- 厂商层新增协议格式：chat = chat/completions，responses = /responses。
ALTER TABLE model_configs ADD COLUMN api_format TEXT NOT NULL DEFAULT 'chat';
