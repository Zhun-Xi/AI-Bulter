//! 重复规则展开引擎：库中只存一条规则，查询时在给定时间窗口内动态展开。
//!
//! 展开语义：
//! - 「上一次开始 + 每次重复间隔 = 下一次开始」，月度按日历加法（该月无此日则跳过该次）；
//! - 结束条件（次数 / 截止日 / 永不）从锚点起对**全部**展开次数计数，与查询窗口无关；
//! - 相对触发（每天 / 周几 / 几号 / 几月几号）的锚点为创建日期之后的首个匹配日；
//! - 附加提醒以父日程边界硬截止：待办取该次截止，事件取该次开始。

use chrono::{Datelike, Local, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Weekday};

use crate::schedule::{
    OccurrenceStatus, RepeatEnd, RepeatKind, RepeatRule, RepeatUnit, ScheduleKind,
    ScheduleOccurrence, ScheduleRecord, TriggerDateKind, TriggerSpec, DAY_MS,
};

/// 单条日程单次查询的最大展开步数，防超长锚点距离拖垮查询。
const MAX_EXPAND_STEPS: usize = 20_000;
/// 单条日程单次查询返回的 occurrence 输出上限（只截断展示，不影响计数语义）。
const MAX_OUTPUT_OCCURRENCES: usize = 5_000;
/// 附加提醒向前回看的上限：该范围内的触发都归属当前这次父日程。
const EXTRA_LOOKBACK_MS: i64 = 90 * DAY_MS;

/// 本地朴素时间 → 毫秒时间戳。夏令时空洞等罕见情况回退为 UTC 读数。
pub fn local_naive_to_millis(naive: NaiveDateTime) -> i64 {
    match Local.from_local_datetime(&naive) {
        chrono::LocalResult::Single(value) => value.timestamp_millis(),
        chrono::LocalResult::Ambiguous(value, _) => value.timestamp_millis(),
        chrono::LocalResult::None => Local.from_utc_datetime(&naive).timestamp_millis(),
    }
}

/// 毫秒时间戳 → 本地日期。
fn millis_to_local_date(millis: i64) -> NaiveDate {
    Local
        .timestamp_millis_opt(millis)
        .earliest()
        .map(|value| value.date_naive())
        .unwrap_or_else(|| {
            NaiveDate::from_ymd_opt(1970, 1, 1).expect("纪元日期必然存在")
        })
}

/// 'HH:MM:SS' → NaiveTime（兼容省略秒）。
fn parse_time(value: &str) -> Option<NaiveTime> {
    if let Ok(time) = NaiveTime::parse_from_str(value.trim(), "%H:%M:%S") {
        return Some(time);
    }
    NaiveTime::parse_from_str(value.trim(), "%H:%M").ok()
}

/// 周几数值（1=周一 … 7=周日）→ chrono Weekday。
fn weekday_from_number(value: u32) -> Option<Weekday> {
    match value {
        1 => Some(Weekday::Mon),
        2 => Some(Weekday::Tue),
        3 => Some(Weekday::Wed),
        4 => Some(Weekday::Thu),
        5 => Some(Weekday::Fri),
        6 => Some(Weekday::Sat),
        7 => Some(Weekday::Sun),
        _ => None,
    }
}

/// 日期 → 周几数值（1=周一 … 7=周日）。仅测试断言使用。
#[cfg(test)]
fn weekday_number(date: NaiveDate) -> u32 {
    date.weekday().number_from_monday()
}

/// 月份加法：保持日不变；目标月没有该日时返回 None（跳过该月）。
pub fn add_months(base: NaiveDate, months: i64) -> Option<NaiveDate> {
    let total = base.year() as i64 * 12 + (base.month0() as i64) + months;
    let year = total.div_euclid(12);
    let month0 = total.rem_euclid(12);
    let month_start = NaiveDate::from_ymd_opt(year as i32, month0 as u32 + 1, 1)?;
    if base.day() > u32::from(month_start.num_days_in_month()) {
        return None;
    }
    month_start.with_day(base.day())
}

/// 展开一条日程在窗口内的全部 occurrence，按开始时间升序。
pub fn expand_record(
    record: &ScheduleRecord,
    window_start: i64,
    window_end: i64,
    now: i64,
) -> Vec<ScheduleOccurrence> {
    occurrence_spans(record, window_start, window_end)
        .into_iter()
        .map(|(start_at, end_at)| {
            build_occurrence(record, start_at, end_at, window_start, window_end, now)
        })
        .collect()
}

