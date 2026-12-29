use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use crate::fs_ops::PushSender;

pub const MAX_UTILITY_POPOUT_WINDOWS: usize = 12;

pub const DEVELOPER_UTILITY_IDS: &[&str] = &[
    "json",
    "base64",
    "url",
    "url-parser",
    "uuid",
    "hash",
    "timestamp",
    "jwt",
    "regex",
    "color",
    "diff",
    "number-base",
    "beautify-minify",
    "string-case",
    "html-entity",
    "string-inspector",
    "qr-code",
    "backslash-escape",
    "random-string",
    "mock-data",
    "base64-image",
    "lorem-ipsum",
    "svg-to-css",
    "cron-parser",
    "html-to-jsx",
    "curl-to-code",
    "yaml-json",
    "json-csv",
    "markdown-preview",
    "sql-formatter",
    "utility-pipelines",
];

pub fn is_developer_utility_id(id: &str) -> bool {
    DEVELOPER_UTILITY_IDS.contains(&id)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PopoutTheme {
    pub theme: String,
    pub palette: Option<String>,
    pub recursive_code: bool,
    pub background_color: String,
}

impl PopoutTheme {
    pub fn default_dark() -> Self {
        Self {
            theme: "dark".to_string(),
            palette: None,
            recursive_code: false,
            background_color: "#0c1017".to_string(),
        }
    }

    pub fn sanitize(val: Option<&Value>) -> Self {
        let Some(obj) = val.and_then(Value::as_object) else {
            return Self::default_dark();
        };
        let theme = if obj.get("theme").and_then(Value::as_str) == Some("light") {
            "light"
        } else {
            "dark"
        };
        let palette = match obj.get("palette").and_then(Value::as_str) {
            Some("ink") => Some("ink".to_string()),
            Some("paper") => Some("paper".to_string()),
            _ => None,
        };
        let recursive_code = obj
            .get("recursiveCode")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let background_color = match palette.as_deref() {
            Some("ink") => "#05090a",
            Some("paper") => "#ffffff",
            _ if theme == "light" => "#f4efe7",
            _ => "#0c1017",
        }
        .to_string();
        Self {
            theme: theme.to_string(),
            palette,
            recursive_code,
            background_color,
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "theme": self.theme,
            "palette": self.palette,
            "recursiveCode": self.recursive_code,
            "backgroundColor": self.background_color,
        })
    }
}

#[derive(Debug, Clone)]
struct PopoutEntry {
    utility_id: String,
    always_on_top: bool,
    theme: PopoutTheme,
}

impl PopoutEntry {
    fn to_json(&self) -> Value {
        json!({
            "utilityId": self.utility_id,
            "alwaysOnTop": self.always_on_top,
            "theme": self.theme.to_json(),
        })
    }
}

pub trait PopoutWindowHost: Send + Sync {
    fn open_or_focus(&self, utility_id: &str, always_on_top: bool, open_count: usize) -> bool;
    fn set_always_on_top(&self, utility_id: &str, always_on_top: bool) -> bool;
    fn focus_main(&self) -> bool;
    fn close_all(&self);
}

#[cfg(test)]
pub struct NoopPopoutHost;

#[cfg(test)]
impl PopoutWindowHost for NoopPopoutHost {
    fn open_or_focus(&self, _utility_id: &str, _always_on_top: bool, _open_count: usize) -> bool {
        false
    }
    fn set_always_on_top(&self, _utility_id: &str, _always_on_top: bool) -> bool {
        false
    }
    fn focus_main(&self) -> bool {
        true
    }
    fn close_all(&self) {}
}

pub struct UtilityPopoutService {
    host: Arc<dyn PopoutWindowHost>,
    push: PushSender,
    open: Mutex<BTreeMap<String, PopoutEntry>>,
    latest_theme: Mutex<PopoutTheme>,
}

