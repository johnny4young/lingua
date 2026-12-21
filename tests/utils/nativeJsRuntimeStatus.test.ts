import { describe, expect, it } from 'vitest';
import enCommon from '../../src/renderer/i18n/locales/en/common.json';
import esCommon from '../../src/renderer/i18n/locales/es/common.json';
import {
  isNativeJsRuntimeMode,
  nativeDetectStatus,
  nativeJsRuntimeHintKey,
  type NativeJsRuntimeMode,
  type NativeJsRuntimeStatus,
} from '../../src/renderer/utils/nativeJsRuntimeStatus';

describe('nativeJsRuntimeStatus', () => {
  it('classifies installed, missing, and check-failed detection results distinctly', () => {
    expect(nativeDetectStatus({ installed: true })).toBe('installed');
    expect(nativeDetectStatus({ installed: true, reason: 'check-failed' })).toBe('installed');
    expect(nativeDetectStatus({ installed: false })).toBe('missing');
    expect(nativeDetectStatus({ installed: false, reason: 'missing' })).toBe('missing');
    expect(nativeDetectStatus({ installed: false, reason: 'check-failed' })).toBe('check-failed');
  });

  it('identifies native JS runtime modes accurately', () => {
    expect(isNativeJsRuntimeMode('node')).toBe(true);
    expect(isNativeJsRuntimeMode('deno')).toBe(true);
    expect(isNativeJsRuntimeMode('bun')).toBe(true);
    expect(isNativeJsRuntimeMode('worker')).toBe(false);
    expect(isNativeJsRuntimeMode('browser-preview')).toBe(false);
  });

  it('maps every (mode, status) pair to an existing i18n key in both EN and ES catalogs', () => {
    const modes: NativeJsRuntimeMode[] = ['node', 'deno', 'bun'];
    const statuses: NativeJsRuntimeStatus[] = ['checking', 'installed', 'missing', 'check-failed'];
    const enCatalog = enCommon as Record<string, string>;
    const esCatalog = esCommon as Record<string, string>;

    for (const mode of modes) {
      for (const status of statuses) {
        const key = nativeJsRuntimeHintKey(mode, status);
        expect(enCatalog[key], `missing EN key ${key}`).toBeTruthy();
        expect(esCatalog[key], `missing ES key ${key}`).toBeTruthy();
      }
    }

    expect(nativeJsRuntimeHintKey('node', 'installed')).toBe('runtimeMode.hint.node.ready');
    expect(nativeJsRuntimeHintKey('deno', 'missing')).toBe('runtimeMode.hint.deno.missingBinary');
    expect(nativeJsRuntimeHintKey('bun', 'checking')).toBe('runtimeMode.hint.bun.detecting');
    expect(nativeJsRuntimeHintKey('node', 'check-failed')).toBe('runtimeMode.hint.detectFailed');
  });
});