/// 生成该日程与窗口相交的 (开始, 结束) 对；提醒的结束为 None。
fn occurrence_spans(
    record: &ScheduleRecord,
    window_start: i64,
    window_end: i64,
) -> Vec<(i64, Option<i64>)> {
    match record.kind {
        ScheduleKind::Reminder => reminder_spans(record, window_start, window_end),
        ScheduleKind::Todo | ScheduleKind::Event => windowed_spans(record, window_start, window_end),
    }
}

/// 待办/事件的窗口展开：单次直接判交叠；重复按规则逐步推进。
fn windowed_spans(
    record: &ScheduleRecord,
    window_start: i64,
    window_end: i64,
) -> Vec<(i64, Option<i64>)> {
    let base_start = record.start_at.unwrap_or(record.created_at);
    let duration = record.end_at.map(|end_at| end_at - base_start);

    let Some(rule) = &record.repeat_rule else {
        // 单次：直接判交叠（待办无截止时视为向未来开放）。
        let overlaps = base_start <= window_end
            && record.end_at.is_none_or(|end_at| end_at >= window_start);
        return if overlaps { vec![(base_start, record.end_at)] } else { Vec::new() };
    };

    let mut spans = Vec::new();
    let mut generated = 0usize;
    for k in 0..MAX_EXPAND_STEPS {
        let occ_start = match step_from_base(base_start, rule, k as i64) {
            Some(value) => value,
            // 月度跳过：该月没有基准日，不算一次，直接看下一次。
            None => continue,
        };
        if occ_start > window_end {
            break;
        }
        if is_count_reached(Some(rule), generated) {
            break;
        }
        if is_until_reached(rule, occ_start) {
            break;
        }
        generated += 1;

        let occ_end = duration.map(|value| occ_start + value);
        let overlaps =
            occ_start <= window_end && occ_end.is_none_or(|end_at| end_at >= window_start);
        if overlaps && spans.len() < MAX_OUTPUT_OCCURRENCES {
            spans.push((occ_start, occ_end));
        }
    }
    spans
}

/// 从基准时刻按规则推进第 k 次；月度按日历加法，无该日返回 None。
fn step_from_base(base_start: i64, rule: &RepeatRule, k: i64) -> Option<i64> {
    if k == 0 {
        return Some(base_start);
    }
    match rule.kind {
        RepeatKind::Daily => Some(base_start + k * DAY_MS),
        RepeatKind::Weekly => Some(base_start + k * 7 * DAY_MS),
        RepeatKind::Monthly => step_months(base_start, k),
        RepeatKind::Custom => {
            let interval = rule.interval.unwrap_or(1) as i64;
            match rule.unit {
                Some(RepeatUnit::Day) => Some(base_start + k * interval * DAY_MS),
                Some(RepeatUnit::Week) => Some(base_start + k * interval * 7 * DAY_MS),
                Some(RepeatUnit::Month) | None => step_months(base_start, k * interval),
            }
        }
    }
}

/// 保留时刻的月份加法。
fn step_months(base_start: i64, months: i64) -> Option<i64> {
    let date_time = Local
        .timestamp_millis_opt(base_start)
        .earliest()
        .map(|value| value.naive_local());
    let Some(date_time) = date_time else {
        return None;
    };
    let target = add_months(date_time.date(), months)?;
    Some(local_naive_to_millis(target.and_time(date_time.time())))
}

