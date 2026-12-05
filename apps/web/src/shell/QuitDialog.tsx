import { useEffect } from 'react';
import type { BoardSnapshot } from '@pantheon/protocol';
import { useBoard } from '../data/board';
import { t } from '../i18n';
import { useQueued } from '../screens/sessions/compose';

const runningCount = (board: BoardSnapshot | null): number =>
  board?.sessions.filter((session) => session.state === 'running').length ?? 0;

export function QuitDialog() {
  useEffect(
    () =>
      window.pantheon?.onQuitRequest(() => {
        const bridge = window.pantheon!;
        const running = runningCount(useBoard.getState().board);
        if (running === 0) {
          void bridge.confirmQuit().catch(() => {});
          return;
        }
        const queued = Object.values(useQueued.getState().queued).reduce(
          (sum, list) => sum + list.length,
          0,
        );
        const detail =
          queued > 0
            ? t(
                {
                  id: 'quitDialog.queued',
                  defaultMessage:
                    '{count, plural, one {# queued message waits} other {# queued messages wait}} until you open Pantheon again',
                },
                { count: queued },
              )
            : '';
        void bridge
          .askQuit({
            message: t(
              {
                id: 'quitDialog.title',
                defaultMessage:
                  'Quit Pantheon? {count, plural, one {# session is} other {# sessions are}} still running',
              },
              { count: running },
            ),
            detail,
            stop: t({ id: 'quitDialog.stop', defaultMessage: 'Stop sessions and quit' }),
            quit: t({
              id: 'quitDialog.keep',
              defaultMessage: 'Quit and let them finish in the background',
            }),
            cancel: t({ id: 'quitDialog.cancel', defaultMessage: 'Cancel' }),
          })
          .catch(() => {});
      }),
    [],
  );
  return null;
}
