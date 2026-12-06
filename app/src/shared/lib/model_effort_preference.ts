/**
 * 每个模型的思考强度偏好（本题的单一权威持有者）。
 *
 * 键为「厂商配置 id + 模型名」：同一个模型名挂在两个厂商下也各记各的。
 * 值为用户上次给该模型选的档位；没有记录表示跟随该模型自己的默认档位。
 *
 * 保存位置是 localStorage：这是纯界面的会话外偏好，不写数据库、不随会话同步。
 */

const STORAGE_KEY = "ai-bulter:model-reasoning-efforts";

type ModelEffortMap = Record<string, string>;

function modelEffortKey(config_id: string | null, model: string | null): string | null {
  if (!config_id || !model) {
    return null;
  }
  return `${config_id}::${model}`;
}

function readEffortMap(): ModelEffortMap {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as ModelEffortMap) : {};
  } catch {
    return {};
  }
}

/** 读某模型上次选的档位；null 表示跟随模型默认。 */
export function readModelEffort(
  config_id: string | null,
  model: string | null,
): string | null {
  const key = modelEffortKey(config_id, model);
  return key ? (readEffortMap()[key] ?? null) : null;
}

/** 记录某模型上次选的档位；传 null 清掉该模型的记录。 */
export function writeModelEffort(
  config_id: string | null,
  model: string | null,
  effort: string | null,
): void {
  const key = modelEffortKey(config_id, model);
  if (!key) {
    return;
  }
  try {
    const map = readEffortMap();
    if (effort) {
      map[key] = effort;
    } else {
      delete map[key];
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // 隐私模式下写入失败不影响本次会话。
  }
}
