//! 主动服务规则条件求值：封闭条件集合的纯函数实现。
//!
//! - `app_open_day_has_items`：数据中的 `occurrences` 非空；可选 `firstOpenOnly` 与本地时间窗 `[from, to)`。
//! - `gap_before_next`：当前不在任何事件中、下一项是 `nextKind`、且 `0 < startAt - now <= lead`。
//! - `ongoing_or_upcoming_event`：当前有 `nextKind` 事件进行中，或下一项是 `nextKind` 且即将开始。
//!
//! 输入 `now_ms` 由求值入口统一注入，不读取真实当前时间，便于单测固定边界。

use std::collections::HashMap;

use chrono::{Local, TimeZone, Timelike};
use serde_json::Value;

use crate::plugin::contract::ProactiveCondition;

const MINUTE_MS: i64 = 60_000;

/// 解析本地 `HH:MM`（允许 `24:00`）为当天毫秒偏移；非法返回 None。
pub(crate) fn parse_hhmm_offset_ms(value: &str) -> Option<i64> {
    let mut parts = value.trim().split(':');
    let hour_part = parts.next()?;
    let minute_part = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let hour: i64 = hour_part.parse().ok()?;
    let minute: i64 = minute_part.parse().ok()?;
    if !(0..=24).contains(&hour) || !(0..=59).contains(&minute) {
        return None;
    }
    if hour == 24 && minute != 0 {
        return None;
    }
    Some(hour * 3_600_000 + minute * MINUTE_MS)
}

/// 当前本地时间距当天 00:00 的对墙毫秒偏移。
fn local_time_of_day_ms(now_ms: i64) -> Option<i64> {
    let local = Local.timestamp_millis_opt(now_ms).earliest()?;
    let time = local.time();
    Some(
        time.num_seconds_from_midnight() as i64 * 1_000
            + (time.nanosecond() / 1_000_000) as i64,
    )
}

fn first_open_gate(first_open_only: Option<bool>, first_open_today: bool) -> bool {
    first_open_only != Some(true) || first_open_today
}

fn day_part_matches(day_part: Option<&crate::plugin::contract::DayPart>, now_ms: i64) -> bool {
    let Some(day_part) = day_part else {
        return true;
    };
    let Some(from_ms) = parse_hhmm_offset_ms(&day_part.from) else {
        return false;
    };
    let Some(to_ms) = parse_hhmm_offset_ms(&day_part.to) else {
        return false;
    };
    let Some(now_of_day) = local_time_of_day_ms(now_ms) else {
        return false;
    };
    // [from, to) 半开区间：17:59:59 不在 [18:00, 24:00)，18:00:00 在。
    now_of_day >= from_ms && now_of_day < to_ms
}

/// 按点路径读取对象/数组字段；空路径返回根值。
pub(crate) fn resolve_field_path<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    if path.is_empty() {
        return Some(value);
    }
    let mut current = value;
    for segment in path.split('.') {
        if segment.is_empty() {
            return None;
        }
        match current {
            Value::Object(map) => current = map.get(segment)?,
            Value::Array(items) => {
                let index = segment.parse::<usize>().ok()?;
                current = items.get(index)?;
            }
            _ => return None,
        }
    }
    Some(current)
}

fn numeric_i64(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        value
            .as_u64()
            .and_then(|number| i64::try_from(number).ok())
    })
}

fn evaluate_app_open_day_has_items(
    data: &HashMap<String, Value>,
    data_key: &str,
    day_part: Option<&crate::plugin::contract::DayPart>,
    first_open_only: Option<bool>,
    now_ms: i64,
    first_open_today: bool,
) -> bool {
    let Some(result) = data.get(data_key) else {
        return false;
    };
    let Some(occurrences) = result.get("occurrences").and_then(Value::as_array) else {
        return false;
    };
    if occurrences.is_empty() {
        return false;
    }
    if !first_open_gate(first_open_only, first_open_today) {
        return false;
    }
    day_part_matches(day_part, now_ms)
}

