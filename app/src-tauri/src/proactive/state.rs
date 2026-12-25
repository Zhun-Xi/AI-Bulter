//! 主动服务持久化状态与本地时间工具。
//!
//! 「今天首次打开」只记录本地日期到 `app_settings.proactive.first_home_open_date`，
//! 且只有 `trigger = home_open` 会检查/写入；其它触发不改变首开标记。

use chrono::{Datelike, Days, Local, NaiveDate, TimeZone};

use crate::error::AppResult;
use crate::proactive::contract::ProactiveTrigger;
use crate::store::db::Database;
use crate::store::settings_store;

pub const FIRST_HOME_OPEN_DATE_KEY: &str = "proactive.first_home_open_date";

/// 毫秒时间戳 → 本地日期（不使用 UTC 日期）。
pub fn local_date_of_millis(millis: i64) -> NaiveDate {
    Local
        .timestamp_millis_opt(millis)
        .earliest()
        .map(|value| value.date_naive())
        .unwrap_or_else(|| {
            NaiveDate::from_ymd_opt(1970, 1, 1).expect("纪元日期必然存在")
        })
}

pub fn next_local_date(date: NaiveDate) -> NaiveDate {
    // `NaiveDate` 的日历加法不依赖时区；用 chrono Days 便于处理月末/闰年。
    date.checked_add_days(Days::new(1)).unwrap_or(date)
}

pub fn format_local_date(date: NaiveDate) -> String {
    format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day())
}

/// 毫秒时间戳对应的本地 `YYYY-MM-DD`。
pub fn local_date_string(millis: i64) -> String {
    format_local_date(local_date_of_millis(millis))
}

/// 本地日期当天 00:00 的毫秒时间戳。
pub fn local_day_start_millis(date: NaiveDate) -> i64 {
    let midnight = date
        .and_hms_opt(0, 0, 0)
        .expect("零点时刻必然合法");
    crate::schedule::repeat::local_naive_to_millis(midnight)
}

/// 本地日期 + 当天毫秒偏移 → 毫秒时间戳（支持 `24:00` 落到次日零点）。
pub fn local_date_offset_millis(date: NaiveDate, offset_ms: i64) -> Option<i64> {
    if offset_ms < 0 {
        return None;
    }
    let days = offset_ms / crate::schedule::DAY_MS;
    let remainder = offset_ms % crate::schedule::DAY_MS;
    let hour = (remainder / crate::schedule::HOUR_MS) as u32;
    let minute = ((remainder % crate::schedule::HOUR_MS) / crate::schedule::MINUTE_MS) as u32;
    let days_u64 = u64::try_from(days).ok()?;
    let target_date = date.checked_add_days(Days::new(days_u64))?;
    let naive = target_date.and_hms_opt(hour, minute, 0)?;
    Some(crate::schedule::repeat::local_naive_to_millis(naive))
}

/// 按触发类型解析首开状态。
///
/// - 仅 `HomeOpen` 读取并可能写入 `proactive.first_home_open_date`；
/// - 其它触发一律返回 `false` 且不写库（`clock`/`foreground`/`data_change` 不消耗首开）。
/// - 同一本地日期第二次 `home_open` 返回 `false`；跨到新的本地日期返回 `true` 并更新。
/// - 读与写在同一个连接闭包内完成，避免并发 `home_open` 重复判定为首次。
pub fn resolve_first_open_today(
    db: &Database,
    trigger: ProactiveTrigger,
    now_ms: i64,
) -> AppResult<bool> {
    if trigger != ProactiveTrigger::HomeOpen {
        return Ok(false);
    }
    let today = local_date_string(now_ms);
    db.with_conn(|conn| {
        let stored = settings_store::get_setting(conn, FIRST_HOME_OPEN_DATE_KEY)?;
        if stored.as_deref() == Some(today.as_str()) {
            return Ok(false);
        }
        settings_store::set_setting(conn, FIRST_HOME_OPEN_DATE_KEY, &today)?;
        Ok(true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::migration;

    fn test_db() -> Database {
        let db = Database::open_in_memory().expect("内存库打开失败");
        db.with_conn(|conn| migration::run_migrations(conn))
            .expect("迁移失败");
        db
    }

    fn local_ms(year: i32, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> i64 {
        let date = NaiveDate::from_ymd_opt(year, month, day).expect("日期合法");
        let time = chrono::NaiveTime::from_hms_opt(hour, minute, second).expect("时刻合法");
        crate::schedule::repeat::local_naive_to_millis(date.and_time(time))
    }

    fn stored(db: &Database) -> Option<String> {
        db.with_conn(|conn| {
            settings_store::get_setting(conn, FIRST_HOME_OPEN_DATE_KEY)
        })
        .expect("读取设置失败")
    }

    #[test]
    fn first_open_only_home_open_checks_and_writes() {
        let db = test_db();
        let morning = local_ms(2027, 1, 5, 9, 0, 0);
        assert_eq!(stored(&db), None);

        for trigger in [
            ProactiveTrigger::Foreground,
            ProactiveTrigger::DataChange,
            ProactiveTrigger::Clock,
        ] {
            assert!(
                !resolve_first_open_today(&db, trigger, morning).expect("解析失败"),
                "{trigger:?} 不应视为首开"
            );
            assert_eq!(stored(&db), None, "{trigger:?} 不应写入首开日期");
        }

        assert!(resolve_first_open_today(&db, ProactiveTrigger::HomeOpen, morning).unwrap());
        assert_eq!(stored(&db).as_deref(), Some("2027-01-05"));

        // 同日后续进入首页不是首次，且不重复写（值保持不变）。
        let later = local_ms(2027, 1, 5, 20, 0, 0);
        assert!(!resolve_first_open_today(&db, ProactiveTrigger::HomeOpen, later).unwrap());
        assert_eq!(stored(&db).as_deref(), Some("2027-01-05"));
    }

    #[test]
    fn first_open_recovers_on_next_local_day() {
        let db = test_db();
        let day1 = local_ms(2027, 1, 5, 23, 59, 59);
        let day2 = local_ms(2027, 1, 6, 0, 0, 0);
        assert!(resolve_first_open_today(&db, ProactiveTrigger::HomeOpen, day1).unwrap());
        assert_eq!(stored(&db).as_deref(), Some("2027-01-05"));

        // 跨日后的首次 home_open 恢复触发并覆盖日期。
        assert!(resolve_first_open_today(&db, ProactiveTrigger::HomeOpen, day2).unwrap());
        assert_eq!(stored(&db).as_deref(), Some("2027-01-06"));
        assert!(!resolve_first_open_today(&db, ProactiveTrigger::HomeOpen, day2).unwrap());
    }

    #[test]
    fn local_date_helpers_use_local_day_boundaries() {
        let date = NaiveDate::from_ymd_opt(2027, 1, 5).unwrap();
        let next = next_local_date(date);
        assert_eq!(format_local_date(next), "2027-01-06");
        let start = local_day_start_millis(date);
        let next_start = local_day_start_millis(next);
        assert!(next_start > start);
        assert_eq!(local_date_string(start), "2027-01-05");
        assert_eq!(local_date_string(next_start - 1), "2027-01-05");
        assert_eq!(local_date_string(next_start), "2027-01-06");

        // 18:00 与 24:00 本地偏移。
        assert_eq!(
            local_date_offset_millis(date, 18 * crate::schedule::HOUR_MS),
            Some(local_ms(2027, 1, 5, 18, 0, 0))
        );
        assert_eq!(
            local_date_offset_millis(date, crate::schedule::DAY_MS),
            Some(next_start)
        );
    }
}