/// 提醒的窗口展开：绝对为单点；相对从锚点起按周期推进。
fn reminder_spans(
    record: &ScheduleRecord,
    window_start: i64,
    window_end: i64,
) -> Vec<(i64, Option<i64>)> {
    let Some(trigger) = &record.trigger else {
        return Vec::new();
    };
    if trigger.date_kind == TriggerDateKind::Absolute {
        return match absolute_instant(trigger) {
            Some(instant) if instant >= window_start && instant <= window_end => {
                vec![(instant, None)]
            }
            _ => Vec::new(),
        };
    }

    let Some(time) = parse_time(&trigger.time_of_day) else {
        return Vec::new();
    };

    // 多星期几（如「每周一三五」）按「一个周期内多个日期」展开：
    // 每周重复视为 1 周周期，自定义每 N 天/周按对应间隔。
    // 单值走原路径，行为完全不变。
    let weekdays = if trigger.date_kind == TriggerDateKind::Weekday {
        crate::schedule::parse_weekday_list(&trigger.date_value).unwrap_or_default()
    } else {
        Vec::new()
    };

    let mut spans = Vec::new();
    let created_date = millis_to_local_date(record.created_at);

    // 多值分支：逐周期生成，每个周期内生成所有匹配的周几。
    if weekdays.len() > 1 {
        let cycle_days: i64 = match &record.repeat_rule {
            None => 7,
            Some(rule) => match rule.kind {
                RepeatKind::Weekly => 7,
                RepeatKind::Daily => 1,
                RepeatKind::Custom => {
                    let interval = rule.interval.unwrap_or(1) as i64;
                    match rule.unit {
                        Some(RepeatUnit::Week) | None => interval * 7,
                        Some(RepeatUnit::Day) => interval,
                        // 多周几 + 按月没有语义，退化为每周。
                        Some(RepeatUnit::Month) => 7,
                    }
                }
                RepeatKind::Monthly => 7,
            },
        };

        let mut generated = 0usize;
        for cycle in 0..MAX_EXPAND_STEPS as i64 {
            let cycle_start = created_date + chrono::Duration::days(cycle * cycle_days);
            let mut any_in_window = false;
            for weekday in &weekdays {
                let Some(target) = weekday_from_number(*weekday) else {
                    continue;
                };
                let delta = (target.num_days_from_monday()
                    - cycle_start.weekday().num_days_from_monday())
                .rem_euclid(7);
                let occ_date = cycle_start + chrono::Duration::days(delta as i64);
                let instant = local_naive_to_millis(occ_date.and_time(time));
                // 早于创建时刻的那次已经过去，不应作为未来的提醒展开。
                if instant < record.created_at {
                    continue;
                }
                if instant > window_end {
                    continue;
                }
                any_in_window = true;
                if is_count_reached(record.repeat_rule.as_ref(), generated) {
                    break;
                }
                generated += 1;
                if instant >= window_start && spans.len() < MAX_OUTPUT_OCCURRENCES {
                    spans.push((instant, None));
                }
            }
            if !any_in_window && cycle > 0 {
                break;
            }
        }
        spans.sort_unstable_by_key(|span| span.0);
        return spans;
    }

    let Some(anchor_date) = reminder_anchor_date(trigger, created_date) else {
        return Vec::new();
    };

    let mut spans = Vec::new();
    let mut generated = 0usize;
    for k in 0..MAX_EXPAND_STEPS {
        let occ_date = match &record.repeat_rule {
            None => {
                if k > 0 {
                    break;
                }
                Some(anchor_date)
            }
            Some(rule) => step_reminder_date(anchor_date, rule, k as i64),
        };
        let Some(occ_date) = occ_date else {
            // 月度跳过该月：不算一次。
            continue;
        };
        let instant = local_naive_to_millis(occ_date.and_time(time));
        if instant > window_end {
            break;
        }
        if is_count_reached(record.repeat_rule.as_ref(), generated) {
            break;
        }
        generated += 1;

        if instant >= window_start && spans.len() < MAX_OUTPUT_OCCURRENCES {
            spans.push((instant, None));
        }
    }
    spans
}

/// 相对触发的第 k 次日期；月度无该日返回 None。
fn step_reminder_date(anchor: NaiveDate, rule: &RepeatRule, k: i64) -> Option<NaiveDate> {
    if k == 0 {
        return Some(anchor);
    }
    match rule.kind {
        RepeatKind::Daily => Some(anchor + chrono::Duration::days(k)),
        RepeatKind::Weekly => Some(anchor + chrono::Duration::days(k * 7)),
        RepeatKind::Monthly => add_months(anchor, k),
        RepeatKind::Custom => {
            let interval = rule.interval.unwrap_or(1) as i64;
            match rule.unit {
                Some(RepeatUnit::Day) => Some(anchor + chrono::Duration::days(k * interval)),
                Some(RepeatUnit::Week) => Some(anchor + chrono::Duration::days(k * interval * 7)),
                Some(RepeatUnit::Month) | None => add_months(anchor, k * interval),
            }
        }
    }
}

/// 绝对触发时间换算成毫秒时刻。
fn absolute_instant(trigger: &TriggerSpec) -> Option<i64> {
    let date = crate::schedule::parse_date(&trigger.date_value).ok()?;
    let time = parse_time(&trigger.time_of_day)?;
    Some(local_naive_to_millis(date.and_time(time)))
}

