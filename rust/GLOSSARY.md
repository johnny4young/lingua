# Rust Migration Glossary

| Original TS Term | Meaning | Rust Name / Type |
| --- | --- | --- |
| `CliExitCode` | Stable CLI exit code contract (`0` ok, `1` userInputError, `2` runtimeError, `3` unsupportedCapability, `4` internal, `5` verificationFailed, `6` verificationInconclusive) | `CliExitCode` (planned in `rust/app`) |
| `CliColorMode` | ANSI output policy (`auto`, `always`, `never`) | `CliColorMode` |
| `utf8ByteLength` / `truncateUtf8` / `truncateUtf8WithMarker` | Code-point-safe UTF-8 byte budgeting and marker-preserving truncation | `utf8_rs::port::{utf8_byte_length, truncate_utf8, truncate_utf8_with_marker}` |
| `isCmdShimSafeArgument` / `cmdShimVerbatimArgs` | Windows `cmd.exe` `.cmd`/`.bat` shim safety check and double-caret verbatim escaping | `windows_cmd_shim_rs::port::{is_cmd_shim_safe_argument, cmd_shim_verbatim_args}` |
| `RustEditionPreference` / `rustEditionFromProbe` | Rust edition preference (`auto`, `2021`, `2024`) and `rustc --version` probe resolution (`>= 1.85` -> `2024`) | `rust_edition_rs::port::{sanitize_rust_edition_preference, resolve_rust_edition, rust_edition_from_probe}` |
| `DENY_SUBSTRINGS` / `RedactionOutcome` | Privacy-boundary key substring deny list and flat record redactor | `redaction_rs::port::{key_looks_sensitive, value_looks_sensitive, redact_flat_record}` |
| `BASELINE_SENSITIVE_HEADERS` | Immutable baseline HTTP headers redacted case-insensitively per RFC 9110 | `http_sensitive_headers_rs::port::is_baseline_sensitive_http_header` |
| `RunCapsuleV1` | Version-1 portable execution capsule JSON envelope | `RunCapsuleV1` (planned wave 1) |
| `ReproEnvelopeV1` | Signed/hashed reproduction bundle envelope for `repro pack/review/run` | `ReproEnvelopeV1` (planned wave 5) |
