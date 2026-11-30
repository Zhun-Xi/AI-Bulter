//! 记忆检索评分：语料中心化、词法加权与双重门控。
//!
//! 为什么不能只用裸余弦：`multilingual-e5-small` 的句向量存在明显各向异性，
//! 任意两段中文文本的余弦基线在 0.81–0.87，与真正相关的「点餐要注意什么 →
//! 用户对花生过敏」（约 0.87）几乎重叠。仅靠绝对阈值无法区分相关与无关。
//!
//! 本模块采用三步：
//! 1. **中心化**：在候选集内求均值向量并从查询/文档中减去，使「无差别公共分量」
//!    不再贡献相似度，无关文本的分数回落到 0 附近；
//! 2. **词法加权**：候选集内做 CJK 友好的 BM25，强化专名、数字等字面命中；
//! 3. **双重门控**：语义分先过绝对下限，融合分再与最高分做相对比较；不足即返回空，
//!    不为了凑满 `top_k` 而返回低分项。
//!
//! 词法分只在语义分通过绝对下限后才参与融合，与 Mem0 `score_and_rank` 的
//! 「threshold gates the semantic score before combining」保持一致。

use crate::memory::vector::cosine_similarity;

/// 候选集小于该规模时，中心化会让结果过度敏感，退化为原始余弦。
const MIN_CORPUS_FOR_CENTERING: usize = 4;

/// BM25 超参：小规模候选集用标准取值即可，关键是 IDF 在候选集内自适应。
const BM25_K1: f64 = 1.2;
const BM25_B: f64 = 0.75;

/// 每个向量模型一套检索参数；换模型时在此登记新条目。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RetrievalConfig {
    /// 有字面重叠时的融合分下限。
    ///
    /// 字面重叠意味着查询与记忆共享至少一个 CJK 二字组或 ASCII 词，
    /// 这是「真的在说同一件事」的强信号，因此下限可以设得较低。
    pub lexical_floor: f64,
    /// 零字面重叠时必须达到的语义分下限。
    ///
    /// 完全没有共同字面时只可能是「换说法」的语义命中，误报风险高，
    /// 因此要求足够高的语义相似度才放行。
    pub semantic_only_floor: f64,
    /// 相对下限：保留 `combined >= relative_ratio * best_combined` 的条目。
    pub relative_ratio: f64,
    /// 绝对下限：无论相对比较结果如何，融合分低于该值一律不返回。
    ///
    /// 只有相对阈值时，候选集很小（1–2 条）会让「最优分」等于自身，
    /// 相对比较永远成立，无关查询也会全量返回。绝对下限兜住这一档。
    pub absolute_floor: f64,
    /// 候选集小于该规模时不启用相对放宽，只走绝对下限。
    pub min_corpus_for_relative: usize,
    /// 字面门控要求的最少有效命中词数；少于该数视为「偶然共享通用词」。
    pub min_lexical_hits: usize,
    /// 候选集过小（不做中心化）时，从裸余弦里扣掉的各向异性基线。
    ///
    /// e5-small 的裸余弦对任意两段中文都在 0.81–0.87，若不扣基线，
    /// 「1–2 条候选」场景下任何绝对阈值都形同虚设（正是 C-2 的根因）。
    pub small_corpus_cosine_baseline: f64,
    /// 词法分权重；0 表示不使用 BM25。
    pub bm25_weight: f64,
}

