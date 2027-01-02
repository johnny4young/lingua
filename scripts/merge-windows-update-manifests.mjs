#!/usr/bin/env node

import process from 'node:process';
import { parseArgs } from 'node:util';

import { stripArgSeparator } from './lib/cli-args.mjs';
import { isDirectInvocation } from './lib/isDirectInvocation.mjs';
import { mergeWindowsUpdateManifests } from './lib/windowsUpdateManifest.mjs';

if (isDirectInvocation(import.meta.url)) {
  const { values } = parseArgs({
    args: stripArgSeparator(process.argv.slice(2)),
    options: {
      root: { type: 'string', default: 'out-builder' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log('Usage: node scripts/merge-windows-update-manifests.mjs [--root out-builder]');
    process.exit(0);
  }

  mergeWindowsUpdateManifests(values.root).then(
    ({ manifestPath, manifest }) => {
      console.log(
        `Merged Windows updater manifest ${manifestPath} (${manifest.files.map((file) => file.url).join(', ')})`
      );
    },
    (error) => {
      console.error(
        `merge-windows-update-manifests: ${error instanceof Error ? error.message : String(error)}`
      );
      process.exit(1);
    }
  );
}
