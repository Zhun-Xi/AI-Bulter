//! 平台能力判定：集中回答「当前平台允许哪些工具传输 / 来源」。
//!
//! 不把平台判断散在各模块里写 `cfg!(target_os = ...)`：
//! - stdio MCP 只在桌面端开放（手机沙箱没有通用子进程运行时）；
//! - 脚本插件目前只对移动端开放（按产品拍板口径）。

/// 平台能力快照，可显式传入任意平台用于单元测试。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlatformSupport {
    pub is_mobile: bool,
}

impl PlatformSupport {
    /// 编译期当前目标平台。
    pub const fn current() -> Self {
        Self {
            is_mobile: cfg!(target_os = "android") || cfg!(target_os = "ios"),
        }
    }

    /// 测试用的移动端构造。
    pub const fn mobile() -> Self {
        Self { is_mobile: true }
    }

    /// 测试用的桌面端构造。
    pub const fn desktop() -> Self {
        Self { is_mobile: false }
    }

    /// stdio 本地 MCP 是否可用。
    pub const fn stdio_supported(self) -> bool {
        !self.is_mobile
    }

    /// 脚本插件工具来源是否开放。
    pub const fn script_plugins_supported(self) -> bool {
        self.is_mobile
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_capabilities_follow_mobile_flag() {
        assert!(PlatformSupport::mobile().script_plugins_supported());
        assert!(!PlatformSupport::mobile().stdio_supported());
        assert!(PlatformSupport::desktop().stdio_supported());
        assert!(!PlatformSupport::desktop().script_plugins_supported());
    }
}
