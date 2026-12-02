import { describe, expect, it, vi } from 'vitest';
import { runCommand } from '@/data/commands';
import { findProjectByRoots, openRejectText, removeProject } from '@/data/projects';
import { zh, zhf } from './i18n-setup.js';

vi.mock('@/data/commands', () => ({
  runCommand: vi.fn(async () => ({ ok: true, value: null })),
}));

const projects = [
  { id: 'p1', name: 'Pantheon', roots: ['/Users/me/Pantheon'] },
  { id: 'p2', name: 'api-server', roots: ['/Users/me/work/api-server'] },
  { id: 'p3', name: 'notes', roots: ['/srv/Docs/notes'] },
];

describe('removed projects', () => {
  it('sends project.remove at the project revision', async () => {
    const result = await removeProject({ id: 'p2', revision: 7 });
    expect(result.ok).toBe(true);
    expect(runCommand).toHaveBeenCalledWith('project.remove', { project_id: 'p2' }, 7);
  });
});

describe('open project rejections', () => {
  it('names the known reasons in words', () => {
    expect(openRejectText('invalid_project', 'Project must be a directory')).toBe(
      zh('data.projects.notFolder'),
    );
    expect(
      openRejectText(
        'scope_violation',
        'Project cannot include the control database or credentials',
      ),
    ).toBe(zh('data.projects.containsData'));
    expect(openRejectText('scope_violation', 'Project roots overlap project "api" (p-1)')).toBe(
      zhf('data.projects.overlaps', { name: 'api' }),
    );
    expect(openRejectText('scope_violation', 'Project roots overlap each other')).toBe(
      zh('data.projects.foldersNested'),
    );
    expect(openRejectText('permission_denied', 'x')).toBe(zh('data.projects.ownerOnly'));
    expect(
      openRejectText('invalid_request', "ENOENT: no such file or directory, realpath '/nope'"),
    ).toBe(zh('data.projects.folderMissing'));
    expect(openRejectText('invalid_request', 'EACCES: permission denied')).toBe(
      zh('data.projects.noReadPermission'),
    );
    expect(openRejectText('invalid_request', 'Too small')).toBe(zh('data.reason.invalidInput'));
    expect(openRejectText('bridge_unavailable', 'Desktop bridge unavailable')).toBe(
      zh('data.reason.bridgeUnavailable'),
    );
  });
});

describe('directory names and roots', () => {
  it('finds the project already opened at a root, ignoring a trailing slash', () => {
    expect(findProjectByRoots(projects, ['/Users/me/Pantheon/'])?.id).toBe('p1');
    expect(findProjectByRoots(projects, ['/Users/me/Pantheon2'])).toBeNull();
    expect(findProjectByRoots(projects, ['  '])).toBeNull();
  });

  it('finds a project only by the same set of roots, in any order', () => {
    const pair = [{ id: 'p5', roots: ['/a/app', '/a/docs'] }];
    expect(findProjectByRoots(pair, ['/a/docs/', '/a/app'])?.id).toBe('p5');
    expect(findProjectByRoots(pair, ['/a/app'])).toBeNull();
    expect(findProjectByRoots(pair, ['/a/app', '/a/docs', '/a/more'])).toBeNull();
  });
});
