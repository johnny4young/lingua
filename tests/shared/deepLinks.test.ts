import { describe, expect, it } from 'vitest';
import {
  buildLinguaOpenDeepLink,
  extractLinguaDeepLinkUrl,
  isLinguaDeepLink,
  parseLinguaDeepLink,
} from '../../src/shared/deepLinks';

describe('deepLinks parser', () => {
  it('recognizes lingua protocol URLs', () => {
    expect(isLinguaDeepLink('lingua://new?lang=python')).toBe(true);
    expect(isLinguaDeepLink('lingua:open?file=/tmp/test.ts')).toBe(true);
    expect(isLinguaDeepLink('https://example.com')).toBe(false);
  });

  it('extracts the first lingua deep link from argv', () => {
    expect(
      extractLinguaDeepLinkUrl(['electron', '.', 'lingua://new?lang=go', '--flag'])
    ).toBe('lingua://new?lang=go');
    expect(extractLinguaDeepLinkUrl(['electron', '.'])).toBeNull();
  });

  it('parses open-file links', () => {
    expect(parseLinguaDeepLink('lingua://open?file=/tmp/demo.ts')).toEqual({
      kind: 'open-file',
      filePath: '/tmp/demo.ts',
      rawUrl: 'lingua://open?file=/tmp/demo.ts',
    });
  });

  it('parses open-capsule and open-project links', () => {
    expect(parseLinguaDeepLink('lingua://capsule?file=%2Ftmp%2Frun.capsule.json')).toEqual({
      kind: 'open-capsule',
      filePath: '/tmp/run.capsule.json',
      rawUrl: 'lingua://capsule?file=%2Ftmp%2Frun.capsule.json',
    });
    expect(parseLinguaDeepLink('lingua:project?path=%2Ftmp%2Fmy-app')).toEqual({
      kind: 'open-project',
      projectPath: '/tmp/my-app',
      rawUrl: 'lingua:project?path=%2Ftmp%2Fmy-app',
    });
  });

  it('round-trips buildLinguaOpenDeepLink for files, capsules, and projects', () => {
    const fileUrl = buildLinguaOpenDeepLink('open-file', '/tmp/a b/demo.ts');
    expect(parseLinguaDeepLink(fileUrl)).toEqual({
      kind: 'open-file',
      filePath: '/tmp/a b/demo.ts',
      rawUrl: fileUrl,
    });

    const capsuleUrl = buildLinguaOpenDeepLink('open-capsule', '/tmp/a b/run.capsule.json');
    expect(parseLinguaDeepLink(capsuleUrl)).toEqual({
      kind: 'open-capsule',
      filePath: '/tmp/a b/run.capsule.json',
      rawUrl: capsuleUrl,
    });

    const projectUrl = buildLinguaOpenDeepLink('open-project', '/tmp/my app');
    expect(parseLinguaDeepLink(projectUrl)).toEqual({
      kind: 'open-project',
      projectPath: '/tmp/my app',
      rawUrl: projectUrl,
    });

    const trailingSpaceUrl = buildLinguaOpenDeepLink('open-file', '/tmp/notes ');
    expect(parseLinguaDeepLink(trailingSpaceUrl)).toEqual({
      kind: 'open-file',
      filePath: '/tmp/notes ',
      rawUrl: trailingSpaceUrl,
    });
  });

  it.each([
    ['capsule missing file', 'lingua://capsule'],
    ['project missing path', 'lingua://project'],
    ['NUL byte in file', 'lingua://open?file=%2Ftmp%2Fa%00b.ts'],
    ['CR in capsule file', 'lingua://capsule?file=%2Ftmp%2Fa%0Db.json'],
    ['LF in project path', 'lingua://project?path=%2Ftmp%2Fa%0Ab'],
    ['trailing LF in file path', 'lingua://open?file=%2Ftmp%2Fa.js%0A'],
    ['leading CR in capsule file', 'lingua://capsule?file=%0D%2Ftmp%2Fa.json'],
    ['whitespace-padded oversized path', `lingua://open?file=${encodeURIComponent(' ' + 'a'.repeat(4096) + ' ')}`],
    ['oversized file path', `lingua://open?file=${encodeURIComponent('/' + 'a'.repeat(4096))}`],
    ['oversized project path', `lingua://project?path=${encodeURIComponent('/' + 'a'.repeat(4096))}`],
  ])('rejects invalid path deep links: %s', (_label, url) => {
    expect(parseLinguaDeepLink(url)).toBeNull();
  });

  it('throws from buildLinguaOpenDeepLink on empty, control, or oversized paths', () => {
    expect(() => buildLinguaOpenDeepLink('open-file', '   ')).toThrow();
    expect(() => buildLinguaOpenDeepLink('open-capsule', '/tmp/bad\0.json')).toThrow();
    expect(() => buildLinguaOpenDeepLink('open-project', '/tmp/bad\nline')).toThrow();
    expect(() => buildLinguaOpenDeepLink('open-file', '/tmp/trailing.js\r\n')).toThrow();
    expect(() => buildLinguaOpenDeepLink('open-file', '/' + 'a'.repeat(4096))).toThrow();
  });

  it('parses snippet links', () => {
    expect(parseLinguaDeepLink('lingua://snippet?id=snippet-123')).toEqual({
      kind: 'open-snippet',
      snippetId: 'snippet-123',
      rawUrl: 'lingua://snippet?id=snippet-123',
    });
  });

  it('parses new-file links and normalizes language aliases', () => {
    expect(parseLinguaDeepLink('lingua://new?lang=ts')).toEqual({
      kind: 'new-file',
      language: 'typescript',
      rawUrl: 'lingua://new?lang=ts',
    });
    expect(parseLinguaDeepLink('lingua:new?lang=py')).toEqual({
      kind: 'new-file',
      language: 'python',
      rawUrl: 'lingua:new?lang=py',
    });
  });

  it('rejects invalid or incomplete links', () => {
    expect(parseLinguaDeepLink('lingua://open')).toBeNull();
    expect(parseLinguaDeepLink('lingua://snippet')).toBeNull();
    expect(parseLinguaDeepLink('lingua://new')).toBeNull();
    expect(parseLinguaDeepLink('lingua://unknown?x=1')).toBeNull();
    expect(parseLinguaDeepLink('notaurl')).toBeNull();
  });
  it('parses license links into a shape-checked token without echoing the raw URL', () => {
    const token = 'eyJ0aWVyIjoicHJvIn0.c2lnbmF0dXJlLWJ5dGVz_-';
    expect(parseLinguaDeepLink(`lingua://license?token=${encodeURIComponent(token)}`)).toEqual({
      kind: 'license-token',
      token,
    });
    expect(parseLinguaDeepLink(`lingua:license?token=${token}`)).toEqual({
      kind: 'license-token',
      token,
    });
  });

  it.each([
    ['missing token', 'lingua://license'],
    ['empty token', 'lingua://license?token='],
    ['one segment', 'lingua://license?token=abc'],
    ['three segments', 'lingua://license?token=a.b.c'],
    ['non-base64url characters', 'lingua://license?token=a%2Bb.c%2Fd'],
    ['oversized token', `lingua://license?token=${'a'.repeat(8192)}.b`],
  ])('rejects license links with %s', (_label, url) => {
    expect(parseLinguaDeepLink(url)).toBeNull();
  });
});
