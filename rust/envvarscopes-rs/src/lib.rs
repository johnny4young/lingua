//! JS bindings for `src/shared/envVarScopes.ts`: generated from the signatures in `port.rs` by rust-anything.
//! Regenerate with `rust-anything refresh` after changing them.

use napi_derive::napi;

pub mod js;
pub mod port;
pub mod wire;

#[allow(unused_imports)]
use serde_json::Value;

/// mimalloc: faster than the system allocator per call, and batches on all cores do not
/// serialize on it.
#[cfg(feature = "global-allocator")]
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".into())
}

#[allow(dead_code)]
fn run<T>(f: impl FnOnce() -> Result<T, String>) -> napi::Result<T> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(result) => result.map_err(napi::Error::from_reason),
        Err(payload) => Err(napi::Error::from_reason(format!(
            "Rust panic: {}",
            panic_message(&*payload)
        ))),
    }
}

/// `validateEnvVarKey`.
#[napi(js_name = "validateEnvVarKey")]
pub fn validate_env_var_key(raw_key: String) -> napi::Result<String> {
    crate::run(move || {
        let out = port::validate_env_var_key(raw_key)?;
        crate::js::to_json(&out)
    })
}

/// `sanitizeScope`.
#[napi(js_name = "sanitizeScope")]
pub fn sanitize_scope(scope: String) -> napi::Result<String> {
    crate::run(move || {
        let scope = crate::js::from_json(&scope)?;
        let out = port::sanitize_scope(scope)?;
        crate::js::to_json(&out)
    })
}

/// `mergeEnvScopes`.
#[napi(js_name = "mergeEnvScopes")]
pub fn merge_env_scopes(stack: String) -> napi::Result<String> {
    crate::run(move || {
        let stack = crate::js::from_json(&stack)?;
        let out = port::merge_env_scopes(stack)?;
        crate::js::to_json(&out)
    })
}

/// `traceEnvScopes`.
#[napi(js_name = "traceEnvScopes")]
pub fn trace_env_scopes(stack: String) -> napi::Result<String> {
    crate::run(move || {
        let stack = crate::js::from_json(&stack)?;
        let out = port::trace_env_scopes(stack)?;
        crate::js::to_json(&out)
    })
}

// ---- the binary wire ------------------------------------------------------------------------

type WireBuffers = (
    napi::bindgen_prelude::Uint8Array,
    napi::bindgen_prelude::Uint8Array,
    napi::bindgen_prelude::Uint32Array,
);

