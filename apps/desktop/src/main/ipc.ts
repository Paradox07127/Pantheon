import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import type { BridgeResult } from '@pantheon/protocol';
import type { WindowContext } from './window.js';

/** The sender guards over the open windows; every pantheon: handler registers through them. */
export const createIpc = (windows: Map<BrowserWindow, WindowContext>) => {
  /** The open window whose page sent the call; none for another sender or a frame in the page. */
  const senderWindow = (event: IpcMainEvent | IpcMainInvokeEvent): BrowserWindow | undefined =>
    [...windows.keys()].find(
      (window) =>
        event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame,
    );
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent): boolean =>
    senderWindow(event) !== undefined;
  const forbidden: BridgeResult<never> = {
    ok: false,
    error: { code: 'forbidden_sender', message: 'Only a Pantheon window may use this channel' },
  };
  /** Like handle, with the window that sent the call as the handler's first argument. */
  const handleFrom = (
    channel: string,
    handler: (from: BrowserWindow, ...args: any[]) => Promise<BridgeResult<unknown>>,
  ): void => {
    ipcMain.handle(channel, (event, ...args) => {
      const from = senderWindow(event);
      return from ? handler(from, ...args) : forbidden;
    });
  };
  const handle = (
    channel: string,
    handler: (...args: any[]) => Promise<BridgeResult<unknown>>,
  ): void => handleFrom(channel, (_from, ...args) => handler(...args));
  return { senderWindow, trusted, forbidden, handleFrom, handle };
};
