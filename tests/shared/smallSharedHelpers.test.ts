/** @vitest-environment node */
import { describe, expect, it } from 'vitest';
import { withDocumentWriteLock } from '../../src/shared/documentWrite';
import { hasSafeModeSearchParam, withSafeModeQuery } from '../../src/shared/safeMode';
import { isSensitiveQueryParamKey } from '../../src/shared/sensitiveQueryParam';

describe('isSensitiveQueryParamKey', () => {
  it.each(['token', 'access_token', 'apiKey', 'API-KEY', 'password', 'pwd', 'sig', 'session_id', ' key '])(
    'redacts %s',
    name => expect(isSensitiveQueryParamKey(name)).toBe(true)
  );

  it.each(['X-Amz-Signature', 'X-Goog-Credential', 'private_token', 'client_secret_v2'])(
    'redacts the vendor-prefixed %s',
    name => expect(isSensitiveQueryParamKey(name)).toBe(true)
  );

  it.each(['page', 'q', 'keyword', 'monkey', 'author', 'sort', 'signed'])('keeps %s', name =>
    expect(isSensitiveQueryParamKey(name)).toBe(false)
  );
});

describe('safe mode query', () => {
  it('adds the flag while keeping the rest of the URL', () => {
    expect(withSafeModeQuery('https://app.linguacode.dev/?share=abc#frag')).toBe(
      'https://app.linguacode.dev/?share=abc&safe-mode=1#frag'
    );
    expect(withSafeModeQuery('https://app.linguacode.dev/?safe-mode=0')).toBe(
      'https://app.linguacode.dev/?safe-mode=1'
    );
  });

  it('falls back to a relative link for an unparseable URL', () => {
    expect(withSafeModeQuery('not a url')).toBe('?safe-mode=1');
  });

  it('reads the flag only when it is exactly 1', () => {
    expect(hasSafeModeSearchParam('?safe-mode=1')).toBe(true);
    expect(hasSafeModeSearchParam('?a=b&safe-mode=1')).toBe(true);
    expect(hasSafeModeSearchParam('?safe-mode=true')).toBe(false);
    expect(hasSafeModeSearchParam('')).toBe(false);
  });
});

describe('withDocumentWriteLock', () => {
  it('runs writes to one document in order and others in parallel', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const first = withDocumentWriteLock('a', async () => {
      await new Promise<void>(resolve => (releaseFirst = resolve));
      order.push('a1');
    });
    const second = withDocumentWriteLock('a', async () => void order.push('a2'));
    await withDocumentWriteLock('b', async () => void order.push('b1'));
    expect(order).toEqual(['b1']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(['b1', 'a1', 'a2']);
  });

  it('lets the next write run after one fails, and reports the failure to its own caller', async () => {
    const failed = withDocumentWriteLock('c', async () => {
      throw new Error('disk full');
    });
    const next = withDocumentWriteLock('c', async () => 'saved');
    await expect(failed).rejects.toThrow('disk full');
    await expect(next).resolves.toBe('saved');
  });
});