/// 相对触发的锚点：创建日期之后的首个匹配日。
fn reminder_anchor_date(trigger: &TriggerSpec, created: NaiveDate) -> Option<NaiveDate> {
    match trigger.date_kind {
        TriggerDateKind::Absolute => None,
        TriggerDateKind::EveryDay => Some(created),
        TriggerDateKind::Weekday => {
            let target = weekday_from_number(trigger.date_value.trim().parse().ok()?)?;
            let delta = (target.num_days_from_monday()
                - created.weekday().num_days_from_monday())
            .rem_euclid(7);
            Some(created + chrono::Duration::days(delta as i64))
        }
        TriggerDateKind::DayOfMonth => {
            let day = trigger.date_value.trim().parse::<u32>().ok()?;
            // 从创建当月起找第一个「该日存在且不早于创建日」的月份。
            let month_floor = NaiveDate::from_ymd_opt(created.year(), created.month(), 1)?;
            for months_ahead in 0..1200i64 {
                let month_start = add_months(month_floor, months_ahead)?;
                if let Some(date) = month_start
                    .with_day(day)
                    .filter(|date| *date >= created)
                {
                    return Some(date);
                }
            }
            None
        }
        TriggerDateKind::MonthDay => {
            let parts: Vec<&str> = trigger.date_value.trim().split('-').collect();
            if parts.len() != 2 {
                return None;
            }
            let month = parts[0].parse::<u32>().ok()?;
            let day = parts[1].parse::<u32>().ok()?;
            // 从创建当年起找第一个不早于创建日的匹配日期。
            for years_ahead in 0..200i64 {
                let candidate =
                    NaiveDate::from_ymd_opt(created.year() + years_ahead as i32, month, day);
                if let Some(date) = candidate.filter(|date| *date >= created) {
                    return Some(date);
                }
            }
            None
        }
    }
}

/// 次数结束条件是否已达成（从锚点对全部展开次数计数）。
fn is_count_reached(rule: Option<&RepeatRule>, generated: usize) -> bool {
    matches!(
        rule,
        Some(rule) if matches!(rule.end, RepeatEnd::Count { count } if generated >= count as usize)
    )
}

/// 截止日结束条件是否已达成：该次开始已越过截止日当天末尾。
fn is_until_reached(rule: &RepeatRule, occ_start: i64) -> bool {
    let RepeatEnd::Until { date } = &rule.end else {
        return false;
    };
    let Ok(until_date) = crate::schedule::parse_date(date) else {
        return false;
    };
    let until_end = NaiveTime::from_hms_opt(23, 59, 59)
        .map(|time| local_naive_to_millis(until_date.and_time(time)))
        .unwrap_or(i64::MAX);
    occ_start > until_end
}

/// 组装单个 occurrence：状态派生 + 附加提醒时刻。
fn build_occurrence(
    record: &ScheduleRecord,
    start_at: i64,
    end_at: Option<i64>,
    window_start: i64,
    window_end: i64,
    now: i64,
) -> ScheduleOccurrence {
    let is_recurring = record.repeat_rule.is_some();
    let override_key = start_at.to_string();
    let done = match record.kind {
        ScheduleKind::Todo => {
            if is_recurring {
                record
                    .occurrence_overrides
                    .get(&override_key)
                    .copied()
                    .unwrap_or(false)
            } else {
                record.status == crate::schedule::TodoStatus::Done
            }
        }
        _ => false,
    };
    let overdue =
        record.kind == ScheduleKind::Todo && !done && end_at.is_some_and(|end| end < now);
    let status = if done {
        OccurrenceStatus::Done
    } else if overdue {
        OccurrenceStatus::Overdue
    } else {
        OccurrenceStatus::Open
    };

    let extra_reminder_times = record
        .extra_reminder
        .as_ref()
        .map(|extra| {
            let boundary = match record.kind {
                ScheduleKind::Todo => end_at,
                ScheduleKind::Event => Some(start_at),
                ScheduleKind::Reminder => None,
            };
            let Some(boundary) = boundary else {
                return Vec::new();
            };
            let lower = window_start.saturating_sub(EXTRA_LOOKBACK_MS);
            extra_instants_between(extra, record.created_at, lower, boundary, window_end)
        })
        .unwrap_or_default();

    ScheduleOccurrence {
        occurrence_id: format!("{}:{}", record.id, start_at),
        schedule_id: record.id.clone(),
        kind: record.kind,
        title: record.title.clone(),
        start_at,
        end_at,
        status,
        subtasks_total: record.subtasks.len(),
        subtasks_done: record.subtasks.iter().filter(|subtask| subtask.done).count(),
        reminder_methods: match record.kind {
            ScheduleKind::Reminder => record.reminder_methods.clone(),
            _ => Vec::new(),
        },
        extra_reminder_times,
        is_recurring,
    }
}