impl UtilityPopoutService {
    pub fn new(host: Arc<dyn PopoutWindowHost>, push: PushSender) -> Self {
        Self {
            host,
            push,
            open: Mutex::new(BTreeMap::new()),
            latest_theme: Mutex::new(PopoutTheme::default_dark()),
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "utility-popout:open" => Some(Ok(self.open(args))),
            "utility-popout:get-state" => Some(Ok(self.get_state(args))),
            "utility-popout:set-always-on-top" => Some(Ok(self.set_always_on_top(args))),
            "utility-popout:focus-main" => Some(Ok(Value::Bool(self.host.focus_main()))),
            "utility-popout:list-open" => Some(Ok(self.list_open())),
            _ => None,
        }
    }

    pub fn handle_send(&self, channel: &str, args: &[Value]) -> bool {
        if channel == "utility-popout:sync-theme" {
            self.sync_theme(args);
            true
        } else {
            false
        }
    }

    pub fn notify_closed(&self, utility_id: &str) {
        let removed = self
            .open
            .lock()
            .expect("popout open mutex")
            .remove(utility_id)
            .is_some();
        if removed {
            self.emit_open_list();
        }
    }

    pub fn close_all(&self) {
        self.host.close_all();
        self.open.lock().expect("popout open mutex").clear();
    }

    fn list_open(&self) -> Value {
        let ids: Vec<Value> = self
            .open
            .lock()
            .expect("popout open mutex")
            .keys()
            .map(|id| Value::String(id.clone()))
            .collect();
        Value::Array(ids)
    }

    fn emit_open_list(&self) {
        (self.push)("utility-popout:open-windows-changed", self.list_open());
    }

    fn get_state(&self, args: &[Value]) -> Value {
        let guard = self.open.lock().expect("popout open mutex");
        if let Some(id) = args.first().and_then(Value::as_str) {
            return guard
                .get(id)
                .map(PopoutEntry::to_json)
                .unwrap_or(Value::Null);
        }
        Value::Null
    }

    fn open(&self, args: &[Value]) -> Value {
        let Some(utility_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|id| is_developer_utility_id(id))
        else {
            return json!({ "ok": false, "reason": "invalid-utility" });
        };

        let opts = args.get(1).and_then(Value::as_object);
        let requested_pin = opts
            .and_then(|o| o.get("alwaysOnTop"))
            .and_then(Value::as_bool);
        let theme = match opts.and_then(|o| o.get("theme")) {
            Some(t) => {
                let sanitized = PopoutTheme::sanitize(Some(t));
                *self.latest_theme.lock().expect("popout theme mutex") = sanitized.clone();
                sanitized
            }
            None => self
                .latest_theme
                .lock()
                .expect("popout theme mutex")
                .clone(),
        };

        let (reused, open_count, pin) = {
            let guard = self.open.lock().expect("popout open mutex");
            if let Some(existing) = guard.get(utility_id) {
                (
                    true,
                    guard.len(),
                    requested_pin.unwrap_or(existing.always_on_top),
                )
            } else {
                if guard.len() >= MAX_UTILITY_POPOUT_WINDOWS {
                    return json!({ "ok": false, "reason": "window-limit" });
                }
                (false, guard.len(), requested_pin.unwrap_or(false))
            }
        };

        if !self.host.open_or_focus(utility_id, pin, open_count) {
            return json!({ "ok": false, "reason": "unavailable" });
        }

        let entry = PopoutEntry {
            utility_id: utility_id.to_string(),
            always_on_top: pin,
            theme,
        };
        let state_json = entry.to_json();
        self.open
            .lock()
            .expect("popout open mutex")
            .insert(utility_id.to_string(), entry);
        (self.push)("utility-popout:state-changed", state_json.clone());
        if !reused {
            self.emit_open_list();
        }
        json!({
            "ok": true,
            "reused": reused,
            "state": state_json,
        })
    }

