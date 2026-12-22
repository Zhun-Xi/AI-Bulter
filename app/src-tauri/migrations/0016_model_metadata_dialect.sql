-- 缓存里补记探测到的推理方言（0016）。
--
-- 0014 的缓存只记了 `supports_reasoning`，但「能思考」和「用哪个字段表达强度」是两件事：
-- 没有方言时即便勾了思考档位也不会发出任何参数，界面上看起来就是「没启用」。
--
-- 该列可空：老缓存行补列后为 NULL，表示「这一行没探测过方言」，
-- 解析器据此再向云端问一次并回填。
ALTER TABLE model_metadata_cache ADD COLUMN reasoning_dialect TEXT;
