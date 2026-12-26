/** Lazy resolver for `@duckdb/node-bindings`'s bounded string/blob vector reader. */

import { createRequire } from 'node:module';
import type { StringDataReader } from './cells';

interface ResolveOptions {
  resolve?: (id: string) => string;
  loadBindings?: (apiPath: string) => Record<string, unknown>;
}

let warnedFallback = false;

export function resolveDuckDbStringReader(options?: ResolveOptions): StringDataReader | undefined {
  const isDefault = !options?.resolve && !options?.loadBindings;
  try {
    const resolve = options?.resolve ?? createRequire(__filename).resolve;
    const apiPath = resolve('@duckdb/node-api');
    const bindings = (
      options?.loadBindings
        ? options.loadBindings(apiPath)
        : createRequire(apiPath)('@duckdb/node-bindings')
    ) as {
      data_chunk_get_vector?: StringDataReader['getVector'];
      vector_get_string_data?: StringDataReader['getStringData'];
    };
    if (
      typeof bindings.data_chunk_get_vector === 'function' &&
      typeof bindings.vector_get_string_data === 'function'
    ) {
      return {
        getVector: bindings.data_chunk_get_vector,
        getStringData: bindings.vector_get_string_data,
      };
    }
  } catch {
    /* fall through to warning + undefined */
  }
  if (isDefault && !warnedFallback) {
    warnedFallback = true;
    console.warn(
      '[sqlLocal] DuckDB vector_get_string_data binding unavailable; falling back to vector.getItem()'
    );
  }
  return undefined;
}
