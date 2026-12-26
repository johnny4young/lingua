/**
 * Importer registry unit tests.
 *
 * Pins the closed enum + the basic registry contract (later
 * adapters extend the same shape; renaming the API here breaks
 * downstream importers).
 */

import { describe, expect, it } from 'vitest';
import {
  IMPORTER_REGISTRY,
  detectImporter,
  getImporter,
  listImporters,
} from '../../../src/shared/importers/registry';
import { IMPORTER_IDS } from '../../../src/shared/importers/types';

describe('IMPORTER_REGISTRY', () => {
  it('exposes the closed-enum id surface', () => {
    expect(Object.keys(IMPORTER_REGISTRY).sort()).toEqual(
      [...IMPORTER_IDS].sort()
    );
  });

  it('ships curl-http + ipynb-notebook + postman/bruno collections + linguanb + val-town', () => {
    expect([...IMPORTER_IDS].sort()).toEqual([
      'bruno-collection',
      'curl-http',
      'ipynb-notebook',
      'linguanb-notebook',
      'postman-collection',
      'val-town',
    ]);
  });

  it('lists linguanb-notebook BEFORE ipynb-notebook so its specific detect wins', () => {
    // A `.linguanb` envelope embeds an inner `"cells":` array that the
    // ipynb adapter would otherwise claim; registry order routes the
    // specific `format` marker first.
    const ids = Object.keys(IMPORTER_REGISTRY);
    expect(ids.indexOf('linguanb-notebook')).toBeLessThan(
      ids.indexOf('ipynb-notebook')
    );
  });
});

describe('getImporter', () => {
  it('returns the cURL adapter for "curl-http"', () => {
    const adapter = getImporter('curl-http');
    expect(adapter?.id).toBe('curl-http');
  });

  it('returns the ipynb adapter for "ipynb-notebook"', () => {
    const adapter = getImporter('ipynb-notebook');
    expect(adapter?.id).toBe('ipynb-notebook');
  });

  it('returns the postman + bruno adapters', () => {
    expect(getImporter('postman-collection')?.id).toBe('postman-collection');
    expect(getImporter('bruno-collection')?.id).toBe('bruno-collection');
  });

  it('returns undefined for unknown ids', () => {
    expect(getImporter('not-a-real-id')).toBeUndefined();
  });
});

describe('listImporters', () => {
  it('enumerates every registered adapter', () => {
    const adapters = listImporters();
    expect(adapters).toHaveLength(IMPORTER_IDS.length);
  });
});

describe('detectImporter', () => {
  it('auto-picks curl-http for cURL input', () => {
    expect(detectImporter('curl https://example.com')).toBe('curl-http');
  });

  it('auto-picks ipynb-notebook for a Jupyter v4 JSON payload', () => {
    expect(
      detectImporter('{ "nbformat": 4, "cells": [] }')
    ).toBe('ipynb-notebook');
  });

  it('auto-picks postman-collection for a v2.1 collection JSON', () => {
    expect(
      detectImporter(
        '{ "info": { "schema": "v2.1.0" }, "item": [{ "request": { "method": "GET", "url": "https://x.dev" } }] }'
      )
    ).toBe('postman-collection');
  });

  it('auto-picks bruno-collection for a .bru request file', () => {
    expect(
      detectImporter('get {\n  url: https://x.dev\n}\n')
    ).toBe('bruno-collection');
  });

  it('auto-picks bruno-collection for an OpenCollection YAML request', () => {
    expect(
      detectImporter(
        'info:\n  name: Ping\n  type: http\nhttp:\n  method: get\n  url: https://x.dev\n'
      )
    ).toBe('bruno-collection');
  });

  it('returns null when nothing claims the input', () => {
    expect(detectImporter('GET / HTTP/1.1')).toBeNull();
  });

  it('routes a large (>256 KiB) Postman collection to postman-collection', () => {
    const largePostman = JSON.stringify({
      info: {
        name: 'Big Collection',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      },
      item: [
        {
          name: 'Ping',
          request: {
            method: 'POST',
            url: 'https://x.dev',
            body: { mode: 'raw', raw: JSON.stringify({ cells: [], pad: 'd'.repeat(300_000) }) },
          },
        },
      ],
    });
    expect(detectImporter(largePostman)).toBe('postman-collection');
  });

  it('routes a 1 MiB .ipynb with metadata first to ipynb-notebook', () => {
    const largeIpynb = JSON.stringify({
      metadata: { notes: 'm'.repeat(300_000) },
      nbformat: 4,
      cells: [
        {
          cell_type: 'code',
          source: ['print(1)'],
          outputs: [
            { output_type: 'display_data', data: { 'image/png': 'A'.repeat(800_000) } },
          ],
        },
      ],
    });
    expect(detectImporter(largeIpynb)).toBe('ipynb-notebook');
  });

  it('routes Postman and Val Town JSON with nested nbformat keys to their own importers', () => {
    const postmanWithNestedNbformat = JSON.stringify({
      info: {
        name: 'API Collection',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      },
      extra: { nbformat: 4 },
      item: [{ name: 'Ping', request: { method: 'GET', url: 'https://x.dev' } }],
    });
    expect(detectImporter(postmanWithNestedNbformat)).toBe('postman-collection');

    const valTownWithNestedNbformat = JSON.stringify({
      format: 'vt-export',
      name: 'demo',
      files: [
        {
          path: 'index.ts',
          content: 'export default function() { return {"nbformat": 4}; }',
        },
      ],
      extra: { nbformat: 4 },
    });
    expect(detectImporter(valTownWithNestedNbformat)).toBe('val-town');
  });
});
