import {
  mkdtempSync,
  mkdirSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  existsSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareNativeState } from '../../packages/adapters/src/native-state.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'native-state-'));
  roots.push(root);
  const home = path.join(root, 'home');
  mkdirSync(home);
  return { root, home };
}
/** A home with a space in its path, provider instructions and skills, and user-level ones. */
function userFixture() {
  const { root } = fixture();
  const home = path.join(root, 'user home');
  const user = path.join(home, '.pantheon');
  const claude = path.join(home, '.claude');
  const codex = path.join(home, '.codex');
  for (const dir of [claude, codex])
    for (const name of ['a', 'b']) mkdirSync(path.join(dir, 'skills', name), { recursive: true });
  for (const name of ['b', 'c']) mkdirSync(path.join(user, 'skills', name), { recursive: true });
  mkdirSync(path.join(claude, 'skills', '.trash'));
  writeFileSync(path.join(claude, 'CLAUDE.md'), 'claude instructions');
  writeFileSync(path.join(codex, 'AGENTS.md'), 'codex instructions');
  writeFileSync(path.join(user, 'AGENTS.md'), 'pantheon instructions');
  const spec = (runtime: string, withUser = true) => ({
    project_id: 'project',
    native_state_dir: path.join(root, `managed-${runtime}`),
    extensions: opened({}),
    ...(withUser ? { user_config_dir: user } : {}),
  });
  return { root, home, user, claude, codex, spec };
}
const regularFile = (file: string) => {
  const stat = lstatSync(file);
  return stat.isFile() && !stat.isSymbolicLink();
};
const realDirectory = (dir: string) => {
  const stat = lstatSync(dir);
  return stat.isDirectory() && !stat.isSymbolicLink();
};
const links = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir)
      .filter((name) => lstatSync(path.join(dir, name)).isSymbolicLink())
      .sort()
      .map((name) => [name, readlinkSync(path.join(dir, name))]),
  );
