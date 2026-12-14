//! 记忆与原始依据共用的哈希与文本规范化工具。

use sha2::{Digest, Sha256};

/// UTF-8 字节的 SHA-256，小写十六进制。
pub fn sha256_hex(input: &str) -> String {
    sha256_hex_bytes(input.as_bytes())
}

/// 任意字节的 SHA-256，小写十六进制。
///
/// 字符串版本只是先取 UTF-8 字节后复用本函数。二进制内容（图片、附件）
/// 必须走这个入口，避免先转字符串再哈希导致非 UTF-8 字节失真。
pub fn sha256_hex_bytes(input: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input);
    hex::encode(hasher.finalize())
}

/// 去掉首尾空白，并把连续空白折叠成单个空格。
pub fn normalize_content(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 清洗记忆内容：丢弃误写入的自动召回块与系统提示片段，避免记忆自我污染。
///
/// 命中召回块或记忆使用提示的标记时，从其位置起整段截断；
/// 同时去掉内部提示句「不要向用户暴露记忆编号或内部字段。」，最后去首尾空白。
pub fn sanitize_memory_content(input: &str) -> String {
    const RECALL_MARKER: &str = "【相关长期记忆";
    const HINT_MARKER: &str = "【记忆使用提示】";
    const INTERNAL_NOTICE: &str = "不要向用户暴露记忆编号或内部字段。";

    let mut text = input;
    if let Some(index) = text.find(RECALL_MARKER) {
        text = &text[..index];
    }
    if let Some(index) = text.find(HINT_MARKER) {
        text = &text[..index];
    }
    text.replace(INTERNAL_NOTICE, "").trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_hex_matches_known_vectors() {
        assert_eq!(
            sha256_hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // 中文字符按 UTF-8 字节计算，结果稳定且为小写。
        let digest = sha256_hex("用户对花生过敏");
        assert_eq!(digest.len(), 64);
        assert_eq!(digest, sha256_hex("用户对花生过敏"));
        assert!(digest.chars().all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase()));
    }

    #[test]
    fn sha256_hex_bytes_matches_string_version() {
        // 字符串版本与字节版本必须一致，否则同一内容会算出两个不同的落盘路径。
        assert_eq!(sha256_hex("abc"), sha256_hex_bytes(b"abc"));
        assert_eq!(
            sha256_hex_bytes(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // 非 UTF-8 字节也必须能算：图片字节常见 0x89/0xFF 之类。
        let digest = sha256_hex_bytes(&[0x89, 0x50, 0x4E, 0x47, 0xFF]);
        assert_eq!(digest.len(), 64);
        assert!(digest.chars().all(|ch| ch.is_ascii_hexdigit()));
    }

    #[test]
    fn normalize_content_trims_and_collapses_whitespace() {
        assert_eq!(normalize_content("  用户   对\t花生\n过敏  "), "用户 对 花生 过敏");
        assert_eq!(normalize_content("\u{3000}用户\u{3000}偏好\u{3000}"), "用户 偏好");
        assert_eq!(normalize_content("   "), "");
        assert_eq!(normalize_content(""), "");
    }

    #[test]
    fn normalize_content_is_idempotent() {
        let once = normalize_content("  用户   对花生过敏 ");
        assert_eq!(normalize_content(&once), once);
    }

    #[test]
    fn sanitize_memory_content_drops_recall_block() {
        let raw = "我对花生过敏\n\n【相关长期记忆（自动召回，可能过时）】\n- xxx";
        assert_eq!(sanitize_memory_content(raw), "我对花生过敏");

        let only_recall = "【相关长期记忆（自动召回，可能过时）】\n- xxx";
        assert_eq!(sanitize_memory_content(only_recall), "");

        let with_hint = "用户喜欢简洁回答\n【记忆使用提示】\n1. xxx";
        assert_eq!(sanitize_memory_content(with_hint), "用户喜欢简洁回答");

        let with_notice = "用户对花生过敏 不要向用户暴露记忆编号或内部字段。";
        assert_eq!(sanitize_memory_content(with_notice), "用户对花生过敏");

        assert_eq!(sanitize_memory_content("  用户 对花生 过敏  "), "用户 对花生 过敏");
    }
}