    fn set_always_on_top(&self, args: &[Value]) -> Value {
        let Some(pin) = args.first().and_then(Value::as_bool) else {
            return json!({ "ok": false, "reason": "unavailable" });
        };
        // Optional second arg or last-opened popout when called from a popout window.
        let target_id = args
            .get(1)
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                self.open
                    .lock()
                    .expect("popout open mutex")
                    .keys()
                    .next_back()
                    .cloned()
            });
        let Some(utility_id) = target_id else {
            return json!({ "ok": false, "reason": "not-popout-window" });
        };
        if !self.host.set_always_on_top(&utility_id, pin) {
            return json!({ "ok": false, "reason": "unavailable" });
        }
        let state_json = {
            let mut guard = self.open.lock().expect("popout open mutex");
            let Some(entry) = guard.get_mut(&utility_id) else {
                return json!({ "ok": false, "reason": "not-popout-window" });
            };
            entry.always_on_top = pin;
            entry.to_json()
        };
        (self.push)("utility-popout:state-changed", state_json);
        json!({ "ok": true, "alwaysOnTop": pin })
    }

    fn sync_theme(&self, args: &[Value]) {
        let sanitized = PopoutTheme::sanitize(args.first());
        *self.latest_theme.lock().expect("popout theme mutex") = sanitized.clone();
        let mut guard = self.open.lock().expect("popout open mutex");
        for entry in guard.values_mut() {
            entry.theme = sanitized.clone();
        }
        drop(guard);
        (self.push)("utility-popout:theme-changed", sanitized.to_json());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct StubHost;
    impl PopoutWindowHost for StubHost {
        fn open_or_focus(
            &self,
            _utility_id: &str,
            _always_on_top: bool,
            _open_count: usize,
        ) -> bool {
            true
        }
        fn set_always_on_top(&self, _utility_id: &str, _always_on_top: bool) -> bool {
            true
        }
        fn focus_main(&self) -> bool {
            true
        }
        fn close_all(&self) {}
    }

    #[test]
    fn validates_utility_ids_enforces_window_limit_and_syncs_theme() {
        let events = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let events_ref = Arc::clone(&events);
        let push: PushSender = Arc::new(move |ch, payload| {
            events_ref
                .lock()
                .expect("events")
                .push((ch.to_string(), payload));
        });
        let svc = UtilityPopoutService::new(Arc::new(StubHost), push);

        assert_eq!(
            svc.handle_invoke("utility-popout:open", &[json!("not-a-tool")])
                .unwrap()
                .unwrap(),
            json!({ "ok": false, "reason": "invalid-utility" })
        );

        let opened = svc
            .handle_invoke(
                "utility-popout:open",
                &[json!("json"), json!({ "alwaysOnTop": true })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(opened["ok"], true);
        assert_eq!(opened["reused"], false);
        assert_eq!(opened["state"]["alwaysOnTop"], true);

        // Re-opening same utility reuses the window.
        let reused = svc
            .handle_invoke("utility-popout:open", &[json!("json")])
            .unwrap()
            .unwrap();
        assert_eq!(reused["ok"], true);
        assert_eq!(reused["reused"], true);

        // Theme sync updates state.
        assert!(svc.handle_send(
            "utility-popout:sync-theme",
            &[json!({ "theme": "light", "palette": "paper", "recursiveCode": true })]
        ));
        let state = svc
            .handle_invoke("utility-popout:get-state", &[json!("json")])
            .unwrap()
            .unwrap();
        assert_eq!(state["theme"]["theme"], "light");
        assert_eq!(state["theme"]["backgroundColor"], "#ffffff");

        // Enforce 12-window cap.
        for id in &DEVELOPER_UTILITY_IDS[1..12] {
            let res = svc
                .handle_invoke("utility-popout:open", &[json!(id)])
                .unwrap()
                .unwrap();
            assert_eq!(res["ok"], true);
        }
        let capped = svc
            .handle_invoke("utility-popout:open", &[json!(DEVELOPER_UTILITY_IDS[12])])
            .unwrap()
            .unwrap();
        assert_eq!(capped, json!({ "ok": false, "reason": "window-limit" }));

        svc.notify_closed("json");
        let list = svc
            .handle_invoke("utility-popout:list-open", &[])
            .unwrap()
            .unwrap();
        assert_eq!(list.as_array().unwrap().len(), 11);
    }
}
