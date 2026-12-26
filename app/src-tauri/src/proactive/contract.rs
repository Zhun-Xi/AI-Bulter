//! 主动服务对外 DTO 与触发类型（IPC camelCase，对齐落地方案 §4.5 与前端 `types/domain.ts`）。
//!
//! 注册契约（`ProactiveServiceRegistration` / `ProactiveCondition` / `WidgetActivation` 等）
//! 由插件层 `plugin::contract` 提供；本模块只承载求值输出与诊断视图类型。

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::plugin::contract::WidgetSize;

/// 首页求值触发类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProactiveTrigger {
    HomeOpen,
    Foreground,
    DataChange,
    Clock,
}

impl ProactiveTrigger {
    pub const fn as_str(self) -> &'static str {
        match self {
            ProactiveTrigger::HomeOpen => "home_open",
            ProactiveTrigger::Foreground => "foreground",
            ProactiveTrigger::DataChange => "data_change",
            ProactiveTrigger::Clock => "clock",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "home_open" => Some(ProactiveTrigger::HomeOpen),
            "foreground" => Some(ProactiveTrigger::Foreground),
            "data_change" => Some(ProactiveTrigger::DataChange),
            "clock" => Some(ProactiveTrigger::Clock),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WelcomeReason {
    NewUser,
    NoServices,
}

/// 首页三态 DTO（serde 以 `state` 作标签，字段 camelCase）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ProactiveHomeState {
    #[serde(rename_all = "camelCase")]
    Welcome {
        reason: WelcomeReason,
        generated_at: i64,
        next_evaluation_at: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    Idle {
        service_count: usize,
        generated_at: i64,
        next_evaluation_at: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    Matched {
        service_count: usize,
        widgets: Vec<MatchedWidget>,
        generated_at: i64,
        next_evaluation_at: Option<i64>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchedWidget {
    pub instance_id: String,
    pub service_id: String,
    pub service_name: String,
    pub plugin_id: String,
    pub rule_id: String,
    #[serde(rename = "type")]
    pub widget_type: String,
    pub size: WidgetSize,
    pub priority: i32,
    pub props: Value,
}

/// 日程数据提供者返回条目，同时供小组件渲染与规则求值。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProactiveScheduleItem {
    pub occurrence_id: String,
    pub schedule_id: String,
    pub kind: String,
    pub title: String,
    pub detail: String,
    pub start_at: i64,
    pub end_at: Option<i64>,
    pub status: String,
    pub subtasks_total: usize,
    pub subtasks_done: usize,
    /// 是否由重复规则展开；重复待办勾选完成时需携带本次 startAt。
    #[serde(default)]
    pub is_recurring: bool,
}

/// 管理/诊断视图：注册摘要与当前启用状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProactiveServiceView {
    pub id: String,
    pub plugin_id: String,
    pub name: String,
    pub description: String,
    pub enabled: bool,
    pub data_keys: Vec<String>,
    pub data_providers: Vec<String>,
    pub rule_count: usize,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin::contract::WidgetSize;
    use serde_json::json;

    #[test]
    fn home_state_serializes_three_states_camel_case() {
        let welcome = ProactiveHomeState::Welcome {
            reason: WelcomeReason::NewUser,
            generated_at: 100,
            next_evaluation_at: None,
        };
        assert_eq!(
            serde_json::to_value(&welcome).unwrap(),
            json!({
                "state": "welcome",
                "reason": "new_user",
                "generatedAt": 100,
                "nextEvaluationAt": null
            })
        );

        let idle = ProactiveHomeState::Idle {
            service_count: 1,
            generated_at: 200,
            next_evaluation_at: Some(300),
        };
        assert_eq!(
            serde_json::to_value(&idle).unwrap(),
            json!({
                "state": "idle",
                "serviceCount": 1,
                "generatedAt": 200,
                "nextEvaluationAt": 300
            })
        );

        let matched = ProactiveHomeState::Matched {
            service_count: 2,
            widgets: vec![MatchedWidget {
                instance_id: "svc:w".into(),
                service_id: "svc".into(),
                service_name: "服务".into(),
                plugin_id: "plugin".into(),
                rule_id: "rule".into(),
                widget_type: "schedule_event".into(),
                size: WidgetSize::TwoByOne,
                priority: 40,
                props: json!({ "now": 1 }),
            }],
            generated_at: 400,
            next_evaluation_at: Some(500),
        };
        let value = serde_json::to_value(&matched).unwrap();
        assert_eq!(value["state"], "matched");
        assert_eq!(value["serviceCount"], 2);
        assert_eq!(value["generatedAt"], 400);
        assert_eq!(value["widgets"][0]["instanceId"], "svc:w");
        assert_eq!(value["widgets"][0]["type"], "schedule_event");
        assert_eq!(value["widgets"][0]["size"], "2x1");
        assert_eq!(value["widgets"][0]["priority"], 40);
    }

    #[test]
    fn builtin_schedule_item_round_trips_and_null_end_stays_present() {
        let item = ProactiveScheduleItem {
            occurrence_id: "s1:1000".into(),
            schedule_id: "s1".into(),
            kind: "reminder".into(),
            title: "提醒".into(),
            detail: "备注".into(),
            start_at: 1000,
            end_at: None,
            status: "open".into(),
            subtasks_total: 2,
            subtasks_done: 1,
            is_recurring: true,
        };
        let value = serde_json::to_value(&item).unwrap();
        assert_eq!(value["occurrenceId"], "s1:1000");
        assert_eq!(value["scheduleId"], "s1");
        assert!(value["endAt"].is_null());
        assert_eq!(value["subtasksTotal"], 2);
        assert_eq!(value["isRecurring"], true);
        let parsed: ProactiveScheduleItem = serde_json::from_value(value).unwrap();
        assert_eq!(parsed, item);
    }

    #[test]
    fn trigger_and_service_view_wire_shapes() {
        assert_eq!(
            serde_json::to_value(ProactiveTrigger::HomeOpen).unwrap(),
            json!("home_open")
        );
        assert_eq!(ProactiveTrigger::parse("data_change"), Some(ProactiveTrigger::DataChange));
        assert_eq!(ProactiveTrigger::parse("bogus"), None);

        let view = ProactiveServiceView {
            id: "builtin-schedule.home".into(),
            plugin_id: "builtin-schedule".into(),
            name: "日程主动服务".into(),
            description: "描述".into(),
            enabled: true,
            data_keys: vec!["today".into(), "tomorrow".into(), "next".into()],
            data_providers: vec![
                "schedule.occurrences".into(),
                "schedule.next".into(),
            ],
            rule_count: 3,
        };
        let value = serde_json::to_value(view).unwrap();
        assert_eq!(value["pluginId"], "builtin-schedule");
        assert_eq!(value["dataKeys"], json!(["today", "tomorrow", "next"]));
        assert_eq!(value["dataProviders"], json!(["schedule.occurrences", "schedule.next"]));
        assert_eq!(value["ruleCount"], 3);
        assert_eq!(value["enabled"], true);
    }
}
