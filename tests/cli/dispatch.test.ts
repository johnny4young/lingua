// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { CLI_EXIT_CODES } from '../../src/cli/exit-codes';
import { dispatch } from '../../src/cli/lingua';
import { createFakeIo } from './io-fake';

describe('lingua dispatch error handling and labels', () => {
  it('reports the verify-suite label when capsule verify-suite is missing its file', async () => {
    const { io, state } = createFakeIo();
    const code = await dispatch(['capsule', 'verify-suite'], io);
    expect(code).toBe(CLI_EXIT_CODES.userInputError);
    expect(state.stderr).toContain('capsule verify-suite');
  });

  it('passes --color through to completion install failures', async () => {
    const { io, state } = createFakeIo({
      environment: { HOME: '/home/tester', PATH: '/empty' },
    });
    const code = await dispatch(['--color', 'always', 'completion', 'install', '--yes'], io);
    expect(code).toBe(CLI_EXIT_CODES.unsupportedCapability);
    expect(state.stderr).toContain('\u001b[');
  });

  it('catches unexpected internal throws and returns exit code 4 respecting --json', async () => {
    const { io, state } = createFakeIo();
    io.writeStdout = () => {
      throw new Error('simulated stdout failure');
    };
    const code = await dispatch(['list', 'utilities'], io);
    expect(code).toBe(CLI_EXIT_CODES.internal);
    expect(state.stderr).toContain('internal-error');
    expect(state.stderr).toContain('simulated stdout failure');

    const jsonFake = createFakeIo();
    let threw = false;
    const origWriteStdout = jsonFake.io.writeStdout;
    jsonFake.io.writeStdout = text => {
      if (!threw) {
        threw = true;
        throw new Error('simulated first write failure');
      }
      origWriteStdout(text);
    };
    const jsonCode = await dispatch(['--json', 'list', 'utilities'], jsonFake.io);
    expect(jsonCode).toBe(CLI_EXIT_CODES.internal);
    const payload = JSON.parse(jsonFake.state.stdout);
    expect(payload.ok).toBe(false);
    expect(payload.reason).toBe('internal-error');
  });
});
