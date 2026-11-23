ALTER TABLE model_configs ADD COLUMN models TEXT NOT NULL DEFAULT '[]';

UPDATE model_configs SET models = json_array(model);
