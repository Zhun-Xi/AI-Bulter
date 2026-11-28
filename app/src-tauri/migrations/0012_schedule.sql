-- 日程模块：待办(todo) / 提醒(reminder) / 事件(event) 统一单表。
-- 时间统一为 INTEGER 毫秒时间戳；重复规则与扩展结构以 JSON 存于 TEXT 列。

CREATE TABLE IF NOT EXISTS schedules (
    id                        TEXT PRIMARY KEY,
    kind                      TEXT NOT NULL
                              CHECK (kind IN ('todo','reminder','event')),
    title                     TEXT NOT NULL,
    detail                    TEXT NOT NULL DEFAULT '',
    -- 时间窗口：事件必填；待办 start 缺省时由命令层回填创建时刻、end 缺省表示无限；提醒不用这两列。
    start_at                  INTEGER,
    end_at                    INTEGER,
    -- 提醒触发时间：日期段 + 时刻两段保存。
    -- absolute: 绝对日期 'YYYY-MM-DD'；every_day: 每天；weekday: '1'-'7'（周一~周日）；
    -- day_of_month: '1'-'31'；month_day: 'MM-DD'。
    trigger_kind              TEXT
                              CHECK (trigger_kind IN ('absolute','every_day','weekday','day_of_month','month_day')),
    trigger_value             TEXT,
    trigger_time              TEXT,
    -- 重复规则 JSON：NULL 表示单次。
    repeat_rule_json          TEXT,
    -- 提醒方式：["alarm","popup"]；仅 kind=reminder 使用。
    reminder_methods_json     TEXT NOT NULL DEFAULT '[]',
    -- 基础状态：open/done；「已逾期」读取时按当前时间派生，不落库。
    status                    TEXT NOT NULL DEFAULT 'open'
                              CHECK (status IN ('open','done')),
    -- 子任务：[{"id","title","note","done"}]
    subtasks_json             TEXT NOT NULL DEFAULT '[]',
    -- 重复待办的按次完成状态：{"<该次开始毫秒>": true}
    occurrence_overrides_json TEXT NOT NULL DEFAULT '{}',
    -- 附加提醒（待办/事件内联，字段同提醒、无标题）：{"trigger","methods","repeatRule"}
    extra_reminder_json       TEXT,
    -- 附件元数据：[{"id","name","size","storedName","addedAt"}]；文件副本在 raw/schedules/<id>/ 下。
    attachments_json          TEXT NOT NULL DEFAULT '[]',
    created_at                INTEGER NOT NULL,
    updated_at                INTEGER NOT NULL,
    -- 提醒必须带触发时间，非提醒不带。
    CHECK ((kind = 'reminder') = (trigger_kind IS NOT NULL)),
    -- 事件必须同时提供起止时间。
    CHECK (kind != 'event' OR (start_at IS NOT NULL AND end_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_schedules_kind ON schedules(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_schedules_start ON schedules(start_at);

-- 内置日程 MCP：随迁移预置且默认启用。
INSERT OR IGNORE INTO mcp_servers (
    id, name, transport_json, enabled, is_builtin, created_at, updated_at
) VALUES (
    'builtin-schedule',
    '内置日程',
    '{"kind":"builtin","provider":"schedule"}',
    1,
    1,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    CAST(strftime('%s', 'now') AS INTEGER) * 1000
);

-- 除 delete_schedule 外默认放行；delete_schedule 强制逐次审批，不预置规则。
INSERT OR IGNORE INTO tool_approval_rules (model_name, policy, updated_at) VALUES
    ('builtin-schedule__search_schedules', 'allow', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    ('builtin-schedule__list_schedule_occurrences', 'allow', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    ('builtin-schedule__add_schedule', 'allow', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    ('builtin-schedule__update_schedule', 'allow', CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    ('builtin-schedule__set_schedule_status', 'allow', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
