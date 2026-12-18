import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DEVELOPER_UTILITY_ID,
  DEVELOPER_UTILITY_IDS,
  isDeveloperUtilityId,
} from '../../src/shared/developerUtilityIds';
import {
  buildUtilityPopoutUrl,
  computePopoutWindowBounds,
  createUtilityPopoutTheme,
  isValidUtilityPopoutThemePayload,
  parseUtilityPopoutSearch,
  POPOUT_DEFAULT_HEIGHT,
  POPOUT_DEFAULT_WIDTH,
  resolveUtilityPopoutBackgroundColor,
  sanitizeUtilityPopoutTheme,
} from '../../src/shared/utilityPopout';

describe('developerUtilityIds & utilityPopout shared helpers', () => {
  it('validates every cataloged developer utility id and rejects invalid inputs', () => {
    expect(isDeveloperUtilityId(DEFAULT_DEVELOPER_UTILITY_ID)).toBe(true);
    for (const id of DEVELOPER_UTILITY_IDS) {
      expect(isDeveloperUtilityId(id)).toBe(true);
    }
    expect(isDeveloperUtilityId('unknown-tool')).toBe(false);
    expect(isDeveloperUtilityId('../json')).toBe(false);
    expect(isDeveloperUtilityId('')).toBe(false);
    expect(isDeveloperUtilityId(null)).toBe(false);
    expect(isDeveloperUtilityId(42)).toBe(false);
  });

  it('builds and parses pop-out URLs cleanly while stripping unrelated query/hash parts', () => {
    const built = buildUtilityPopoutUrl(
      'app://lingua/index.html?lingua-showcase=1#old-hash',
      'jwt'
    );
    expect(built).toBe('app://lingua/index.html?utility-popout=jwt');

    const url = new URL(built);
    expect(parseUtilityPopoutSearch(url.search)).toBe('jwt');
    expect(parseUtilityPopoutSearch('?utility-popout=evil-payload')).toBeNull();
    expect(parseUtilityPopoutSearch('?lingua-showcase=1')).toBeNull();
    expect(parseUtilityPopoutSearch('')).toBeNull();
  });

  it('sanitizes theme payloads and recomputes background colors from allowlisted enums', () => {
    expect(resolveUtilityPopoutBackgroundColor('dark', null)).toBe('#0c1017');
    expect(resolveUtilityPopoutBackgroundColor('light', null)).toBe('#f4efe7');
    expect(resolveUtilityPopoutBackgroundColor('dark', 'ink')).toBe('#05090a');
    expect(resolveUtilityPopoutBackgroundColor('light', 'paper')).toBe('#ffffff');

    const sanitized = sanitizeUtilityPopoutTheme({
      theme: 'light',
      palette: 'paper',
      recursiveCode: true,
      backgroundColor: 'javascript:alert(1)',
    });
    expect(sanitized).toEqual(createUtilityPopoutTheme('light', 'paper', true));
    expect(sanitized.backgroundColor).toBe('#ffffff');

    expect(
      sanitizeUtilityPopoutTheme({ theme: 'unknown', palette: 'bogus', recursiveCode: 'yes' })
    ).toEqual(createUtilityPopoutTheme('dark', null, false));
  });

  it('strictly validates wire theme objects', () => {
    expect(
      isValidUtilityPopoutThemePayload(createUtilityPopoutTheme('light', 'paper', true))
    ).toBe(true);
    expect(isValidUtilityPopoutThemePayload(null)).toBe(false);
    expect(isValidUtilityPopoutThemePayload([])).toBe(false);
    expect(isValidUtilityPopoutThemePayload({ theme: 'sepia', palette: null })).toBe(
      false
    );
    expect(isValidUtilityPopoutThemePayload({ theme: 'dark', palette: 'custom' })).toBe(
      false
    );
    expect(
      isValidUtilityPopoutThemePayload({
        theme: 'dark',
        palette: null,
        recursiveCode: 'true',
      })
    ).toBe(false);
  });

  it('computes compact work-area-bounded window coordinates with cascade', () => {
    expect(computePopoutWindowBounds(0)).toEqual({
      width: POPOUT_DEFAULT_WIDTH,
      height: POPOUT_DEFAULT_HEIGHT,
    });

    const first = computePopoutWindowBounds(0, { x: 0, y: 24, width: 1440, height: 900 });
    const second = computePopoutWindowBounds(1, { x: 0, y: 24, width: 1440, height: 900 });
    expect(first.width).toBe(POPOUT_DEFAULT_WIDTH);
    expect(first.height).toBe(POPOUT_DEFAULT_HEIGHT);
    expect((second.x ?? 0) - (first.x ?? 0)).toBeGreaterThan(0);
    expect((second.y ?? 0) - (first.y ?? 0)).toBeGreaterThan(0);

    const cramped = computePopoutWindowBounds(5, { x: 100, y: 50, width: 500, height: 480 });
    expect(cramped.width).toBeLessThanOrEqual(500);
    expect(cramped.height).toBeLessThanOrEqual(480);
    expect((cramped.x ?? 0) + cramped.width).toBeLessThanOrEqual(600);
    expect((cramped.y ?? 0) + cramped.height).toBeLessThanOrEqual(530);
  });
});
