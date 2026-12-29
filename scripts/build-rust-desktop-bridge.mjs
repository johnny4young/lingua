#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

import { isDirectInvocation } from './lib/isDirectInvocation.mjs';
import { stripArgSeparator } from './lib/cli-args.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY_PATH = path.join(repoRoot, 'src/preload/wryBridgeEntry.ts');
const OUTPUT_PATH = path.join(repoRoot, 'rust/desktop/src/wry-bridge.js');

export async function buildWryBridgeCode(entryPath = ENTRY_PATH) {
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: false,
    legalComments: 'none',
    banner: {
      js: '// Generated from src/preload/wryBridgeEntry.ts via scripts/build-rust-desktop-bridge.mjs. Do not edit by hand.',
    },
  });
  const code = result.outputFiles[0]?.text ?? '';
  if (!code.trim()) {
    throw new Error('esbuild produced an empty Wry desktop bridge bundle');
  }
  return code;
}

export async function main(argv = process.argv.slice(2)) {
  const args = stripArgSeparator(argv);
  const checkOnly = args.includes('--check');
  const code = await buildWryBridgeCode();

  if (checkOnly) {
    if (!fs.existsSync(OUTPUT_PATH)) {
      console.error(`Missing generated bridge: ${path.relative(repoRoot, OUTPUT_PATH)}`);
      return 1;
    }
    const existing = fs.readFileSync(OUTPUT_PATH, 'utf8');
    if (existing.replace(/\r\n/g, '\n') !== code.replace(/\r\n/g, '\n')) {
      console.error(
        `Stale Wry desktop bridge at ${path.relative(repoRoot, OUTPUT_PATH)}. Run: node scripts/build-rust-desktop-bridge.mjs`
      );
      return 1;
    }
    console.log('wry-bridge: up to date.');
    return 0;
  }

  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, code, 'utf8');
  console.log(`Wrote ${path.relative(repoRoot, OUTPUT_PATH)} (${Buffer.byteLength(code)} bytes).`);
  return 0;
}

if (isDirectInvocation(import.meta.url)) {
  process.exitCode = await main();
}