/// 附加提醒在 `[lower, boundary)` 内的触发时刻；相对触发同时受回看上限约束。
fn extra_instants_between(
    extra: &crate::schedule::ExtraReminder,
    created_at: i64,
    lower: i64,
    boundary: i64,
    window_end: i64,
) -> Vec<i64> {
    let mut instants = Vec::new();
    if extra.trigger.date_kind == TriggerDateKind::Absolute {
        if let Some(instant) = absolute_instant(&extra.trigger) {
            if instant >= lower && instant < boundary {
                instants.push(instant);
            }
        }
        return instants;
    }

    let Some(time) = parse_time(&extra.trigger.time_of_day) else {
        return instants;
    };
    let Some(anchor_date) =
        reminder_anchor_date(&extra.trigger, millis_to_local_date(created_at))
    else {
        return instants;
    };
    // 上限取父边界与「窗口结束 + 回看」的较小者，避免拖出窗口太远。
    let upper = boundary.min(window_end + EXTRA_LOOKBACK_MS);
    let mut generated = 0usize;
    for k in 0..MAX_EXPAND_STEPS {
        let date = match &extra.repeat_rule {
            None => {
                if k > 0 {
                    break;
                }
                Some(anchor_date)
            }
            Some(rule) => step_reminder_date(anchor_date, rule, k as i64),
        };
        let Some(date) = date else { continue };
        let instant = local_naive_to_millis(date.and_time(time));
        if instant > upper {
            break;
        }
        if is_count_reached(extra.repeat_rule.as_ref(), generated) {
            break;
        }
        generated += 1;

        if instant >= lower && instant < boundary && instants.len() < MAX_OUTPUT_OCCURRENCES {
            instants.push(instant);
        }
    }
    instants.sort_unstable();
    instants
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule::{
        ExtraReminder, RepeatEnd, RepeatKind, RepeatRule, RepeatUnit, ScheduleKind, TodoStatus,
        TriggerDateKind, TriggerSpec,
    };
    use std::collections::HashMap;

    /// 用本地时间构造毫秒时间戳，测试与运行时区解耦。
    fn local_ms(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
        let date = NaiveDate::from_ymd_opt(year, month, day).expect("测试日期必然合法");
        let time = NaiveTime::from_hms_opt(hour, minute, 0).expect("测试时刻必然合法");
        local_naive_to_millis(date.and_time(time))
    }

    fn rule(kind: RepeatKind, end: RepeatEnd) -> RepeatRule {
        RepeatRule {
            kind,
            unit: None,
            interval: None,
            end,
        }
    }

    fn custom_rule(unit: RepeatUnit, interval: u32, end: RepeatEnd) -> RepeatRule {
        RepeatRule {
            kind: RepeatKind::Custom,
            unit: Some(unit),
            interval: Some(interval),
            end,
        }
    }

    fn trigger(date_kind: TriggerDateKind, date_value: &str, time_of_day: &str) -> TriggerSpec {
        TriggerSpec {
            date_kind,
            date_value: date_value.to_string(),
            time_of_day: time_of_day.to_string(),
        }
    }

    /// 2026-01-05 是周一，作为重复测试的基准周。
    fn event_record(start: i64, end: i64, rule: Option<RepeatRule>) -> ScheduleRecord {
        ScheduleRecord {
            id: "evt-1".to_string(),
            kind: ScheduleKind::Event,
            title: "事件".to_string(),
            detail: String::new(),
            start_at: Some(start),
            end_at: Some(end),
            trigger: None,
            repeat_rule: rule,
            reminder_methods: Vec::new(),
            status: TodoStatus::Open,
            subtasks: Vec::new(),
            occurrence_overrides: HashMap::new(),
            extra_reminder: None,
            attachments: Vec::new(),
            created_at: start,
            updated_at: start,
        }
    }

    fn reminder_record(
        created: i64,
        spec: TriggerSpec,
        rule: Option<RepeatRule>,
    ) -> ScheduleRecord {
        ScheduleRecord {
            id: "rem-1".to_string(),
            kind: ScheduleKind::Reminder,
            title: "提醒".to_string(),
            detail: String::new(),
            start_at: None,
            end_at: None,
            trigger: Some(spec),
            repeat_rule: rule,
            reminder_methods: Vec::new(),
            status: TodoStatus::Open,
            subtasks: Vec::new(),
            occurrence_overrides: HashMap::new(),
            extra_reminder: None,
            attachments: Vec::new(),
            created_at: created,
            updated_at: created,
        }
    }

    fn todo_record(
        start: i64,
        end: Option<i64>,
        rule: Option<RepeatRule>,
        overrides: HashMap<String, bool>,
    ) -> ScheduleRecord {
        ScheduleRecord {
            id: "todo-1".to_string(),
            kind: ScheduleKind::Todo,
            title: "待办".to_string(),
            detail: String::new(),
            start_at: Some(start),
            end_at: end,
            trigger: None,
            repeat_rule: rule,
            reminder_methods: Vec::new(),
            status: TodoStatus::Open,
            subtasks: Vec::new(),
            occurrence_overrides: overrides,
            extra_reminder: None,
            attachments: Vec::new(),
            created_at: start,
            updated_at: start,
        }
    }

    #[test]
    fn single_event_overlaps_window_only_when_in_range() {
        let start = local_ms(2026, 1, 5, 9, 0);
        let end = start + 3_600_000;
        let record = event_record(start, end, None);

        let in_window = expand_record(&record, start - 1, end + 1, start);
        assert_eq!(in_window.len(), 1);
        assert_eq!(in_window[0].start_at, start);
        assert!(!in_window[0].is_recurring);

        let out_window = expand_record(&record, end + 1, end + 10 * DAY_MS, start);
        assert!(out_window.is_empty());
    }

    #[test]
    fn daily_event_with_count_expands_exactly_count_times() {
        let start = local_ms(2026, 1, 5, 9, 0);
        let end = start + 3 * 3_600_000;
        let record = event_record(
            start,
            end,
            Some(rule(RepeatKind::Daily, RepeatEnd::Count { count: 5 })),
        );

        // 30 天窗口内应展开 5 次（次数结束条件）。
        let spans = expand_record(&record, start, start + 30 * DAY_MS, start);
        assert_eq!(spans.len(), 5);
        assert!(spans.windows(2).all(|pair| pair[0].start_at < pair[1].start_at));
        // 相邻两次间隔一天。
        assert_eq!(spans[1].start_at - spans[0].start_at, DAY_MS);
        assert!(spans.iter().all(|item| item.is_recurring));
    }

    #[test]
    fn weekly_event_spanning_four_days_is_allowed_and_expands() {
        // 上周六开始到这周二（4 天时长）→ 每周重复合法。
        let start = local_ms(2026, 1, 3, 9, 0); // 周六
        let end = local_ms(2026, 1, 6, 11, 0); // 周二
        let record = event_record(
            start,
            end,
            Some(rule(RepeatKind::Weekly, RepeatEnd::Count { count: 3 })),
        );

        let spans = expand_record(&record, start, start + 30 * DAY_MS, start);
        assert_eq!(spans.len(), 3);
        // 相邻两次间隔 7 天。
        assert_eq!(spans[1].start_at - spans[0].start_at, 7 * DAY_MS);
    }

    #[test]
    fn never_ending_daily_expands_only_inside_window() {
        let start = local_ms(2026, 1, 5, 8, 0);
        let record = event_record(
            start,
            start + 3_600_000,
            Some(rule(RepeatKind::Daily, RepeatEnd::Never)),
        );

        // 窗口只覆盖 3 天（不含第 4 天 08:00）→ 只展开 3 次，不无限展开。
        let spans = expand_record(&record, start, start + 3 * DAY_MS - 1, start);
        assert_eq!(spans.len(), 3);
    }

    #[test]
    fn monthly_todo_on_day_31_skips_short_months() {
        // 1 月 31 日开始的每月事件：2 月没有 31 日 → 跳过，3 月继续。
        let start = local_ms(2026, 1, 31, 10, 0);
        let record = event_record(
            start,
            start + 3_600_000,
            Some(rule(RepeatKind::Monthly, RepeatEnd::Count { count: 2 })),
        );

        let spans = expand_record(&record, start, start + 90 * DAY_MS, start);
        assert_eq!(spans.len(), 2);
        let second_date = millis_to_local_date(spans[1].start_at);
        assert_eq!((second_date.year(), second_date.month()), (2026, 3));
    }

    #[test]
    fn until_end_condition_stops_after_date() {
        let start = local_ms(2026, 1, 5, 9, 0);
        let record = event_record(
            start,
            start + 3_600_000,
            Some(rule(
                RepeatKind::Daily,
                RepeatEnd::Until {
                    date: "2026-01-07".to_string(),
                },
            )),
        );

        let spans = expand_record(&record, start, start + 30 * DAY_MS, start);
        // 1/5、1/6、1/7 三次，1/8 起越过截止日。
        assert_eq!(spans.len(), 3);
    }

    #[test]
    fn weekday_reminder_expands_on_matching_weekdays() {
        // 创建于 2026-01-05（周一），触发「每周三 18:00」→ 锚点是 1/7。
        let created = local_ms(2026, 1, 5, 12, 0);
        let record = reminder_record(
            created,
            trigger(TriggerDateKind::Weekday, "3", "18:00:00"),
            Some(rule(RepeatKind::Weekly, RepeatEnd::Count { count: 3 })),
        );

        let spans = expand_record(&record, created, created + 30 * DAY_MS, created);
        assert_eq!(spans.len(), 3);
        for span in &spans {
            let date = millis_to_local_date(span.start_at);
            assert_eq!(weekday_number(date), 3, "每次都应是周三");
        }
        assert_eq!(spans[1].start_at - spans[0].start_at, 7 * DAY_MS);
    }

    #[test]
    fn day_of_month_reminder_skips_missing_days() {
        // 1 月 31 日的提醒按月重复：2 月跳过。
        let created = local_ms(2026, 1, 20, 9, 0);
        let record = reminder_record(
            created,
            trigger(TriggerDateKind::DayOfMonth, "31", "09:00:00"),
            Some(rule(RepeatKind::Monthly, RepeatEnd::Count { count: 2 })),
        );

        let spans = expand_record(&record, created, created + 90 * DAY_MS, created);
        assert_eq!(spans.len(), 2);
        let first = millis_to_local_date(spans[0].start_at);
        let second = millis_to_local_date(spans[1].start_at);
        assert_eq!((first.year(), first.month(), first.day()), (2026, 1, 31));
        assert_eq!((second.year(), second.month(), second.day()), (2026, 3, 31));
    }

    #[test]
    fn month_day_reminder_repeats_yearly() {
        // 3 月 5 日的提醒按年重复（custom month 12）。
        let created = local_ms(2026, 1, 20, 9, 0);
        let record = reminder_record(
            created,
            trigger(TriggerDateKind::MonthDay, "03-05", "08:30:00"),
            Some(custom_rule(
                RepeatUnit::Month,
                12,
                RepeatEnd::Count { count: 3 },
            )),
        );

        let spans = expand_record(&record, created, created + 800 * DAY_MS, created);
        assert_eq!(spans.len(), 3);
        let years: Vec<i32> = spans
            .iter()
            .map(|span| millis_to_local_date(span.start_at).year())
            .collect();
        assert_eq!(years, vec![2026, 2027, 2028]);
    }

    #[test]
    fn multi_weekday_reminder_expands_last_five_once_each() {
        // C-3：一条规则支持多个星期几（每周一三五）。
        let created = local_ms(2026, 1, 5, 12, 0); // 周一
        let record = reminder_record(
            created,
            trigger(TriggerDateKind::Weekday, "1,3,5", "08:00:00"),
            Some(rule(RepeatKind::Weekly, RepeatEnd::Never)),
        );

        // 创建于周一 12:00，当天 08:00 已过去 → 从周三开始。
        // 14 天窗口末端正好落在再下周一 12:00，覆盖周三/五 + 下周一/三/五 +
        // 再下周一 08:00（在窗口内）= 6 次。
        let spans = expand_record(&record, created, created + 14 * DAY_MS, created);
        assert_eq!(spans.len(), 6, "窗口内应展开 6 次：{:?}", spans.len());

        let weekdays: Vec<u32> = spans
            .iter()
            .map(|span| weekday_number(millis_to_local_date(span.start_at)))
            .collect();
        assert_eq!(weekdays, vec![3, 5, 1, 3, 5, 1]);
        // 时间升序。
        assert!(spans.windows(2).all(|pair| pair[0].start_at < pair[1].start_at));
    }

    #[test]
    fn multi_weekday_with_count_counts_each_occurrence() {
        let created = local_ms(2026, 1, 5, 12, 0);
        let record = reminder_record(
            created,
            trigger(TriggerDateKind::Weekday, "1,3", "09:00:00"),
            Some(rule(RepeatKind::Weekly, RepeatEnd::Count { count: 5 })),
        );

        let spans = expand_record(&record, created, created + 60 * DAY_MS, created);
        assert_eq!(spans.len(), 5, "次数应覆盖每一次展开");
        let weekdays: Vec<u32> = spans
            .iter()
            .map(|span| weekday_number(millis_to_local_date(span.start_at)))
            .collect();
        assert_eq!(weekdays, vec![3, 1, 3, 1, 3]);
    }

    #[test]
    fn every_day_reminder_repeats_daily() {
        let created = local_ms(2026, 1, 5, 9, 0);
        let record = reminder_record(
            created,
            trigger(TriggerDateKind::EveryDay, "", "07:30:00"),
            Some(rule(RepeatKind::Daily, RepeatEnd::Count { count: 4 })),
        );

        // 次数条件从锚点（1/5 07:30）起算 4 次：1/5~1/8；
        // 窗口从 1/6 00:00 起 → 命中 1/6、1/7、1/8 三次。
        let spans = expand_record(
            &record,
            local_ms(2026, 1, 6, 0, 0),
            local_ms(2026, 1, 16, 0, 0),
            created,
        );
        assert_eq!(spans.len(), 3);
        assert_eq!(spans[1].start_at - spans[0].start_at, DAY_MS);
    }

    #[test]
    fn todo_occurrence_status_derives_done_and_overdue() {
        let start = local_ms(2026, 1, 5, 9, 0);
        // 当前时间取第 4 次开始后 1 小时：前三次已结束，后两次未到。
        let now = start + 3 * DAY_MS + 3_600_000;
        let mut overrides = HashMap::new();
        overrides.insert(start.to_string(), true);
        let record = todo_record(
            start,
            Some(start + 2 * 3_600_000),
            Some(rule(RepeatKind::Daily, RepeatEnd::Count { count: 5 })),
            overrides,
        );

        let spans = expand_record(&record, start, start + 30 * DAY_MS, now);
        assert_eq!(spans.len(), 5);
        assert_eq!(
            spans[0].status,
            OccurrenceStatus::Done,
            "覆盖标记的那次应已完成"
        );
        // 第二、三次已结束但未完成 → 已逾期；后两次未到 → 未完成。
        assert_eq!(spans[1].status, OccurrenceStatus::Overdue);
        assert_eq!(spans[2].status, OccurrenceStatus::Overdue);
        assert_eq!(spans[3].status, OccurrenceStatus::Open);
        assert_eq!(spans[4].status, OccurrenceStatus::Open);
    }

    #[test]
    fn open_ended_todo_never_overdue_and_has_no_end() {
        let start = local_ms(2026, 1, 5, 9, 0);
        let now = start + 100 * DAY_MS;
        let record = todo_record(start, None, None, HashMap::new());

        let spans = expand_record(&record, start - DAY_MS, start + DAY_MS, now);
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].end_at, None);
        assert_eq!(spans[0].status, OccurrenceStatus::Open);
    }

    #[test]
    fn extra_reminder_times_are_bounded_by_parent_boundary() {
        // 事件 1/5 09:00-11:00，附加提醒「每天 10:00」→ 晚于事件开始，应被边界过滤。
        let start = local_ms(2026, 1, 5, 9, 0);
        let mut record = event_record(start, start + 2 * 3_600_000, None);
        record.extra_reminder = Some(ExtraReminder {
            trigger: trigger(TriggerDateKind::EveryDay, "", "10:00:00"),
            methods: Vec::new(),
            repeat_rule: Some(rule(RepeatKind::Daily, RepeatEnd::Never)),
        });

        let spans = expand_record(&record, start - DAY_MS, start + DAY_MS, start);
        assert_eq!(spans.len(), 1);
        assert!(
            spans[0].extra_reminder_times.is_empty(),
            "晚于事件开始的附加提醒触发应被边界过滤"
        );

        // 改为每天 08:00 → 早于事件开始，应命中一次。
        record.extra_reminder = Some(ExtraReminder {
            trigger: trigger(TriggerDateKind::EveryDay, "", "08:00:00"),
            methods: Vec::new(),
            repeat_rule: Some(rule(RepeatKind::Daily, RepeatEnd::Never)),
        });
        let spans = expand_record(&record, start - DAY_MS, start + DAY_MS, start);
        assert_eq!(spans[0].extra_reminder_times.len(), 1);
        let trigger_ms = spans[0].extra_reminder_times[0];
        assert_eq!(
            millis_to_local_date(trigger_ms),
            millis_to_local_date(start)
        );
    }

    #[test]
    fn weekday_number_maps_monday_to_one() {
        let monday = NaiveDate::from_ymd_opt(2026, 1, 5).expect("日期必然合法");
        assert_eq!(weekday_number(monday), 1);
        let sunday = NaiveDate::from_ymd_opt(2026, 1, 11).expect("日期必然合法");
        assert_eq!(weekday_number(sunday), 7);
    }

    #[test]
    fn add_months_clamps_or_skips_short_months() {
        let jan31 = NaiveDate::from_ymd_opt(2026, 1, 31).expect("日期必然合法");
        assert_eq!(add_months(jan31, 1), None, "2 月没有 31 日");
        let mar = add_months(jan31, 2).expect("3 月有 31 日");
        assert_eq!((mar.year(), mar.month(), mar.day()), (2026, 3, 31));
    }
}