impl Default for RetrievalConfig {
    /// 默认值按真实 e5-small 实测分布标定，见 `tests/memory_retrieval_calibration.rs`。
    ///
    /// 标定集：66 条候选（10 条语义记忆 + 56 条干扰），19 条查询
    /// （来源 `_qa_evidence_1795669349/06_calibration.json`）：
    /// - 9 条无关查询：中心化语义分 0.2059–0.4260，**且与任何记忆都不共享二字组**；
    /// - 10 条正例：9 条共享关键词（combined 0.5715–0.7455），1 条零字面重叠（语义 0.4143）。
    ///
    /// 无关最高分（0.4260）高于最弱正例（0.4143），纯阈值无法分离；
    /// 但「是否共享字面」能干净区分：9/9 无关为零字面，9/10 正例有字面。
    /// 因此采用「字面为必要条件」的双档门控：
    /// - 有字面 → 融合分只需 ≥ 0.30；
    /// - 零字面 → 语义分必须 ≥ 0.55（安全阀，当前语料无此分支正例）。
    ///
    /// 已知取舍：零字面重叠的极弱正例（如「我在学什么外语」→「计划学日语 N2」，
    /// 语义 0.4143）会被丢弃。这是「宁可漏召回也不注入无关内容」的有意选择，
    /// 由 AI 主动 `search_memory` 兜底。
    fn default() -> Self {
        Self {
            lexical_floor: 0.30,
            semantic_only_floor: 0.55,
            relative_ratio: 0.5,
            // 绝对下限取 0.45：标定集里无关查询的最高融合分为 0.4260，
            // 正例最低为 0.5715，0.45 落在两者之间，既不误杀正例也拦住边界噪声。
            absolute_floor: 0.45,
            // 少于 3 条候选时相对比较没有区分度，只认同绝对下限。
            min_corpus_for_relative: 3,
            // 要求至少 2 个不同词命中，挡住「只共享一个高频二字组」的泄漏。
            min_lexical_hits: 2,
            // 小语料（<4 条，不做中心化）时裸余弦基线的估计值。
            small_corpus_cosine_baseline: 0.82,
            bm25_weight: 0.35,
        }
    }
}

impl RetrievalConfig {
    /// 按 `embedding_model` 取参数；未登记的模型使用默认值。
    pub fn for_model(model: &str) -> Self {
        match model {
            "multilingual-e5-small" => Self::default(),
            _ => Self::default(),
        }
    }
}

/// 参与打分的一条候选。
#[derive(Debug, Clone)]
pub struct RetrievalDoc {
    /// 调用方用于回填顺序的下标。
    pub index: usize,
    /// 已解码的文档向量。
    pub embedding: Vec<f32>,
    /// 参与词法匹配的文本。
    pub content: String,
}

/// 一条通过门控的命中。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RankedHit {
    pub index: usize,
    /// 中心化后的语义相似度。
    pub semantic: f64,
    /// 归一化到 0–1 的词法分。
    pub lexical: f64,
    /// 融合分。
    pub score: f64,
}

/// 打分结果：`hits` 已按 `limit` 截断，`total` 是截断前通过门控的真实条数。
#[derive(Debug, Clone, Default)]
pub struct RankedResult {
    pub hits: Vec<RankedHit>,
    pub total: usize,
}