fn evaluate_count_at_least(
    data: &HashMap<String, Value>,
    data_key: &str,
    path: Option<&str>,
    min: i64,
    day_part: Option<&crate::plugin::contract::DayPart>,
    first_open_only: Option<bool>,
    now_ms: i64,
    first_open_today: bool,
) -> bool {
    if !first_open_gate(first_open_only, first_open_today) || !day_part_matches(day_part, now_ms)
    {
        return false;
    }
    let Some(result) = data.get(data_key) else {
        return false;
    };
    let target = match path.map(str::trim).filter(|value| !value.is_empty()) {
        Some(path) => resolve_field_path(result, path),
        None => Some(result),
    };
    target
        .and_then(numeric_i64)
        .is_some_and(|count| count >= min)
}

fn evaluate_item_within_window(
    data: &HashMap<String, Value>,
    data_key: &str,
    item_field: &str,
    time_field: &str,
    before_minutes: u32,
    after_minutes: Option<u32>,
    day_part: Option<&crate::plugin::contract::DayPart>,
    first_open_only: Option<bool>,
    now_ms: i64,
    first_open_today: bool,
) -> bool {
    if !first_open_gate(first_open_only, first_open_today) || !day_part_matches(day_part, now_ms)
    {
        return false;
    }
    if !matches!(time_field, "startAt" | "endAt") {
        return false;
    }
    let Some(result) = data.get(data_key) else {
        return false;
    };
    let Some(item) = result.get(item_field).filter(|value| !value.is_null()) else {
        return false;
    };
    let Some(at) = item.get(time_field).and_then(Value::as_i64) else {
        return false;
    };
    let before_ms = i64::from(before_minutes).saturating_mul(MINUTE_MS);
    let after_ms = i64::from(after_minutes.unwrap_or(0)).saturating_mul(MINUTE_MS);
    let delta = at.saturating_sub(now_ms);
    delta <= before_ms && delta >= -after_ms
}

fn evaluate_elapsed_between(
    data: &HashMap<String, Value>,
    data_key: &str,
    field: &str,
    min_minutes: u32,
    max_minutes: Option<u32>,
    day_part: Option<&crate::plugin::contract::DayPart>,
    first_open_only: Option<bool>,
    now_ms: i64,
    first_open_today: bool,
) -> bool {
    if !first_open_gate(first_open_only, first_open_today) || !day_part_matches(day_part, now_ms)
    {
        return false;
    }
    let Some(result) = data.get(data_key) else {
        return false;
    };
    let Some(timestamp) = resolve_field_path(result, field).and_then(Value::as_i64) else {
        return false;
    };
    let age = now_ms.saturating_sub(timestamp);
    let min_ms = i64::from(min_minutes).saturating_mul(MINUTE_MS);
    let within_max = max_minutes
        .map(|max| age <= i64::from(max).saturating_mul(MINUTE_MS))
        .unwrap_or(true);
    age >= min_ms && within_max
}

fn evaluate_gap_before_next(
    data: &HashMap<String, Value>,
    data_key: &str,
    next_kind: &str,
    max_lead_minutes: u32,
    now_ms: i64,
) -> bool {
    let Some(result) = data.get(data_key) else {
        return false;
    };
    // 当前在事件中（insideEvent !== false，含缺失/类型不对）一律不触发。
    if result.get("insideEvent").and_then(Value::as_bool) != Some(false) {
        return false;
    }
    let Some(next) = result
        .get("nextEvent")
        .filter(|value| !value.is_null())
    else {
        return false;
    };
    if next.get("kind").and_then(Value::as_str) != Some(next_kind) {
        return false;
    }
    let Some(start_at) = next.get("startAt").and_then(Value::as_i64) else {
        return false;
    };
    let delta = start_at.saturating_sub(now_ms);
    let lead_ms = i64::from(max_lead_minutes).saturating_mul(MINUTE_MS);
    delta > 0 && delta <= lead_ms
}

