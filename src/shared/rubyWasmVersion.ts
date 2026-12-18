/**
 * Supported CRuby WebAssembly runtimes bundled by Lingua.
 * Ruby 4.0 is the default; 3.4 remains selectable during the transition period.
 */
export const RUBY_WASM_VERSIONS = ['4.0', '3.4'] as const;

export type RubyWasmVersion = (typeof RUBY_WASM_VERSIONS)[number];

export const DEFAULT_RUBY_WASM_VERSION: RubyWasmVersion = '4.0';

export function sanitizeRubyWasmVersion(value: unknown): RubyWasmVersion {
  return typeof value === 'string' &&
    (RUBY_WASM_VERSIONS as readonly string[]).includes(value)
    ? (value as RubyWasmVersion)
    : DEFAULT_RUBY_WASM_VERSION;
}
