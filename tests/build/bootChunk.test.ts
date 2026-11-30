// @vitest-environment node
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { UserConfig } from 'vite';
import { describe, expect, it } from 'vitest';
import rendererConfig from '../../vite.renderer.config.mts';
import webConfig from '../../vite.web.config.mts';
import { BOOT_SMALL_MODULES, bootSmallGroup } from '../../build/bootChunk.mts';
import { createRendererViteAliases } from '../../build/viteAliases.mts';
import { walkStaticImportGraph } from '../../scripts/lib/staticImportGraph.mjs';

const root = path.resolve(__dirname, '../..');
const groups = (config: UserConfig) => {
  const output = config.build!.rollupOptions!.output!;
  if (Array.isArray(output)) throw new Error('Expected one output');
  const chunking = output.codeSplitting as Exclude<typeof output.codeSplitting, boolean | undefined>;
  return chunking.groups!;
};

describe('desktop boot chunk', () => {
  it('names files that still exist, once each', () => {
    expect(new Set(BOOT_SMALL_MODULES).size).toBe(BOOT_SMALL_MODULES.length);
    for (const file of BOOT_SMALL_MODULES) expect(existsSync(path.join(root, file)), file).toBe(true);
  });

  // The group also takes each listed module's imports, so one that moves
  // behind a lazy boundary would keep its whole tree in the boot download.
  it('lists only modules both renderer and web entries import statically', () => {
    const aliases = Object.entries(createRendererViteAliases(root)).map(
      ([find, target]) => [find, path.relative(root, target).split(path.sep).join('/')] as [string, string]
    );
    for (const entry of ['src/renderer/main.tsx', 'src/web/main.tsx']) {
      const { parents } = walkStaticImportGraph({ repoRoot: root, entry, aliases });
      for (const file of BOOT_SMALL_MODULES) expect(parents.has(file), `${entry} -> ${file}`).toBe(true);
    }
  });

  it('matches the listed modules by path, with either separator', () => {
    const group = bootSmallGroup('/repo');
    expect(group.test('/repo/src/renderer/stores/uiStore.ts')).toBe(true);
    expect(bootSmallGroup('C:\\repo').test('C:\\repo\\src\\shared\\workflowMode.ts')).toBe(true);
    expect(group.test('/repo/src/renderer/stores/editorStore.ts')).toBe(false);
    expect(group.test('/repo/node_modules/zustand/esm/index.mjs')).toBe(false);
  });

  it('applies to both desktop renderer and web below the preload pin', () => {
    for (const config of [
      rendererConfig({ command: 'build', mode: 'production' }),
      webConfig({ command: 'build', mode: 'production' }),
    ]) {
      const boot = groups(config).find(group => group.name === 'boot-small');
      expect(boot).toMatchObject({ priority: 40, minSize: 0 });
      const preload = groups(config).find(group => group.name === 'vite-preload')!;
      expect(preload.priority).toBeGreaterThan(boot!.priority!);
    }
  });
});