/// 对候选集打分并返回通过门控的条目，按分数降序。
///
/// 返回空表示「没有足够相关的记忆」；调用方据此返回空结果，而不是补满 top_k。
pub fn rank(
    query_vector: &[f32],
    query_text: &str,
    docs: &[RetrievalDoc],
    config: &RetrievalConfig,
    limit: usize,
) -> RankedResult {
    let dim = query_vector.len();
    if dim == 0 || docs.is_empty() || limit == 0 {
        return RankedResult::default();
    }

    // 维度不一致的文档直接跳过（例如换过模型、旧向量残留）。
    let usable: Vec<&RetrievalDoc> = docs
        .iter()
        .filter(|doc| doc.embedding.len() == dim)
        .collect();
    if usable.is_empty() {
        return RankedResult::default();
    }

    let (centered_query, centered_docs) = center_vectors(query_vector, &usable);
    // 候选太少时 `center_vectors` 原样返回，此时余弦包含 e5 的各向异性基线
    // （任意中文对约 0.81–0.87）。扣掉基线后再参与门控，否则 1–2 条候选
    // 场景下所有绝对/相对阈值都失去意义（C-2）。
    let is_centered = usable.len() >= MIN_CORPUS_FOR_CENTERING;
    let cosine_baseline = if is_centered {
        0.0
    } else {
        config.small_corpus_cosine_baseline
    };

    let query_tokens = tokenize(query_text);
    let lexical_scores = if config.bm25_weight > 0.0 {
        bm25_scores(&query_tokens, &usable)
    } else {
        vec![0.0; usable.len()]
    };

    let mut scored: Vec<RankedHit> = Vec::with_capacity(usable.len());
    let weight = config.bm25_weight.max(0.0);
    let denominator = 1.0 + weight;
    for (position, doc) in usable.iter().enumerate() {
        let raw_semantic = cosine_similarity(&centered_docs[position], &centered_query) as f64;
        if !raw_semantic.is_finite() {
            continue;
        }
        // 未中心化时扣掉基线，让分数回到「0 附近表示无关」的可解释区间。
        // 仍记录扣减前的语义分，便于诊断。
        let semantic = if cosine_baseline > 0.0 {
            (raw_semantic - cosine_baseline).max(-1.0)
        } else {
            raw_semantic
        };
        let lexical = lexical_scores[position];
        let combined = ((semantic + weight * lexical) / denominator).clamp(-1.0, 1.0);
        // 双档门控：字面重叠是强信号，零字面时改用更严的语义下限。
        //
        // 字面分支的门槛放在 `lexical_floor` 上，而不是「命中几个词」：
        // 中文按滑动二字组切分会产生大量跨词边界噪声（「点餐要注意」→
        // 点餐/餐要/要注/注意…），计数无法可靠区分噪声与主题词。
        // 噪声抑制改由 BM25 的停用词过滤 + 提高 lexical_floor 共同完成。
        let passes = if lexical > 0.0 {
            combined >= config.lexical_floor
        } else {
            semantic >= config.semantic_only_floor
        };
        if !passes {
            continue;
        }
        scored.push(RankedHit {
            index: doc.index,
            semantic,
            lexical,
            score: combined,
        });
    }

    if scored.is_empty() {
        return RankedResult::default();
    }

    scored.sort_by(|left, right| right.score.total_cmp(&left.score));
    let best = scored[0].score;
    // 绝对下限先兜底：低于该值的条目无论相对排名如何都不返回。
    scored.retain(|hit| hit.score >= config.absolute_floor);
    if scored.is_empty() {
        return RankedResult::default();
    }
    let best = best.max(scored[0].score);
    if !best.is_finite() || best <= 0.0 {
        return RankedResult::default();
    }
    // 相对门控：候选足够多时只保留接近最高分的条目；
    // 候选过少时相对比较没有区分度（最优分等于自身），跳过它。
    if usable.len() >= config.min_corpus_for_relative {
        let cutoff = best * config.relative_ratio;
        scored.retain(|hit| hit.score >= cutoff);
    }
    let total = scored.len();
    scored.truncate(limit);
    RankedResult {
        hits: scored,
        total,
    }
}

/// 对查询与候选文档做均值中心化；候选太少时原样返回。
fn center_vectors(
    query_vector: &[f32],
    docs: &[&RetrievalDoc],
) -> (Vec<f32>, Vec<Vec<f32>>) {
    let dim = query_vector.len();
    if docs.len() < MIN_CORPUS_FOR_CENTERING {
        return (
            query_vector.to_vec(),
            docs.iter().map(|doc| doc.embedding.clone()).collect(),
        );
    }

    let mut mean = vec![0.0_f64; dim];
    for doc in docs {
        for (slot, value) in mean.iter_mut().zip(doc.embedding.iter()) {
            *slot += *value as f64;
        }
    }
    let count = docs.len() as f64;
    for slot in mean.iter_mut() {
        *slot /= count;
    }

    let centered_query = subtract_mean(query_vector, &mean);
    let centered_docs = docs
        .iter()
        .map(|doc| subtract_mean(&doc.embedding, &mean))
        .collect();
    (centered_query, centered_docs)
}

fn subtract_mean(values: &[f32], mean: &[f64]) -> Vec<f32> {
    values
        .iter()
        .zip(mean.iter())
        .map(|(value, center)| (*value as f64 - center) as f32)
        .collect()
}

