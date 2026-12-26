import { describe, expect, it, vi } from 'vitest';
import { DESKTOP_SMOKE_FLAG } from '../../src/shared/desktopSmoke';

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }));

const { hostEnvironment } = await import('../../src/main/sqlHostProcess');

describe('hostEnvironment', () => {
  it('drops database client settings so no driver reads a password or host from them', () => {
    const env = hostEnvironment({ PATH: '/usr/bin', HOME: '/home/u', PGPASSWORD: 'x', PGPASSFILE: '/p', PGHOST: 'h', MYSQL_PWD: 'y', pghost: 'z' });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/u' });
  });
});

describe('sqlHost stdio', () => {
  it('inherits utility-process stdio only when desktop smoke mode is enabled via env or argv flag', async () => {
    const { utilityProcess } = await import('electron');
    const forkMock = vi.mocked(utilityProcess.fork);
    const prevEnv = process.env.LINGUA_DESKTOP_SMOKE;
    const prevArgv = process.argv;
    const stopLaunch = () => {
      throw new Error('stop launch');
    };
    const triggerFork = async () => {
      vi.resetModules();
      const { sqlHost } = await import('../../src/main/sqlHostProcess');
      await sqlHost.call('disconnect', ['conn-1']).catch(() => undefined);
    };
    try {
      delete process.env.LINGUA_DESKTOP_SMOKE;
      process.argv = ['electron', 'main.js'];
      forkMock.mockReset().mockImplementation(stopLaunch);
      await triggerFork();
      expect(forkMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ stdio: 'ignore' })
      );

      process.env.LINGUA_DESKTOP_SMOKE = '1';
      forkMock.mockReset().mockImplementation(stopLaunch);
      await triggerFork();
      expect(forkMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ stdio: 'inherit' })
      );

      delete process.env.LINGUA_DESKTOP_SMOKE;
      process.argv = ['electron', 'main.js', DESKTOP_SMOKE_FLAG];
      forkMock.mockReset().mockImplementation(stopLaunch);
      await triggerFork();
      expect(forkMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ stdio: 'inherit' })
      );
    } finally {
      if (prevEnv === undefined) delete process.env.LINGUA_DESKTOP_SMOKE;
      else process.env.LINGUA_DESKTOP_SMOKE = prevEnv;
      process.argv = prevArgv;
    }
  });
});