fn evaluate_ongoing_or_upcoming_event(
    data: &HashMap<String, Value>,
    data_key: &str,
    next_kind: &str,
    max_lead_minutes: u32,
    now_ms: i64,
) -> bool {
    let Some(result) = data.get(data_key) else {
        return false;
    };
    // 进行中的当前事件：kind 匹配且 startAt <= now < endAt。
    if let Some(current) = result.get("currentEvent").filter(|value| !value.is_null())
        && current.get("kind").and_then(Value::as_str) == Some(next_kind)
        && current
            .get("startAt")
            .and_then(Value::as_i64)
            .is_some_and(|start_at| start_at <= now_ms)
        && current
            .get("endAt")
            .and_then(Value::as_i64)
            .is_some_and(|end_at| now_ms < end_at)
    {
        return true;
    }
    // 否则只能在没有事件进行中时，命中提前量内的下一场同类型事件。
    if result.get("insideEvent").and_then(Value::as_bool) != Some(false) {
        return false;
    }
    let Some(next) = result
        .get("nextEvent")
        .filter(|value| !value.is_null())
    else {
        return false;
    };
    if next.get("kind").and_then(Value::as_str) != Some(next_kind) {
        return false;
    }
    let Some(start_at) = next.get("startAt").and_then(Value::as_i64) else {
        return false;
    };
    let delta = start_at.saturating_sub(now_ms);
    let lead_ms = i64::from(max_lead_minutes).saturating_mul(MINUTE_MS);
    delta > 0 && delta <= lead_ms
}

