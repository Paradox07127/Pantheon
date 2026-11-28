import { app } from 'electron';
import type { WaitingSession } from '@pantheon/protocol';
import { menuText } from './locales.js';

/** The tray tooltip and the taskbar badge's name: the app's name, with the count once there is one. */
export const countLabel = (count: number): string =>
  count > 0 ? menuText().trayCount(app.name, count) : app.name;
/** The figures of the taskbar badge, three dots wide; each row's bits, top row first. */
const FIGURES: Record<string, readonly number[]> = {
  '0': [7, 5, 5, 5, 7],
  '1': [2, 6, 2, 2, 7],
  '2': [7, 1, 7, 4, 7],
  '3': [7, 1, 7, 1, 7],
  '4': [5, 5, 7, 1, 1],
  '5': [7, 4, 7, 1, 7],
  '6': [7, 4, 7, 5, 7],
  '7': [7, 1, 1, 1, 1],
  '8': [7, 5, 7, 5, 7],
  '9': [7, 5, 7, 1, 7],
  '+': [0, 2, 7, 2, 0],
};
/** A 32 px premultiplied BGRA red disc with the count in white, 99+ past 99. */
export const countBitmap = (count: number): Buffer => {
  const text = count > 99 ? '99+' : String(count);
  const dot = text.length > 2 ? 2 : 3;
  const left = Math.round((32 - (text.length * 4 - 1) * dot) / 2);
  const top = Math.round((32 - 5 * dot) / 2);
  const bitmap = Buffer.alloc(32 * 32 * 4);
  for (let y = 0; y < 32; y++)
    for (let x = 0; x < 32; x++) {
      // Sixteen samples a pixel smooth the disc's edge.
      let inside = 0;
      for (let i = 0; i < 16; i++)
        if (Math.hypot(x + (i % 4) / 4 + 0.125 - 16, y + Math.floor(i / 4) / 4 + 0.125 - 16) < 16)
          inside++;
      const alpha = (inside / 16) * 255;
      const column = Math.floor((x - left) / dot);
      const row = Math.floor((y - top) / dot);
      const figure = FIGURES[text[Math.floor(column / 4)] ?? ''];
      const lit = column % 4 < 3 && ((figure?.[row] ?? 0) >> (2 - (column % 4))) & 1;
      const colour = lit ? [255, 255, 255] : [0x1c, 0x2b, 0xc4];
      bitmap.set(
        [...colour.map((value) => Math.round((value * alpha) / 255)), Math.round(alpha)],
        (y * 32 + x) * 4,
      );
    }
  return bitmap;
};
/** The reported waiting sessions; null unless at most 5, each with non-empty ids and a title. */
export const readWaitingSessions = (value: unknown): WaitingSession[] | null => {
  if (!Array.isArray(value) || value.length > 5) return null;
  const read: WaitingSession[] = [];
  for (const one of value) {
    const { project_id, session_id, title } = (one ?? {}) as Record<string, unknown>;
    if (
      typeof project_id !== 'string' ||
      !project_id ||
      typeof session_id !== 'string' ||
      !session_id ||
      typeof title !== 'string'
    )
      return null;
    read.push({ project_id, session_id, title });
  }
  return read;
};
