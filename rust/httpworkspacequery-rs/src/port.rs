//! The Rust port of `src/shared/httpWorkspaceQuery.ts`.

#![forbid(unsafe_code)]

use crate::js;
use serde_json::{Value, json};
use url::form_urlencoded;

fn split_url_query(url: &str) -> (&str, &str) {
    let without_hash = url.split_once('#').map_or(url, |(b, _)| b);
    without_hash.split_once('?').unwrap_or((without_hash, ""))
}

fn is_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) => true,
        Some(v @ Value::Object(map)) => {
            !js::is_undefined(v)
                && js::as_number(v).is_none_or(|x| x != 0.0 && !x.is_nan())
                && js::string_units(v).is_none_or(|u| !u.is_empty())
                && !(map.len() == 1 && map.get("$bigint").and_then(Value::as_str) == Some("0"))
        }
    }
}

fn js_to_string(value: Option<&Value>) -> String {
    let Some(v) = value.filter(|v| !js::is_undefined(v)) else {
        return "undefined".to_string();
    };
    if let Some(n) = js::as_number(v) {
        return js::number_to_string(n);
    }
    if let Some(units) = js::string_units(v) {
        return String::from_utf16_lossy(&units);
    }
    match v {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n
            .as_f64()
            .map(js::number_to_string)
            .unwrap_or_else(|| n.to_string()),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|i| {
                if i.is_null() || js::is_undefined(i) {
                    String::new()
                } else {
                    js_to_string(Some(i))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

/// Port of `urlToParams` (`src/shared/httpWorkspaceQuery.ts:27`).
pub fn url_to_params(url: String) -> Result<Vec<Value>, String> {
    let (_, query) = split_url_query(&url);
    let normalized = query.strip_prefix('?').unwrap_or(query);
    if normalized.is_empty() {
        return Ok(Vec::new());
    }
    Ok(form_urlencoded::parse(normalized.as_bytes())
        .map(|(k, v)| json!({ "key": k, "value": v, "enabled": true }))
        .collect())
}

fn check_prop_base(v: &Value, prop: &str) -> Result<(), String> {
    if v.is_null() {
        Err(format!(
            "TypeError: Cannot read properties of null (reading '{prop}')"
        ))
    } else if js::is_undefined(v) {
        Err(format!(
            "TypeError: Cannot read properties of undefined (reading '{prop}')"
        ))
    } else {
        Ok(())
    }
}

/// Port of `reconcileParamsWithUrl` (`src/shared/httpWorkspaceQuery.ts:41`).
pub fn reconcile_params_with_url(
    next_url: String,
    prev_params: Vec<Value>,
) -> Result<Vec<Value>, String> {
    let mut out = url_to_params(next_url)?;
    for param in prev_params {
        check_prop_base(&param, "enabled")?;
        if !is_truthy(param.as_object().and_then(|o| o.get("enabled"))) {
            out.push(param);
        }
    }
    Ok(out)
}

/// Port of `paramsToUrl` (`src/shared/httpWorkspaceQuery.ts:51`).
pub fn params_to_url(url: String, params: Value) -> Result<String, String> {
    let fragment = url.find('#').map_or("", |idx| &url[idx..]);
    let (base, _) = split_url_query(&url);
    let mut serializer = form_urlencoded::Serializer::new(String::new());
    match &params {
        Value::Array(items) => {
            for param in items {
                check_prop_base(param, "enabled")?;
                if !is_truthy(param.as_object().and_then(|o| o.get("enabled"))) {
                    continue;
                }
                match param.as_object().and_then(|o| o.get("key")) {
                    None => {
                        return Err(
                            "TypeError: Cannot read properties of undefined (reading 'length')"
                                .to_string(),
                        );
                    }
                    Some(v) => {
                        check_prop_base(v, "length")?;
                        match v {
                            Value::String(s) if s.is_empty() => continue,
                            Value::Array(a) if a.is_empty() => continue,
                            _ => {
                                let k = js_to_string(Some(v));
                                let val =
                                    js_to_string(param.as_object().and_then(|o| o.get("value")));
                                serializer.append_pair(&k, &val);
                            }
                        }
                    }
                }
            }
        }
        Value::String(_) => {}
        v if js::string_units(v).is_some() => {}
        _ => return Err("TypeError: params is not iterable".to_string()),
    }
    let query = serializer.finish();
    Ok(if query.is_empty() {
        format!("{base}{fragment}")
    } else {
        format!("{base}?{query}{fragment}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_reconciles_and_serializes_query_params() {
        assert_eq!(
            url_to_params("https://example.com/api?a=1&b=hello+world#sec".into()).unwrap(),
            vec![
                json!({ "key": "a", "value": "1", "enabled": true }),
                json!({ "key": "b", "value": "hello world", "enabled": true }),
            ]
        );
        assert_eq!(
            url_to_params("https://example.com??k=v".into()).unwrap(),
            vec![json!({ "key": "k", "value": "v", "enabled": true })]
        );
        let rec = reconcile_params_with_url(
            "https://example.com?a=1".into(),
            vec![json!({ "key": "off", "value": "y", "enabled": false })],
        )
        .unwrap();
        assert_eq!(rec.len(), 2);
        assert_eq!(
            params_to_url(
                "https://example.com?stale=1#top".into(),
                json!([{ "key": "q", "value": "a b", "enabled": true }, { "key": "", "value": "x", "enabled": true }]),
            )
            .unwrap(),
            "https://example.com?q=a+b#top"
        );
        assert_eq!(
            params_to_url("https://example.com".into(), json!("x")).unwrap(),
            "https://example.com"
        );
    }
}
