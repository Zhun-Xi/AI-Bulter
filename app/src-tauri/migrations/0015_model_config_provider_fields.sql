-- 为 model_configs 补充供应商预设标识与自定义请求头。
ALTER TABLE model_configs ADD COLUMN preset_id TEXT;
ALTER TABLE model_configs ADD COLUMN custom_headers TEXT NOT NULL DEFAULT '[]';
