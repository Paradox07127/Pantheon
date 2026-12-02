import { describe, expect, it } from 'vitest';
import type { BoardSnapshot } from '@pantheon/protocol';
import {
  currentProject,
  readCurrentProjectId,
  writeCurrentProjectId,
} from '@/data/current-project';
import { useShell } from '@/store';

const project = (id: string, name: string) =>
  ({ id, revision: 1, name, roots: [`/work/${id}`] }) as never;

const board = (projects: BoardSnapshot['projects']): BoardSnapshot =>
  ({ cursor: 0, projects }) as unknown as BoardSnapshot;

const twoProjects = board([project('alpha', 'Alpha app'), project('beta', 'Beta service')]);

describe('shell', () => {
  it('opens one session on the sessions screen, and the list again without one', () => {
    useShell.getState().openSession('session-a');
    expect(useShell.getState()).toMatchObject({ screen: 'sessions', sessionId: 'session-a' });
    useShell.getState().setScreen('memory');
    useShell.getState().openSessions();
    expect(useShell.getState()).toMatchObject({ screen: 'sessions', sessionId: null });
  });
});

describe('currentProject', () => {
  it.each([
    ['uses the stored project while the snapshot has it', twoProjects, 'alpha'],
    [
      'falls back to the only project once the stored one is gone',
      board([project('alpha', 'Alpha app')]),
      'removed',
    ],
    [
      'falls back once the stored project is removed',
      board([twoProjects.projects[0]!, { ...twoProjects.projects[1]!, removed_at: 9 }]),
      'beta',
    ],
  ])('%s', (_name, snapshot, stored) => {
    expect(currentProject(snapshot, stored)?.id).toBe('alpha');
  });
});

describe('stored current project', () => {
  it('reads and writes the remembered id', () => {
    const kept = new Map<string, string>();
    const storage = {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
    };
    expect(readCurrentProjectId(storage)).toBeNull();
    writeCurrentProjectId('beta', storage);
    expect(readCurrentProjectId(storage)).toBe('beta');
  });
});
