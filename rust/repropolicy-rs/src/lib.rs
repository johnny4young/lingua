//! JS bindings for `src/shared/reproPolicy.ts`: generated from the signatures in `port.rs` by rust-anything.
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

#[allow(dead_code)]
async fn run_async<T>(f: impl std::future::Future<Output = Result<T, String>>) -> napi::Result<T> {
    use futures::FutureExt as _;
    match std::panic::AssertUnwindSafe(f).catch_unwind().await {
        Ok(result) => result.map_err(napi::Error::from_reason),
        Err(payload) => Err(napi::Error::from_reason(format!(
            "Rust panic: {}",
            panic_message(&*payload)
        ))),
    }
}

/// `isRecord`.
#[napi(js_name = "isRecord")]
pub fn is_record(value: String) -> napi::Result<bool> {
    crate::run(move || {
        let value = crate::js::from_json(&value)?;
        let out = port::is_record(value)?;
        Ok(out)
    })
}

/// `findUnknownKey`.
#[napi(js_name = "findUnknownKey")]
pub fn find_unknown_key(value: String, allowed: Vec<String>) -> napi::Result<Option<String>> {
    crate::run(move || {
        let value = crate::js::from_json(&value)?;
        let out = port::find_unknown_key(value, allowed)?;
        Ok(out)
    })
}

/// `parseReproPolicy`.
#[napi(js_name = "parseReproPolicy")]
pub fn parse_repro_policy(raw: String) -> napi::Result<String> {
    crate::run(move || {
        let raw = crate::js::from_json(&raw)?;
        let out = port::parse_repro_policy(raw)?;
        crate::js::to_json(&out)
    })
}

/// `narrowReproPolicy`.
#[napi(js_name = "narrowReproPolicy")]
pub fn narrow_repro_policy(requested: String, local_ceiling: String) -> napi::Result<String> {
    crate::run(move || {
        let requested = crate::js::from_json(&requested)?;
        let local_ceiling = crate::js::from_json(&local_ceiling)?;
        let out = port::narrow_repro_policy(requested, local_ceiling)?;
        crate::js::to_json(&out)
    })
}

/// `isReproPolicyWithin`.
#[napi(js_name = "isReproPolicyWithin")]
pub fn is_repro_policy_within(inner: String, outer: String) -> napi::Result<bool> {
    crate::run(move || {
        let inner = crate::js::from_json(&inner)?;
        let outer = crate::js::from_json(&outer)?;
        let out = port::is_repro_policy_within(inner, outer)?;
        Ok(out)
    })
}

/// `computeReproPolicyDigest`.
#[napi(js_name = "computeReproPolicyDigest")]
pub async fn compute_repro_policy_digest(policy: String) -> napi::Result<String> {
    crate::run_async(async move {
        let policy = crate::js::from_json(&policy)?;
        let out = port::compute_repro_policy_digest(policy).await?;
        Ok(out)
    })
    .await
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

static S_IS_RECORD_0: wire::Schema = wire::Schema::Dyn;

/// `isRecord` over the binary wire.
#[napi(js_name = "isRecordWire")]
pub fn is_record_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let value: serde_json::Value = wire::read_value(r, &S_IS_RECORD_0)?;
        let out = &port::is_record(value)?;
        wire::write_dyn(w, &serde_json::to_value(out).map_err(|e| e.to_string())?);
        Ok(())
    })
}

static S_FIND_UNKNOWN_KEY_0: wire::Schema = wire::Schema::Dyn;

/// `findUnknownKey` over the binary wire.
#[napi(js_name = "findUnknownKeyWire")]
pub fn find_unknown_key_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let value: serde_json::Value = wire::read_value(r, &S_FIND_UNKNOWN_KEY_0)?;
        let allowed: Vec<String> = r.list(|r| r.string16())?;
        let out = &port::find_unknown_key(value, allowed)?;
        match out {
            Some(x0) => {
                w.tag(1);
                w.string16(x0);
            }
            None => w.tag(2),
        }
        Ok(())
    })
}

static S_PARSE_REPRO_POLICY_0: wire::Schema = wire::Schema::Dyn;
static S_PARSE_REPRO_POLICY_OUT: wire::Schema = wire::Schema::Dyn;

/// `parseReproPolicy` over the binary wire.
#[napi(js_name = "parseReproPolicyWire")]
pub fn parse_repro_policy_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let raw: serde_json::Value = wire::read_value(r, &S_PARSE_REPRO_POLICY_0)?;
        let out = &port::parse_repro_policy(raw)?;
        wire::write_value(w, out, &S_PARSE_REPRO_POLICY_OUT)?;
        Ok(())
    })
}

static S_NARROW_REPRO_POLICY_0: wire::Schema = wire::Schema::Dyn;
static S_NARROW_REPRO_POLICY_1: wire::Schema = wire::Schema::Dyn;
static S_NARROW_REPRO_POLICY_OUT: wire::Schema = wire::Schema::Obj(&[
    (
        "filesystem",
        wire::Schema::Obj(&[
            ("inputs", wire::Schema::Str16),
            ("scratch", wire::Schema::Str16),
            ("output", wire::Schema::Str16),
        ]),
    ),
    ("network", wire::Schema::Str16),
    (
        "limits",
        wire::Schema::Obj(&[
            ("wallClockMs", wire::Schema::Num),
            ("outputBytes", wire::Schema::Num),
            ("processes", wire::Schema::Num),
            ("memoryBytes", wire::Schema::OptJs(&wire::Schema::Num)),
            ("diskBytes", wire::Schema::OptJs(&wire::Schema::Num)),
        ]),
    ),
    (
        "evidence",
        wire::Schema::Obj(&[("denials", wire::Schema::Str16)]),
    ),
]);

/// `narrowReproPolicy` over the binary wire.
#[napi(js_name = "narrowReproPolicyWire")]
pub fn narrow_repro_policy_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let requested: serde_json::Value = wire::read_value(r, &S_NARROW_REPRO_POLICY_0)?;
        let local_ceiling: serde_json::Value = wire::read_value(r, &S_NARROW_REPRO_POLICY_1)?;
        let out = &port::narrow_repro_policy(requested, local_ceiling)?;
        wire::write_value(w, out, &S_NARROW_REPRO_POLICY_OUT)?;
        Ok(())
    })
}

static S_IS_REPRO_POLICY_WITHIN_0: wire::Schema = wire::Schema::Dyn;
static S_IS_REPRO_POLICY_WITHIN_1: wire::Schema = wire::Schema::Dyn;

/// `isReproPolicyWithin` over the binary wire.
#[napi(js_name = "isReproPolicyWithinWire")]
pub fn is_repro_policy_within_wire() -> napi::Result<f64> {
    wire_io(|r, w| {
        let inner: serde_json::Value = wire::read_value(r, &S_IS_REPRO_POLICY_WITHIN_0)?;
        let outer: serde_json::Value = wire::read_value(r, &S_IS_REPRO_POLICY_WITHIN_1)?;
        let out = &port::is_repro_policy_within(inner, outer)?;
        w.bool(*out);
        Ok(())
    })
}