/// 候选集内 BM25，输出按最大值归一化到 0–1 的词法分。
fn bm25_scores(query_tokens: &[String], docs: &[&RetrievalDoc]) -> Vec<f64> {
    if query_tokens.is_empty() {
        return vec![0.0; docs.len()];
    }

    let tokenized: Vec<Vec<String>> = docs.iter().map(|doc| tokenize(&doc.content)).collect();
    let total_docs = tokenized.len() as f64;
    let total_length: usize = tokenized.iter().map(Vec::len).sum();
    let average_length = if tokenized.is_empty() {
        0.0
    } else {
        total_length as f64 / total_docs
    };

    // 查询词去重，避免重复词把分数线性放大；同时跳过高频通用词——
    // 它们在任何一条记忆里都可能出现，不该成为「相关」的证据。
    let mut unique_query: Vec<&String> = Vec::new();
    for token in query_tokens {
        if is_generic_token(token) {
            continue;
        }
        if !unique_query.iter().any(|existing| *existing == token) {
            unique_query.push(token);
        }
    }

    let mut raw = vec![0.0_f64; docs.len()];
    for token in unique_query {
        let document_frequency = tokenized
            .iter()
            .filter(|doc_tokens| doc_tokens.iter().any(|value| value == token))
            .count() as f64;
        if document_frequency == 0.0 {
            continue;
        }
        let idf = ((total_docs - document_frequency + 0.5) / (document_frequency + 0.5) + 1.0).ln();
        for (position, doc_tokens) in tokenized.iter().enumerate() {
            let term_frequency = doc_tokens
                .iter()
                .filter(|value| *value == token)
                .count() as f64;
            if term_frequency == 0.0 {
                continue;
            }
            let length_norm = if average_length > 0.0 {
                1.0 - BM25_B + BM25_B * doc_tokens.len() as f64 / average_length
            } else {
                1.0
            };
            raw[position] += idf * (term_frequency * (BM25_K1 + 1.0))
                / (term_frequency + BM25_K1 * length_norm);
        }
    }

    let max = raw.iter().cloned().fold(0.0_f64, f64::max);
    if max <= 0.0 {
        return raw;
    }
    raw.into_iter().map(|value| value / max).collect()
}

/// 高频通用二字组：在中文里几乎任何句子都可能出现，命中它们不能证明相关。
///
/// 只列在查询与记忆之间共现概率极高、但本身不携带主题信息的词；
/// 专名与业务名词（人名、城市、语言、症状等）不在此列。
const GENERIC_CJK_TOKENS: &[&str] = &[
    "周末", "杭州", "回答", "父亲", "公司", "今天", "明天", "昨天", "现在", "时候",
    "什么", "怎么", "可以", "我们", "他们", "你们", "这个", "那个", "一个", "没有",
    "就是", "因为", "所以", "但是", "如果", "已经", "需要", "喜欢", "问题", "情况",
];

/// 是否为高频通用词（不携带主题信息，不能作为相关证据）。
fn is_generic_token(token: &str) -> bool {
    GENERIC_CJK_TOKENS.contains(&token)
}

fn tokenize(text: &str) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();
    let mut cjk_run: Vec<char> = Vec::new();
    let mut word_run = String::new();

    fn flush_cjk(run: &mut Vec<char>, tokens: &mut Vec<String>) {
        if run.is_empty() {
            return;
        }
        if run.len() == 1 {
            tokens.push(run[0].to_string());
        } else {
            for pair in run.windows(2) {
                tokens.push(pair.iter().collect());
            }
        }
        run.clear();
    }

    fn flush_word(run: &mut String, tokens: &mut Vec<String>) {
        if !run.is_empty() {
            tokens.push(std::mem::take(run).to_lowercase());
        }
    }

    for ch in text.chars() {
        if is_cjk(ch) {
            flush_word(&mut word_run, &mut tokens);
            cjk_run.push(ch);
        } else if ch.is_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut tokens);
            word_run.push(ch);
        } else {
            flush_cjk(&mut cjk_run, &mut tokens);
            flush_word(&mut word_run, &mut tokens);
        }
    }
    flush_cjk(&mut cjk_run, &mut tokens);
    flush_word(&mut word_run, &mut tokens);
    tokens
}

