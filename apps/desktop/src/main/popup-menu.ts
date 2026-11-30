import type { MenuItemConstructorOptions } from 'electron';
import type { PopupMenuItem } from '@pantheon/protocol';

export const readPopupItems = (value: unknown, depth = 0): PopupMenuItem[] | null => {
  if (!Array.isArray(value) || depth > 2) return null;
  const read: PopupMenuItem[] = [];
  for (const one of value) {
    const { separator, id, label, enabled, checked, danger, items } = (one ?? {}) as Record<
      string,
      unknown
    >;
    if (separator === true) {
      read.push({ separator: true });
      continue;
    }
    const submenu = items === undefined ? undefined : readPopupItems(items, depth + 1);
    if (
      typeof id !== 'string' ||
      typeof label !== 'string' ||
      typeof enabled !== 'boolean' ||
      (checked !== undefined && typeof checked !== 'boolean') ||
      (danger !== undefined && typeof danger !== 'boolean') ||
      submenu === null
    )
      return null;
    read.push({
      id,
      label,
      enabled,
      ...(checked === undefined ? {} : { checked }),
      ...(danger === undefined ? {} : { danger }),
      ...(submenu ? { items: submenu } : {}),
    });
  }
  return read;
};
export const popupTemplate = (
  items: PopupMenuItem[],
  pick: (id: string) => void,
): MenuItemConstructorOptions[] =>
  items.map((item) =>
    'separator' in item
      ? { type: 'separator' }
      : {
          label: item.label,
          enabled: item.enabled,
          ...(item.items
            ? { submenu: popupTemplate(item.items, pick) }
            : {
                ...(item.checked === undefined ? {} : { type: 'checkbox', checked: item.checked }),
                click: () => pick(item.id),
              }),
        },
  );
