//! 插件层：契约、宿主与内置插件装配。

pub mod builtin;
pub mod contract;
pub mod host;

pub use host::PluginHost;
