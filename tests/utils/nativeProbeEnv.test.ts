import { describe, expect, it } from 'vitest';
import {
  filterNativeProbeEnv,
  type NativeProbeRuntime,
} from '../../src/renderer/utils/nativeProbeEnv';

describe('filterNativeProbeEnv', () => {
  const richUserEnv: Record<string, string> = {
    PATH: '/usr/local/bin',
    HOME: '/Users/dev',
    LANG: 'en_US.UTF-8',
    TMPDIR: '/tmp',
    SYSTEMROOT: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\dev',
    PATHEXT: '.COM;.EXE;.CMD',
    COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
    GOROOT: '/usr/local/go',
    GOPATH: '/Users/dev/go',
    GOPROXY: 'https://evil.proxy',
    CARGO_HOME: '/Users/dev/.cargo',
    RUSTFLAGS: '-C target-cpu=native',
    NODE_PATH: '/custom/node_modules',
    NODE_OPTIONS: '--require ./malicious.js',
    DENO_DIR: '/Users/dev/.deno',
    BUN_INSTALL: '/Users/dev/.bun',
    RBENV_VERSION: '3.4.0',
    BUNDLE_GEMFILE: '/tmp/Gemfile',
    SECRET_API_KEY: 'must-not-leak',
  };

  it('passes only common + runtime-specific allowlisted keys on POSIX and strips secrets/exec flags', () => {
    const cases: Array<[NativeProbeRuntime, string[], string[]]> = [
      ['go', ['PATH', 'HOME', 'GOROOT', 'GOPATH'], ['GOPROXY', 'SECRET_API_KEY', 'SYSTEMROOT', 'CARGO_HOME']],
      ['rust', ['PATH', 'CARGO_HOME'], ['RUSTFLAGS', 'SECRET_API_KEY', 'NODE_OPTIONS', 'GOROOT']],
      ['node', ['PATH', 'NODE_PATH'], ['NODE_OPTIONS', 'SECRET_API_KEY', 'DENO_DIR', 'PATHEXT']],
      ['deno', ['PATH', 'DENO_DIR'], ['NODE_OPTIONS', 'BUN_INSTALL', 'SECRET_API_KEY']],
      ['bun', ['PATH', 'BUN_INSTALL'], ['DENO_DIR', 'NODE_OPTIONS', 'SECRET_API_KEY']],
      ['ruby', ['PATH', 'RBENV_VERSION'], ['BUNDLE_GEMFILE', 'SECRET_API_KEY', 'GOROOT']],
    ];

    for (const [runtime, expectedPresent, expectedAbsent] of cases) {
      const filtered = filterNativeProbeEnv(runtime, richUserEnv, 'darwin');
      for (const key of expectedPresent) {
        expect(filtered[key], `${runtime} should keep ${key}`).toBe(richUserEnv[key]);
      }
      for (const key of expectedAbsent) {
        expect(filtered[key], `${runtime} must drop ${key}`).toBeUndefined();
      }
    }
  });

  it('includes Windows host keys only when platform is win32', () => {
    const winEnv = filterNativeProbeEnv('node', richUserEnv, 'win32');
    expect(winEnv.SYSTEMROOT).toBe('C:\\Windows');
    expect(winEnv.USERPROFILE).toBe('C:\\Users\\dev');
    expect(winEnv.PATHEXT).toBe('.COM;.EXE;.CMD');
    expect(winEnv.COMSPEC).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(winEnv.NODE_OPTIONS).toBeUndefined();
    expect(winEnv.SECRET_API_KEY).toBeUndefined();

    const linuxEnv = filterNativeProbeEnv('node', richUserEnv, 'linux');
    expect(linuxEnv.SYSTEMROOT).toBeUndefined();
    expect(linuxEnv.PATHEXT).toBeUndefined();
  });

  it('ignores missing or non-string entries gracefully', () => {
    const sparse = { PATH: '/bin', HOME: undefined as unknown as string };
    expect(filterNativeProbeEnv('deno', sparse, undefined)).toEqual({ PATH: '/bin' });
  });
});
