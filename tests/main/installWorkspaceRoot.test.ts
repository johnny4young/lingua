import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  findCargoWorkspaceRoot,
  findNpmWorkspaceRoot,
  listNpmWorkspaceFolders,
} from '../../src/main/installWorkspaceRoot';

let root = '';

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lingua-workspace-root-')));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function write(relativePath: string, content: string): Promise<void> {
  const target = path.join(root, relativePath);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

describe('npm workspaces', () => {
  it.each([
    ['a plain manifest', '{"workspaces":["packages/*"]}', true],
    ['a byte order mark', '\uFEFF{"workspaces":["packages/*"]}', true],
    ['a manifest npm cannot parse', '{"workspaces":["packages/*"],}', false],
    ['a pattern for other folders', '{"workspaces":["apps/*"]}', false],
  ])('finds the root that claims a member: %s', async (_label, manifest, claims) => {
    await write('package.json', manifest);
    await write('packages/web/package.json', '{}');
    expect(await findNpmWorkspaceRoot(path.join(root, 'packages', 'web'))).toBe(
      claims ? root : null
    );
  });

  it.each([
    [['packages/*', './packages/**', '!packages/old'], ['packages']],
    [
      ['packages/*', '@acme/*'],
      ['packages', '@acme'],
    ],
    [['packages/*', '**'], ['.']],
    [['../../../**'], ['.']],
    [['packages/../../*'], ['.']],
    [['.{x,.}/*'], ['.']],
  ])('keeps %j to folders inside the root', async (workspaces, expected) => {
    await write('package.json', JSON.stringify({ workspaces }));
    expect(await listNpmWorkspaceFolders(root)).toEqual(
      expected.map((folder) => path.join(root, folder))
    );
  });
});

const hasCargo = spawnSync('cargo', ['--version']).status === 0;

describe.skipIf(!hasCargo)('cargo workspaces', () => {
  const crate = '[package]\nname = "app"\nversion = "0.1.0"\n';

  it.each([
    ['a member', 'members = ["app"]', crate, 'ws'],
    ['an excluded crate', 'exclude = ["app"]', crate, 'ws/app'],
    [
      'an array that ends in "workspace"',
      'members = ["app"]',
      `${crate}keywords = [\n  "cargo",\n  "workspace"\n]\n`,
      'ws',
    ],
  ])('asks cargo for the root of %s', async (_label, table, manifest, expected) => {
    await write('ws/Cargo.toml', `[workspace]\n${table}\n`);
    await write('ws/app/Cargo.toml', manifest);
    await write('ws/app/src/lib.rs', '');
    expect(await findCargoWorkspaceRoot(path.join(root, 'ws', 'app'))).toBe(
      path.join(root, expected)
    );
  });

  it('follows a quoted package.workspace path to a sibling folder', async () => {
    await write('ws/Cargo.toml', '[workspace]\nmembers = ["../app"]\n');
    await write('app/Cargo.toml', `${crate}"workspace" = "../ws"\n`);
    await write('app/src/lib.rs', '');
    expect(await findCargoWorkspaceRoot(path.join(root, 'app'))).toBe(path.join(root, 'ws'));
  });

  it('rejects when cargo cannot read the manifest', async () => {
    await write('Cargo.toml', '[package\n');
    await expect(findCargoWorkspaceRoot(root)).rejects.toThrow(/Cargo\.toml|table/u);
  });
});
