//! 主动服务匹配器：数据需求解析（缓存/失败隔离）、规则求值、props `$ref` 解析、
//! 聚合去重排序、三态判定与 `nextEvaluationAt` 计算。
//!
//! 生产入口 `evaluate_home_at` 接收可注入的 `now_ms`（命令层传当前时刻），
//! 所有边界测试都通过固定 `now_ms` 驱动，不依赖真实当前时间。

use std::collections::{HashMap, HashSet};

use futures_util::future::BoxFuture;
use serde_json::{Map, Value};

use crate::error::AppResult;
use crate::plugin::contract::{
    ProactiveCondition, ProactiveServiceRegistration, WidgetActivation,
};
use crate::proactive::contract::{
    MatchedWidget, ProactiveHomeState, ProactiveServiceView, ProactiveTrigger, WelcomeReason,
};
use crate::proactive::evaluator::{
    evaluate_condition, parse_hhmm_offset_ms, resolve_field_path,
};
use crate::proactive::state::{
    local_date_offset_millis, local_date_of_millis, local_day_start_millis, next_local_date,
};

const MINUTE_MS: i64 = 60_000;
const FALLBACK_INTERVAL_MS: i64 = 60_000;

/// 数据提供者解析抽象：生产走 `PluginHost::resolve_provider_at`，测试注入固定响应。
pub trait DataResolver: Send + Sync {
    fn resolve<'a>(
        &'a self,
        provider: &'a str,
        params: &'a Value,
    ) -> BoxFuture<'a, AppResult<Value>>;
}

struct HostDataResolver<'a> {
    state: &'a crate::AppState,
    host: &'a crate::plugin::PluginHost,
    now_ms: i64,
}

impl DataResolver for HostDataResolver<'_> {
    fn resolve<'a>(
        &'a self,
        provider: &'a str,
        params: &'a Value,
    ) -> BoxFuture<'a, AppResult<Value>> {
        Box::pin(async move {
            self.host
                .resolve_provider_at(self.state, provider, params, self.now_ms)
                .await
        })
    }
}

/// 同一次求值内按 `(provider, params)` 去重的缓存键。
fn data_request_key(provider: &str, params: &Value) -> String {
    let params_text = serde_json::to_string(params).unwrap_or_else(|_| params.to_string());
    format!("{provider}\u{1f}{params_text}")
}

fn condition_data_key(condition: &ProactiveCondition) -> &str {
    match condition {
        ProactiveCondition::AppOpenDayHasItems { data_key, .. } => data_key,
        ProactiveCondition::GapBeforeNext { data_key, .. } => data_key,
        ProactiveCondition::OngoingOrUpcomingEvent { data_key, .. } => data_key,
        ProactiveCondition::CountAtLeast { data_key, .. } => data_key,
        ProactiveCondition::ItemWithinWindow { data_key, .. } => data_key,
        ProactiveCondition::ElapsedBetween { data_key, .. } => data_key,
    }
}

// ---------------------------------------------------------------------------
// props `$ref` 递归解析
// ---------------------------------------------------------------------------

/// 解析 `dataKey[.path...]`：第一段是服务内数据引用名，后续段支持对象键与数组下标。
fn resolve_ref(reference: &str, data: &HashMap<String, Value>) -> Result<Value, String> {
    let mut segments = reference.split('.');
    let Some(data_key) = segments.next().filter(|key| !key.is_empty()) else {
        return Err(format!("数据引用 {reference} 格式非法"));
    };
    let Some(mut current) = data.get(data_key) else {
        return Err(format!("数据引用 {reference} 的数据键 {data_key} 不存在"));
    };
    for segment in segments {
        if segment.is_empty() {
            return Err(format!("数据引用 {reference} 包含空路径段"));
        }
        match current {
            Value::Object(map) => {
                let Some(next) = map.get(segment) else {
                    return Err(format!("数据引用 {reference} 缺少路径 {segment}"));
                };
                current = next;
            }
            Value::Array(items) => {
                let Ok(index) = segment.parse::<usize>() else {
                    return Err(format!("数据引用 {reference} 的数组下标非法: {segment}"));
                };
                let Some(next) = items.get(index) else {
                    return Err(format!("数据引用 {reference} 的数组下标越界: {segment}"));
                };
                current = next;
            }
            _ => {
                return Err(format!("数据引用 {reference} 在路径 {segment} 处不可继续遍历"));
            }
        }
    }
    Ok(current.clone())
}

/// 递归解析 props：任何值为 `{ "$ref": "..." }` 的对象整体替换为引用值；
/// 普通对象/数组逐项递归。缺失路径返回 Err（调用方跳过该 widget 并记诊断）。
pub fn resolve_props(
    value: &Value,
    data: &HashMap<String, Value>,
) -> Result<Value, String> {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(reference)) = map.get("$ref") {
                return resolve_ref(reference, data);
            }
            let mut resolved = Map::new();
            for (key, item) in map {
                resolved.insert(key.clone(), resolve_props(item, data)?);
            }
            Ok(Value::Object(resolved))
        }
        Value::Array(items) => {
            let mut resolved = Vec::with_capacity(items.len());
            for item in items {
                resolved.push(resolve_props(item, data)?);
            }
            Ok(Value::Array(resolved))
        }
        other => Ok(other.clone()),
    }
}

// ---------------------------------------------------------------------------
// 求值、聚合与 nextEvaluationAt
// ---------------------------------------------------------------------------

struct Candidate {
    widget: MatchedWidget,
    service_index: usize,
    rule_index: usize,
    widget_index: usize,
}

fn next_evaluation_at(
    now_ms: i64,
    services: &[ProactiveServiceRegistration],
    data_by_service: &[HashMap<String, Value>],
) -> i64 {
    let today = local_date_of_millis(now_ms);
    let tomorrow = next_local_date(today);
    let mut candidates = Vec::new();
    // 下一个本地日界（首开标记跨日恢复 / 日期数据切换）。
    candidates.push(local_day_start_millis(tomorrow));
    // 规则中的本地时间窗边界（今天/明天各一次），例如明日规则 18:00。
    for service in services {
        for rule in &service.rules {
            let day_part = match &rule.when {
                ProactiveCondition::AppOpenDayHasItems { day_part, .. } => day_part.as_ref(),
                ProactiveCondition::CountAtLeast { day_part, .. } => day_part.as_ref(),
                ProactiveCondition::ItemWithinWindow { day_part, .. } => day_part.as_ref(),
                ProactiveCondition::ElapsedBetween { day_part, .. } => day_part.as_ref(),
                ProactiveCondition::GapBeforeNext { .. }
                | ProactiveCondition::OngoingOrUpcomingEvent { .. } => None,
            };
            let Some(day_part) = day_part else {
                continue;
            };
            if let Some(from) = parse_hhmm_offset_ms(&day_part.from) {
                if let Some(ms) = local_date_offset_millis(today, from) {
                    candidates.push(ms);
                }
                if let Some(ms) = local_date_offset_millis(tomorrow, from) {
                    candidates.push(ms);
                }
            }
            if let Some(to) = parse_hhmm_offset_ms(&day_part.to) {
                if let Some(ms) = local_date_offset_millis(today, to) {
                    candidates.push(ms);
                }
                if let Some(ms) = local_date_offset_millis(tomorrow, to) {
                    candidates.push(ms);
                }
            }
        }
    }
    for (service, data) in services.iter().zip(data_by_service.iter()) {
        for rule in &service.rules {
            match &rule.when {
                ProactiveCondition::AppOpenDayHasItems { .. }
                | ProactiveCondition::CountAtLeast { .. } => {}
                ProactiveCondition::GapBeforeNext {
                    data_key,
                    max_lead_minutes,
                    ..
                } => {
                    let Some(next) = data
                        .get(data_key)
                        .and_then(|value| value.get("nextEvent"))
                        .filter(|value| !value.is_null())
                    else {
                        continue;
                    };
                    let lead_ms =
                        i64::from(*max_lead_minutes).saturating_mul(MINUTE_MS);
                    if let Some(start_at) = next.get("startAt").and_then(Value::as_i64) {
                        let lead_at = start_at.saturating_sub(lead_ms);
                        if lead_at > now_ms {
                            candidates.push(lead_at);
                        }
                        if start_at > now_ms {
                            candidates.push(start_at);
                        }
                    }
                    if let Some(end_at) = next.get("endAt").and_then(Value::as_i64)
                        && end_at > now_ms
                    {
                        candidates.push(end_at);
                    }
                }
                ProactiveCondition::OngoingOrUpcomingEvent {
                    data_key,
                    max_lead_minutes,
                    ..
                } => {
                    let Some(focus) = data
                        .get(data_key)
                        .and_then(|value| value.get("focusEvent"))
                        .filter(|value| !value.is_null())
                    else {
                        continue;
                    };
                    let lead_ms =
                        i64::from(*max_lead_minutes).saturating_mul(MINUTE_MS);
                    if let Some(start_at) = focus.get("startAt").and_then(Value::as_i64) {
                        let lead_at = start_at.saturating_sub(lead_ms);
                        if lead_at > now_ms {
                            candidates.push(lead_at);
                        }
                        if start_at > now_ms {
                            candidates.push(start_at);
                        }
                    }
                    if let Some(end_at) = focus.get("endAt").and_then(Value::as_i64)
                        && end_at > now_ms
                    {
                        candidates.push(end_at);
                    }
                }
                ProactiveCondition::ItemWithinWindow {
                    data_key,
                    item_field,
                    time_field,
                    before_minutes,
                    after_minutes,
                    ..
                } => {
                    let Some(at) = data
                        .get(data_key)
                        .and_then(|value| value.get(item_field))
                        .filter(|value| !value.is_null())
                        .and_then(|item| item.get(time_field))
                        .and_then(Value::as_i64)
                    else {
                        continue;
                    };
                    let before_ms =
                        i64::from(*before_minutes).saturating_mul(MINUTE_MS);
                    let after_ms = i64::from(after_minutes.unwrap_or(0))
                        .saturating_mul(MINUTE_MS);
                    for candidate in [
                        at.saturating_sub(before_ms),
                        at,
                        at.saturating_add(after_ms),
                    ] {
                        if candidate > now_ms {
                            candidates.push(candidate);
                        }
                    }
                }
                ProactiveCondition::ElapsedBetween {
                    data_key,
                    field,
                    min_minutes,
                    max_minutes,
                    ..
                } => {
                    let Some(timestamp) = data
                        .get(data_key)
                        .and_then(|value| resolve_field_path(value, field))
                        .and_then(Value::as_i64)
                    else {
                        continue;
                    };
                    let min_at = timestamp
                        .saturating_add(i64::from(*min_minutes).saturating_mul(MINUTE_MS));
                    if min_at > now_ms {
                        candidates.push(min_at);
                    }
                    if let Some(max_minutes) = max_minutes {
                        let max_at = timestamp.saturating_add(
                            i64::from(*max_minutes).saturating_mul(MINUTE_MS),
                        );
                        if max_at > now_ms {
                            candidates.push(max_at);
                        }
                    }
                }
            }
            if let ProactiveCondition::CountAtLeast { data_key, .. } = &rule.when
                && let Some(valid_until) = data
                    .get(data_key)
                    .and_then(|value| value.get("validUntil"))
                    .and_then(Value::as_i64)
                && valid_until > now_ms
            {
                candidates.push(valid_until);
            }
        }
    }

    let mut next = candidates
        .into_iter()
        .filter(|candidate| *candidate > now_ms)
        .min();
    if next.is_none() {
        next = Some(now_ms.saturating_add(FALLBACK_INTERVAL_MS));
    }
    // 至少保证比 now 大；精确边界取最小未来候选，无候选时回退 now + 60s。
    next.unwrap_or_else(|| now_ms.saturating_add(FALLBACK_INTERVAL_MS))
}