thread_local! {
    static WIRE: std::cell::RefCell<Option<WireBuffers>> = const { std::cell::RefCell::new(None) };
    static PENDING: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
    static SCRATCH: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Registers the argument, result and argument-length buffers `index.cjs` uses.
#[napi(js_name = "rustAnythingWireInit")]
pub fn rust_anything_wire_init(
    input: napi::bindgen_prelude::Uint8Array,
    output: napi::bindgen_prelude::Uint8Array,
    mut len: napi::bindgen_prelude::Uint32Array,
) {
    WIRE.with(|w| {
        let mut w = w.borrow_mut();
        if let Some((_, _, old)) = w.as_mut() {
            // SAFETY: the call is synchronous; JS does not touch `wLen` until it returns.
            let old = unsafe { old.as_mut() };
            if let Some(owner) = old.get_mut(1) {
                *owner = 0;
            }
        }
        // SAFETY: the call is synchronous; JS does not touch `wLen` until it returns.
        if let Some(owner) = unsafe { len.as_mut() }.get_mut(1) {
            *owner = 1;
        }
        *w = Some((input, output, len));
    });
}

/// Copies a result that did not fit into the (now larger) result buffer.
#[napi(js_name = "rustAnythingWireFlush")]
pub fn rust_anything_wire_flush() -> f64 {
    let bytes = PENDING.with(|p| std::mem::take(&mut *p.borrow_mut()));
    WIRE.with(|w| {
        let mut w = w.borrow_mut();
        let Some((_, output, _)) = w.as_mut() else {
            return -1.0;
        };
        // SAFETY: the call is synchronous; JS does not touch `output` until it returns.
        let out = unsafe { output.as_mut() };
        let n = bytes.len().min(out.len());
        out[..n].copy_from_slice(&bytes[..n]);
        n as f64
    })
}

/// Reads the argument bytes (`wLen[0]` of them), runs `f`, and writes its result; a negative
/// return is the size of a result that did not fit, kept for `rustAnythingWireFlush`.
fn wire_io(
    f: impl FnOnce(&mut wire::Reader, &mut wire::Writer) -> Result<(), String>,
) -> napi::Result<f64> {
    WIRE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let Some((input, output, len)) = guard.as_mut() else {
            return Err(napi::Error::from_reason(
                "rust-anything: the wire buffers are not registered",
            ));
        };
        let len = (len.first().copied().unwrap_or(0) as usize).min(input.len());
        let mut w = wire::Writer(SCRATCH.with(|s| std::mem::take(&mut *s.borrow_mut())));
        w.0.clear();
        let result = run(|| f(&mut wire::Reader::new(&input[..len]), &mut w));
        let keep = |w: wire::Writer| SCRATCH.with(|s| *s.borrow_mut() = w.0);
        match result {
            // A result of another shape than the TS type: JS runs the call through JSON.
            Err(e) if e.reason.starts_with(wire::MISMATCH) => {
                keep(w);
                return Ok(f64::NAN);
            }
            Err(e) => {
                keep(w);
                let mut m = wire::Writer::default();
                m.string16(&e.reason);
                // SAFETY: the call is synchronous; JS does not touch `output` until it returns.
                let out = unsafe { output.as_mut() };
                if m.0.len() > out.len() {
                    return Err(e);
                }
                out[..m.0.len()].copy_from_slice(&m.0);
                return Ok(f64::INFINITY);
            }
            Ok(()) => {}
        }
        // SAFETY: the call is synchronous; JS does not touch `output` until it returns.
        let out = unsafe { output.as_mut() };
        let n = w.0.len();
        if n > out.len() {
            PENDING.with(|p| *p.borrow_mut() = w.0);
            return Ok(-(n as f64));
        }
        out[..n].copy_from_slice(&w.0);
        keep(w);
        Ok(n as f64)
    })
}

static S_VALIDATE_ENV_VAR_KEY_OUT: wire::Schema = wire::Schema::Dyn;

/// `validateEnvVarKey` over the binary wire.
#[napi(js_name = "validateEnvVarKeyWire")]
pub fn validate_env_var_key_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let raw_key: String = r.string16()?;
        let out = &port::validate_env_var_key(raw_key)?;
        wire::write_value(w, out, &S_VALIDATE_ENV_VAR_KEY_OUT)?;
        Ok(())
    })
}

static S_SANITIZE_SCOPE_OUT: wire::Schema = wire::Schema::Dyn;

/// `sanitizeScope` over the binary wire.
#[napi(js_name = "sanitizeScopeWire")]
pub fn sanitize_scope_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let scope: Option<serde_json::Value> = wire::read_dyn_opt(r)?;
        let out = &port::sanitize_scope(scope)?;
        wire::write_value(w, out, &S_SANITIZE_SCOPE_OUT)?;
        Ok(())
    })
}

static S_MERGE_ENV_SCOPES_0: wire::Schema = wire::Schema::Dyn;
static S_MERGE_ENV_SCOPES_OUT: wire::Schema = wire::Schema::Dyn;

/// `mergeEnvScopes` over the binary wire.
#[napi(js_name = "mergeEnvScopesWire")]
pub fn merge_env_scopes_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let stack: serde_json::Value = wire::read_value(r, &S_MERGE_ENV_SCOPES_0)?;
        let out = &port::merge_env_scopes(stack)?;
        wire::write_value(w, out, &S_MERGE_ENV_SCOPES_OUT)?;
        Ok(())
    })
}

static S_TRACE_ENV_SCOPES_0: wire::Schema = wire::Schema::Dyn;
static S_TRACE_ENV_SCOPES_OUT: wire::Schema = wire::Schema::Map16(&wire::Schema::Obj(&[
    ("value", wire::Schema::Str16),
    ("from", wire::Schema::Str16),
]));

/// `traceEnvScopes` over the binary wire.
#[napi(js_name = "traceEnvScopesWire")]
pub fn trace_env_scopes_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let stack: serde_json::Value = wire::read_value(r, &S_TRACE_ENV_SCOPES_0)?;
        let out = &port::trace_env_scopes(stack)?;
        wire::write_value(w, out, &S_TRACE_ENV_SCOPES_OUT)?;
        Ok(())
    })
}