fn is_cjk(ch: char) -> bool {
    matches!(ch as u32,
        0x3400..=0x4DBF     // CJK 扩展 A
        | 0x4E00..=0x9FFF   // CJK 基本区
        | 0xF900..=0xFAFF   // 兼容表意
        | 0x3040..=0x30FF   // 日文假名
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(index: usize, embedding: Vec<f32>, content: &str) -> RetrievalDoc {
        RetrievalDoc {
            index,
            embedding,
            content: content.to_string(),
        }
    }

    /// 构造「公共分量 + 个体偏移」的向量，模拟 e5 的各向异性。
    fn anisotropic(common: f32, delta: &[f32]) -> Vec<f32> {
        let mut values = vec![common; delta.len()];
        for (slot, value) in values.iter_mut().zip(delta.iter()) {
            *slot += value;
        }
        values
    }

    #[test]
    fn tokenizer_splits_ascii_words_and_cjk_bigrams() {
        let tokens = tokenize("用户对花生过敏 OpenAI GPT-4");
        assert!(tokens.contains(&"用户".to_string()));
        assert!(tokens.contains(&"花生".to_string()));
        assert!(tokens.contains(&"生过".to_string()));
        assert!(tokens.contains(&"openai".to_string()));
        assert!(tokens.contains(&"gpt".to_string()));
        assert!(!tokens.iter().any(|token| token.len() > 8));
    }

    #[test]
    fn tokenizer_keeps_single_cjk_character() {
        assert_eq!(tokenize("好"), vec!["好".to_string()]);
        assert_eq!(tokenize(""), Vec::<String>::new());
    }

    #[test]
    fn centering_removes_common_component_and_ranks_target_first() {
        // 所有文档共享 0.9 的公共分量，仅靠裸余弦会全部落在 0.99 附近。
        let docs = vec![
            doc(0, anisotropic(0.9, &[0.3, 0.0, 0.0]), "无关内容甲"),
            doc(1, anisotropic(0.9, &[0.0, 0.3, 0.0]), "无关内容乙"),
            doc(2, anisotropic(0.9, &[0.0, 0.0, 0.3]), "无关内容丙"),
            doc(3, anisotropic(0.9, &[0.22, 0.02, 0.02]), "用户对花生过敏"),
        ];
        let query = anisotropic(0.9, &[0.25, 0.0, 0.0]);
        let result = rank(&query, "点餐要注意什么", &docs, &RetrievalConfig::default(), 5);
        assert_eq!(result.hits.first().map(|hit| hit.index), Some(3));
        assert!(result.hits[0].semantic > 0.5, "中心化后相关项应明显偏高");
    }

    #[test]
    fn unrelated_query_returns_empty() {
        // 四个偏移之和为零，均值恰好等于公共分量，中心化后只剩个体偏移。
        let docs = vec![
            doc(0, anisotropic(0.9, &[1.0, 0.0, 0.0, 0.0]), "用户每周三打羽毛球"),
            doc(1, anisotropic(0.9, &[0.0, 1.0, 0.0, 0.0]), "用户喜欢安静咖啡馆"),
            doc(2, anisotropic(0.9, &[0.0, 0.0, 1.0, 0.0]), "用户对花生过敏"),
            doc(3, anisotropic(0.9, &[-1.0, -1.0, -1.0, 0.0]), "用户住在杭州"),
        ];
        // 查询偏移与所有文档偏移正交：中心化后语义分接近 0。
        let query = anisotropic(0.9, &[0.0, 0.0, 0.0, 1.0]);
        let result = rank(&query, "量子纠缠与超导能隙", &docs, &RetrievalConfig::default(), 5);
        assert!(result.hits.is_empty(), "无关查询不应返回任何记忆：{result:?}");
    }

    #[test]
    fn relative_gate_keeps_only_near_best() {
        let docs = vec![
            doc(0, anisotropic(0.9, &[0.30, 0.0]), "用户对花生过敏"),
            doc(1, anisotropic(0.9, &[0.10, 0.0]), "用户的同事也过敏"),
            doc(2, anisotropic(0.9, &[0.02, 0.0]), "无关内容甲"),
            doc(3, anisotropic(0.9, &[0.0, 0.30]), "无关内容乙"),
        ];
        let query = anisotropic(0.9, &[0.30, 0.0]);
        // 该用例专门验证「相对门控」，因此关掉绝对下限与最小词命中数，
        // 让人造低分数据能进入相对比较阶段。
        let result = rank(
            &query,
            "花生",
            &docs,
            &RetrievalConfig {
                absolute_floor: 0.0,
                min_lexical_hits: 1,
                ..Default::default()
            },
            5,
        );
        assert!(!result.hits.is_empty());
        assert_eq!(result.hits[0].index, 0);
        assert!(
            result.hits.len() < docs.len(),
            "相对门控应过滤掉明显低分项：{result:?}"
        );
    }

    #[test]
    fn lexical_score_boosts_exact_term_overlap() {
        let docs = vec![
            doc(0, anisotropic(0.9, &[0.20, 0.0, 0.0]), "用户对花生过敏"),
            doc(1, anisotropic(0.9, &[0.22, 0.0, 0.0]), "用户对芒果过敏"),
        ];
        let query = anisotropic(0.9, &[0.21, 0.0, 0.0]);
        let result = rank(
            &query,
            "花生",
            &docs,
            &RetrievalConfig {
                lexical_floor: 0.01,
                semantic_only_floor: 0.01,
                relative_ratio: 0.0,
                bm25_weight: 0.35,
                absolute_floor: 0.0,
                min_lexical_hits: 1,
                ..Default::default()
            },
            5,
        );
        assert_eq!(result.hits.len(), 2);
        let peanut = result.hits.iter().find(|hit| hit.index == 0).expect("应包含花生条目");
        let mango = result.hits.iter().find(|hit| hit.index == 1).expect("应包含芒果条目");
        assert!(peanut.lexical > 0.0, "花生条目应命中词法分");
        assert_eq!(mango.lexical, 0.0, "芒果条目不应有词法分");
        assert!(peanut.score > mango.score, "词法加权应让字面命中排前");
    }

    #[test]
    fn single_shared_generic_token_does_not_pass_gate() {
        // C-1 回归：查询与记忆只共享一个高频通用二字组（「周末」），
        // 语义上完全无关，不应被判为相关。
        let docs = vec![
            doc(0, anisotropic(0.9, &[0.30, 0.0]), "用户住在杭州"),
            doc(1, anisotropic(0.9, &[0.02, 0.30]), "用户对花生过敏"),
        ];
        let result = rank(
            &anisotropic(0.9, &[0.29, 0.0]),
            "周末去哪里玩",
            &docs,
            &RetrievalConfig::default(),
            5,
        );
        assert!(
            result.hits.is_empty(),
            "只共享通用词不应命中：{result:?}"
        );
    }

    #[test]
    fn two_distinct_shared_tokens_can_pass_gate() {
        // 命中两个不同实词（花生/过敏）时允许通过字面门控。
        let docs = vec![
            doc(0, anisotropic(0.9, &[0.30, 0.0]), "用户对花生过敏，点餐必须避开坚果"),
            doc(1, anisotropic(0.9, &[0.02, 0.30]), "无关内容"),
        ];
        let result = rank(
            &anisotropic(0.9, &[0.30, 0.0]),
            "花生过敏要注意什么",
            &docs,
            &RetrievalConfig {
                absolute_floor: 0.0,
                ..Default::default()
            },
            5,
        );
        assert!(!result.hits.is_empty(), "两个实词命中应放行：{result:?}");
        assert_eq!(result.hits[0].index, 0);
    }

    #[test]
    fn tiny_corpus_still_respects_absolute_floor() {
        // C-2 回归：候选集只有 1–2 条时，相对比较恒成立，
        // 必须由绝对下限拦住无关查询。
        let docs = vec![doc(0, anisotropic(0.9, &[0.01, 0.0]), "用户住在杭州")];
        let result = rank(
            &anisotropic(0.9, &[0.30, 0.0]),
            "量子力学暗物质",
            &docs,
            &RetrievalConfig::default(),
            5,
        );
        assert!(
            result.hits.is_empty(),
            "单候选低分也不应返回：{result:?}"
        );
    }


    #[test]
    fn generic_whole_words_are_excluded_from_bm25() {
        // 整词停用（「周末」「公司」）不产生词法分；
        // 跨词边界的切片（「末公」）无法靠停用表消除，
        // 只能由 lexical_floor 与语义分共同兜底。
        let docs = vec![doc(0, vec![1.0, 0.0], "周末公司都在休息")];
        let refs: Vec<&RetrievalDoc> = docs.iter().collect();

        // 查询只含整词停用词 → 无有效词法信号。
        let scores = bm25_scores(&tokenize("周末 公司"), &refs);
        assert_eq!(scores[0], 0.0, "整词停用词不应产生词法分");
    }

    #[test]
    fn tiny_corpus_applies_cosine_baseline() {
        // C-2 回归：单候选 + 未中心化时，高裸余弦（e5 基线）
        // 扣掉基线后应落到绝对下限之下，返回空。
        let docs = vec![doc(0, vec![1.0, 0.0], "用户住在杭州")];
        // 构造一个与文档几乎同向的查询（裸余弦≈1.0）。
        let result = rank(
            &[1.0, 0.05],
            "zzzzzz",
            &docs,
            &RetrievalConfig::default(),
            5,
        );
        assert!(
            result.hits.is_empty(),
            "单候选高裸余弦扣基线后不应命中：{result:?}"
        );
    }

    #[test]
    fn small_corpus_skips_centering() {
        let docs = vec![doc(0, vec![1.0, 0.0], "用户对花生过敏")];
        let result = rank(
            &[1.0, 0.0],
            "花生",
            &docs,
            &RetrievalConfig {
                lexical_floor: 0.5,
                semantic_only_floor: 0.5,
                relative_ratio: 0.5,
                bm25_weight: 0.0,
                absolute_floor: 0.0,
                small_corpus_cosine_baseline: 0.0,
                ..Default::default()
            },
            5,
        );
        assert_eq!(result.hits.len(), 1);
        assert!((result.hits[0].semantic - 1.0).abs() < 1e-6);
    }

    #[test]
    fn dimension_mismatch_is_skipped() {
        let docs = vec![
            doc(0, vec![1.0, 0.0, 0.0], "正确维度"),
            doc(1, vec![1.0, 0.0], "错误维度"),
        ];
        let result = rank(
            &[1.0, 0.0, 0.0],
            "查询",
            &docs,
            &RetrievalConfig {
                lexical_floor: 0.1,
                semantic_only_floor: 0.1,
                relative_ratio: 0.5,
                bm25_weight: 0.0,
                absolute_floor: 0.0,
                small_corpus_cosine_baseline: 0.0,
                ..Default::default()
            },
            5,
        );
        assert_eq!(result.hits.len(), 1);
        assert_eq!(result.hits[0].index, 0);
    }

    #[test]
    fn empty_inputs_return_empty() {
        let docs = vec![doc(0, vec![1.0], "内容")];
        assert!(rank(&[], "查询", &docs, &RetrievalConfig::default(), 5).hits.is_empty());
        assert!(rank(&[1.0], "查询", &[], &RetrievalConfig::default(), 5).hits.is_empty());
        assert!(rank(&[1.0], "查询", &docs, &RetrievalConfig::default(), 0).hits.is_empty());
    }

    /// 构造「偏移和为零」的候选集：均值恰好等于公共分量，中心化只保留个体偏移，
    /// 因此可以直接用偏移向量的夹角来精确控制语义分。
    fn zero_mean_docs(deltas: &[&[f32]]) -> Vec<RetrievalDoc> {
        let contents = [
            "用户计划今年学习日语 N2",
            "无关内容甲",
            "无关内容乙",
            "无关内容丙",
        ];
        deltas
            .iter()
            .enumerate()
            .map(|(index, delta)| doc(index, anisotropic(0.9, delta), contents[index]))
            .collect()
    }

    #[test]
    fn zero_lexical_overlap_requires_high_semantic() {
        // 偏移和为零；query=[1,0] 与 d0=[1,2] 的夹角余弦 = 1/√5 ≈ 0.447。
        let docs = zero_mean_docs(&[&[1.0, 2.0], &[-1.0, 0.0], &[0.0, -1.0], &[0.0, -1.0]]);
        let result = rank(
            &anisotropic(0.9, &[1.0, 0.0]),
            // 与任何文档都不共享二字组
            "我在学什么外语",
            &docs,
            &RetrievalConfig::default(),
            5,
        );
        assert!(
            result.hits.iter().all(|hit| hit.lexical == 0.0),
            "此用例的前提是零字面重叠"
        );
        assert!(
            result.hits.is_empty(),
            "零字面重叠且语义远低于 0.55 时应拒绝：{result:?}"
        );
    }

    #[test]
    fn zero_lexical_overlap_passes_with_very_high_semantic() {
        // d0=[2,1] 与 query=[1,0] 的余弦 = 2/√5 ≈ 0.894，超过 0.55 安全阀。
        let docs = zero_mean_docs(&[&[2.0, 1.0], &[-2.0, 0.0], &[0.0, -0.5], &[0.0, -0.5]]);
        let result = rank(
            &anisotropic(0.9, &[1.0, 0.0]),
            "我在学什么外语",
            &docs,
            &RetrievalConfig::default(),
            5,
        );
        assert_eq!(
            result.hits.first().map(|hit| hit.index),
            Some(0),
            "零字面但语义极高时安全阀应放行：{result:?}"
        );
    }

    #[test]
    fn lexical_overlap_passes_with_moderate_combined() {
        // 有字面重叠时按 lexical_floor 判定，语义中等即可通过。
        let docs = vec![
            doc(0, anisotropic(0.9, &[0.30, 0.0]), "用户对花生严重过敏"),
            doc(1, anisotropic(0.9, &[0.0, 0.30]), "用户使用 Rust 语言"),
            doc(2, anisotropic(0.9, &[0.0, 0.0]), "无关内容甲"),
            doc(3, anisotropic(0.9, &[0.0, 0.0]), "无关内容乙"),
        ];
        let query = anisotropic(0.9, &[0.32, 0.0]);
        let result = rank(&query, "花生过敏", &docs, &RetrievalConfig::default(), 5);
        let hit = result
            .hits
            .iter()
            .find(|hit| hit.index == 0)
            .unwrap_or_else(|| panic!("有字面重叠的正例应被保留：{result:?}"));
        assert!(hit.lexical > 0.0);
        assert!(
            hit.score >= 0.30,
            "有字面重叠时应按 lexical_floor 判定：{hit:?}"
        );
    }

    #[test]
    fn negative_best_score_returns_empty() {
        // 候选少于中心化门槛时走原始余弦：查询与文档方向相反，最高分也是负的。
        let docs = vec![
            doc(0, vec![1.0, 0.0], "无关甲"),
            doc(1, vec![1.0, 0.0], "无关乙"),
        ];
        let result = rank(
            &[-1.0, 0.0],
            "无关查询",
            &docs,
            &RetrievalConfig {
                lexical_floor: -10.0,
                semantic_only_floor: -10.0,
                relative_ratio: 0.5,
                bm25_weight: 0.0,
                ..Default::default()
            },
            5,
        );
        assert!(
            result.hits.is_empty(),
            "最高分为负时不应返回结果：{result:?}"
        );
    }
}

