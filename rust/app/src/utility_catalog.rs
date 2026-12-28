//! Shared utility adapter metadata catalog for `lingua list utilities` and shell completions.

use serde_json::{Value, json};

pub struct UtilityMeta {
    pub id: &'static str,
    pub input_kind: &'static str,
    pub output_kind: &'static str,
    pub title_key: &'static str,
    pub description_key: &'static str,
    pub option_keys: &'static [&'static str],
}

pub const UTILITIES: &[UtilityMeta] = &[
    UtilityMeta {
        id: "json-format",
        input_kind: "text",
        output_kind: "json",
        title_key: "utilityPipeline.adapter.jsonFormat.title",
        description_key: "utilityPipeline.adapter.jsonFormat.description",
        option_keys: &["indent"],
    },
    UtilityMeta {
        id: "base64-encode",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.base64Encode.title",
        description_key: "utilityPipeline.adapter.base64Encode.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "base64-decode",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.base64Decode.title",
        description_key: "utilityPipeline.adapter.base64Decode.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "url-parse",
        input_kind: "text",
        output_kind: "json",
        title_key: "utilityPipeline.adapter.urlParse.title",
        description_key: "utilityPipeline.adapter.urlParse.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "regex-replace",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.regexReplace.title",
        description_key: "utilityPipeline.adapter.regexReplace.description",
        option_keys: &["pattern", "flags", "replacement"],
    },
    UtilityMeta {
        id: "diff-text",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.diffText.title",
        description_key: "utilityPipeline.adapter.diffText.description",
        option_keys: &["baseline", "mode"],
    },
    UtilityMeta {
        id: "hash",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.hash.title",
        description_key: "utilityPipeline.adapter.hash.description",
        option_keys: &["algorithm"],
    },
    UtilityMeta {
        id: "jwt-decode",
        input_kind: "text",
        output_kind: "json",
        title_key: "utilityPipeline.adapter.jwtDecode.title",
        description_key: "utilityPipeline.adapter.jwtDecode.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "url-encode",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.urlEncode.title",
        description_key: "utilityPipeline.adapter.urlEncode.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "url-decode",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.urlDecode.title",
        description_key: "utilityPipeline.adapter.urlDecode.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "timestamp",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.timestamp.title",
        description_key: "utilityPipeline.adapter.timestamp.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "color-convert",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.colorConvert.title",
        description_key: "utilityPipeline.adapter.colorConvert.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "string-case",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.stringCase.title",
        description_key: "utilityPipeline.adapter.stringCase.description",
        option_keys: &["target"],
    },
    UtilityMeta {
        id: "html-entity-encode",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.htmlEntityEncode.title",
        description_key: "utilityPipeline.adapter.htmlEntityEncode.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "html-entity-decode",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.htmlEntityDecode.title",
        description_key: "utilityPipeline.adapter.htmlEntityDecode.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "number-base",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.numberBase.title",
        description_key: "utilityPipeline.adapter.numberBase.description",
        option_keys: &["from", "to", "prefixOutput"],
    },
    UtilityMeta {
        id: "line-sort",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.lineSort.title",
        description_key: "utilityPipeline.adapter.lineSort.description",
        option_keys: &["direction", "caseInsensitive", "unique", "numeric"],
    },
    UtilityMeta {
        id: "slugify",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.slugify.title",
        description_key: "utilityPipeline.adapter.slugify.description",
        option_keys: &["separator", "lowercase"],
    },
    UtilityMeta {
        id: "json-minify",
        input_kind: "text",
        output_kind: "json",
        title_key: "utilityPipeline.adapter.jsonMinify.title",
        description_key: "utilityPipeline.adapter.jsonMinify.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "text-stats",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.textStats.title",
        description_key: "utilityPipeline.adapter.textStats.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "uuid",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.uuid.title",
        description_key: "utilityPipeline.adapter.uuid.description",
        option_keys: &["format", "count", "hyphens"],
    },
    UtilityMeta {
        id: "lorem-ipsum",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.loremIpsum.title",
        description_key: "utilityPipeline.adapter.loremIpsum.description",
        option_keys: &["unit", "count", "startWithClassic"],
    },
    UtilityMeta {
        id: "string-inspect",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.stringInspect.title",
        description_key: "utilityPipeline.adapter.stringInspect.description",
        option_keys: &[],
    },
    UtilityMeta {
        id: "cron-phrase",
        input_kind: "text",
        output_kind: "text",
        title_key: "utilityPipeline.adapter.cronPhrase.title",
        description_key: "utilityPipeline.adapter.cronPhrase.description",
        option_keys: &["annotate"],
    },
];

pub fn sorted_utility_ids() -> Vec<&'static str> {
    let mut ids: Vec<&'static str> = UTILITIES.iter().map(|u| u.id).collect();
    ids.sort_unstable();
    ids
}

pub fn render_list_utilities_json() -> String {
    let entries: Vec<Value> = UTILITIES
        .iter()
        .map(|u| {
            json!({
                "id": u.id,
                "inputKind": u.input_kind,
                "outputKind": u.output_kind,
                "titleKey": u.title_key,
                "descriptionKey": u.description_key,
                "optionKeys": u.option_keys,
            })
        })
        .collect();
    let body = serde_json::to_string_pretty(&json!({ "utilities": entries }))
        .unwrap_or_else(|_| "{\"utilities\":[]}".to_string());
    format!("{body}\n")
}

pub fn render_list_utilities_text() -> String {
    let mut out = String::new();
    for u in UTILITIES {
        out.push_str(u.id);
        out.push('\t');
        out.push_str(u.input_kind);
        out.push_str(" \u{2192} ");
        out.push_str(u.output_kind);
        if !u.option_keys.is_empty() {
            out.push_str("\toptions: ");
            out.push_str(&u.option_keys.join(", "));
        }
        out.push('\n');
    }
    out
}