/// 缺省数据（无服务/新用户/无解析数据）的 fallback 下次求值时间。
#[allow(dead_code)]
fn fallback_next_evaluation_at(now_ms: i64) -> i64 {
    now_ms.saturating_add(FALLBACK_INTERVAL_MS)
}

/// 纯求值入口：三态判定 + provider 数据解析（带缓存与失败隔离）+ 规则求值 + 聚合。
///
/// `first_open_today` 由调用方根据 `trigger` 与持久化首开日期算出；`is_new_user` 优先于无服务。
pub async fn evaluate_proactive(
    now_ms: i64,
    first_open_today: bool,
    is_new_user: bool,
    services: &[ProactiveServiceRegistration],
    resolver: &dyn DataResolver,
) -> ProactiveHomeState {
    // 1. 新用户优先于服务注册与数据解析。
    if is_new_user {
        return ProactiveHomeState::Welcome {
            reason: WelcomeReason::NewUser,
            generated_at: now_ms,
            next_evaluation_at: None,
        };
    }
    // 2. 无启用主动服务注册。
    if services.is_empty() {
        return ProactiveHomeState::Welcome {
            reason: WelcomeReason::NoServices,
            generated_at: now_ms,
            next_evaluation_at: None,
        };
    }

    let mut provider_cache: HashMap<String, Result<Value, String>> = HashMap::new();
    let mut data_by_service: Vec<HashMap<String, Value>> = Vec::with_capacity(services.len());
    let mut candidates: Vec<Candidate> = Vec::new();

    for (service_index, service) in services.iter().enumerate() {
        let mut data: HashMap<String, Value> = HashMap::new();
        let mut missing_reasons: HashMap<String, String> = HashMap::new();
        let mut requirement_providers: HashMap<String, String> = HashMap::new();

        for requirement in &service.data {
            requirement_providers.insert(requirement.key.clone(), requirement.provider.clone());
            let cache_key = data_request_key(&requirement.provider, &requirement.params);
            let resolution = if let Some(cached) = provider_cache.get(&cache_key) {
                cached.clone()
            } else {
                let resolved = match resolver
                    .resolve(&requirement.provider, &requirement.params)
                    .await
                {
                    Ok(value) => Ok(value),
                    Err(err) => {
                        tracing::warn!(
                            plugin_id = %service.plugin_id,
                            service_id = %service.id,
                            provider = %requirement.provider,
                            data_key = %requirement.key,
                            error = %err,
                            "主动服务数据提供者解析失败，将跳过依赖它的规则"
                        );
                        Err(err.to_string())
                    }
                };
                provider_cache.insert(cache_key, resolved.clone());
                resolved
            };
            match resolution {
                Ok(value) => {
                    data.insert(requirement.key.clone(), value);
                }
                Err(err) => {
                    missing_reasons.insert(requirement.key.clone(), err);
                }
            }
        }

        for (rule_index, rule) in service.rules.iter().enumerate() {
            let data_key = condition_data_key(&rule.when);
            if !data.contains_key(data_key) {
                let provider = requirement_providers
                    .get(data_key)
                    .map(String::as_str)
                    .unwrap_or("unknown");
                let reason = missing_reasons
                    .get(data_key)
                    .map(String::as_str)
                    .unwrap_or("数据需求未声明或未解析");
                tracing::warn!(
                    plugin_id = %service.plugin_id,
                    service_id = %service.id,
                    rule_id = %rule.id,
                    provider = %provider,
                    data_key = %data_key,
                    reason = %reason,
                    "主动服务规则依赖的数据缺失，跳过该规则"
                );
                continue;
            }
            if !evaluate_condition(&rule.when, &data, now_ms, first_open_today) {
                continue;
            }
            for (widget_index, activation) in rule.widgets.iter().enumerate() {
                match resolve_props(&activation.props, &data) {
                    Ok(Value::Object(props)) => {
                        candidates.push(build_candidate(
                            service,
                            rule.id.as_str(),
                            activation,
                            props,
                            service_index,
                            rule_index,
                            widget_index,
                        ));
                    }
                    Ok(_) => {
                        tracing::warn!(
                            plugin_id = %service.plugin_id,
                            service_id = %service.id,
                            rule_id = %rule.id,
                            widget_key = %activation.key,
                            "主动服务小组件 props 解析结果不是对象，跳过该小组件"
                        );
                    }
                    Err(err) => {
                        tracing::warn!(
                            plugin_id = %service.plugin_id,
                            service_id = %service.id,
                            rule_id = %rule.id,
                            widget_key = %activation.key,
                            error = %err,
                            "主动服务小组件 props 数据引用缺失，跳过该小组件"
                        );
                    }
                }
            }
        }

        data_by_service.push(data);
    }

    // 按 instanceId 去重（保留优先级高者；同优先级保留先到者），再按优先级/注册顺序稳定排序。
    let mut dedup: HashMap<String, Candidate> = HashMap::new();
    for candidate in candidates {
        let instance_id = candidate.widget.instance_id.clone();
        match dedup.get(&instance_id) {
            Some(existing) if existing.widget.priority >= candidate.widget.priority => {}
            _ => {
                dedup.insert(instance_id, candidate);
            }
        }
    }
    let mut entries: Vec<Candidate> = dedup.into_values().collect();
    entries.sort_by(|left, right| {
        right
            .widget
            .priority
            .cmp(&left.widget.priority)
            .then(left.service_index.cmp(&right.service_index))
            .then(left.rule_index.cmp(&right.rule_index))
            .then(left.widget_index.cmp(&right.widget_index))
    });
    let widgets: Vec<MatchedWidget> = entries.into_iter().map(|entry| entry.widget).collect();
    let next = next_evaluation_at(now_ms, services, &data_by_service);

    if widgets.is_empty() {
        ProactiveHomeState::Idle {
            service_count: services.len(),
            generated_at: now_ms,
            next_evaluation_at: Some(next),
        }
    } else {
        ProactiveHomeState::Matched {
            service_count: services.len(),
            widgets,
            generated_at: now_ms,
            next_evaluation_at: Some(next),
        }
    }
}

fn build_candidate(
    service: &ProactiveServiceRegistration,
    rule_id: &str,
    activation: &WidgetActivation,
    props: Map<String, Value>,
    service_index: usize,
    rule_index: usize,
    widget_index: usize,
) -> Candidate {
    Candidate {
        widget: MatchedWidget {
            instance_id: format!("{}:{}", service.id, activation.key),
            service_id: service.id.clone(),
            service_name: service.name.clone(),
            plugin_id: service.plugin_id.clone(),
            rule_id: rule_id.to_string(),
            widget_type: activation.widget_type.clone(),
            size: activation.size,
            priority: activation.priority,
            props: Value::Object(props),
        },
        service_index,
        rule_index,
        widget_index,
    }
}

// ---------------------------------------------------------------------------
// 生产入口：数据库状态 + 插件宿主
// ---------------------------------------------------------------------------

/// 本机是否从未发送过用户消息：`conversation_nodes` 有 `role=user`，或临时会话内存有用户节点（草稿不算）。
pub fn is_new_user(state: &crate::AppState) -> AppResult<bool> {
    let has_persisted_user = state.db.with_conn(|conn| {
        let exists: i64 = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM conversation_nodes WHERE role = ?1)",
            ["user"],
            |row| row.get(0),
        )?;
        Ok(exists != 0)
    })?;
    if has_persisted_user {
        return Ok(false);
    }
    Ok(!state.temp_sessions.has_any_user_node())
}

