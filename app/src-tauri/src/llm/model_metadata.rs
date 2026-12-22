//! 模型元信息的 5 层决策。
//!
//! 优先级从高到低：
//!
//! 1. **用户自定义** —— 由调用方（设置对话框）负责：已保存或用户碰过的字段不覆盖。
//! 2. **网关 `{base_url}/models`** —— 声明完整时直接采用，不再联网。
//! 3. **云端公共端点**（当前是 HuggingFace）—— 只补第 2 层缺的字段。
//! 4. **软件缓存 > 内置数据** —— 缓存先于内置表。
//! 5. **硬安全值** —— 不思考、窗口 65536、只支持文本输入。
//!
//! 关键语义：合并是**逐字段**的，不是逐来源。网关只声明了上下文窗口时，
//! 输出上限与输入模态仍然继续往下取；每一层只填自己空着的那些字段。
//!
//! 另一条约束：**没探到就不编造**。`max_output_tokens` 落不到任何来源时保持
//! `None`（界面留空由用户填），而不是塞一个看似合理的数字。

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session::now_millis;
use crate::store::model_metadata_store::CachedModelMetadata;

/// 第 5 层的上下文窗口安全值，与厂商层/迁移默认值保持一致。
pub const SAFE_CONTEXT_WINDOW: i64 = 65536;

/// 输入类型白名单与展示顺序。与 `commands::model_config::ALL_INPUT_TYPES` 同源。
pub const ALL_INPUT_TYPES: [&str; 5] = ["text", "image", "video", "audio", "pdf"];

pub const SOURCE_GATEWAY: &str = "gateway";
pub const SOURCE_HUGGING_FACE: &str = "huggingFace";
pub const SOURCE_CACHE: &str = "cache";
pub const SOURCE_BUILTIN: &str = "builtin";
pub const SOURCE_SAFETY: &str = "safetyDefault";

const HF_BASE: &str = "https://huggingface.co";

/// 网关 `{base_url}/models` 已经声明到的元信息（本模块的输入）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayMetadata {
    pub context_window: Option<i64>,
    pub max_output_tokens: Option<i64>,
    pub input_modalities: Vec<String>,
}

/// 解析结果。每个字段都带来源，供界面标注「这个数字是哪来的」。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedModelMetadata {
    pub model_id: String,
    pub context_window: i64,
    pub context_window_source: String,
    pub max_output_tokens: Option<i64>,
    pub max_output_tokens_source: Option<String>,
    pub input_types: Vec<String>,
    pub input_types_source: String,
    pub supports_reasoning: bool,
    pub supports_reasoning_source: String,
    /// 探测到的推理参数方言（`openai` / `deepseek` / …）。
    ///
    /// 「能思考」和「用哪个字段表达强度」是两件事：没有方言时即便勾了档位也发不出参数，
    /// 界面上看起来就是「没启用」。因此在支持思考但方言未知时保持 `None`，由用户手选。
    pub reasoning_dialect: Option<String>,
    pub reasoning_dialect_source: Option<String>,
    /// HuggingFace 命中时解析到的仓库名，供界面显示数据出处。
    pub huggingface_repo: Option<String>,
    /// 本次是否真的发起过 HuggingFace 探测（网关已完整时为 false）。
    pub probed_remote: bool,
    /// 落到第 5 层安全值的字段名，界面据此提示「未探测到」。
    pub safety_fallbacks: Vec<String>,
    /// 云端探测到的原始模态（可能含本应用表达不了的 `audio`），仅用于展示。
    pub detected_modalities: Vec<String>,
}

/// 一次解析的完整产物。
pub struct Resolution {
    pub metadata: ResolvedModelMetadata,
    /// 值得写入缓存的部分：只在网关或 HuggingFace 真的提供了字段时存在。
    /// 写安全值进缓存会让下一次解析误以为「已经探测过」。
    pub cache_entry: Option<CachedModelMetadata>,
}

/// 一层的候选值；`None` / 空表示「这一层对此字段没有意见」。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Candidate {
    context_window: Option<i64>,
    max_output_tokens: Option<i64>,
    input_types: Vec<String>,
    supports_reasoning: Option<bool>,
    reasoning_dialect: Option<String>,
}

impl Candidate {
    fn is_empty(&self) -> bool {
        self.context_window.is_none()
            && self.max_output_tokens.is_none()
            && self.input_types.is_empty()
            && self.supports_reasoning.is_none()
            && self.reasoning_dialect.is_none()
    }
}

/// 只补空缺，不覆盖已有值。
fn merge_into(target: &mut Candidate, source: &Candidate) {
    if target.context_window.is_none() {
        target.context_window = source.context_window;
    }
    if target.max_output_tokens.is_none() {
        target.max_output_tokens = source.max_output_tokens;
    }
    if target.input_types.is_empty() {
        target.input_types.clone_from(&source.input_types);
    }
    if target.supports_reasoning.is_none() {
        target.supports_reasoning = source.supports_reasoning;
    }
    if target.reasoning_dialect.is_none() {
        target.reasoning_dialect.clone_from(&source.reasoning_dialect);
    }
}

/// 累加器：值 + 每个字段各自的来源层。
#[derive(Debug, Default)]
struct Accumulator {
    value: Candidate,
    context_source: Option<&'static str>,
    output_source: Option<&'static str>,
    input_source: Option<&'static str>,
    reasoning_source: Option<&'static str>,
    dialect_source: Option<&'static str>,
}

impl Accumulator {
    fn absorb(&mut self, other: &Candidate, source: &'static str) {
        if self.value.context_window.is_none()
            && let Some(value) = other.context_window
        {
            self.value.context_window = Some(value);
            self.context_source = Some(source);
        }
        if self.value.max_output_tokens.is_none()
            && let Some(value) = other.max_output_tokens
        {
            self.value.max_output_tokens = Some(value);
            self.output_source = Some(source);
        }
        if self.value.input_types.is_empty() && !other.input_types.is_empty() {
            self.value.input_types.clone_from(&other.input_types);
            self.input_source = Some(source);
        }
        if self.value.supports_reasoning.is_none()
            && let Some(value) = other.supports_reasoning
        {
            self.value.supports_reasoning = Some(value);
            self.reasoning_source = Some(source);
        }
        if self.value.reasoning_dialect.is_none()
            && let Some(value) = other.reasoning_dialect.as_ref()
        {
            self.value.reasoning_dialect = Some(value.clone());
            self.dialect_source = Some(source);
        }
    }
}

