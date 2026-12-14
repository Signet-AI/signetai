use napi_derive::napi;
use signet_core::normalization;
#[napi(object)]
pub struct NormalizedMemoryContent {
    pub storage_content: String,
    pub normalized_content: String,
    pub hash_basis: String,
    pub content_hash: String,
}

#[napi]
pub fn normalize_content_for_storage(content: String) -> String {
    normalization::normalize_content_for_storage(content)
}

#[napi]
pub fn derive_normalized_content(storage_content: String) -> String {
    normalization::derive_normalized_content(storage_content)
}

#[napi]
pub fn normalize_and_hash_content(content: String) -> NormalizedMemoryContent {
    let result = normalization::normalize_and_hash_content(content);
    NormalizedMemoryContent {
        storage_content: result.storage_content,
        normalized_content: result.normalized_content,
        hash_basis: result.hash_basis,
        content_hash: result.content_hash,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        derive_normalized_content, normalize_and_hash_content, normalize_content_for_storage,
    };

    #[test]
    fn storage_preserves_multiline_markdown() {
        let input =
            "  ## Session Logs\r\n\r\n| id | kind |\r\n|----|------|\r\n| a | summary |\r\n";
        let result = normalize_content_for_storage(input.to_string());
        assert_eq!(
            result,
            "## Session Logs\n\n| id | kind |\n|----|------|\n| a | summary |"
        );
    }

    #[test]
    fn semantic_normalization_collapses_whitespace() {
        let result = derive_normalized_content("## Session Logs\n\n| a | b |".to_string());
        assert_eq!(result, "## session logs | a | b |");
    }

    #[test]
    fn formatting_only_differences_keep_same_hash() {
        let multi = normalize_and_hash_content(
            "## Session Logs\n\n| id | kind |\n|----|------|\n| a | summary |".to_string(),
        );
        let flat = normalize_and_hash_content(
            "## Session Logs | id | kind | |----|------| | a | summary |".to_string(),
        );

        assert!(multi.storage_content.contains('\n'));
        assert_eq!(multi.normalized_content, flat.normalized_content);
        assert_eq!(multi.content_hash, flat.content_hash);
    }
}
