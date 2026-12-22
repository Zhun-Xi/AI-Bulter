//! 内置 provider：把工具定义、审批策略、执行入口、提示词段落收在同一个模块里。
//!
//! 每个 provider 一个文件，导出：
//! - `tool_definitions()`：工具定义（含 exposure / approval / stop_turn_on_success）；
//! - `prompt_sections()`：它向系统提示词贡献的段落；
//! - `execute()`：进程内执行入口。
//!
//! 新增内置能力 = 新建一个文件 + 在 `PROVIDERS` 与 `prompt_sections` 里各加一行，
//! 不需要再动 `agent` 层。这是本次重构要消除的核心债。

pub mod echo;
pub mod memory;
pub mod schedule;
pub mod tool_search;
pub mod ui;

use crate::prompt::section::PromptSection;

/// 收集所有内置 provider 的提示词段落。
///
/// 每个 provider 都回答「你有几段」，没有段落的显式返回空切片——这样新增 provider 时
/// 必须在本函数里加一行，不会因为遗忘而静默丢掉它的提示词。
pub fn prompt_sections() -> Vec<PromptSection> {
    let mut sections = Vec::new();
    sections.extend(memory::prompt_sections());
    sections.extend(schedule::prompt_sections());
    sections.extend(ui::prompt_sections());
    sections.extend(echo::prompt_sections());
    sections.extend(tool_search::prompt_sections());
    sections
}
