-- 会话标题来源：决定后台自动话题命名能否覆盖当前标题。
--
-- derived   : 首条消息前 20 字派生（或默认标题），等待后台生成话题标题；
-- generated : 后台模型自动生成的话题标题，不再覆盖；
-- manual    : 用户手动重命名。升级前已有的会话一律按 manual 处理，避免覆盖用户已有的标题。
ALTER TABLE conversations ADD COLUMN title_source TEXT NOT NULL DEFAULT 'manual'
    CHECK (title_source IN ('derived', 'generated', 'manual'));