/// 以注入的 `now_ms` 求值首页状态。
///
/// 首开日期只在 `trigger = home_open` 时检查/写入；provider 失败只在匹配器内记 warn 并跳过规则，
/// 不向上抛出整体错误。
pub async fn evaluate_home_at(
    state: &crate::AppState,
    trigger: ProactiveTrigger,
    now_ms: i64,
) -> AppResult<ProactiveHomeState> {
    let first_open_today =
        crate::proactive::state::resolve_first_open_today(&state.db, trigger, now_ms)?;
    let is_new_user = is_new_user(state)?;
    let services = state.plugins.enabled_proactive_services(state)?;
    let resolver = HostDataResolver {
        state,
        host: &state.plugins,
        now_ms,
    };
    Ok(evaluate_proactive(
        now_ms,
        first_open_today,
        is_new_user,
        &services,
        &resolver,
    )
    .await)
}

/// 生产求值入口：使用真实当前时刻。
pub async fn resolve_home_now(
    state: &crate::AppState,
    trigger: ProactiveTrigger,
) -> AppResult<ProactiveHomeState> {
    evaluate_home_at(state, trigger, crate::session::now_millis()).await
}

/// 管理/诊断：列出内置插件注册的全部主动服务（含被禁用插件的注册，`enabled` 反映插件启停状态）。
pub fn list_service_views(state: &crate::AppState) -> AppResult<Vec<ProactiveServiceView>> {
    let entries = state.plugins.all_proactive_services(state)?;
    let mut views = Vec::with_capacity(entries.len());
    for (enabled, registration) in entries {
        let mut seen_providers = HashSet::new();
        let mut data_providers = Vec::new();
        for requirement in &registration.data {
            if seen_providers.insert(requirement.provider.clone()) {
                data_providers.push(requirement.provider.clone());
            }
        }
        views.push(ProactiveServiceView {
            id: registration.id,
            plugin_id: registration.plugin_id,
            name: registration.name,
            description: registration.description,
            enabled,
            data_keys: registration.data.iter().map(|item| item.key.clone()).collect(),
            data_providers,
            rule_count: registration.rules.len(),
        });
    }
    Ok(views)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;
    use crate::plugin::builtin::SchedulePlugin;
    use crate::plugin::contract::{
        BuiltinPlugin, DataRequirement, DayPart, ProactiveRule, WidgetActivation, WidgetSize,
    };
    use chrono::NaiveDate;
    use serde_json::json;
    use std::sync::Mutex;

    fn local_ms(year: i32, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> i64 {
        let date = NaiveDate::from_ymd_opt(year, month, day).expect("日期合法");
        let time = chrono::NaiveTime::from_hms_opt(hour, minute, second).expect("时刻合法");
        crate::schedule::repeat::local_naive_to_millis(date.and_time(time))
    }

    fn builtin_service() -> ProactiveServiceRegistration {
        SchedulePlugin
            .proactive_services()
            .into_iter()
            .next()
            .expect("内置日程应注册主动服务")
    }

    fn day_payload(date: &str, items: Vec<Value>) -> Value {
        json!({ "date": date, "occurrences": items })
    }

    fn item(title: &str, kind: &str, start_at: i64, end_at: Option<i64>) -> Value {
        json!({
            "occurrenceId": format!("{title}:{start_at}"),
            "scheduleId": title,
            "kind": kind,
            "title": title,
            "detail": "",
            "startAt": start_at,
            "endAt": end_at,
            "status": "open",
            "subtasksTotal": 0,
            "subtasksDone": 0,
            "isRecurring": false
        })
    }

    fn event_payload(start_at: i64) -> Value {
        item("evt", "event", start_at, Some(start_at + 30 * MINUTE_MS))
    }

    fn next_payload(now: i64, inside: bool, next: Option<Value>) -> Value {
        let next_value = next.unwrap_or(Value::Null);
        let focus = if inside { Value::Null } else { next_value.clone() };
        json!({
            "now": now,
            "insideEvent": inside,
            "currentEvent": Value::Null,
            "nextEvent": next_value,
            "focusEvent": focus,
            "focusReminder": Value::Null,
            "focusDueTodo": Value::Null
        })
    }

    fn next_payload_with_current(now: i64, current: Value, next: Option<Value>) -> Value {
        let next_value = next.unwrap_or(Value::Null);
        let focus = if current.is_null() {
            next_value.clone()
        } else {
            current.clone()
        };
        json!({
            "now": now,
            "insideEvent": !current.is_null(),
            "currentEvent": current,
            "nextEvent": next_value,
            "focusEvent": focus,
            "focusReminder": Value::Null,
            "focusDueTodo": Value::Null
        })
    }

    fn next_payload_with_focus(
        now: i64,
        focus_reminder: Option<Value>,
        focus_due_todo: Option<Value>,
    ) -> Value {
        json!({
            "now": now,
            "insideEvent": false,
            "currentEvent": Value::Null,
            "nextEvent": Value::Null,
            "focusEvent": Value::Null,
            "focusReminder": focus_reminder.unwrap_or(Value::Null),
            "focusDueTodo": focus_due_todo.unwrap_or(Value::Null)
        })
    }

    fn empty_overdue(now: i64) -> Value {
        json!({ "now": now, "total": 0, "items": [] })
    }

    struct FakeResolver {
        responses: HashMap<String, Value>,
        failing_providers: HashSet<String>,
        calls: Mutex<Vec<String>>,
    }

    impl FakeResolver {
        fn new() -> Self {
            Self {
                responses: HashMap::new(),
                failing_providers: HashSet::new(),
                calls: Mutex::new(Vec::new()),
            }
        }

        fn with_response(mut self, provider: &str, params: Value, value: Value) -> Self {
            self.responses
                .insert(data_request_key(provider, &params), value);
            self
        }

        fn fail_provider(mut self, provider: &str) -> Self {
            self.failing_providers.insert(provider.to_string());
            self
        }

        fn calls_for(&self, provider: &str, params: &Value) -> usize {
            let key = data_request_key(provider, params);
            self.calls
                .lock()
                .unwrap()
                .iter()
                .filter(|call| *call == &key)
                .count()
        }
    }

    impl DataResolver for FakeResolver {
        fn resolve<'a>(
            &'a self,
            provider: &'a str,
            params: &'a Value,
        ) -> BoxFuture<'a, AppResult<Value>> {
            Box::pin(async move {
                let key = data_request_key(provider, params);
                self.calls.lock().unwrap().push(key.clone());
                if self.failing_providers.contains(provider) {
                    return Err(AppError::Internal(format!("provider {provider} 模拟失败")));
                }
                self.responses
                    .get(&key)
                    .cloned()
                    .ok_or_else(|| AppError::NotFound(format!("provider {provider} 无测试响应")))
            })
        }
    }

    fn schedule_resolver() -> FakeResolver {
        FakeResolver::new()
            .with_response(
                "schedule.occurrences",
                json!({ "day": "today" }),
                day_payload("2027-01-05", vec![]),
            )
            .with_response(
                "schedule.occurrences",
                json!({ "day": "tomorrow" }),
                day_payload("2027-01-06", vec![]),
            )
            .with_response("schedule.next", json!({}), next_payload(0, false, None))
            .with_response(
                "schedule.overdue",
                json!({ "limit": 5 }),
                empty_overdue(0),
            )
    }

    fn widgets(state: &ProactiveHomeState) -> Vec<MatchedWidget> {
        match state {
            ProactiveHomeState::Matched { widgets, .. } => widgets.clone(),
            other => panic!("期望 matched，实际为 {other:?}"),
        }
    }

    const NOW: i64 = 1_800_000_000_000;

    #[tokio::test]
    async fn new_user_takes_priority_even_with_matching_services() {
        let service = builtin_service();
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let resolver = schedule_resolver().with_response(
            "schedule.occurrences",
            json!({ "day": "today" }),
            day_payload("2027-01-05", vec![item("今天事件", "event", now, Some(now + 3_600_000))]),
        );
        let state = evaluate_proactive(now, true, true, &[service], &resolver).await;
        assert_eq!(
            state,
            ProactiveHomeState::Welcome {
                reason: WelcomeReason::NewUser,
                generated_at: now,
                next_evaluation_at: None,
            }
        );
    }

    #[tokio::test]
    async fn no_services_returns_welcome_no_services() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let resolver = FakeResolver::new();
        let state = evaluate_proactive(now, false, false, &[], &resolver).await;
        assert_eq!(
            state,
            ProactiveHomeState::Welcome {
                reason: WelcomeReason::NoServices,
                generated_at: now,
                next_evaluation_at: None,
            }
        );
    }

    #[tokio::test]
    async fn no_rule_hit_returns_idle_with_service_count() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let service = builtin_service();
        let resolver = schedule_resolver();
        let state = evaluate_proactive(now, false, false, &[service], &resolver).await;
        match state {
            ProactiveHomeState::Idle {
                service_count,
                generated_at,
                next_evaluation_at,
            } => {
                assert_eq!(service_count, 1);
                assert_eq!(generated_at, now);
                assert_eq!(next_evaluation_at, Some(local_ms(2027, 1, 5, 18, 0, 0)));
            }
            other => panic!("期望 idle，实际为 {other:?}"),
        }
    }

    #[tokio::test]
    async fn today_first_open_only_matches_on_first_open() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let service = builtin_service();
        let resolver = schedule_resolver().with_response(
            "schedule.occurrences",
            json!({ "day": "today" }),
            day_payload("2027-01-05", vec![item("今日待办", "todo", now, None)]),
        );
        let first = evaluate_proactive(now, true, false, &[service.clone()], &resolver).await;
        let matched = widgets(&first);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].instance_id, "builtin-schedule.home:today_day");
        assert_eq!(matched[0].widget_type, "schedule_day");
        assert_eq!(matched[0].priority, 30);
        assert_eq!(matched[0].rule_id, "today_first_open");
        assert_eq!(matched[0].props["dayLabel"], "今天");
        assert_eq!(matched[0].props["date"], "2027-01-05");
        assert_eq!(matched[0].props["occurrences"].as_array().unwrap().len(), 1);

        let later = evaluate_proactive(now, false, false, &[service], &resolver).await;
        assert!(matches!(later, ProactiveHomeState::Idle { .. }));
    }

    #[tokio::test]
    async fn tomorrow_evening_rule_boundary_17_59_59_vs_18_00_00() {
        let service = builtin_service();
        let resolver = schedule_resolver().with_response(
            "schedule.occurrences",
            json!({ "day": "tomorrow" }),
            day_payload("2027-01-06", vec![item("明日会议", "event", local_ms(2027, 1, 6, 9, 0, 0), None)]),
        );
        let before = local_ms(2027, 1, 5, 17, 59, 59);
        let state = evaluate_proactive(before, false, false, &[service.clone()], &resolver).await;
        assert!(matches!(state, ProactiveHomeState::Idle { .. }));

        let at = local_ms(2027, 1, 5, 18, 0, 0);
        let state = evaluate_proactive(at, false, false, &[service], &resolver).await;
        let matched = widgets(&state);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].instance_id, "builtin-schedule.home:tomorrow_day");
        assert_eq!(matched[0].rule_id, "tomorrow_evening_open");
        assert_eq!(matched[0].priority, 20);
        assert_eq!(matched[0].props["dayLabel"], "明天");
        assert_eq!(matched[0].props["date"], "2027-01-06");
    }

    #[tokio::test]
    async fn tomorrow_evening_rule_not_hit_when_tomorrow_empty() {
        let service = builtin_service();
        let resolver = schedule_resolver();
        let at = local_ms(2027, 1, 5, 18, 0, 0);
        let state = evaluate_proactive(at, false, false, &[service], &resolver).await;
        assert!(matches!(state, ProactiveHomeState::Idle { .. }));
    }

    #[tokio::test]
    async fn multi_hit_sorted_event_today_tomorrow_40_30_20() {
        let now = local_ms(2027, 1, 5, 18, 0, 0);
        let event_start = now + 30 * MINUTE_MS;
        let service = builtin_service();
        let resolver = schedule_resolver()
            .with_response(
                "schedule.occurrences",
                json!({ "day": "today" }),
                day_payload("2027-01-05", vec![item("今日", "event", now, None)]),
            )
            .with_response(
                "schedule.occurrences",
                json!({ "day": "tomorrow" }),
                day_payload("2027-01-06", vec![item("明日", "event", local_ms(2027, 1, 6, 9, 0, 0), None)]),
            )
            .with_response(
                "schedule.next",
                json!({}),
                next_payload(now, false, Some(event_payload(event_start))),
            );
        let state = evaluate_proactive(now, true, false, &[service], &resolver).await;
        let matched = widgets(&state);
        let ids: Vec<&str> = matched.iter().map(|w| w.instance_id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "builtin-schedule.home:next_event",
                "builtin-schedule.home:today_day",
                "builtin-schedule.home:tomorrow_day",
            ]
        );
        let priorities: Vec<i32> = matched.iter().map(|w| w.priority).collect();
        assert_eq!(priorities, vec![40, 30, 20]);
        assert_eq!(matched[0].widget_type, "schedule_event");
        assert_eq!(matched[1].widget_type, "schedule_day");
        assert_eq!(matched[2].widget_type, "schedule_day");
        assert_eq!(matched[0].props["event"]["startAt"], event_start);
        assert_eq!(matched[0].props["now"], now);
    }

    #[tokio::test]
    async fn gap_rule_boundaries() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let service = builtin_service();

        // 恰 60 分钟命中。
        let start = now + 60 * MINUTE_MS;
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload(now, false, Some(event_payload(start))),
        );
        let state = evaluate_proactive(now, false, false, &[service.clone()], &resolver).await;
        assert_eq!(widgets(&state)[0].instance_id, "builtin-schedule.home:next_event");

        // 60min + 1s 不命中。
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload(now, false, Some(event_payload(start + 1_000))),
        );
        let state = evaluate_proactive(now, false, false, &[service.clone()], &resolver).await;
        assert!(matches!(state, ProactiveHomeState::Idle { .. }));

        // insideEvent=true 但没有 currentEvent 时不命中（即使存在下一事件）。
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload(now, true, Some(event_payload(now + 10 * MINUTE_MS))),
        );
        let state = evaluate_proactive(now, false, false, &[service.clone()], &resolver).await;
        assert!(matches!(state, ProactiveHomeState::Idle { .. }));

        // 无下一事件不命中。
        let resolver = schedule_resolver();
        let state = evaluate_proactive(now, false, false, &[service.clone()], &resolver).await;
        assert!(matches!(state, ProactiveHomeState::Idle { .. }));

        // 下一项不是 event 不命中。
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload(
                now,
                false,
                Some(json!({
                    "occurrenceId": "todo:1",
                    "scheduleId": "todo",
                    "kind": "todo",
                    "title": "待办",
                    "detail": "",
                    "startAt": now + 10 * MINUTE_MS,
                    "endAt": null,
                    "status": "open",
                    "subtasksTotal": 0,
                    "subtasksDone": 0
                })),
            ),
        );
        let state = evaluate_proactive(now, false, false, &[service], &resolver).await;
        assert!(matches!(state, ProactiveHomeState::Idle { .. }));
    }

    #[tokio::test]
    async fn ongoing_event_matches_and_focuses_current_event_until_end() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let service = builtin_service();
        let current = item(
            "进行中会议",
            "event",
            now - 30 * MINUTE_MS,
            Some(now + 30 * MINUTE_MS),
        );
        let next = event_payload(now + 2 * 60 * MINUTE_MS);
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload_with_current(now, current, Some(next)),
        );

        let state = evaluate_proactive(now, false, false, &[service], &resolver).await;
        let matched = widgets(&state);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].instance_id, "builtin-schedule.home:next_event");
        assert_eq!(matched[0].widget_type, "schedule_event");
        assert_eq!(matched[0].props["event"]["title"], "进行中会议");
        assert_eq!(matched[0].props["event"]["startAt"], now - 30 * MINUTE_MS);
        assert_eq!(matched[0].props["now"], now);

        let ProactiveHomeState::Matched { next_evaluation_at, .. } = state else {
            unreachable!()
        };
        // 进行中事件的结束时刻是下一次求值边界（结束后卡片消失/切换到下一场）。
        assert_eq!(next_evaluation_at, Some(now + 30 * MINUTE_MS));
    }

    fn widget(key: &str, priority: i32, props: Value) -> WidgetActivation {
        WidgetActivation {
            key: key.to_string(),
            widget_type: "test_widget".to_string(),
            size: WidgetSize::OneByOne,
            priority,
            props,
        }
    }

    fn custom_service(
        id: &str,
        data: Vec<DataRequirement>,
        rules: Vec<ProactiveRule>,
    ) -> ProactiveServiceRegistration {
        ProactiveServiceRegistration {
            id: id.to_string(),
            plugin_id: "test-plugin".to_string(),
            name: "测试服务".to_string(),
            description: String::new(),
            data,
            rules,
        }
    }

    fn open_day_condition(key: &str) -> ProactiveCondition {
        ProactiveCondition::AppOpenDayHasItems {
            data_key: key.to_string(),
            day_part: None,
            first_open_only: None,
        }
    }

    #[tokio::test]
    async fn provider_failure_only_skips_dependent_rules() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let service = custom_service(
            "svc.mixed",
            vec![
                DataRequirement {
                    key: "bad".into(),
                    provider: "test.failing".into(),
                    params: json!({}),
                },
                DataRequirement {
                    key: "good".into(),
                    provider: "test.ok".into(),
                    params: json!({}),
                },
            ],
            vec![
                ProactiveRule {
                    id: "rule_bad".into(),
                    when: open_day_condition("bad"),
                    widgets: vec![widget("w_bad", 10, json!({}))],
                },
                ProactiveRule {
                    id: "rule_good".into(),
                    when: open_day_condition("good"),
                    widgets: vec![widget("w_good", 10, json!({}))],
                },
            ],
        );
        let resolver = FakeResolver::new()
            .fail_provider("test.failing")
            .with_response(
                "test.ok",
                json!({}),
                day_payload("2027-01-05", vec![json!({"title": "x"})]),
            );
        let state = evaluate_proactive(now, false, false, &[service], &resolver).await;
        let matched = widgets(&state);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].instance_id, "svc.mixed:w_good");
        assert_eq!(matched[0].rule_id, "rule_good");
    }

    #[tokio::test]
    async fn provider_results_are_cached_by_provider_and_params_within_one_evaluation() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let service = custom_service(
            "svc.cache",
            vec![
                DataRequirement {
                    key: "a".into(),
                    provider: "test.same".into(),
                    params: json!({"day": "today"}),
                },
                DataRequirement {
                    key: "b".into(),
                    provider: "test.same".into(),
                    params: json!({"day": "today"}),
                },
            ],
            vec![
                ProactiveRule {
                    id: "rule_a".into(),
                    when: open_day_condition("a"),
                    widgets: vec![widget("w_a", 10, json!({}))],
                },
                ProactiveRule {
                    id: "rule_b".into(),
                    when: open_day_condition("b"),
                    widgets: vec![widget("w_b", 10, json!({}))],
                },
            ],
        );
        let resolver = FakeResolver::new().with_response(
            "test.same",
            json!({"day": "today"}),
            day_payload("2027-01-05", vec![json!({"title": "x"})]),
        );
        let state = evaluate_proactive(now, false, false, &[service], &resolver).await;
        assert_eq!(widgets(&state).len(), 2);
        assert_eq!(
            resolver.calls_for("test.same", &json!({"day": "today"})),
            1,
            "同一次求值内相同 provider+params 只解析一次"
        );
    }

    #[tokio::test]
    async fn missing_ref_only_skips_that_widget() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let service = custom_service(
            "svc.ref",
            vec![DataRequirement {
                key: "data".into(),
                provider: "test.data".into(),
                params: json!({}),
            }],
            vec![ProactiveRule {
                id: "rule".into(),
                when: open_day_condition("data"),
                widgets: vec![
                    widget("bad", 20, json!({"title": {"$ref": "data.missing"}})),
                    widget(
                        "good",
                        10,
                        json!({
                            "date": {"$ref": "data.date"},
                            "first": {"$ref": "data.occurrences.0.title"}
                        }),
                    ),
                ],
            }],
        );
        let resolver = FakeResolver::new().with_response(
            "test.data",
            json!({}),
            json!({
                "date": "2027-01-05",
                "occurrences": [{"title": "第一项"}]
            }),
        );
        let state = evaluate_proactive(now, false, false, &[service], &resolver).await;
        let matched = widgets(&state);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].instance_id, "svc.ref:good");
        assert_eq!(matched[0].props["date"], "2027-01-05");
        assert_eq!(matched[0].props["first"], "第一项");
    }

    #[test]
    fn resolve_props_recurses_objects_and_arrays_and_reports_missing_paths() {
        let mut data = HashMap::new();
        data.insert("d".to_string(), json!({ "nested": { "list": [{"x": 7}] }, "flag": true }));
        let props = json!({
            "a": {"$ref": "d.nested.list.0"},
            "b": [{"$ref": "d.flag"}, {"keep": {"$ref": "d.nested"}}],
            "c": "literal"
        });
        let resolved = resolve_props(&props, &data).expect("引用应可解析");
        assert_eq!(
            resolved,
            json!({
                "a": {"x": 7},
                "b": [true, {"keep": {"list": [{"x": 7}]}}],
                "c": "literal"
            })
        );

        assert!(resolve_props(&json!({"x": {"$ref": "d.nope"}}), &data).is_err());
        assert!(resolve_props(&json!({"x": {"$ref": "missing.key"}}), &data).is_err());
        assert!(resolve_props(&json!({"x": {"$ref": "d.nested.list.5"}}), &data).is_err());
        assert!(resolve_props(&json!({"x": {"$ref": "d.nested.list.bad"}}), &data).is_err());
        assert!(resolve_props(&json!({"x": {"$ref": "d.flag.more"}}), &data).is_err());
    }

    #[tokio::test]
    async fn dedup_keeps_higher_priority_and_first_on_tie() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let data_req = vec![DataRequirement {
            key: "d".into(),
            provider: "test.data".into(),
            params: json!({}),
        }];
        let resolver = FakeResolver::new().with_response(
            "test.data",
            json!({}),
            day_payload("2027-01-05", vec![json!({"title": "x"})]),
        );

        // 低优先级先到、高优先级后到 → 保留高优先级。
        let service = custom_service(
            "svc.dup",
            data_req.clone(),
            vec![
                ProactiveRule {
                    id: "low".into(),
                    when: open_day_condition("d"),
                    widgets: vec![widget("same", 10, json!({}))],
                },
                ProactiveRule {
                    id: "high".into(),
                    when: open_day_condition("d"),
                    widgets: vec![widget("same", 50, json!({}))],
                },
            ],
        );
        let state = evaluate_proactive(now, false, false, &[service], &resolver).await;
        let matched = widgets(&state);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].instance_id, "svc.dup:same");
        assert_eq!(matched[0].priority, 50);
        assert_eq!(matched[0].rule_id, "high");

        // 同优先级先到者保留。
        let service = custom_service(
            "svc.tie",
            data_req.clone(),
            vec![
                ProactiveRule {
                    id: "first".into(),
                    when: open_day_condition("d"),
                    widgets: vec![widget("same", 20, json!({}))],
                },
                ProactiveRule {
                    id: "second".into(),
                    when: open_day_condition("d"),
                    widgets: vec![widget("same", 20, json!({}))],
                },
            ],
        );
        let state = evaluate_proactive(now, false, false, &[service], &resolver).await;
        let matched = widgets(&state);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].rule_id, "first");
    }

    #[tokio::test]
    async fn same_priority_order_follows_service_rule_widget_order() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let data_req = vec![DataRequirement {
            key: "d".into(),
            provider: "test.data".into(),
            params: json!({}),
        }];
        let resolver = FakeResolver::new().with_response(
            "test.data",
            json!({}),
            day_payload("2027-01-05", vec![json!({"title": "x"})]),
        );
        let service_a = custom_service(
            "svc.a",
            data_req.clone(),
            vec![ProactiveRule {
                id: "r1".into(),
                when: open_day_condition("d"),
                widgets: vec![
                    widget("w1", 10, json!({})),
                    widget("w2", 10, json!({})),
                ],
            }],
        );
        let service_b = custom_service(
            "svc.b",
            data_req,
            vec![ProactiveRule {
                id: "r2".into(),
                when: open_day_condition("d"),
                widgets: vec![widget("w3", 10, json!({}))],
            }],
        );
        let state = evaluate_proactive(
            now,
            false,
            false,
            &[service_a, service_b],
            &resolver,
        )
        .await;
        let ids: Vec<String> = widgets(&state)
            .into_iter()
            .map(|item| item.instance_id)
            .collect();
        assert_eq!(ids, vec!["svc.a:w1", "svc.a:w2", "svc.b:w3"]);
    }

    #[tokio::test]
    async fn next_evaluation_at_covers_day_boundary_evening_and_event_boundaries() {
        let service = builtin_service();

        // 上午：下一个 18:00 为最近边界。
        let morning = local_ms(2027, 1, 5, 10, 0, 0);
        let resolver = schedule_resolver();
        let state = evaluate_proactive(morning, false, false, &[service.clone()], &resolver).await;
        let ProactiveHomeState::Idle { next_evaluation_at, .. } = state else {
            panic!("期望 idle");
        };
        assert_eq!(next_evaluation_at, Some(local_ms(2027, 1, 5, 18, 0, 0)));

        // 晚上：下一个本地日界为最近边界。
        let evening = local_ms(2027, 1, 5, 19, 0, 0);
        let resolver = schedule_resolver();
        let state = evaluate_proactive(evening, false, false, &[service.clone()], &resolver).await;
        let ProactiveHomeState::Idle { next_evaluation_at, .. } = state else {
            panic!("期望 idle");
        };
        assert_eq!(next_evaluation_at, Some(local_ms(2027, 1, 6, 0, 0, 0)));

        // 下一事件 2 小时后开始（未命中 gap）：下次求值点是开始前 60 分钟（lead 边界）。
        let event_start = morning + 2 * 60 * MINUTE_MS;
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload(
                morning,
                false,
                Some(item("事件", "event", event_start, Some(event_start + 30 * MINUTE_MS))),
            ),
        );
        let state = evaluate_proactive(morning, false, false, &[service.clone()], &resolver).await;
        let ProactiveHomeState::Idle { next_evaluation_at, .. } = state else {
            panic!("期望 idle");
        };
        assert_eq!(next_evaluation_at, Some(event_start - 60 * MINUTE_MS));

        // 事件已进入 60 分钟窗口：命中事件卡；下次求值点是事件开始。
        let soon_start = morning + 30 * MINUTE_MS;
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload(
                morning,
                false,
                Some(item("事件", "event", soon_start, Some(soon_start + 30 * MINUTE_MS))),
            ),
        );
        let state = evaluate_proactive(morning, false, false, &[service.clone()], &resolver).await;
        let widgets = widgets(&state);
        assert_eq!(widgets[0].instance_id, "builtin-schedule.home:next_event");
        let ProactiveHomeState::Matched { next_evaluation_at, .. } = state else {
            unreachable!()
        };
        assert_eq!(next_evaluation_at, Some(soon_start));

        // 事件结束时刻也是候选边界（合成数据验证 endAt 候选收集）。
        let synthetic = custom_service(
            "svc.end",
            vec![DataRequirement {
                key: "next".into(),
                provider: "schedule.next".into(),
                params: json!({}),
            }],
            vec![ProactiveRule {
                id: "gap".into(),
                when: ProactiveCondition::GapBeforeNext {
                    data_key: "next".into(),
                    next_kind: "event".into(),
                    max_lead_minutes: 60,
                },
                widgets: vec![widget("w", 10, json!({}))],
            }],
        );
        let end_at = morning + 45 * MINUTE_MS;
        let resolver = FakeResolver::new().with_response(
            "schedule.next",
            json!({}),
            next_payload(
                morning,
                false,
                Some(item("事件", "event", morning - 30 * MINUTE_MS, Some(end_at))),
            ),
        );
        let state = evaluate_proactive(morning, false, false, &[synthetic], &resolver).await;
        let ProactiveHomeState::Idle { next_evaluation_at, .. } = state else {
            panic!("合成结束事件不应命中 gap");
        };
        assert_eq!(next_evaluation_at, Some(end_at));
    }

    #[tokio::test]
    async fn next_evaluation_at_falls_back_to_now_plus_60s_without_future_candidates() {
        // 纯函数候选在现在之后总有明日日界；这里直接验证 fallback 常量语义。
        let now = NOW;
        assert_eq!(fallback_next_evaluation_at(now), now + 60_000);
    }

    #[test]
    fn builtin_service_registration_matches_contract() {
        let service = builtin_service();
        assert_eq!(service.id, "builtin-schedule.home");
        assert_eq!(service.plugin_id, "builtin-schedule");
        assert_eq!(service.name, "日程主动服务");
        assert_eq!(service.data.len(), 4);
        assert_eq!(service.data[0].key, "today");
        assert_eq!(service.data[0].provider, "schedule.occurrences");
        assert_eq!(service.data[0].params["day"], "today");
        assert_eq!(service.data[1].key, "tomorrow");
        assert_eq!(service.data[1].params["day"], "tomorrow");
        assert_eq!(service.data[2].key, "next");
        assert_eq!(service.data[2].provider, "schedule.next");
        assert_eq!(service.data[3].key, "overdue");
        assert_eq!(service.data[3].provider, "schedule.overdue");
        assert_eq!(service.data[3].params["limit"], 5);

        let rule_ids: Vec<&str> = service.rules.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(
            rule_ids,
            vec![
                "today_first_open",
                "tomorrow_evening_open",
                "upcoming_event_in_gap",
                "reminder_due_soon",
                "todo_due_soon",
                "overdue_todos_present"
            ]
        );
        assert_eq!(service.rules[0].widgets[0].priority, 30);
        assert_eq!(service.rules[1].widgets[0].priority, 20);
        assert_eq!(service.rules[2].widgets[0].priority, 40);
        assert_eq!(service.rules[3].widgets[0].widget_type, "schedule_reminder");
        assert_eq!(service.rules[3].widgets[0].size, WidgetSize::OneByOne);
        assert_eq!(service.rules[3].widgets[0].priority, 45);
        assert_eq!(service.rules[4].widgets[0].widget_type, "schedule_deadline");
        assert_eq!(service.rules[4].widgets[0].size, WidgetSize::OneByOne);
        assert_eq!(service.rules[4].widgets[0].priority, 38);
        assert_eq!(service.rules[5].widgets[0].widget_type, "schedule_overdue");
        assert_eq!(service.rules[5].widgets[0].size, WidgetSize::TwoByOne);
        assert_eq!(service.rules[5].widgets[0].priority, 35);
        match &service.rules[1].when {
            ProactiveCondition::AppOpenDayHasItems {
                day_part: Some(DayPart { from, to }),
                first_open_only,
                ..
            } => {
                assert_eq!(from, "18:00");
                assert_eq!(to, "24:00");
                assert_eq!(*first_open_only, None);
            }
            other => panic!("明日规则条件不符: {other:?}"),
        }
        match &service.rules[2].when {
            ProactiveCondition::OngoingOrUpcomingEvent {
                next_kind,
                max_lead_minutes,
                ..
            } => {
                assert_eq!(next_kind, "event");
                assert_eq!(*max_lead_minutes, 60);
            }
            other => panic!("事件规则条件不符: {other:?}"),
        }
        assert_eq!(
            service.rules[2].widgets[0].props["event"]["$ref"],
            "next.focusEvent"
        );
        match &service.rules[3].when {
            ProactiveCondition::ItemWithinWindow {
                item_field,
                time_field,
                before_minutes,
                after_minutes,
                ..
            } => {
                assert_eq!(item_field, "focusReminder");
                assert_eq!(time_field, "startAt");
                assert_eq!(*before_minutes, 30);
                assert_eq!(*after_minutes, Some(15));
            }
            other => panic!("提醒规则条件不符: {other:?}"),
        }
        match &service.rules[4].when {
            ProactiveCondition::ItemWithinWindow {
                item_field,
                time_field,
                before_minutes,
                after_minutes,
                ..
            } => {
                assert_eq!(item_field, "focusDueTodo");
                assert_eq!(time_field, "endAt");
                assert_eq!(*before_minutes, 120);
                assert_eq!(*after_minutes, None);
            }
            other => panic!("截止规则条件不符: {other:?}"),
        }
        match &service.rules[5].when {
            ProactiveCondition::CountAtLeast {
                path, min, ..
            } => {
                assert_eq!(path.as_deref(), Some("total"));
                assert_eq!(*min, 1);
            }
            other => panic!("逾期规则条件不符: {other:?}"),
        }
        assert_eq!(
            service.rules[3].widgets[0].props["reminder"]["$ref"],
            "next.focusReminder"
        );
        assert_eq!(
            service.rules[4].widgets[0].props["todo"]["$ref"],
            "next.focusDueTodo"
        );
        assert_eq!(
            service.rules[5].widgets[0].props["items"]["$ref"],
            "overdue.items"
        );
    }

    #[tokio::test]
    async fn reminder_rule_matches_window_boundaries_and_schedules_next_evaluation() {
        let start = local_ms(2027, 1, 5, 10, 0, 0);
        let service = builtin_service();
        let reminder = item("吃药", "reminder", start, None);

        // 提前 30 分钟边界：前一毫秒不命中，恰好 30 分钟命中。
        let before = start - 30 * MINUTE_MS - 1;
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload_with_focus(before, Some(reminder.clone()), None),
        );
        let state = evaluate_proactive(before, false, false, &[service.clone()], &resolver).await;
        let ProactiveHomeState::Idle { next_evaluation_at, .. } = state else {
            panic!("进入提醒窗口前不应命中: {state:?}");
        };
        assert_eq!(next_evaluation_at, Some(start - 30 * MINUTE_MS));

        let at_lead = start - 30 * MINUTE_MS;
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload_with_focus(at_lead, Some(reminder.clone()), None),
        );
        let state = evaluate_proactive(at_lead, false, false, &[service.clone()], &resolver).await;
        let matched = widgets(&state);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].instance_id, "builtin-schedule.home:reminder_due");
        assert_eq!(matched[0].widget_type, "schedule_reminder");
        assert_eq!(matched[0].rule_id, "reminder_due_soon");
        assert_eq!(matched[0].size, WidgetSize::OneByOne);
        assert_eq!(matched[0].priority, 45);
        assert_eq!(matched[0].props["now"], at_lead);
        assert_eq!(matched[0].props["reminder"]["title"], "吃药");
        let ProactiveHomeState::Matched { next_evaluation_at, .. } = state else {
            unreachable!()
        };
        assert_eq!(next_evaluation_at, Some(start));

        // 到点时刻仍命中；宽限 15 分钟整仍命中，多 1ms 不命中。
        let due = start + 5 * MINUTE_MS;
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload_with_focus(due, Some(reminder.clone()), None),
        );
        let state = evaluate_proactive(due, false, false, &[service.clone()], &resolver).await;
        assert_eq!(widgets(&state)[0].widget_type, "schedule_reminder");

        let grace_end = start + 15 * MINUTE_MS;
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload_with_focus(grace_end, Some(reminder.clone()), None),
        );
        let state = evaluate_proactive(grace_end, false, false, &[service.clone()], &resolver).await;
        assert_eq!(widgets(&state)[0].widget_type, "schedule_reminder");

        let expired = grace_end + 1;
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload_with_focus(expired, Some(reminder), None),
        );
        let state = evaluate_proactive(expired, false, false, &[service], &resolver).await;
        assert!(matches!(state, ProactiveHomeState::Idle { .. }));
    }

    #[tokio::test]
    async fn deadline_rule_window_and_overdue_handoff() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let service = builtin_service();
        let due_at = now + 35 * MINUTE_MS;
        let todo = item("提交周报", "todo", now, Some(due_at));
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload_with_focus(now, None, Some(todo.clone())),
        );
        let state = evaluate_proactive(now, false, false, &[service.clone()], &resolver).await;
        let matched = widgets(&state);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].instance_id, "builtin-schedule.home:deadline_soon");
        assert_eq!(matched[0].widget_type, "schedule_deadline");
        assert_eq!(matched[0].size, WidgetSize::OneByOne);
        assert_eq!(matched[0].priority, 38);
        assert_eq!(matched[0].props["todo"]["title"], "提交周报");
        assert_eq!(matched[0].props["now"], now);
        let ProactiveHomeState::Matched { next_evaluation_at, .. } = state else {
            unreachable!()
        };
        assert_eq!(next_evaluation_at, Some(due_at));

        // 提前 120 分钟整命中；多 1ms 不命中。
        let earliest = due_at - 120 * MINUTE_MS;
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload_with_focus(earliest, None, Some(todo.clone())),
        );
        let state = evaluate_proactive(earliest, false, false, &[service.clone()], &resolver).await;
        assert_eq!(widgets(&state)[0].widget_type, "schedule_deadline");

        let too_early = earliest - 1;
        let resolver = schedule_resolver().with_response(
            "schedule.next",
            json!({}),
            next_payload_with_focus(too_early, None, Some(todo.clone())),
        );
        let state = evaluate_proactive(too_early, false, false, &[service.clone()], &resolver).await;
        assert!(matches!(state, ProactiveHomeState::Idle { .. }));

        // 截止时刻之后：截止卡退出，逾期待办卡接管。
        let after_due = due_at + 1;
        let overdue_item = json!({
            "occurrenceId": "todo-1:1",
            "scheduleId": "todo-1",
            "kind": "todo",
            "title": "提交周报",
            "detail": "",
            "startAt": now,
            "endAt": due_at,
            "status": "overdue",
            "subtasksTotal": 0,
            "subtasksDone": 0,
            "isRecurring": false
        });
        let resolver = schedule_resolver()
            .with_response(
                "schedule.next",
                json!({}),
                next_payload_with_focus(after_due, None, None),
            )
            .with_response(
                "schedule.overdue",
                json!({ "limit": 5 }),
                json!({ "now": after_due, "total": 1, "items": [overdue_item] }),
            );
        let state =
            evaluate_proactive(after_due, false, false, &[service], &resolver).await;
        let matched = widgets(&state);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].instance_id, "builtin-schedule.home:overdue_todos");
        assert_eq!(matched[0].widget_type, "schedule_overdue");
        assert_eq!(matched[0].size, WidgetSize::TwoByOne);
        assert_eq!(matched[0].priority, 35);
        assert_eq!(matched[0].props["total"], 1);
        assert_eq!(matched[0].props["items"][0]["title"], "提交周报");
    }

    #[tokio::test]
    async fn new_schedule_rules_sort_by_priority_45_40_38_35_30() {
        let now = local_ms(2027, 1, 5, 10, 0, 0);
        let service = builtin_service();
        let reminder = item("吃药", "reminder", now + 10 * MINUTE_MS, None);
        let todo = item("提交周报", "todo", now, Some(now + 30 * MINUTE_MS));
        let event = item("开会", "event", now + 30 * MINUTE_MS, Some(now + 60 * MINUTE_MS));
        let overdue_item = item("逾期任务", "todo", now - 60 * MINUTE_MS, Some(now - 30 * MINUTE_MS));
        let resolver = schedule_resolver()
            .with_response(
                "schedule.occurrences",
                json!({ "day": "today" }),
                day_payload("2027-01-05", vec![item("今日日程", "event", now, None)]),
            )
            .with_response(
                "schedule.next",
                json!({}),
                json!({
                    "now": now,
                    "insideEvent": false,
                    "currentEvent": Value::Null,
                    "focusEvent": event.clone(),
                    "nextEvent": event,
                    "focusReminder": reminder,
                    "focusDueTodo": todo
                }),
            )
            .with_response(
                "schedule.overdue",
                json!({ "limit": 5 }),
                json!({ "now": now, "total": 1, "items": [overdue_item] }),
            );
        let state =
            evaluate_proactive(now, true, false, &[service], &resolver).await;
        let matched = widgets(&state);
        let ids: Vec<&str> = matched.iter().map(|w| w.instance_id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "builtin-schedule.home:reminder_due",
                "builtin-schedule.home:next_event",
                "builtin-schedule.home:deadline_soon",
                "builtin-schedule.home:overdue_todos",
                "builtin-schedule.home:today_day",
            ]
        );
        let priorities: Vec<i32> = matched.iter().map(|w| w.priority).collect();
        assert_eq!(priorities, vec![45, 40, 38, 35, 30]);
    }

    // -----------------------------------------------------------------------
    // 生产路径集成测试（固定注入 now，不依赖真实当前时间）
    // -----------------------------------------------------------------------

    fn test_state() -> crate::AppState {
        use crate::agent::approval_registry::ApprovalRegistry;
        use crate::llm::compaction::CompactionCache;
        use crate::llm::secret_store::SecretStore;
        use crate::mcp::McpManager;
        use crate::session::generation_registry::GenerationRegistry;
        use crate::session::temp_session_store::TempSessionStore;
        use crate::store::db::Database;

        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| crate::store::migration::run_migrations(conn))
            .expect("迁移失败");
        let plugins = crate::plugin::PluginHost::new(&database).expect("插件宿主初始化失败");
        crate::AppState {
            db: database,
            temp_sessions: TempSessionStore::new(),
            generation: GenerationRegistry::new(),
            secrets: SecretStore::new(&std::env::temp_dir()),
            approvals: ApprovalRegistry::new(),
            mcp: McpManager::new(),
            scripts: crate::script::ScriptManager::new(std::env::temp_dir()),
            plugins,
            compaction_cache: CompactionCache::new(),
            memory: crate::memory::MemoryService::new(std::env::temp_dir()),
            data_dir: std::path::PathBuf::from("."),
        }
    }

    fn insert_persisted_user(state: &crate::AppState) {
        state
            .db
            .with_conn(|conn| -> AppResult<()> {
                conn.execute(
                    "INSERT INTO conversations \
                        (id, title, is_pinned, created_at, updated_at, last_message_at) \
                     VALUES ('c1', '标题', 0, 1, 1, 1)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO conversation_nodes \
                        (id, conversation_id, parent_id, role, content, status, created_at, updated_at, seq) \
                     VALUES ('n1', 'c1', NULL, 'user', '你好', 'complete', 1, 1, 1)",
                    [],
                )?;
                Ok(())
            })
            .expect("写入用户节点失败");
    }

    fn add_event(
        state: &crate::AppState,
        title: &str,
        start_at: i64,
        end_at: i64,
    ) {
        crate::schedule::service::create_schedule(
            &state.db,
            &crate::schedule::ScheduleInput {
                kind: crate::schedule::ScheduleKind::Event,
                title: title.to_string(),
                detail: format!("{title} detail"),
                start_at: Some(start_at),
                end_at: Some(end_at),
                trigger: None,
                repeat_rule: None,
                reminder_methods: Vec::new(),
                subtasks: Vec::new(),
                extra_reminder: None,
            },
        )
        .expect("新增事件失败");
    }

    fn stored_first_open(state: &crate::AppState) -> Option<String> {
        state
            .db
            .with_conn(|conn| {
                crate::store::settings_store::get_setting(
                    conn,
                    crate::proactive::state::FIRST_HOME_OPEN_DATE_KEY,
                )
            })
            .expect("读取首开日期失败")
    }

    #[tokio::test]
    async fn state_home_open_records_first_open_for_new_user_and_recovers_next_day() {
        let state = test_state();
        let day1_morning = local_ms(2027, 5, 10, 10, 0, 0);

        // 新用户优先 welcome，但 home_open 仍记录首开日期。
        let new_user = evaluate_home_at(&state, ProactiveTrigger::HomeOpen, day1_morning)
            .await
            .expect("求值失败");
        assert_eq!(
            new_user,
            ProactiveHomeState::Welcome {
                reason: WelcomeReason::NewUser,
                generated_at: day1_morning,
                next_evaluation_at: None,
            }
        );
        assert_eq!(stored_first_open(&state).as_deref(), Some("2027-05-10"));

        // 用户当天发出第一条消息后，首开已被新用户访问消耗，今日规则不应同日复活。
        insert_persisted_user(&state);
        add_event(
            &state,
            "今日会议",
            local_ms(2027, 5, 10, 12, 0, 0),
            local_ms(2027, 5, 10, 13, 0, 0),
        );
        let same_day = evaluate_home_at(&state, ProactiveTrigger::HomeOpen, day1_morning)
            .await
            .expect("求值失败");
        assert!(
            matches!(same_day, ProactiveHomeState::Idle { service_count: 1, .. }),
            "同日不应再触发今日首开规则: {same_day:?}"
        );

        // 非 home_open 触发不写首开日期。
        for trigger in [
            ProactiveTrigger::Foreground,
            ProactiveTrigger::DataChange,
            ProactiveTrigger::Clock,
        ] {
            evaluate_home_at(&state, trigger, day1_morning)
                .await
                .expect("求值失败");
            assert_eq!(
                stored_first_open(&state).as_deref(),
                Some("2027-05-10"),
                "{trigger:?} 不应改写首开日期"
            );
        }

        // 跨日恢复：次日首次打开且次日有日程 → 命中今日规则。
        add_event(
            &state,
            "次日会议",
            local_ms(2027, 5, 11, 12, 0, 0),
            local_ms(2027, 5, 11, 13, 0, 0),
        );
        let day2 = local_ms(2027, 5, 11, 10, 0, 0);
        let next_day = evaluate_home_at(&state, ProactiveTrigger::HomeOpen, day2)
            .await
            .expect("求值失败");
        let matched = widgets(&next_day);
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].instance_id, "builtin-schedule.home:today_day");
        assert_eq!(matched[0].props["date"], "2027-05-11");
        assert_eq!(
            matched[0].props["occurrences"].as_array().unwrap()[0]["title"],
            "次日会议"
        );
        assert_eq!(stored_first_open(&state).as_deref(), Some("2027-05-11"));
    }

    #[tokio::test]
    async fn state_temp_session_user_counts_as_not_new_and_disabled_plugin_has_no_services() {
        use crate::store::models::{
            ChatRole, ConversationNode, MessageBlock, NodeOrigin, NodeStatus,
        };

        let state = test_state();
        let now = local_ms(2027, 5, 10, 10, 0, 0);
        assert!(is_new_user(&state).expect("判定失败"));

        let snapshot = state
            .temp_sessions
            .create_session(Some("临时会话"))
            .expect("创建临时会话失败");
        let user_node = ConversationNode {
            id: "tmp-user-1".into(),
            conversation_id: snapshot.conversation.id.clone(),
            parent_id: None,
            role: ChatRole::User,
            content: "你好".into(),
            reasoning_content: String::new(),
            status: NodeStatus::Complete,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: Vec::new(),
            blocks: Vec::<MessageBlock>::new(),
            process_items: Vec::new(),
            attachments: Vec::new(),
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at: now,
            updated_at: now,
            seq: 1,
        };
        state
            .temp_sessions
            .upsert_nodes_and_set_active(
                &snapshot.conversation.id,
                &[user_node],
                Some("tmp-user-1"),
            )
            .expect("写入临时用户节点失败");
        assert!(!is_new_user(&state).expect("判定失败"), "临时会话用户消息也算已发过");

        // 启用状态下诊断视图正确。
        let views = list_service_views(&state).expect("列出服务失败");
        assert_eq!(views.len(), 1);
        assert_eq!(views[0].id, "builtin-schedule.home");
        assert_eq!(views[0].plugin_id, "builtin-schedule");
        assert!(views[0].enabled);
        assert_eq!(
            views[0].data_keys,
            vec!["today", "tomorrow", "next", "overdue"]
        );
        assert_eq!(
            views[0].data_providers,
            vec![
                "schedule.occurrences",
                "schedule.next",
                "schedule.overdue"
            ]
        );
        assert_eq!(views[0].rule_count, 6);

        // 禁用内置日程：求值走 welcome(no_services)，诊断视图仍列出注册但 enabled=false。
        state
            .plugins
            .set_enabled(&state, "builtin-schedule", false)
            .await
            .expect("禁用日程失败");
        let disabled_state = evaluate_home_at(&state, ProactiveTrigger::Foreground, now)
            .await
            .expect("求值失败");
        assert_eq!(
            disabled_state,
            ProactiveHomeState::Welcome {
                reason: WelcomeReason::NoServices,
                generated_at: now,
                next_evaluation_at: None,
            }
        );
        let views = list_service_views(&state).expect("列出服务失败");
        assert_eq!(views.len(), 1);
        assert!(!views[0].enabled);

        // 重新启用恢复数据与规则（今日无数据且非首开 → idle）。
        state
            .plugins
            .set_enabled(&state, "builtin-schedule", true)
            .await
            .expect("重新启用失败");
        let restored = evaluate_home_at(&state, ProactiveTrigger::Foreground, now)
            .await
            .expect("求值失败");
        assert!(matches!(
            restored,
            ProactiveHomeState::Idle { service_count: 1, .. }
        ));
    }

    #[tokio::test]
    async fn integrated_evening_boundary_and_multi_hit_with_real_schedule_provider() {
        let state = test_state();
        insert_persisted_user(&state);
        // 明日有日程；今晚 18:30 有事件（用于 gap 规则）。
        add_event(
            &state,
            "明日日程",
            local_ms(2027, 5, 11, 12, 0, 0),
            local_ms(2027, 5, 11, 13, 0, 0),
        );
        add_event(
            &state,
            "今晚事件",
            local_ms(2027, 5, 10, 18, 30, 0),
            local_ms(2027, 5, 10, 19, 0, 0),
        );

        let before = local_ms(2027, 5, 10, 17, 59, 59);
        let state_before = evaluate_home_at(&state, ProactiveTrigger::Foreground, before)
            .await
            .expect("求值失败");
        let before_widgets = widgets(&state_before);
        let before_ids: Vec<&str> = before_widgets
            .iter()
            .map(|w| w.instance_id.as_str())
            .collect();
        assert!(
            !before_ids.contains(&"builtin-schedule.home:tomorrow_day"),
            "17:59:59 明日规则不触发: {before_ids:?}"
        );
        assert_eq!(stored_first_open(&state), None, "foreground 不写首开");

        // 18:00:00 首次 home_open：今日（今晚事件）+ 明日 + gap（30 分钟后事件）全部命中。
        let at = local_ms(2027, 5, 10, 18, 0, 0);
        let state_at = evaluate_home_at(&state, ProactiveTrigger::HomeOpen, at)
            .await
            .expect("求值失败");
        let matched = widgets(&state_at);
        let ids: Vec<&str> = matched.iter().map(|w| w.instance_id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "builtin-schedule.home:next_event",
                "builtin-schedule.home:today_day",
                "builtin-schedule.home:tomorrow_day",
            ]
        );
        let priorities: Vec<i32> = matched.iter().map(|w| w.priority).collect();
        assert_eq!(priorities, vec![40, 30, 20]);
        assert_eq!(matched[0].props["event"]["title"], "今晚事件");
        assert_eq!(matched[0].props["event"]["detail"], "今晚事件 detail");
        assert_eq!(matched[0].props["now"], at);
        assert_eq!(matched[1].props["date"], "2027-05-10");
        assert_eq!(matched[2].props["date"], "2027-05-11");
        assert_eq!(stored_first_open(&state).as_deref(), Some("2027-05-10"));
    }

    #[tokio::test]
    async fn integrated_reminder_deadline_and_overdue_with_real_schedule_provider() {
        use crate::schedule::{
            RepeatEnd, ScheduleInput, ScheduleKind, TriggerDateKind, TriggerSpec,
        };

        let state = test_state();
        insert_persisted_user(&state);
        let now = local_ms(2027, 5, 10, 17, 0, 0);
        let reminder_at = local_ms(2027, 5, 10, 17, 20, 0);
        let deadline_at = local_ms(2027, 5, 10, 17, 35, 0);
        let old_due_at = local_ms(2027, 5, 10, 16, 0, 0);

        crate::schedule::service::create_schedule(
            &state.db,
            &ScheduleInput {
                kind: ScheduleKind::Reminder,
                title: "吃药".to_string(),
                detail: String::new(),
                start_at: None,
                end_at: None,
                trigger: Some(TriggerSpec {
                    date_kind: TriggerDateKind::Absolute,
                    date_value: "2027-05-10".to_string(),
                    time_of_day: "17:20:00".to_string(),
                }),
                repeat_rule: None,
                reminder_methods: Vec::new(),
                subtasks: Vec::new(),
                extra_reminder: None,
            },
        )
        .expect("新增提醒失败");
        for (title, due_at) in [("提交周报", deadline_at), ("旧待办", old_due_at)] {
            crate::schedule::service::create_schedule(
                &state.db,
                &ScheduleInput {
                    kind: ScheduleKind::Todo,
                    title: title.to_string(),
                    detail: String::new(),
                    start_at: Some(now - 2 * 60 * MINUTE_MS),
                    end_at: Some(due_at),
                    trigger: None,
                    repeat_rule: None,
                    reminder_methods: Vec::new(),
                    subtasks: Vec::new(),
                    extra_reminder: None,
                },
            )
            .expect("新增待办失败");
        }
        // 周期待办的逾期实例同样进入逾期待办卡。
        crate::schedule::service::create_schedule(
            &state.db,
            &ScheduleInput {
                kind: ScheduleKind::Todo,
                title: "每日重复".to_string(),
                detail: String::new(),
                start_at: Some(local_ms(2027, 5, 8, 8, 0, 0)),
                end_at: Some(local_ms(2027, 5, 8, 9, 0, 0)),
                trigger: None,
                repeat_rule: Some(crate::schedule::RepeatRule {
                    kind: crate::schedule::RepeatKind::Daily,
                    unit: None,
                    interval: None,
                    end: RepeatEnd::Never,
                }),
                reminder_methods: Vec::new(),
                subtasks: Vec::new(),
                extra_reminder: None,
            },
        )
        .expect("新增重复待办失败");

        let state_now = evaluate_home_at(&state, ProactiveTrigger::Foreground, now)
            .await
            .expect("求值失败");
        let matched = widgets(&state_now);
        let ids: Vec<&str> = matched.iter().map(|w| w.instance_id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "builtin-schedule.home:reminder_due",
                "builtin-schedule.home:deadline_soon",
                "builtin-schedule.home:overdue_todos",
            ]
        );
        let priorities: Vec<i32> = matched.iter().map(|w| w.priority).collect();
        assert_eq!(priorities, vec![45, 38, 35]);
        assert_eq!(matched[0].props["reminder"]["title"], "吃药");
        assert_eq!(matched[0].props["reminder"]["startAt"], reminder_at);
        assert_eq!(matched[1].props["todo"]["title"], "提交周报");
        assert_eq!(matched[1].props["todo"]["endAt"], deadline_at);
        assert_eq!(matched[1].props["todo"]["isRecurring"], false);
        assert_eq!(matched[2].props["total"], 4);
        assert_eq!(matched[2].props["items"][0]["title"], "旧待办");
        assert_eq!(matched[2].props["items"][0]["endAt"], old_due_at);
        assert_eq!(matched[2].props["items"][1]["title"], "每日重复");
        assert_eq!(matched[2].props["items"][1]["isRecurring"], true);
        let ProactiveHomeState::Matched { next_evaluation_at, .. } = state_now else {
            unreachable!()
        };
        assert_eq!(next_evaluation_at, Some(reminder_at));

        // 截止时刻之后：截止卡退出，两条一次性待办与周期待办逾期实例都进入逾期列表（最近逾期在前）。
        let after_due = deadline_at + 1;
        let state_after = evaluate_home_at(&state, ProactiveTrigger::DataChange, after_due)
            .await
            .expect("求值失败");
        let matched = widgets(&state_after);
        let ids: Vec<&str> = matched.iter().map(|w| w.instance_id.as_str()).collect();
        assert!(!ids.contains(&"builtin-schedule.home:deadline_soon"));
        let overdue = matched
            .iter()
            .find(|widget| widget.instance_id == "builtin-schedule.home:overdue_todos")
            .expect("应命中逾期待办卡");
        assert_eq!(overdue.props["total"], 5);
        assert_eq!(overdue.props["items"][0]["title"], "提交周报");
        assert_eq!(overdue.props["items"][1]["title"], "旧待办");
        assert_eq!(overdue.props["items"][2]["title"], "每日重复");
        assert_eq!(overdue.props["items"][2]["isRecurring"], true);
    }
}
