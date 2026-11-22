ALTER TABLE model_configs ADD COLUMN reasoning_dialect TEXT NOT NULL DEFAULT 'none';

ALTER TABLE model_configs ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT 'off';

ALTER TABLE model_configs ADD COLUMN extra_params TEXT NOT NULL DEFAULT '[]';
