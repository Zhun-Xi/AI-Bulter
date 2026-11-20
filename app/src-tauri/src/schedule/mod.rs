//! 阶段三预留：日程统一模型。
//!
//! `source_id` + `external_id` 是汇总与回写外部日历的关键，阶段三接入外部日历时
//! 不修改本结构。本阶段只定义类型，不写业务逻辑。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScheduleStatus {
    Pending,
    Active,
    Done,
    Cancelled,
}

impl ScheduleStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            ScheduleStatus::Pending => "pending",
            ScheduleStatus::Active => "active",
            ScheduleStatus::Done => "done",
            ScheduleStatus::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleItem {
    pub id: String,
    pub title: String,
    pub start_at: i64,
    pub end_at: Option<i64>,
    pub is_all_day: bool,
    /// RFC 5545 重复规则。
    pub rrule: Option<String>,
    /// "local" / "system_calendar" / "alarm" / "note" / "plugin.xxx"
    pub source_id: String,
    pub external_id: Option<String>,
    pub status: ScheduleStatus,
    pub linked_memory_ids: Vec<String>,
}
