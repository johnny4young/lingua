import { contextBridge } from 'electron';
import { createDesktopBridge, type ClientTransport } from '../shared/desktopBridge';
import { DESKTOP_SMOKE_FLAG } from '../shared/desktopSmoke';
import { typedInvoke, typedOn, typedSend } from './ipcTyped';

const desktopSmokeEnabled =
  process.env.LINGUA_DESKTOP_SMOKE === '1' ||
  process.argv.includes(DESKTOP_SMOKE_FLAG);

const electronTransport: ClientTransport = {
  invoke: typedInvoke,
  send: typedSend,
  on: typedOn,
};

contextBridge.exposeInMainWorld(
  'lingua',
  createDesktopBridge({
    transport: electronTransport,
    platform: process.platform,
    desktopSmokeEnabled,
  })
);