const escaped = (file: string) => file.replaceAll(' ', '\\ ');
const opened = (lists: {
  enabled_user_mcp_servers?: string[];
  enabled_user_skills?: string[];
}) => ({
  mode: 'inherit' as const,
  overrides: {
    disabled_mcp_servers: [],
    disabled_plugins: [],
    disabled_skills: [],
    disable_apps: false,
    disable_hooks: false,
    ...lists,
  },
});
describe('user-level extensions the project opened', () => {
  it('projects only the opened Claude MCP servers, also after the user adds one', () => {
    const { root, home } = fixture();
    mkdirSync(path.join(home, '.claude'));
    const write = (names: string[]) => {
      const servers = Object.fromEntries(names.map((name) => [name, { command: name }]));
      writeFileSync(
        path.join(home, '.claude.json'),
        JSON.stringify({ mcpServers: servers, projects: { '/work': { mcpServers: servers } } }),
      );
    };
    write(['a', 'b']);
    const managed = path.join(root, 'managed');
    const spec = {
      project_id: 'project',
      native_state_dir: managed,
      extensions: opened({ enabled_user_mcp_servers: ['a'], enabled_user_skills: [] }),
    };
    const projected = () => JSON.parse(readFileSync(path.join(managed, '.claude.json'), 'utf8'));
    prepareNativeState('claude', spec, home);
    expect(projected()).toEqual({
      mcpServers: { a: { command: 'a' } },
      projects: { '/work': { mcpServers: { a: { command: 'a' } } } },
    });
    write(['a', 'b', 'c']);
    prepareNativeState('claude', spec, home);
    expect(projected()).toEqual({
      mcpServers: { a: { command: 'a' } },
      projects: { '/work': { mcpServers: { a: { command: 'a' } } } },
    });
  });
});
describe('user-level instructions and skills', () => {
  it('imports user and Claude instructions and links merged skills for Claude', () => {
    const { home, user, claude, spec } = userFixture();
    const managed = spec('claude').native_state_dir;
    prepareNativeState('claude', spec('claude'), home);
    const memory = path.join(managed, 'CLAUDE.md');
    expect(regularFile(memory)).toBe(true);
    expect(readFileSync(memory, 'utf8')).toBe(
      `@${escaped(path.join(user, 'AGENTS.md'))}\n@${escaped(path.join(claude, 'CLAUDE.md'))}\n`,
    );
    const skills = path.join(managed, 'skills');
    expect(realDirectory(skills)).toBe(true);
    expect(links(skills)).toEqual({
      a: path.join(claude, 'skills', 'a'),
      b: path.join(user, 'skills', 'b'),
      c: path.join(user, 'skills', 'c'),
    });
    expect(existsSync(path.join(skills, '.trash'))).toBe(false);
    rmSync(path.join(user, 'skills', 'c'), { recursive: true });
    rmSync(path.join(user, 'skills', 'b'), { recursive: true });
    mkdirSync(path.join(skills, 'owned'));
    writeFileSync(path.join(skills, 'owned', 'SKILL.md'), 'kept');
    prepareNativeState('claude', spec('claude'), home);
    expect(links(skills)).toEqual({
      a: path.join(claude, 'skills', 'a'),
      b: path.join(claude, 'skills', 'b'),
    });
    expect(readFileSync(path.join(skills, 'owned', 'SKILL.md'), 'utf8')).toBe('kept');
  });
});
describe('managed native history', () => {
  it('inherits configured account and tools without linking provider history or databases', () => {
    const { root, home } = fixture();
    const original = path.join(home, '.codex');
    mkdirSync(original);
    for (const name of ['config.toml', 'auth.json', 'AGENTS.md', 'state_5.sqlite', 'history.jsonl'])
      writeFileSync(path.join(original, name), name);
    mkdirSync(path.join(original, 'skills'));
    mkdirSync(path.join(original, '.tmp/marketplaces/tracing'), { recursive: true });
    mkdirSync(path.join(original, '.tmp/bundled-marketplaces/openai-bundled'), { recursive: true });
    mkdirSync(path.join(original, 'sessions'));
    writeFileSync(path.join(original, 'sessions', 'ordinary.jsonl'), 'ordinary user history');
    const managed = path.join(root, 'managed');
    const spec = { project_id: 'project', native_state_dir: managed };
    const result = prepareNativeState('codex', spec, home);
    expect(result.env).toEqual({ CODEX_HOME: managed });
    expect(result.args).toContain(`sqlite_home=${JSON.stringify(path.join(managed, 'sqlite'))}`);
    expect(result.args).toContain('history.persistence="none"');
    expect(result.args).toContain(
      `marketplaces.openai-bundled.source=${JSON.stringify(path.join(managed, '.tmp/bundled-marketplaces/openai-bundled'))}`,
    );
    for (const name of ['auth.json', 'AGENTS.md', '.tmp/marketplaces'])
      expect(readlinkSync(path.join(managed, name))).toBe(path.join(original, name));
    expect(readFileSync(path.join(managed, 'config.toml'), 'utf8')).toBe('config.toml');
    for (const name of ['sessions', 'state_5.sqlite', 'history.jsonl'])
      expect(existsSync(path.join(managed, name))).toBe(false);
    mkdirSync(path.join(managed, 'sessions'));
    writeFileSync(path.join(managed, 'sessions', 'owned.jsonl'), 'resumable');
    expect(prepareNativeState('codex', spec, home)).toEqual(result);
    expect(readFileSync(path.join(managed, 'sessions', 'owned.jsonl'), 'utf8')).toBe('resumable');
    expect(readFileSync(path.join(original, 'sessions', 'ordinary.jsonl'), 'utf8')).toBe(
      'ordinary user history',
    );
    expect(() => prepareNativeState('codex', { ...spec, project_id: 'other' }, home)).toThrow(
      'another project',
    );
  });
  it('keeps Claude default secure storage separate from managed persistent transcripts', () => {
    const { root, home } = fixture();
    const original = path.join(home, '.claude');
    mkdirSync(original);
    writeFileSync(path.join(original, 'settings.json'), '{}');
    writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: { known: { command: 'tool' } },
        skillUsage: { private: 2 },
        projects: {
          '/work': {
            hasTrustDialogAccepted: true,
            mcpServers: {},
            lastSessionId: 'private',
            lastSessionFirstPrompt: 'private prompt',
          },
        },
      }),
    );
    mkdirSync(path.join(original, 'projects'));
    writeFileSync(path.join(original, 'history.jsonl'), 'unrelated');
    const managed = path.join(root, 'managed');
    expect(
      prepareNativeState(
        'claude',
        { project_id: 'project', native_state_dir: managed, extensions: opened({}) },
        home,
      ),
    ).toEqual({
      env: { CLAUDE_CONFIG_DIR: managed, CLAUDE_SECURESTORAGE_CONFIG_DIR: '' },
      args: [],
    });
    expect(JSON.parse(readFileSync(path.join(managed, '.claude.json'), 'utf8'))).toEqual({
      mcpServers: { known: { command: 'tool' } },
      projects: { '/work': { hasTrustDialogAccepted: true, mcpServers: {} } },
    });
    expect(existsSync(path.join(managed, 'projects'))).toBe(false);
    expect(existsSync(path.join(managed, 'history.jsonl'))).toBe(false);
  });
  it('retains explicit legacy-store behavior and rejects aliases or unowned directories', () => {
    const { root, home } = fixture();
    const original = path.join(home, '.codex');
    mkdirSync(original);
    expect(prepareNativeState('codex', { project_id: 'legacy' }, home)).toEqual({
      env: {},
      args: [],
    });
    expect(() =>
      prepareNativeState('codex', { project_id: 'project', native_state_dir: original }, home),
    ).toThrow('separate absolute');
    const alias = path.join(root, 'alias');
    symlinkSync(original, alias);
    expect(() =>
      prepareNativeState('codex', { project_id: 'project', native_state_dir: alias }, home),
    ).toThrow('alias');
    const occupied = path.join(root, 'occupied');
    mkdirSync(occupied);
    writeFileSync(path.join(occupied, 'user.txt'), 'preserve');
    expect(() =>
      prepareNativeState('codex', { project_id: 'project', native_state_dir: occupied }, home),
    ).toThrow('unowned');
    expect(readFileSync(path.join(occupied, 'user.txt'), 'utf8')).toBe('preserve');
  });
  it('fails closed if a provider replaces an inherited account reference', () => {
    const { root, home } = fixture();
    mkdirSync(path.join(home, '.codex'));
    writeFileSync(path.join(home, '.codex', 'auth.json'), 'original');
    const spec = { project_id: 'project', native_state_dir: path.join(root, 'managed') };
    prepareNativeState('codex', spec, home);
    rmSync(path.join(spec.native_state_dir, 'auth.json'));
    writeFileSync(path.join(spec.native_state_dir, 'auth.json'), 'replacement');
    expect(() => prepareNativeState('codex', spec, home)).toThrow(
      'configuration reference changed: auth.json',
    );
    expect(readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8')).toBe('original');
  });
});
