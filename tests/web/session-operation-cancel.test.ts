import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { find, text, mount, unmountAll } from './web-hook-host.js';

vi.mock('react', async (actual) => (await import('./web-hook-host.js')).reactMock(actual));
vi.mock('@/store', () => ({ useShell: (selector: any) => selector({ sessionRun: null }) }));
const mock = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('@/data/board', () => ({
  useBoard: Object.assign((selector: any) => selector({ events: [] }), {
    getState: () => ({ refresh: mock.refresh }),
  }),
}));
import { CancelOperation } from '@/screens/sessions/panel';
import { zh } from './i18n-setup.js';

let command: ReturnType<typeof vi.fn>;
beforeEach(() => {
  command = vi.fn(async () => ({ ok: true, value: {} }));
  vi.stubGlobal('window', { pantheon: { command } });
  mock.refresh.mockClear();
});
afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
});

for (const kind of ['gates', 'merge'] as const)
  it(`sends the ${kind} cancellation command with the current revision and waits for reconciliation`, async () => {
    const h = mount(() => CancelOperation({ kind, sessionId: 'session-a', revision: 17 }));
    find(h.value, (n) => n.type === 'button').props.onClick();
    await h.flush();
    expect(command).toHaveBeenCalledWith(
      expect.objectContaining({
        type: kind === 'gates' ? 'session.gates.cancel' : 'session.merge.cancel',
        input: { session_id: 'session-a' },
        expected_revision: 17,
      }),
    );
    expect(text(h.value)).toContain(zh('sessions.panel.cancel.cancelling'));
    expect(find(h.value, (n) => n.type === 'button').props.disabled).toBe(true);
    expect(mock.refresh).toHaveBeenCalled();
  });
