import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { Project, Session } from '@pantheon/domain';
import { awaitWorkspaceReady, user } from '../helpers.js';
import { workbenchFixture } from './workbench-fixture.js';

it('lists directories before files by name, excluding ignored entries and git metadata', async () => {
  const f = await workbenchFixture();
  for (const name of ['zebra', 'alpha', 'ignored']) mkdirSync(path.join(f.source, name));
  writeFileSync(path.join(f.source, '.gitignore'), 'ignored/\nsecret.txt\n');
  writeFileSync(path.join(f.source, 'secret.txt'), 'hidden');
  writeFileSync(path.join(f.source, 'alpha', 'notes.txt'), 'notes');
  const listed = await f.control.filesList(user, f.project.id, undefined, undefined);
  expect(listed).toEqual({
    entries: [
      { name: 'alpha', kind: 'dir' },
      { name: 'zebra', kind: 'dir' },
      { name: '.gitignore', kind: 'file', size: 20 },
      { name: 'answer.txt', kind: 'file', size: 5 },
    ],
    truncated: false,
  });
  expect(await f.control.filesList(user, f.project.id, undefined, 'alpha')).toEqual({
    entries: [{ name: 'notes.txt', kind: 'file', size: 5 }],
    truncated: false,
  });
  expect(await f.control.filesList(user, f.project.id, undefined, 'zebra')).toEqual({
    entries: [],
    truncated: false,
  });
});

it('reads text, empty and binary files and truncates UTF-8 at a character boundary', async () => {
  const f = await workbenchFixture();
  const read = (file: string) => f.control.filesRead(user, f.project.id, undefined, file);
  expect(read('answer.txt')).toEqual({
    path: 'answer.txt',
    text: 'base\n',
    size: 5,
    truncated: false,
  });
  writeFileSync(path.join(f.source, 'empty.txt'), '');
  expect(read('empty.txt')).toMatchObject({ text: '', size: 0, truncated: false });
  const limit = 256 * 1024;
  writeFileSync(path.join(f.source, 'exact.txt'), 'x'.repeat(limit));
  expect(read('exact.txt')).toMatchObject({ text: 'x'.repeat(limit), truncated: false });
  writeFileSync(path.join(f.source, 'unicode.txt'), 'x'.repeat(limit - 1) + '😀tail');
  expect(read('unicode.txt')).toEqual({
    path: 'unicode.txt',
    text: 'x'.repeat(limit - 1),
    size: limit + 7,
    truncated: true,
  });
  writeFileSync(
    path.join(f.source, 'binary.bin'),
    Buffer.concat([Buffer.alloc(8191, 65), Buffer.from([0, 65])]),
  );
  expect(read('binary.bin')).toEqual({
    path: 'binary.bin',
    binary: true,
    size: 8193,
    truncated: false,
  });
  writeFileSync(
    path.join(f.source, 'late-nul.txt'),
    Buffer.concat([Buffer.alloc(8192, 65), Buffer.from([0])]),
  );
  expect(read('late-nul.txt')).toHaveProperty('text');
});

it('uses the session worktree for all queries and enforces project access and ownership', async () => {
  const f = await workbenchFixture();
  const session = await f.create();
  const workspace = await awaitWorkspaceReady(f.control, session.workspace_id!);
  writeFileSync(path.join(f.source, 'source-only.ts'), 'function sourceOnly() {}');
  writeFileSync(path.join(workspace.path, 'local.ts'), 'function localSymbol() {}');
  expect(
    (await f.control.filesList(user, f.project.id, session.id, undefined)).entries.map(
      (e) => e.name,
    ),
  ).toEqual(['answer.txt', 'local.ts']);
  expect(f.control.filesRead(user, f.project.id, session.id, 'local.ts').text).toContain(
    'localSymbol',
  );
  expect(await f.control.symbolsSearch(user, f.project.id, session.id, 'local')).toEqual({
    symbols: [{ name: 'localSymbol', kind: 'function', path: 'local.ts', line: 1 }],
  });
  const otherRoot = path.join(f.root, 'other');
  mkdirSync(otherRoot);
  const other = await f.call<Project>('project.open', { name: 'Other', roots: [otherRoot] });
  const queries = [
    (project: string, sessionId: string | undefined, principal = user) =>
      f.control.filesList(principal, project, sessionId, undefined),
    (project: string, sessionId: string | undefined, principal = user) =>
      f.control.filesRead(principal, project, sessionId, 'answer.txt'),
    (project: string, sessionId: string | undefined, principal = user) =>
      f.control.symbolsSearch(principal, project, sessionId, ''),
  ];
  const plain = f.store.insert<Session>('sessions', {
    id: 'plain-conversation',
    revision: 1,
    project_id: f.project.id,
    runtime: f.adapter.name,
    state: 'open',
    turn_count: 0,
  });
  // A session without a workspace reads the project folder.
  expect(f.control.filesRead(user, f.project.id, plain.id, 'source-only.ts').text).toContain(
    'sourceOnly',
  );
  expect(
    (await f.control.filesList(user, f.project.id, plain.id, undefined)).entries.map((e) => e.name),
  ).toContain('source-only.ts');
  for (const query of queries) {
    expect(() => query(other.id, session.id)).toThrow(
      expect.objectContaining({ code: 'permission_denied' }),
    );
    expect(() => query(f.project.id, undefined, { id: 'foreign', role: 'writer' })).toThrow(
      expect.objectContaining({ code: 'permission_denied' }),
    );
  }
});

it('rejects parent traversal, absolute paths and symlinks escaping the workspace', async () => {
  const f = await workbenchFixture();
  const outside = path.join(f.root, 'outside');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'secret.ts'), 'function secretSymbol() {}');
  symlinkSync(outside, path.join(f.source, 'escape'));
  symlinkSync(path.join(outside, 'secret.ts'), path.join(f.source, 'escape.ts'));
  for (const file of ['../outside', outside, 'escape'])
    expect(() => f.control.filesList(user, f.project.id, undefined, file)).toThrow(
      expect.objectContaining({ code: 'invalid_input' }),
    );
  for (const file of [
    '../outside/secret.ts',
    path.join(outside, 'secret.ts'),
    'escape/secret.ts',
    'escape.ts',
  ])
    expect(() => f.control.filesRead(user, f.project.id, undefined, file)).toThrow(
      expect.objectContaining({ code: 'invalid_input' }),
    );
  await expect(f.control.symbolsSearch(user, f.project.id, undefined, 'secret')).rejects.toThrow(
    expect.objectContaining({ code: 'invalid_input' }),
  );
});
