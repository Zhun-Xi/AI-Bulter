//! 记忆向量工具：字节编解码、L2 归一化与余弦相似度。
//!
//! 存储约定：`f32` 小端连续字节，与 SQLite `BLOB` 一一对应。

/// 把向量编码为小端 f32 连续字节。
pub fn encode_embedding(values: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(values.len() * 4);
    for value in values {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    bytes
}

/// 从字节解码向量。长度不是 4 的倍数时忽略尾部残字节，不 panic。
pub fn decode_embedding(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

/// 原地做 L2 归一化；零向量（或非有限范数）保持为零。
pub fn normalize_embedding(values: &mut [f32]) {
    let norm = values.iter().map(|value| value * value).sum::<f32>().sqrt();
    if !norm.is_finite() || norm <= 0.0 {
        return;
    }
    for value in values.iter_mut() {
        *value /= norm;
    }
}

/// 余弦相似度。长度不同、任一为零向量时返回 `0.0`，结果裁剪到 `-1..=1`。
pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0_f32;
    let mut norm_a = 0.0_f32;
    let mut norm_b = 0.0_f32;
    for (left, right) in a.iter().zip(b.iter()) {
        dot += left * right;
        norm_a += left * left;
        norm_b += right * right;
    }
    if norm_a <= 0.0 || norm_b <= 0.0 {
        return 0.0;
    }
    let similarity = dot / (norm_a.sqrt() * norm_b.sqrt());
    if similarity.is_finite() {
        similarity.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_close(actual: &[f32], expected: &[f32]) {
        assert_eq!(actual.len(), expected.len());
        for (left, right) in actual.iter().zip(expected.iter()) {
            assert!((left - right).abs() < 1e-6, "实际 {actual:?} 期望 {expected:?}");
        }
    }

    #[test]
    fn encode_and_decode_round_trip() {
        let values = [0.5_f32, -1.25, 3.0, 0.0];
        let bytes = encode_embedding(&values);
        assert_eq!(bytes.len(), values.len() * 4);
        assert_close(&decode_embedding(&bytes), &values);
    }

    #[test]
    fn decode_ignores_trailing_partial_bytes() {
        let mut bytes = encode_embedding(&[1.0_f32, 2.0]);
        bytes.extend_from_slice(&[9, 9, 9]);
        assert_close(&decode_embedding(&bytes), &[1.0, 2.0]);
        assert!(decode_embedding(&[]).is_empty());
    }

    #[test]
    fn normalize_scales_to_unit_length_and_keeps_zero() {
        let mut values = [3.0_f32, 4.0];
        normalize_embedding(&mut values);
        assert_close(&values, &[0.6, 0.8]);

        let mut zero = [0.0_f32, 0.0, 0.0];
        normalize_embedding(&mut zero);
        assert_eq!(zero, [0.0, 0.0, 0.0]);
    }

    #[test]
    fn cosine_similarity_of_identical_vectors_is_one() {
        let values = [0.2_f32, 0.4, -0.9];
        assert!((cosine_similarity(&values, &values) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn cosine_similarity_of_orthogonal_vectors_is_zero() {
        assert_eq!(cosine_similarity(&[1.0, 0.0], &[0.0, 1.0]), 0.0);
    }

    #[test]
    fn cosine_similarity_is_zero_for_dimension_mismatch_or_zero_vector() {
        assert_eq!(cosine_similarity(&[1.0, 2.0], &[1.0]), 0.0);
        assert_eq!(cosine_similarity(&[0.0, 0.0], &[1.0, 2.0]), 0.0);
        assert_eq!(cosine_similarity(&[], &[]), 0.0);
    }

    #[test]
    fn cosine_similarity_is_clamped_to_range() {
        let similarity = cosine_similarity(&[1.0, 1.0], &[-1.0, -1.0]);
        assert!((similarity + 1.0).abs() < 1e-6);
        assert!((-1.0..=1.0).contains(&similarity));
    }
}