/// 把模型名归一成可比较的键：小写、去空白。
pub fn normalize_model_key(model_id: &str) -> String {
    model_id.trim().to_ascii_lowercase()
}

/// 从模型名里取出用于 HuggingFace 检索的词：丢掉厂商前缀，只留仓库名部分。
fn search_key(model_id: &str) -> String {
    let leaf = model_id.rsplit('/').next().unwrap_or(model_id);
    normalize_name(leaf)
}

/// 小写化，并把除字母数字、点、斜杠以外的字符压成单个连字符。
fn normalize_name(raw: &str) -> String {
    let mut normalized = String::with_capacity(raw.len());
    let mut last_was_dash = false;
    for character in raw.chars() {
        let character = character.to_ascii_lowercase();
        if character.is_ascii_alphanumeric() || character == '.' || character == '/' {
            normalized.push(character);
            last_was_dash = false;
        } else if !last_was_dash {
            normalized.push('-');
            last_was_dash = true;
        }
    }
    normalized.trim_matches('-').to_string()
}

/// 只保留白名单内的输入类型，并按展示顺序排列。
pub fn normalize_input_types(raw: &[String]) -> Vec<String> {
    ALL_INPUT_TYPES
        .iter()
        .filter(|wanted| {
            raw.iter()
                .any(|value| value.trim().eq_ignore_ascii_case(wanted))
        })
        .map(|wanted| (*wanted).to_string())
        .collect()
}

/// 编辑距离相似度，用于给检索结果排序。
fn similarity(left: &str, right: &str) -> f64 {
    let a: Vec<char> = left.chars().collect();
    let b: Vec<char> = right.chars().collect();
    if a.is_empty() || b.is_empty() {
        return if a.len() == b.len() { 1.0 } else { 0.0 };
    }
    let mut previous: Vec<usize> = (0..=b.len()).collect();
    let mut current = vec![0usize; b.len() + 1];
    for i in 1..=a.len() {
        current[0] = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            current[j] = (previous[j] + 1)
                .min(current[j - 1] + 1)
                .min(previous[j - 1] + cost);
        }
        std::mem::swap(&mut previous, &mut current);
    }
    1.0 - (previous[b.len()] as f64) / (a.len().max(b.len()) as f64)
}

// ---------------------------------------------------------------------------
// 第 2 层：网关
// ---------------------------------------------------------------------------

fn gateway_candidate(gateway: &GatewayMetadata) -> Candidate {
    Candidate {
        context_window: gateway.context_window.filter(|value| *value > 0),
        max_output_tokens: gateway.max_output_tokens.filter(|value| *value > 0),
        input_types: normalize_input_types(&gateway.input_modalities),
        // `/models` 里没有「是否支持思考」这个概念，这一层不表态。
        supports_reasoning: None,
        reasoning_dialect: None,
    }
}

/// 网关声明是否已完整：三个字段齐全才认为「不用再往下问云端」。
fn gateway_is_complete(gateway: &GatewayMetadata) -> bool {
    gateway.context_window.is_some_and(|value| value > 0)
        && gateway.max_output_tokens.is_some_and(|value| value > 0)
        && !gateway.input_modalities.is_empty()
}

// ---------------------------------------------------------------------------
// 第 4 层：缓存与内置数据
// ---------------------------------------------------------------------------

fn cached_candidate(cached: &CachedModelMetadata) -> Candidate {
    Candidate {
        context_window: cached.context_window.filter(|value| *value > 0),
        max_output_tokens: cached.max_output_tokens.filter(|value| *value > 0),
        input_types: normalize_input_types(&cached.input_types),
        supports_reasoning: cached.supports_reasoning,
        reasoning_dialect: cached.reasoning_dialect.clone(),
    }
}

/// 缓存是否已足够完整，不必再问云端。
///
/// 这一步很关键：没有它每次「拉取模型」都会把每个模型重新探测一遍。
/// `supports_reasoning` 参与判定，是为了让 0016 之前写入的老缓存行
/// （这一列是 NULL）自动补探一次并回填方言。
fn cached_is_complete(cached: &CachedModelMetadata) -> bool {
    cached.context_window.is_some_and(|value| value > 0)
        && !cached.input_types.is_empty()
        && cached.supports_reasoning.is_some()
}

/// 内置数据：按家族名锚定的常见规格。只覆盖「闭源、云端端点查不到」的那几家，
/// 开放权重模型应该由第 3 层给出真实值，不该靠这里猜。
struct BuiltinAnchor {
    needle: &'static str,
    context_window: i64,
    image: bool,
}

const BUILTIN_ANCHORS: &[BuiltinAnchor] = &[
    BuiltinAnchor {
        needle: "gpt-4.1",
        context_window: 1_047_576,
        image: true,
    },
    BuiltinAnchor {
        needle: "gpt-4o",
        context_window: 128_000,
        image: true,
    },
    BuiltinAnchor {
        needle: "gpt-3.5",
        context_window: 16_385,
        image: false,
    },
    BuiltinAnchor {
        needle: "claude",
        context_window: 200_000,
        image: true,
    },
    BuiltinAnchor {
        needle: "gemini",
        context_window: 1_048_576,
        image: true,
    },
];

/// 名称里出现这些片段时，认为支持图片输入。
const BUILTIN_IMAGE_NEEDLES: [&str; 3] = ["omni", "vision", "vl"];

/// 内置的思考能力规则：名称命中即认为支持思考。
///
/// 只收录「请求体字段已经确定」的家族——认不出方言时给 `None`，
/// 界面上仍会显示「支持思考」，但不会擅自发一个对方可能不认识的字段。
struct BuiltinReasoning {
    needle: &'static str,
    /// 该家族惯用的请求体方言；`None` = 支持思考但方言未知。
    dialect: Option<&'static str>,
}

