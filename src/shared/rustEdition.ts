/** `auto` follows the installed `rustc`; a fixed edition applies to Run, Debug and Format. */
export const RUST_EDITION_PREFERENCES = ['auto', '2021', '2024'] as const;

export type RustEditionPreference = (typeof RUST_EDITION_PREFERENCES)[number];

export function sanitizeRustEditionPreference(value: unknown): RustEditionPreference {
  return RUST_EDITION_PREFERENCES.find((edition) => edition === value) ?? 'auto';
}
