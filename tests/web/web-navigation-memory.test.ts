import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCurrentProject } from '@/data/current-project';
import { useShell } from '@/store';

const PLACES_KEY = 'pantheon.projectPlaces';

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

const shell = () => useShell.getState();
const project = () => useCurrentProject.getState().projectId;
const here = () => ({ project: project(), screen: shell().screen, session: shell().sessionId });

let storage: ReturnType<typeof memoryStorage>;
beforeEach(() => {
  storage = memoryStorage();
  vi.stubGlobal('localStorage', storage);
  useCurrentProject.setState({ projectId: null });
  useShell.setState({
    screen: 'projects',
    sessionId: null,
    sessionRestored: false,
    history: [
      {
        projectId: null,
        screen: 'projects',
        sessionId: null,
      },
    ],
    historyIndex: 0,
  });
});
afterEach(() => vi.unstubAllGlobals());

it('restores the screen and session each project was left on', () => {
  shell().openProject('alpha');
  shell().openSession('alpha-1');
  shell().setScreen('trace');
  shell().openProject('beta');
  shell().openSession('beta-1');

  shell().openProject('alpha');
  expect(here()).toEqual({ project: 'alpha', screen: 'trace', session: 'alpha-1' });
  shell().openProject('beta');
  expect(here()).toEqual({ project: 'beta', screen: 'sessions', session: 'beta-1' });
  expect(JSON.parse(storage.items.get(PLACES_KEY)!)).toEqual({
    alpha: { screen: 'trace', sessionId: 'alpha-1' },
    beta: { screen: 'sessions', sessionId: 'beta-1' },
  });
});
it.each(['activity', 'board', 'insights', 'automations'])(
  'lands a project stored on the removed %s screen on its sessions',
  (screen) => {
    storage.setItem(PLACES_KEY, JSON.stringify({ alpha: { screen, sessionId: 'alpha-1' } }));
    shell().openProject('alpha');
    expect(here()).toEqual({ project: 'alpha', screen: 'sessions', session: 'alpha-1' });
  },
);
it('walks back and forward through places, across projects, and drops forward after a new step', () => {
  shell().openProject('alpha');
  shell().openSession('alpha-1');
  shell().setScreen('memory');
  shell().openProject('beta');

  shell().back();
  expect(here()).toEqual({ project: 'alpha', screen: 'memory', session: 'alpha-1' });
  shell().back();
  expect(here()).toEqual({ project: 'alpha', screen: 'sessions', session: 'alpha-1' });
  shell().forward();
  expect(here()).toEqual({ project: 'alpha', screen: 'memory', session: 'alpha-1' });

  shell().openSession('alpha-2');
  const length = shell().history.length;
  shell().forward();
  expect(here()).toEqual({ project: 'alpha', screen: 'sessions', session: 'alpha-2' });
  expect(shell().history).toHaveLength(length);
  shell().back();
  expect(here()).toEqual({ project: 'alpha', screen: 'memory', session: 'alpha-1' });
});