const BUILTIN_REASONING: &[BuiltinReasoning] = &[
    // gpt-oss 接受 `reasoning_effort`，与内置 openai 方言一致。
    BuiltinReasoning {
        needle: "gpt-oss",
        dialect: Some("openai"),
    },
    // DeepSeek R1 / V4.x：`thinking` 开关 + `reasoning_effort` 强度。
    BuiltinReasoning {
        needle: "deepseek-r1",
        dialect: Some("deepseek"),
    },
    BuiltinReasoning {
        needle: "deepseek-reasoner",
        dialect: Some("deepseek"),
    },
    BuiltinReasoning {
        needle: "deepseek-v4",
        dialect: Some("deepseek"),
    },
    // Qwen 的 QwQ/QvQ 用模板变量控制思考，请求体字段各家网关不同，不指定方言。
    BuiltinReasoning {
        needle: "qwq",
        dialect: None,
    },
    BuiltinReasoning {
        needle: "qvq",
        dialect: None,
    },
];

fn builtin_candidate(model_id: &str) -> Candidate {
    let name = normalize_model_key(model_id);
    let mut candidate = Candidate::default();

    // 名称里显式写了容量（如 `moonshot-v1-8k`）优先于家族锚点。
    candidate.context_window = capacity_from_name(&name).or_else(|| {
        BUILTIN_ANCHORS
            .iter()
            .find(|anchor| name.contains(anchor.needle))
            .map(|anchor| anchor.context_window)
    });

    let image_from_anchor = BUILTIN_ANCHORS
        .iter()
        .find(|anchor| name.contains(anchor.needle))
        .is_some_and(|anchor| anchor.image);
    let image_from_name = BUILTIN_IMAGE_NEEDLES.iter().any(|needle| name.contains(needle));
    if image_from_anchor || image_from_name {
        candidate.input_types = vec!["text".to_string(), "image".to_string()];
    }

    // 思考能力按家族名判断；方言明确时才写 `reasoning_dialect`。
    if let Some(rule) = BUILTIN_REASONING.iter().find(|rule| name.contains(rule.needle)) {
        candidate.supports_reasoning = Some(true);
        candidate.reasoning_dialect = rule.dialect.map(str::to_string);
    }

    candidate
}

/// 从名称里解析显式容量：`8k` / `128k` / `1m`。
///
/// 单位必须紧跟数字，且其后不能还是字母（避免把 `8bit` 当成容量）；
/// 末尾纯数字（如 `deepseek-v4.1-flash-1214` 的 `1214`）不算容量。
fn capacity_from_name(name: &str) -> Option<i64> {
    let bytes = name.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if !bytes[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        let start = index;
        let mut seen_dot = false;
        while index < bytes.len() && (bytes[index].is_ascii_digit() || (bytes[index] == b'.' && !seen_dot))
        {
            if bytes[index] == b'.' {
                seen_dot = true;
            }
            index += 1;
        }
        if index >= bytes.len() {
            continue;
        }
        let followed_by_letter = bytes
            .get(index + 1)
            .is_some_and(u8::is_ascii_alphabetic);
        if followed_by_letter {
            continue;
        }
        let multiplier = match bytes[index].to_ascii_lowercase() {
            b'k' => 1024.0,
            b'm' => 1024.0 * 1024.0,
            _ => continue,
        };
        let Ok(amount) = name[start..index].parse::<f64>() else {
            continue;
        };
        if amount <= 0.0 {
            continue;
        }
        return Some((amount * multiplier).round() as i64);
    }
    None
}

// ---------------------------------------------------------------------------
// 第 3 层：HuggingFace
// ---------------------------------------------------------------------------

/// HuggingFace 侧扫描关注这些键：既能判模态，也能取上下文。
const TRACKED_KEYS: [&str; 11] = [
    "vision_config",
    "audio_config",
    "image_token_id",
    "image_token_index",
    "video_token_id",
    "video_token_index",
    "audio_token_index",
    "num_mel_bins",
    "max_position_embeddings",
    "max_output_tokens",
    "model_max_length",
];

#[derive(Debug, Clone, PartialEq, Eq)]
struct KeyHit {
    key: String,
    path: String,
    value: Option<i64>,
}

fn is_tracked_key(key: &str) -> bool {
    TRACKED_KEYS.contains(&key)
}

fn scan_keys(value: &Value, path: &mut String, depth: usize, hits: &mut Vec<KeyHit>) {
    if depth > 6 {
        return;
    }
    match value {
        Value::Object(object) => {
            for (key, child) in object {
                let mark = path.len();
                if !path.is_empty() {
                    path.push('.');
                }
                path.push_str(key);
                if is_tracked_key(key) {
                    hits.push(KeyHit {
                        key: key.clone(),
                        path: path.clone(),
                        value: child.as_i64(),
                    });
                }
                scan_keys(child, path, depth + 1, hits);
                path.truncate(mark);
            }
        }
        Value::Array(items) => {
            for (index, child) in items.iter().enumerate() {
                let mark = path.len();
                path.push_str(&format!("[{index}]"));
                scan_keys(child, path, depth + 1, hits);
                path.truncate(mark);
            }
        }
        _ => {}
    }
}

/// 上下文窗口的取值优先级。
///
/// 多模态模型的 config 里同时有 `text_config`（真正的语言模型）和
/// `talker_config` / `vision_config` / `audio_config` 等旁支，取错会量级全错；
/// 这里让语言模型那一路优先，旁支排最后。
fn context_priority(path: &str) -> i32 {
    let path = path.to_ascii_lowercase();
    if path.starts_with("text_config.") {
        100
    } else if path.contains("thinker") && path.contains("text_config") {
        95
    } else if path.contains("llm") || path.contains("language") || path.contains("decoder") {
        90
    } else if !path.contains('.') {
        80
    } else if path.contains("talker")
        || path.contains("vision")
        || path.contains("audio")
        || path.contains("codec")
        || path.contains("vocoder")
        || path.contains("tts")
        || path.contains("encoder")
    {
        10
    } else {
        50
    }
}

fn pick_context_window(hits: &[KeyHit], tokenizer: Option<&Value>) -> Option<i64> {
    let mut ranked: Vec<&KeyHit> = hits
        .iter()
        .filter(|hit| hit.key == "max_position_embeddings" && hit.value.is_some_and(|v| v > 0))
        .collect();
    ranked.sort_by(|left, right| {
        context_priority(&right.path)
            .cmp(&context_priority(&left.path))
            .then_with(|| right.value.cmp(&left.value))
    });
    if let Some(value) = ranked.first().and_then(|hit| hit.value) {
        return Some(value);
    }
    tokenizer
        .and_then(|value| value.get("model_max_length"))
        .and_then(Value::as_i64)
        .filter(|value| *value > 0)
}