/// 对单条规则条件求值。数据键缺失或数据结构不符合约定时返回 false（由调用方记录诊断）。
pub fn evaluate_condition(
    condition: &ProactiveCondition,
    data: &HashMap<String, Value>,
    now_ms: i64,
    first_open_today: bool,
) -> bool {
    match condition {
        ProactiveCondition::AppOpenDayHasItems {
            data_key,
            day_part,
            first_open_only,
        } => evaluate_app_open_day_has_items(
            data,
            data_key,
            day_part.as_ref(),
            *first_open_only,
            now_ms,
            first_open_today,
        ),
        ProactiveCondition::GapBeforeNext {
            data_key,
            next_kind,
            max_lead_minutes,
        } => evaluate_gap_before_next(
            data,
            data_key,
            next_kind,
            *max_lead_minutes,
            now_ms,
        ),
        ProactiveCondition::OngoingOrUpcomingEvent {
            data_key,
            next_kind,
            max_lead_minutes,
        } => evaluate_ongoing_or_upcoming_event(
            data,
            data_key,
            next_kind,
            *max_lead_minutes,
            now_ms,
        ),
        ProactiveCondition::CountAtLeast {
            data_key,
            path,
            min,
            day_part,
            first_open_only,
        } => evaluate_count_at_least(
            data,
            data_key,
            path.as_deref(),
            *min,
            day_part.as_ref(),
            *first_open_only,
            now_ms,
            first_open_today,
        ),
        ProactiveCondition::ItemWithinWindow {
            data_key,
            item_field,
            time_field,
            before_minutes,
            after_minutes,
            day_part,
            first_open_only,
        } => evaluate_item_within_window(
            data,
            data_key,
            item_field,
            time_field,
            *before_minutes,
            *after_minutes,
            day_part.as_ref(),
            *first_open_only,
            now_ms,
            first_open_today,
        ),
        ProactiveCondition::ElapsedBetween {
            data_key,
            field,
            min_minutes,
            max_minutes,
            day_part,
            first_open_only,
        } => evaluate_elapsed_between(
            data,
            data_key,
            field,
            *min_minutes,
            *max_minutes,
            day_part.as_ref(),
            *first_open_only,
            now_ms,
            first_open_today,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin::contract::{DayPart, ProactiveCondition};
    use chrono::NaiveDate;
    use serde_json::json;

    fn local_ms(year: i32, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> i64 {
        let date = NaiveDate::from_ymd_opt(year, month, day).expect("日期合法");
        let time = chrono::NaiveTime::from_hms_opt(hour, minute, second).expect("时刻合法");
        crate::schedule::repeat::local_naive_to_millis(date.and_time(time))
    }

    fn day_data(key: &str, items: &[Value]) -> HashMap<String, Value> {
        let mut data = HashMap::new();
        data.insert(
            key.to_string(),
            json!({
                "date": "2027-01-05",
                "occurrences": items
            }),
        );
        data
    }

    fn next_data(key: &str, inside: bool, next: Option<Value>) -> HashMap<String, Value> {
        let mut data = HashMap::new();
        data.insert(
            key.to_string(),
            json!({
                "now": 1000,
                "insideEvent": inside,
                "nextEvent": next
            }),
        );
        data
    }

    fn condition_day(key: &str, first_only: Option<bool>, day_part: Option<DayPart>) -> ProactiveCondition {
        ProactiveCondition::AppOpenDayHasItems {
            data_key: key.into(),
            day_part,
            first_open_only: first_only,
        }
    }

    fn condition_gap(key: &str, kind: &str, lead: u32) -> ProactiveCondition {
        ProactiveCondition::GapBeforeNext {
            data_key: key.into(),
            next_kind: kind.into(),
            max_lead_minutes: lead,
        }
    }

    #[test]
    fn day_rule_requires_non_empty_occurrences() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let condition = condition_day("today", None, None);
        assert!(!evaluate_condition(&condition, &day_data("today", &[]), now, false));
        assert!(evaluate_condition(
            &condition,
            &day_data("today", &[json!({"title": "x"})]),
            now,
            false
        ));
        // 缺失数据键 / occurrences 非数组 → false。
        assert!(!evaluate_condition(&condition, &HashMap::new(), now, false));
        let mut bad = HashMap::new();
        bad.insert("today".to_string(), json!({"occurrences": "oops"}));
        assert!(!evaluate_condition(&condition, &bad, now, false));
    }

    #[test]
    fn first_open_only_respects_first_open_flag() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let data = day_data("today", &[json!({"title": "x"})]);
        let condition = condition_day("today", Some(true), None);
        assert!(!evaluate_condition(&condition, &data, now, false));
        assert!(evaluate_condition(&condition, &data, now, true));
        // 缺省/false 不要求首开。
        let unrestricted = condition_day("today", None, None);
        assert!(evaluate_condition(&unrestricted, &data, now, false));
        let explicit_false = condition_day("today", Some(false), None);
        assert!(evaluate_condition(&explicit_false, &data, now, false));
    }

    #[test]
    fn day_part_half_open_boundary_17_59_59_vs_18_00_00() {
        let condition = condition_day(
            "tomorrow",
            None,
            Some(DayPart {
                from: "18:00".into(),
                to: "24:00".into(),
            }),
        );
        let data = day_data("tomorrow", &[json!({"title": "x"})]);
        assert!(!evaluate_condition(
            &condition,
            &data,
            local_ms(2027, 1, 5, 17, 59, 59),
            false
        ));
        assert!(evaluate_condition(
            &condition,
            &data,
            local_ms(2027, 1, 5, 18, 0, 0),
            false
        ));
        assert!(evaluate_condition(
            &condition,
            &data,
            local_ms(2027, 1, 5, 23, 59, 59),
            false
        ));
        // 次日 00:00 不在当天 [18:00, 24:00) 内。
        assert!(!evaluate_condition(
            &condition,
            &data,
            local_ms(2027, 1, 6, 0, 0, 0),
            false
        ));
    }

    #[test]
    fn day_part_supports_general_ranges_and_rejects_invalid_values() {
        let now = local_ms(2027, 1, 5, 9, 30, 0);
        let data = day_data("today", &[json!({"title": "x"})]);
        let morning = condition_day(
            "today",
            None,
            Some(DayPart {
                from: "09:00".into(),
                to: "12:00".into(),
            }),
        );
        assert!(evaluate_condition(&morning, &data, now, false));
        let exact_from = condition_day(
            "today",
            None,
            Some(DayPart {
                from: "09:30".into(),
                to: "12:00".into(),
            }),
        );
        assert!(evaluate_condition(&exact_from, &data, now, false));
        let exact_to = condition_day(
            "today",
            None,
            Some(DayPart {
                from: "08:00".into(),
                to: "09:30".into(),
            }),
        );
        assert!(!evaluate_condition(&exact_to, &data, now, false));

        for (from, to) in [("25:00", "24:00"), ("18:60", "24:00"), ("24:01", "24:00"), ("bad", "24:00")] {
            let invalid = condition_day(
                "today",
                None,
                Some(DayPart {
                    from: from.into(),
                    to: to.into(),
                }),
            );
            assert!(
                !evaluate_condition(&invalid, &data, now, false),
                "非法 dayPart {from}-{to} 应不命中"
            );
        }
    }

    #[test]
    fn gap_rule_rejects_inside_event_or_missing_next() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let condition = condition_gap("next", "event", 60);
        let event = json!({
            "kind": "event",
            "startAt": now + 30 * MINUTE_MS,
        });
        assert!(!evaluate_condition(
            &condition,
            &next_data("next", true, Some(event.clone())),
            now,
            false
        ));
        assert!(!evaluate_condition(
            &condition,
            &next_data("next", false, None),
            now,
            false
        ));
        assert!(evaluate_condition(
            &condition,
            &next_data("next", false, Some(event)),
            now,
            false
        ));
    }

    #[test]
    fn gap_rule_requires_event_kind_and_positive_delta() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let condition = condition_gap("next", "event", 60);
        let todo = json!({
            "kind": "todo",
            "startAt": now + 10 * MINUTE_MS,
        });
        assert!(!evaluate_condition(
            &condition,
            &next_data("next", false, Some(todo)),
            now,
            false
        ));

        // 下一项开始时间等于/早于 now（>0 必填）不命中。
        for start_at in [now, now - 1] {
            let item = json!({ "kind": "event", "startAt": start_at });
            assert!(!evaluate_condition(
                &condition,
                &next_data("next", false, Some(item)),
                now,
                false
            ));
        }
    }

    #[test]
    fn gap_rule_60_minute_boundary_is_inclusive() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let condition = condition_gap("next", "event", 60);
        let at_lead = json!({
            "kind": "event",
            "startAt": now + 60 * MINUTE_MS,
        });
        assert!(evaluate_condition(
            &condition,
            &next_data("next", false, Some(at_lead)),
            now,
            false
        ));

        let over_lead = json!({
            "kind": "event",
            "startAt": now + 60 * MINUTE_MS + 1_000,
        });
        assert!(!evaluate_condition(
            &condition,
            &next_data("next", false, Some(over_lead)),
            now,
            false
        ));
    }

    #[test]
    fn ongoing_or_upcoming_event_prefers_running_event_then_falls_back_to_next() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let condition = ProactiveCondition::OngoingOrUpcomingEvent {
            data_key: "next".into(),
            next_kind: "event".into(),
            max_lead_minutes: 60,
        };
        let ongoing = json!({
            "kind": "event",
            "startAt": now - 30 * MINUTE_MS,
            "endAt": now + 30 * MINUTE_MS,
        });
        let next_soon = json!({
            "kind": "event",
            "startAt": now + 20 * MINUTE_MS,
            "endAt": now + 80 * MINUTE_MS,
        });
        let next_later = json!({
            "kind": "event",
            "startAt": now + 90 * MINUTE_MS,
            "endAt": now + 150 * MINUTE_MS,
        });
        let payload = |current: Value, inside: bool, next: Value| {
            let mut data = HashMap::new();
            data.insert(
                "next".to_string(),
                json!({
                    "now": now,
                    "insideEvent": inside,
                    "currentEvent": current,
                    "nextEvent": next,
                }),
            );
            data
        };

        // 进行中事件命中（即使还有下一场事件）。
        assert!(evaluate_condition(
            &condition,
            &payload(ongoing.clone(), true, next_later.clone()),
            now,
            false
        ));

        // 当前事件已结束（endAt <= now）不算进行中；在事件中时也不回退到下一场。
        let ended = json!({
            "kind": "event",
            "startAt": now - 60 * MINUTE_MS,
            "endAt": now,
        });
        assert!(!evaluate_condition(
            &condition,
            &payload(ended, true, next_soon.clone()),
            now,
            false
        ));

        // 不在事件中：下一场在提前量内命中。
        assert!(evaluate_condition(
            &condition,
            &payload(Value::Null, false, next_soon.clone()),
            now,
            false
        ));
        // 超出提前量 / 类型不符不命中。
        assert!(!evaluate_condition(
            &condition,
            &payload(Value::Null, false, next_later),
            now,
            false
        ));
        let todo = json!({ "kind": "todo", "startAt": now + 10 * MINUTE_MS });
        assert!(!evaluate_condition(
            &condition,
            &payload(Value::Null, false, todo),
            now,
            false
        ));
        // 当前事件类型不符时不算进行中；即使 next 合法，insideEvent=true 也不回退。
        let todo_now = json!({
            "kind": "todo",
            "startAt": now - 10 * MINUTE_MS,
            "endAt": now + 10 * MINUTE_MS,
        });
        assert!(!evaluate_condition(
            &condition,
            &payload(todo_now, true, next_soon),
            now,
            false
        ));
    }

    #[test]
    fn count_at_least_reads_root_or_nested_path_and_honors_window() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let mut data = HashMap::new();
        data.insert(
            "overdue".to_string(),
            json!({ "total": 2, "nested": { "count": 1 }, "zero": 0 }),
        );
        let condition = |path: Option<&str>, min: i64| ProactiveCondition::CountAtLeast {
            data_key: "overdue".into(),
            path: path.map(str::to_string),
            min,
            day_part: None,
            first_open_only: None,
        };
        assert!(evaluate_condition(&condition(Some("total"), 2), &data, now, false));
        assert!(!evaluate_condition(&condition(Some("total"), 3), &data, now, false));
        assert!(evaluate_condition(&condition(Some("nested.count"), 1), &data, now, false));
        assert!(!evaluate_condition(&condition(Some("zero"), 1), &data, now, false));
        assert!(!evaluate_condition(&condition(Some("missing"), 1), &data, now, false));
        // 负数下限可匹配 0；缺省 path 读取根对象本身不是数字 → false。
        assert!(evaluate_condition(&condition(Some("zero"), 0), &data, now, false));
        assert!(!evaluate_condition(&condition(None, 0), &data, now, false));

        // dayPart / firstOpenOnly 门控。
        let gated = ProactiveCondition::CountAtLeast {
            data_key: "overdue".into(),
            path: Some("total".into()),
            min: 1,
            day_part: Some(DayPart {
                from: "09:00".into(),
                to: "12:00".into(),
            }),
            first_open_only: Some(true),
        };
        assert!(evaluate_condition(&gated, &data, now, true));
        assert!(!evaluate_condition(&gated, &data, now, false));
        assert!(!evaluate_condition(
            &gated,
            &data,
            local_ms(2027, 1, 5, 12, 0, 0),
            true
        ));
    }

    #[test]
    fn item_within_window_checks_before_after_and_time_field() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let payload = |item: Value| {
            let mut data = HashMap::new();
            data.insert("next".to_string(), json!({ "focus": item, "now": now }));
            data
        };
        let condition = |field: &str, time_field: &str, before: u32, after: Option<u32>| {
            ProactiveCondition::ItemWithinWindow {
                data_key: "next".into(),
                item_field: field.into(),
                time_field: time_field.into(),
                before_minutes: before,
                after_minutes: after,
                day_part: None,
                first_open_only: None,
            }
        };

        // 未来 30 分钟整：before=30 命中；30 分 1 秒不命中；过去 15 分钟整（after=15）仍命中。
        let due = condition("focus", "endAt", 30, Some(0));
        assert!(evaluate_condition(
            &due,
            &payload(json!({ "startAt": now, "endAt": now + 30 * MINUTE_MS })),
            now,
            false
        ));
        assert!(!evaluate_condition(
            &due,
            &payload(json!({ "startAt": now, "endAt": now + 30 * MINUTE_MS + 1_000 })),
            now,
            false
        ));
        // after 缺省为 0：已过时间的 item 不命中。
        assert!(!evaluate_condition(
            &due,
            &payload(json!({ "endAt": now - 1 })),
            now,
            false
        ));

        let reminder = condition("focus", "startAt", 30, Some(15));
        assert!(evaluate_condition(
            &reminder,
            &payload(json!({ "startAt": now - 15 * MINUTE_MS })),
            now,
            false
        ));
        assert!(!evaluate_condition(
            &reminder,
            &payload(json!({ "startAt": now - 15 * MINUTE_MS - 1 })),
            now,
            false
        ));
        assert!(evaluate_condition(
            &reminder,
            &payload(json!({ "startAt": now + 30 * MINUTE_MS })),
            now,
            false
        ));
        assert!(!evaluate_condition(
            &reminder,
            &payload(json!({ "startAt": now + 30 * MINUTE_MS + 1 })),
            now,
            false
        ));

        // item 为 null / 缺失 / timeField 非 startAt|endAt / 时间非法 → 不命中。
        assert!(!evaluate_condition(&reminder, &payload(Value::Null), now, false));
        assert!(!evaluate_condition(
            &condition("missing", "startAt", 30, Some(15)),
            &payload(json!({ "startAt": now })),
            now,
            false
        ));
        assert!(!evaluate_condition(
            &condition("focus", "triggerAt", 30, Some(15)),
            &payload(json!({ "triggerAt": now })),
            now,
            false
        ));
        assert!(!evaluate_condition(
            &reminder,
            &payload(json!({ "startAt": "not-a-number" })),
            now,
            false
        ));
    }

    #[test]
    fn elapsed_between_uses_dot_path_and_bounds() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let mut data = HashMap::new();
        data.insert(
            "recent".to_string(),
            json!({ "conversation": { "lastMessageAt": now - 4 * 60 * MINUTE_MS } }),
        );
        let condition = |min: u32, max: Option<u32>| ProactiveCondition::ElapsedBetween {
            data_key: "recent".into(),
            field: "conversation.lastMessageAt".into(),
            min_minutes: min,
            max_minutes: max,
            day_part: None,
            first_open_only: None,
        };
        assert!(evaluate_condition(&condition(240, None), &data, now, false));
        assert!(!evaluate_condition(&condition(241, None), &data, now, false));
        assert!(evaluate_condition(&condition(0, Some(240)), &data, now, false));
        assert!(!evaluate_condition(&condition(0, Some(239)), &data, now, false));
        // 字段缺失 / 非数字 → false。
        assert!(!evaluate_condition(
            &ProactiveCondition::ElapsedBetween {
                data_key: "recent".into(),
                field: "conversation.missing".into(),
                min_minutes: 0,
                max_minutes: None,
                day_part: None,
                first_open_only: None,
            },
            &data,
            now,
            false
        ));
    }

    #[test]
    fn parse_hhmm_accepts_midnight_and_rejects_malformed() {
        assert_eq!(parse_hhmm_offset_ms("00:00"), Some(0));
        assert_eq!(parse_hhmm_offset_ms("18:00"), Some(18 * 3_600_000));
        assert_eq!(parse_hhmm_offset_ms("24:00"), Some(24 * 3_600_000));
        assert_eq!(parse_hhmm_offset_ms("24:01"), None);
        assert_eq!(parse_hhmm_offset_ms("18"), None);
        assert_eq!(parse_hhmm_offset_ms("18:00:00"), None);
        assert_eq!(parse_hhmm_offset_ms(""), None);
    }
}
