import { create } from 'zustand';

export interface FeedbackItem {
  id: string;
  kind: 'comment' | 'finding' | 'check' | 'conflict' | 'reference';
  label: string;
  text: string;
  comment?: { id: string; revision: number };
}

interface FeedbackItems {
  items: Readonly<Record<string, readonly FeedbackItem[]>>;
  add: (sessionId: string, item: FeedbackItem) => void;
  remove: (sessionId: string, id: string) => void;
  clear: (sessionId: string, ids: readonly string[]) => void;
}

const NONE: readonly FeedbackItem[] = [];

export const useFeedback = create<FeedbackItems>()((set, get) => {
  const put = (sessionId: string, list: readonly FeedbackItem[]) =>
    set((s) => ({ items: { ...s.items, [sessionId]: list } }));
  const list = (sessionId: string) => get().items[sessionId] ?? NONE;
  return {
    items: {},
    add: (sessionId, item) => {
      if (!list(sessionId).some((i) => i.id === item.id))
        put(sessionId, [...list(sessionId), item]);
    },
    remove: (sessionId, id) =>
      put(
        sessionId,
        list(sessionId).filter((i) => i.id !== id),
      ),
    clear: (sessionId, ids) =>
      put(
        sessionId,
        list(sessionId).filter((i) => !ids.includes(i.id)),
      ),
  };
});

export const withFeedback = (input: string, items: readonly FeedbackItem[]): string =>
  items.length === 0
    ? input
    : [input.trimEnd(), ...items.map((i) => i.text)].filter((part) => part !== '').join('\n\n');
