//! 主动服务模块：数据需求解析、条件求值、聚合、三态、首开状态与诊断视图。
//!
//! 注册契约来自 `plugin::contract`；本模块只负责宿主侧求值与状态管理。

pub mod contract;
pub mod evaluator;
pub mod matcher;
pub mod state;

pub use contract::{
    MatchedWidget, ProactiveHomeState, ProactiveScheduleItem, ProactiveServiceView,
    ProactiveTrigger, WelcomeReason,
};
pub use matcher::{
    DataResolver, evaluate_home_at, evaluate_proactive, is_new_user, list_service_views,
    resolve_home_now, resolve_props,
};
pub use state::{
    FIRST_HOME_OPEN_DATE_KEY, local_date_of_millis, local_date_string, local_day_start_millis,
    resolve_first_open_today,
};