/// 解析 `≥ 256K` / `256k` / `131072` 这类写法。
///
/// 无单位时要求数值不小于 1024，避免把文档里的版本号（`V4.1`）当成输出上限。
fn parse_amount_with_unit(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if !bytes[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        let start = index;
        let mut seen_dot = false;
        while index < bytes.len() && (bytes[index].is_ascii_digit() || (bytes[index] == b'.' && !seen_dot))
        {
            if bytes[index] == b'.' {
                seen_dot = true;
            }
            index += 1;
        }
        let Ok(amount) = text[start..index].parse::<f64>() else {
            continue;
        };
        let mut unit_at = index;
        while unit_at < bytes.len() && bytes[unit_at] == b' ' {
            unit_at += 1;
        }
        let multiplier = match bytes.get(unit_at).map(u8::to_ascii_lowercase) {
            Some(b'k') => Some(1024.0),
            Some(b'm') => Some(1024.0 * 1024.0),
            _ => None,
        };
        if let Some(multiplier) = multiplier {
            let value = (amount * multiplier).round() as i64;
            if value > 0 {
                return Some(value);
            }
        } else if amount >= 1024.0 {
            return Some(amount.round() as i64);
        }
    }
    None
}

/// 从 README 的推荐参数表里取 `max_tokens`。
///
/// HuggingFace 没有「最大输出」这个 schema 字段，`generation_config.json` 也经常
/// 整个不存在；README 里的文档表是唯一线索，因此这里取不到就保持 `None`。
fn parse_readme_max_tokens(readme: &str) -> Option<i64> {
    for line in readme.lines() {
        let lower = line.to_ascii_lowercase();
        let Some(position) = lower.find("max_tokens") else {
            continue;
        };
        let rest = &line[position + "max_tokens".len()..];
        if let Some(value) = parse_amount_with_unit(rest) {
            return Some(value);
        }
    }
    None
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// 从 chat template 判断是否支持思考，以及该用哪种请求体方言。
///
/// 各家的「思考开关」都以模板变量的形式暴露出来，实测两类标记最可靠：
///
/// * `reasoning_effort`：就是 OpenAI 方言写入的字段名（gpt-oss、DeepSeek-V4.x 都有）。
/// * `enable_thinking` / `thinking`：Qwen3 等用模板变量控制开关，
///   但请求体字段名各家网关不同，因此只确认「支持思考」而不指定方言。
///
/// 模板里一个标记都没有就返回 `None`——例如 Qwen2.5-VL 的模板完全不含 thinking，
/// 正是「不支持思考」的正确信号，不能当成「未知」去猜。
fn detect_reasoning_from_template(
    templates: &[&str],
    repo: &str,
) -> Option<(bool, Option<&'static str>)> {
    let joined = templates.join("\n").to_ascii_lowercase();
    if joined.is_empty() {
        return None;
    }
    let has_reasoning_effort = joined.contains("reasoning_effort");
    let has_thinking = joined.contains("thinking");
    if !has_reasoning_effort && !has_thinking {
        return None;
    }
    // 官方 DeepSeek 仓库接受 `thinking` 开关 + `reasoning_effort` 强度，直接用内置方言。
    if repo.to_ascii_lowercase().starts_with("deepseek-ai/") && has_thinking {
        return Some((true, Some("deepseek")));
    }
    if has_reasoning_effort {
        return Some((true, Some("openai")));
    }
    Some((true, None))
}

struct HuggingFaceProbe {
    repo: String,
    candidate: Candidate,
    detected_modalities: Vec<String>,
}

async fn get_json(client: &reqwest::Client, url: &str) -> Option<Value> {
    let response = client.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json::<Value>().await.ok()
}

async fn get_text(client: &reqwest::Client, url: &str) -> Option<String> {
    let response = client.get(url).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.text().await.ok()
}

/// 在 HuggingFace 上检索并解析一个模型的元信息。
///
/// 任一步网络失败都退回 `None`（调用方继续走第 4 / 5 层），不把异常变成错误：
/// 用户在离线状态下依然要能保存模型配置。
async fn probe_huggingface(model_id: &str) -> Option<HuggingFaceProbe> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(12))
        .user_agent("AI-Bulter/model-metadata")
        .build()
        .ok()?;

    let query = search_key(model_id);
    if query.is_empty() {
        return None;
    }

    let search_url = format!(
        "{HF_BASE}/api/models?search={}&limit=20&sort=downloads&direction=-1",
        query
    );
    let hits = get_json(&client, &search_url).await?;
    let hits = hits.as_array()?.clone();

    let mut scored: Vec<(String, f64)> = hits
        .iter()
        .filter_map(|hit| {
            let id = hit.get("id")?.as_str()?.to_string();
            let leaf = normalize_name(id.rsplit('/').next().unwrap_or(&id));
            let mut score = if leaf == query {
                100.0
            } else if leaf.starts_with(&query) {
                60.0
            } else if leaf.contains(&query) {
                25.0
            } else {
                0.0
            };
            score += similarity(&query, &leaf) * 40.0;
            let downloads = hit.get("downloads").and_then(Value::as_i64).unwrap_or(0);
            score += ((downloads as f64) + 1.0).log10() * 2.0;
            // 量化/衍生仓库降权，优先官方原仓。
            if leaf.contains("-gguf")
                || leaf.contains("-awq")
                || leaf.contains("-gptq")
                || leaf.contains("-mlx")
                || leaf.contains("-fp8")
                || leaf.contains("-4bit")
                || leaf.contains("-8bit")
                || leaf.contains("uncensored")
                || leaf.contains("abliterated")
            {
                score -= 15.0;
            }
            Some((id, score))
        })
        .collect();
    scored.sort_by(|left, right| {
        right
            .1
            .partial_cmp(&left.1)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    // 命中度太低就当没找到，宁可落到安全值也不要挂一个无关仓库的规格。
    let (repo, best_score) = scored.first()?.clone();
    if best_score < 40.0 {
        return None;
    }

    // `expand[]=config` 会带上 `chat_template_jinja`：很多仓库（DeepSeek-V4.x、gpt-oss）
    // 把模板放在独立文件里，tokenizer_config.json 反而没有，靠它才能判断思考能力。
    let meta_url = format!(
        "{HF_BASE}/api/models/{repo}?expand%5B%5D=tags&expand%5B%5D=pipeline_tag&expand%5B%5D=config"
    );
    let raw_base = format!("{HF_BASE}/{repo}/raw/main");
    // 四个文件的 URL 先绑定再传参：`&format!(..)` 作为实参会在 await 前被释放。
    let config_url = format!("{raw_base}/config.json");
    let tokenizer_url = format!("{raw_base}/tokenizer_config.json");
    let generation_url = format!("{raw_base}/generation_config.json");
    let readme_url = format!("{raw_base}/README.md");
    let (meta, config, tokenizer, generation, readme) = tokio::join!(
        get_json(&client, &meta_url),
        get_json(&client, &config_url),
        get_json(&client, &tokenizer_url),
        get_json(&client, &generation_url),
        get_text(&client, &readme_url),
    );

    let pipeline_tag = meta
        .as_ref()
        .and_then(|value| value.get("pipeline_tag"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let tags: Vec<String> = string_list(meta.as_ref().and_then(|value| value.get("tags")))
        .iter()
        .map(|tag| tag.to_ascii_lowercase())
        .collect();

    // 两处模板都可能承载思考开关：API 的 `config.chat_template_jinja` 与
    // `tokenizer_config.json` 的 `chat_template`（Qwen / DeepSeek-R1 走后者）。
    let template_from_meta = meta
        .as_ref()
        .and_then(|value| value.get("config"))
        .and_then(|value| value.get("chat_template_jinja"))
        .and_then(Value::as_str);
    let template_from_tokenizer = tokenizer
        .as_ref()
        .and_then(|value| value.get("chat_template"))
        .and_then(Value::as_str);
    let mut templates: Vec<&str> = Vec::new();
    if let Some(template) = template_from_meta {
        templates.push(template);
    }
    if let Some(template) = template_from_tokenizer {
        templates.push(template);
    }
    let reasoning = detect_reasoning_from_template(&templates, &repo);

    let mut hits: Vec<KeyHit> = Vec::new();
    if let Some(config) = config.as_ref() {
        scan_keys(config, &mut String::new(), 0, &mut hits);
    }
    let has_key = |key: &str| hits.iter().any(|hit| hit.key == key);
    let tag_matches = |needles: &[&str]| {
        tags.iter()
            .any(|tag| needles.iter().any(|needle| tag.contains(needle)))
    };

    let image = has_key("vision_config")
        || has_key("image_token_id")
        || has_key("image_token_index")
        || pipeline_tag.contains("image")
        || tag_matches(&[
            "image-text-to-text",
            "image-to-text",
            "visual-question-answering",
        ]);
    let video = has_key("video_token_id")
        || has_key("video_token_index")
        || tag_matches(&["video-text-to-text", "video-question-answering"]);
    // 音频只进 `detected_modalities`：本应用的输入类型白名单里没有 audio，
    // 硬塞进 `input_types` 会被后端归一化时丢掉，反而看不到真实能力。
    let audio = has_key("audio_config")
        || has_key("audio_token_index")
        || has_key("num_mel_bins")
        || pipeline_tag.contains("audio")
        || pipeline_tag.contains("speech")
        || tag_matches(&[
            "audio-text-to-text",
            "automatic-speech-recognition",
            "text-to-speech",
        ]);

    let mut detected_modalities = vec!["text".to_string()];
    for (present, name) in [(image, "image"), (video, "video"), (audio, "audio")] {
        if present {
            detected_modalities.push(name.to_string());
        }
    }

    let max_output_tokens = generation
        .as_ref()
        .and_then(|value| {
            value
                .get("max_output_tokens")
                .or_else(|| value.get("max_new_tokens"))
        })
        .and_then(Value::as_i64)
        .filter(|value| *value > 0)
        .or_else(|| readme.as_deref().and_then(parse_readme_max_tokens));

    Some(HuggingFaceProbe {
        repo,
        candidate: Candidate {
            context_window: pick_context_window(&hits, tokenizer.as_ref()),
            max_output_tokens,
            input_types: normalize_input_types(&detected_modalities),
            supports_reasoning: reasoning.map(|(supports, _)| supports),
            reasoning_dialect: reasoning
                .and_then(|(_, dialect)| dialect)
                .map(str::to_string),
        },
        detected_modalities,
    })
}

// ---------------------------------------------------------------------------
// 编排
// ---------------------------------------------------------------------------

/// 按 5 层优先级解析一个模型的元信息。
///
/// `gateway` 为调用方已经从 `{base_url}/models` 拿到的声明（没有就传 `None`）；
/// `cached` 为第 4 层的缓存条目；`allow_remote` 为 `false` 时跳过第 3 层，
/// 用于离线模式或用户明确不希望联网的场景。
pub async fn resolve_model_metadata(
    model_id: &str,
    gateway: Option<&GatewayMetadata>,
    cached: Option<&CachedModelMetadata>,
    allow_remote: bool,
) -> Resolution {
    let mut accumulator = Accumulator::default();
    let mut upstream = Candidate::default();
    let mut upstream_source: Option<&'static str> = None;
    let mut huggingface_repo = None;
    let mut detected_modalities = Vec::new();
    let mut probed_remote = false;

    // 第 2 层：网关声明。
    if let Some(gateway) = gateway {
        let candidate = gateway_candidate(gateway);
        if !candidate.is_empty() {
            upstream_source = Some(SOURCE_GATEWAY);
            merge_into(&mut upstream, &candidate);
        }
        accumulator.absorb(&candidate, SOURCE_GATEWAY);
    }
    let gateway_complete = gateway.is_some_and(gateway_is_complete);

    // 第 3 层：云端公共端点。网关已声明完整、或缓存已经足够完整时都不再联网——
    // 后者是「拉取模型列表」能反复打开而不被反复探测的关键。
    let cache_complete = cached.is_some_and(cached_is_complete);
    if !gateway_complete && !cache_complete && allow_remote
        && let Some(probe) = probe_huggingface(model_id).await
    {
        probed_remote = true;
        if upstream_source.is_none() {
            upstream_source = Some(SOURCE_HUGGING_FACE);
        }
        merge_into(&mut upstream, &probe.candidate);
        accumulator.absorb(&probe.candidate, SOURCE_HUGGING_FACE);
        detected_modalities = probe.detected_modalities;
        huggingface_repo = Some(probe.repo);
    }

    // 第 4 层：缓存先于内置数据。
    if let Some(cached) = cached {
        accumulator.absorb(&cached_candidate(cached), SOURCE_CACHE);
    }
    accumulator.absorb(&builtin_candidate(model_id), SOURCE_BUILTIN);

    // 第 5 层：安全值。
    let mut safety_fallbacks = Vec::new();
    if accumulator.value.context_window.is_none() {
        safety_fallbacks.push("contextWindow".to_string());
    }
    if accumulator.value.max_output_tokens.is_none() {
        safety_fallbacks.push("maxOutputTokens".to_string());
    }
    if accumulator.value.input_types.is_empty() {
        safety_fallbacks.push("inputTypes".to_string());
    }
    if accumulator.value.supports_reasoning.is_none() {
        safety_fallbacks.push("supportsReasoning".to_string());
    }

    let metadata = ResolvedModelMetadata {
        model_id: model_id.to_string(),
        context_window: accumulator
            .value
            .context_window
            .unwrap_or(SAFE_CONTEXT_WINDOW),
        context_window_source: accumulator
            .context_source
            .unwrap_or(SOURCE_SAFETY)
            .to_string(),
        max_output_tokens: accumulator.value.max_output_tokens,
        max_output_tokens_source: accumulator.output_source.map(str::to_string),
        input_types: if accumulator.value.input_types.is_empty() {
            vec!["text".to_string()]
        } else {
            accumulator.value.input_types.clone()
        },
        input_types_source: accumulator
            .input_source
            .unwrap_or(SOURCE_SAFETY)
            .to_string(),
        // 没有任何来源能证明支持思考时不发思考参数：发错字段会直接 400。
        supports_reasoning: accumulator.value.supports_reasoning.unwrap_or(false),
        supports_reasoning_source: accumulator
            .reasoning_source
            .unwrap_or(SOURCE_SAFETY)
            .to_string(),
        // 不支持思考时方言没有意义，一并收敛为 None，避免界面显示一个发不出去的格式。
        reasoning_dialect: accumulator
            .value
            .reasoning_dialect
            .clone()
            .filter(|_| accumulator.value.supports_reasoning.unwrap_or(false)),
        reasoning_dialect_source: accumulator
            .dialect_source
            .filter(|_| accumulator.value.supports_reasoning.unwrap_or(false))
            .map(str::to_string),
        huggingface_repo,
        probed_remote,
        safety_fallbacks,
        detected_modalities,
    };

    let cache_entry = upstream_source.map(|source| CachedModelMetadata {
        model_key: normalize_model_key(model_id),
        context_window: upstream.context_window,
        max_output_tokens: upstream.max_output_tokens,
        input_types: upstream.input_types,
        supports_reasoning: upstream.supports_reasoning,
        reasoning_dialect: upstream.reasoning_dialect.clone(),
        source: source.to_string(),
        fetched_at: now_millis(),
    });

    Resolution {
        metadata,
        cache_entry,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gateway(
        context_window: Option<i64>,
        max_output_tokens: Option<i64>,
        modalities: &[&str],
    ) -> GatewayMetadata {
        GatewayMetadata {
            context_window,
            max_output_tokens,
            input_modalities: modalities.iter().map(|item| item.to_string()).collect(),
        }
    }

    fn cached(
        context_window: Option<i64>,
        max_output_tokens: Option<i64>,
        modalities: &[&str],
    ) -> CachedModelMetadata {
        CachedModelMetadata {
            model_key: "m".to_string(),
            context_window,
            max_output_tokens,
            input_types: modalities.iter().map(|item| item.to_string()).collect(),
            supports_reasoning: None,
            reasoning_dialect: None,
            source: SOURCE_GATEWAY.to_string(),
            fetched_at: 0,
        }
    }

    async fn resolve(model_id: &str, gateway: Option<&GatewayMetadata>, cache: Option<&CachedModelMetadata>) -> Resolution {
        // 测试一律不联网：第 3 层的行为在集成环境里单独验证。
        resolve_model_metadata(model_id, gateway, cache, false).await
    }

    #[tokio::test]
    async fn gateway_declaration_wins_over_cache_and_builtin() {
        let gateway = gateway(Some(200_000), Some(8_192), &["text", "image"]);
        let resolution = resolve("claude-3-7-sonnet", Some(&gateway), Some(&cached(Some(1), Some(1), &["text"]))).await;
        let metadata = resolution.metadata;

        assert_eq!(metadata.context_window, 200_000);
        assert_eq!(metadata.context_window_source, SOURCE_GATEWAY);
        assert_eq!(metadata.max_output_tokens, Some(8_192));
        assert_eq!(metadata.max_output_tokens_source.as_deref(), Some(SOURCE_GATEWAY));
        assert_eq!(metadata.input_types, vec!["text", "image"]);
        assert_eq!(metadata.input_types_source, SOURCE_GATEWAY);
        // 网关声明完整，不该发起云端探测。
        assert!(!metadata.probed_remote);
    }

    #[tokio::test]
    async fn cache_fills_gaps_the_gateway_left_open() {
        // 网关只声明了窗口，输出上限与模态继续往下取。
        let gateway = gateway(Some(131_072), None, &[]);
        let cache = cached(None, Some(16_384), &["text", "image"]);
        let metadata = resolve("some-model", Some(&gateway), Some(&cache)).await.metadata;

        assert_eq!(metadata.context_window, 131_072);
        assert_eq!(metadata.context_window_source, SOURCE_GATEWAY);
        assert_eq!(metadata.max_output_tokens, Some(16_384));
        assert_eq!(metadata.max_output_tokens_source.as_deref(), Some(SOURCE_CACHE));
        assert_eq!(metadata.input_types, vec!["text", "image"]);
        assert_eq!(metadata.input_types_source, SOURCE_CACHE);
    }

    #[tokio::test]
    async fn builtin_beats_safety_for_known_families() {
        let metadata = resolve("gpt-4o-mini", None, None).await.metadata;
        assert_eq!(metadata.context_window, 128_000);
        assert_eq!(metadata.context_window_source, SOURCE_BUILTIN);
        assert_eq!(metadata.input_types, vec!["text", "image"]);
        assert_eq!(metadata.input_types_source, SOURCE_BUILTIN);
        // 内置表不判断思考能力，落到安全值。
        assert!(!metadata.supports_reasoning);
        assert_eq!(metadata.supports_reasoning_source, SOURCE_SAFETY);
    }

    #[tokio::test]
    async fn unknown_model_falls_back_to_safe_defaults() {
        let metadata = resolve("acme-mystery-model", None, None).await.metadata;

        assert_eq!(metadata.context_window, SAFE_CONTEXT_WINDOW);
        assert_eq!(metadata.context_window_source, SOURCE_SAFETY);
        // 没有可信来源时宁可不填，也不编造输出上限。
        assert_eq!(metadata.max_output_tokens, None);
        assert_eq!(metadata.max_output_tokens_source, None);
        assert_eq!(metadata.input_types, vec!["text"]);
        assert_eq!(metadata.input_types_source, SOURCE_SAFETY);
        assert!(!metadata.supports_reasoning);
        assert_eq!(
            metadata.safety_fallbacks,
            vec![
                "contextWindow".to_string(),
                "maxOutputTokens".to_string(),
                "inputTypes".to_string(),
                "supportsReasoning".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn safe_default_context_window_is_65536() {
        assert_eq!(SAFE_CONTEXT_WINDOW, 65536);
        assert_eq!(
            crate::store::model_config_store::DEFAULT_CONTEXT_WINDOW,
            SAFE_CONTEXT_WINDOW,
            "第 5 层安全值必须与厂商层默认值一致，否则同一个模型会出现两个默认窗口"
        );
    }

    #[tokio::test]
    async fn cache_entry_is_written_only_for_upstream_sources() {
        // 网关给了东西 → 值得缓存。
        let gateway = gateway(Some(64_000), Some(4_096), &["text"]);
        let resolution = resolve("m1", Some(&gateway), None).await;
        let entry = resolution.cache_entry.expect("网关结果应写入缓存");
        assert_eq!(entry.context_window, Some(64_000));
        assert_eq!(entry.source, SOURCE_GATEWAY);
        assert_eq!(entry.model_key, "m1");

        // 全都是内置/安全值 → 不写缓存，避免下次误判「已探测」。
        let resolution = resolve("acme-mystery-model", None, None).await;
        assert!(
            resolution.cache_entry.is_none(),
            "落到安全值的结果不该写进缓存"
        );
    }

    #[test]
    fn capacity_from_name_reads_units_and_ignores_bare_numbers() {
        assert_eq!(capacity_from_name("moonshot-v1-8k"), Some(8_192));
        assert_eq!(capacity_from_name("some-model-128k"), Some(131_072));
        assert_eq!(capacity_from_name("some-model-1m"), Some(1_048_576));
        assert_eq!(capacity_from_name("some-model-32k-instruct"), Some(32_768));
        // 纯数字后缀是版本号/日期，不是容量。
        assert_eq!(capacity_from_name("deepseek-v4.1-flash-1214"), None);
        assert_eq!(capacity_from_name("qwen2.5-vl-7b"), None);
        // `8bit` 里的 8 后面还跟着字母，不能当容量。
        assert_eq!(capacity_from_name("some-model-8bit"), None);
    }

    #[test]
    fn parse_amount_with_unit_handles_readme_notation() {
        assert_eq!(parse_amount_with_unit(" | ≥ 256K |"), Some(262_144));
        assert_eq!(parse_amount_with_unit(" 256k"), Some(262_144));
        assert_eq!(parse_amount_with_unit(" | 1M |"), Some(1_048_576));
        assert_eq!(parse_amount_with_unit(" 131072"), Some(131_072));
        // 版本号不能被当成上限。
        assert_eq!(parse_amount_with_unit(" V4.1 |"), None);
        assert_eq!(parse_amount_with_unit(" | 256 |"), None);
    }

    #[test]
    fn readme_max_tokens_only_reads_the_max_tokens_line() {
        let readme = "| `temperature` | 1.0 |\n| `context_window` | 1M tokens |\n| `max_tokens` | ≥ 256K |\n";
        assert_eq!(parse_readme_max_tokens(readme), Some(262_144));
        assert_eq!(parse_readme_max_tokens("no table here"), None);
    }

    #[test]
    fn scan_keys_records_nested_paths_without_leaking_siblings() {
        let config = serde_json::json!({
            "text_config": { "max_position_embeddings": 1048576 },
            "vision_config": { "patch_size": 14 },
        });
        let mut hits = Vec::new();
        scan_keys(&config, &mut String::new(), 0, &mut hits);

        let paths: Vec<&str> = hits.iter().map(|hit| hit.path.as_str()).collect();
        assert!(paths.contains(&"text_config.max_position_embeddings"));
        assert!(paths.contains(&"vision_config"));
        // 遍历后 path 必须回收干净，不能把兄弟节点拼在一起。
        assert!(!paths.iter().any(|path| path.starts_with("text_config.vision")));
    }

    #[test]
    fn context_priority_prefers_the_language_model_branch() {
        let config = serde_json::json!({
            "talker_config": { "max_position_embeddings": 4096 },
            "thinker_config": { "text_config": { "max_position_embeddings": 32768 } },
        });
        let mut hits = Vec::new();
        scan_keys(&config, &mut String::new(), 0, &mut hits);
        // talker 更大，但它是 TTS 分支，必须让位给 thinker 的语言模型。
        assert_eq!(pick_context_window(&hits, None), Some(32_768));
    }

    /// 真实网络验证：默认 `#[ignore]`，避免离线/CI 环境失败。
    ///
    /// 手动跑：`cargo test --offline --lib -- --ignored huggingface_probe`
    #[tokio::test]
    #[ignore = "需要访问 huggingface.co"]
    async fn huggingface_probe_resolves_deepseek_v41_flash() {
        let resolution = resolve_model_metadata("deepseek-v4.1-flash-1214", None, None, true).await;
        let metadata = &resolution.metadata;

        assert!(metadata.probed_remote, "网关缺失时应发起云端探测");
        assert_eq!(
            metadata.huggingface_repo.as_deref(),
            Some("deepseek-ai/DeepSeek-V4.1-Flash-1214")
        );
        assert_eq!(metadata.context_window, 1_048_576);
        assert_eq!(metadata.context_window_source, SOURCE_HUGGING_FACE);
        assert_eq!(metadata.max_output_tokens, Some(262_144));
        assert_eq!(metadata.input_types, vec!["text", "image"]);
        assert_eq!(metadata.input_types_source, SOURCE_HUGGING_FACE);
        // 聊天模板里带 reasoning_effort / thinking，应识别出思考能力与 deepseek 方言。
        assert!(metadata.supports_reasoning, "应识别出思考能力");
        assert_eq!(metadata.reasoning_dialect.as_deref(), Some("deepseek"));
        // 该模型没有视频/音频分支，探测结果里不该出现它们。
        assert!(!metadata.detected_modalities.iter().any(|item| item == "video"));
        assert!(!metadata.detected_modalities.iter().any(|item| item == "audio"));
        // 云端结果应带出可缓存的快照。
        assert!(resolution.cache_entry.is_some());
    }

    /// 真实网络验证：未知型号必须干净地落到安全值，而不是挂一个无关仓库。
    #[tokio::test]
    #[ignore = "需要访问 huggingface.co"]
    async fn huggingface_probe_ignores_unrelated_repositories() {
        let metadata = resolve_model_metadata("totally-bogus-model-zzz9", None, None, true).await.metadata;
        assert_eq!(metadata.context_window, SAFE_CONTEXT_WINDOW);
        assert_eq!(metadata.context_window_source, SOURCE_SAFETY);
        assert!(metadata.huggingface_repo.is_none());
    }

    /// 用户的真实复现路径：离线（不联网）也必须认出 V4.x 的思考能力与方言。
    #[tokio::test]
    async fn builtin_recognizes_deepseek_v4_reasoning_and_dialect() {
        let metadata = resolve("deepseek-v4.1-flash", None, None).await.metadata;
        // 上下文/模态仍来自内置表或安全值，这里只关心思考能力。
        assert!(
            metadata.supports_reasoning,
            "deepseek-v4 系列必须识别出思考能力"
        );
        assert_eq!(metadata.supports_reasoning_source, SOURCE_BUILTIN);
        assert_eq!(metadata.reasoning_dialect.as_deref(), Some("deepseek"));
        assert_eq!(metadata.reasoning_dialect_source.as_deref(), Some(SOURCE_BUILTIN));
    }

    #[tokio::test]
    async fn dialect_is_dropped_when_reasoning_is_unsupported() {
        let metadata = resolve("acme-mystery-model", None, None).await.metadata;
        assert!(!metadata.supports_reasoning);
        assert_eq!(metadata.reasoning_dialect, None);
        assert_eq!(metadata.reasoning_dialect_source, None);
    }

    #[test]
    fn detect_reasoning_reads_the_chat_template_markers() {
        // reason_effort 就是 openai 方言写入的字段名。
        assert_eq!(
            detect_reasoning_from_template(&["... reasoning_effort ..."], "acme/model"),
            Some((true, Some("openai")))
        );
        // 官方 DeepSeek 仓库用 thinking 开关，走内置 deepseek 方言。
        assert_eq!(
            detect_reasoning_from_template(&["enable thinking"], "deepseek-ai/DeepSeek-V4.1"),
            Some((true, Some("deepseek")))
        );
        // 只有 thinking 类模板变量：确认能力，但请求体字段名未知。
        assert_eq!(
            detect_reasoning_from_template(&["enable_thinking"], "Qwen/Qwen3-14B"),
            Some((true, None))
        );
        // 模板里一个标记都没有 = 不支持思考，而不是「未知」。
        assert_eq!(
            detect_reasoning_from_template(&["{%% for m in messages %%}"], "Qwen/Qwen2.5-VL"),
            None
        );
        assert_eq!(detect_reasoning_from_template(&[], "acme/model"), None);
    }

    /// 缓存完整时不该再联网：否则每打开一次「拉取模型」就会把所有模型重探一遍。
    #[tokio::test]
    async fn complete_cache_short_circuits_the_remote_probe() {
        let cache = CachedModelMetadata {
            model_key: "deepseek-v4.1-flash".to_string(),
            context_window: Some(1_048_576),
            max_output_tokens: Some(262_144),
            input_types: vec!["text".to_string(), "image".to_string()],
            supports_reasoning: Some(true),
            reasoning_dialect: Some("deepseek".to_string()),
            source: SOURCE_HUGGING_FACE.to_string(),
            fetched_at: 0,
        };
        let metadata = resolve_model_metadata("deepseek-v4.1-flash", None, Some(&cache), true)
            .await
            .metadata;

        assert!(!metadata.probed_remote, "缓存完整时不应发起云端探测");
        assert_eq!(metadata.context_window_source, SOURCE_CACHE);
        assert_eq!(metadata.input_types, vec!["text", "image"]);
        // 缓存里的方言必须能取回来，否则「支持思考但发不出字段」的老问题会复现。
        assert_eq!(metadata.reasoning_dialect.as_deref(), Some("deepseek"));
        assert_eq!(metadata.reasoning_dialect_source.as_deref(), Some(SOURCE_CACHE));
    }

    #[test]
    fn serialize_uses_camel_case_for_the_frontend() {
        let metadata = ResolvedModelMetadata {
            model_id: "m".into(),
            context_window: 1,
            context_window_source: SOURCE_SAFETY.into(),
            max_output_tokens: None,
            max_output_tokens_source: None,
            input_types: vec!["text".into()],
            input_types_source: SOURCE_SAFETY.into(),
            supports_reasoning: false,
            supports_reasoning_source: SOURCE_SAFETY.into(),
            reasoning_dialect: None,
            reasoning_dialect_source: None,
            huggingface_repo: None,
            probed_remote: false,
            safety_fallbacks: vec![],
            detected_modalities: vec![],
        };
        let value = serde_json::to_value(&metadata).expect("应能序列化");
        assert!(value.get("contextWindow").is_some());
        assert!(value.get("contextWindowSource").is_some());
        assert!(value.get("maxOutputTokensSource").is_some());
        assert!(value.get("modelId").is_some());
    }
}
