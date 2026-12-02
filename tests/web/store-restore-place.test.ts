import { afterEach, describe, expect, it, vi } from 'vitest';

const PLACES_KEY = 'pantheon.projectPlaces';
const CURRENT_PROJECT_KEY = 'pantheon.currentProject';

interface Start {
  project?: string | null;
  places?: Record<string, unknown>;
  // The answer of the session list read; null fails the read.
  sessions?: { id: string; archived_at?: string | null }[] | null;
  kind?: 'main' | 'project' | 'session';
  theme?: string;
}

/** Imports the shell store afresh, as a window opening with this storage and daemon does. */
async function open({
  project = 'alpha',
  places = {},
  sessions = [],
  kind = 'main',
  theme,
}: Start) {
  vi.resetModules();
  const items = new Map<string, string>([[PLACES_KEY, JSON.stringify(places)]]);
  if (project) items.set(CURRENT_PROJECT_KEY, project);
  if (theme) items.set('pantheon.theme', theme);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  });
  const query = vi.fn(async () =>
    sessions
      ? { ok: true, value: sessions }
      : { ok: false, error: { code: 'daemon_unreachable', message: 'down' } },
  );
  const target = new EventTarget();
  vi.stubGlobal(
    'window',
    Object.assign(target, {
      pantheon: {
        windowContext: () => ({ kind, project_id: kind === 'main' ? undefined : project }),
        query,
      },
    }),
  );
  const { useShell } = await import('@/store');
  const { cachedQuery } = await import('@/data/query-cache');
  const s = useShell.getState();
  return {
    query,
    target,
    useShell,
    cachedQuery,
    here: { screen: s.screen, session: s.sessionId },
    first: s.history[0],
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('the main window opening', () => {
  const left = { alpha: { screen: 'sessions', sessionId: 'alpha-1' } };

  it('opens on the session it was left on once the list still has it', async () => {
    const { here, first, query, cachedQuery } = await open({
      places: left,
      sessions: [{ id: 'alpha-1', archived_at: null }],
    });
    expect(here).toEqual({ screen: 'sessions', session: 'alpha-1' });
    expect(first).toEqual({
      projectId: 'alpha',
      screen: 'sessions',
      sessionId: 'alpha-1',
    });
    expect(query).toHaveBeenCalledWith('session.list', { project_id: 'alpha' });
    // The sessions page draws the list already read instead of reading it again first.
    expect(cachedQuery('session.list', 'alpha')?.data).toEqual([
      { id: 'alpha-1', archived_at: null },
    ]);
  });

  it('opens on the sessions of a project with no place, and on the projects without a project', async () => {
    expect((await open({})).here).toEqual({ screen: 'sessions', session: null });
    expect((await open({ project: null, places: left })).here).toEqual({
      screen: 'projects',
      session: null,
    });
  });
});
