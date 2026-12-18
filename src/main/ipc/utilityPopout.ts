import { ipcMain } from 'electron';
import { isDeveloperUtilityId, type DeveloperUtilityId } from '../../shared/developerUtilityIds';
import type { IpcInvokeArgs, IpcInvokeChannel } from '../../shared/ipcContract';
import {
  isValidUtilityPopoutThemePayload,
  sanitizeUtilityPopoutTheme,
  type UtilityPopoutOpenOptions,
} from '../../shared/utilityPopout';
import type { UtilityPopoutManager } from '../utilityPopout';
import { validatedHandle } from './typedHandle';

type UtilityPopoutInvokeChannel = Extract<IpcInvokeChannel, `utility-popout:${string}`>;

class InvalidUtilityPopoutIpcArgumentsError extends TypeError {
  readonly code = 'ERR_INVALID_IPC_ARGUMENTS';

  constructor(channel: UtilityPopoutInvokeChannel, field: string) {
    super(`Invalid IPC arguments for ${channel}: ${field}`);
    this.name = 'InvalidUtilityPopoutIpcArgumentsError';
  }
}

function invalid(channel: UtilityPopoutInvokeChannel, field: string): never {
  throw new InvalidUtilityPopoutIpcArgumentsError(channel, field);
}

function assertCount(
  channel: UtilityPopoutInvokeChannel,
  args: readonly unknown[],
  minimum: number,
  maximum = minimum
): void {
  if (args.length < minimum || args.length > maximum) {
    invalid(channel, 'arity');
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseOpenOptions(
  channel: UtilityPopoutInvokeChannel,
  rawOptions: unknown
): UtilityPopoutOpenOptions | undefined {
  if (rawOptions === undefined) return undefined;
  if (!isPlainRecord(rawOptions)) invalid(channel, 'options');

  let alwaysOnTop: boolean | undefined;
  if (rawOptions.alwaysOnTop !== undefined) {
    if (typeof rawOptions.alwaysOnTop !== 'boolean') {
      invalid(channel, 'options.alwaysOnTop');
    }
    alwaysOnTop = rawOptions.alwaysOnTop;
  }

  let theme: ReturnType<typeof sanitizeUtilityPopoutTheme> | undefined;
  if (rawOptions.theme !== undefined) {
    if (!isValidUtilityPopoutThemePayload(rawOptions.theme)) {
      invalid(channel, 'options.theme');
    }
    theme = sanitizeUtilityPopoutTheme(rawOptions.theme);
  }

  return { alwaysOnTop, theme };
}

export function parseUtilityPopoutOpenArgs(
  args: readonly unknown[]
): IpcInvokeArgs<'utility-popout:open'> {
  assertCount('utility-popout:open', args, 1, 2);
  if (!isDeveloperUtilityId(args[0])) {
    invalid('utility-popout:open', 'utilityId');
  }
  const options = parseOpenOptions('utility-popout:open', args[1]);
  return [args[0], options];
}

export function parseUtilityPopoutGetStateArgs(
  args: readonly unknown[]
): IpcInvokeArgs<'utility-popout:get-state'> {
  assertCount('utility-popout:get-state', args, 0, 1);
  if (args[0] === undefined) return [undefined];
  if (!isDeveloperUtilityId(args[0])) {
    invalid('utility-popout:get-state', 'utilityId');
  }
  return [args[0] as DeveloperUtilityId];
}

export function parseUtilityPopoutPinArgs(
  args: readonly unknown[]
): IpcInvokeArgs<'utility-popout:set-always-on-top'> {
  assertCount('utility-popout:set-always-on-top', args, 1);
  if (typeof args[0] !== 'boolean') {
    invalid('utility-popout:set-always-on-top', 'alwaysOnTop');
  }
  return [args[0]];
}

export function parseUtilityPopoutEmptyArgs(
  channel: 'utility-popout:focus-main' | 'utility-popout:list-open'
): (args: readonly unknown[]) => [] {
  return (args: readonly unknown[]) => {
    assertCount(channel, args, 0);
    return [];
  };
}

export function registerUtilityPopoutHandlers(manager: UtilityPopoutManager): void {
  validatedHandle(
    'utility-popout:open',
    parseUtilityPopoutOpenArgs,
    (event, utilityId, options) => manager.open(utilityId, options, event.sender.id)
  );

  validatedHandle(
    'utility-popout:get-state',
    parseUtilityPopoutGetStateArgs,
    (event, utilityId) => manager.getState(event.sender.id, utilityId)
  );

  validatedHandle(
    'utility-popout:set-always-on-top',
    parseUtilityPopoutPinArgs,
    (event, alwaysOnTop) => manager.setAlwaysOnTop(event.sender.id, alwaysOnTop)
  );

  validatedHandle(
    'utility-popout:focus-main',
    parseUtilityPopoutEmptyArgs('utility-popout:focus-main'),
    () => manager.focusMain()
  );

  validatedHandle(
    'utility-popout:list-open',
    parseUtilityPopoutEmptyArgs('utility-popout:list-open'),
    () => manager.listOpen()
  );

  ipcMain.on('utility-popout:sync-theme', (event, rawTheme: unknown) => {
    if (manager.isPopoutWebContents(event.sender.id)) return;
    if (!isValidUtilityPopoutThemePayload(rawTheme)) return;
    manager.syncTheme(sanitizeUtilityPopoutTheme(rawTheme));
  });
}
