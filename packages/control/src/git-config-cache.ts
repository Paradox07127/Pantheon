import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { realpathOr } from '@pantheon/adapters';
import path from 'node:path';
import { wslAutomountRoot, wslDrivePath } from './wsl-mount.js';

export const DRIVER_PATTERN =
  '^(filter\\..*\\.(clean|smudge|process|required)|merge\\..*\\.driver)$';
const driverKey = new RegExp(DRIVER_PATTERN, 's');
const LIMIT = 256;
export const RECHECK_INTERVAL_MS = 1000;

interface Entry {
  paths: string[];
  state?: Map<string, string>;
  overrides?: string[];
  checked: number;
}
const entries = new Map<string, Entry>();

export interface ConfigMiss {
  key: string;
  located(output: string): boolean;
  listed(output: Buffer): string[] | undefined;
}

function signature(file: string): string | undefined {
  try {
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return 'missing';
    if (stat.isDirectory())
      return `directory ${stat.dev} ${stat.ino} ${stat.mode} ${stat.uid} ${stat.gid}`;
    if (stat.isFile() && path.basename(file) === 'HEAD') {
      const head = readFileSync(file, 'latin1');
      if (head.startsWith('ref:')) return `head ${head}`;
      if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n?$/.test(head)) return 'head detached';
    }
    if (stat.isFile())
      return `file ${stat.dev} ${stat.ino} ${stat.size} ${stat.mtimeNs} ${stat.ctimeNs} ${readFileSync(file, 'latin1')}`;
  } catch {}
  return undefined;
}

function snapshot(paths: string[]) {
  const state = new Map<string, string>();
  for (const file of paths) {
    const value = signature(file);
    if (value === undefined) return undefined;
    state.set(file, value);
  }
  return state;
}

function repositoryLayout(start: string) {
  const paths: string[] = [];
  const root = wslAutomountRoot();
  const resolve = (link: string, base: string) =>
    (root === undefined ? undefined : wslDrivePath(link, root)) ??
    (path.isAbsolute(link) ? link : `${base}/${link}`);
  try {
    let gitdir: string | undefined;
    for (let directory = start; !gitdir; directory = path.dirname(directory)) {
      const dotGit = path.join(directory, '.git');
      const stat = lstatSync(dotGit, { throwIfNoEntry: false });
      paths.push(dotGit);
      if (stat?.isDirectory()) gitdir = dotGit;
      else if (stat?.isFile()) {
        const link = /^gitdir: (.+?)[\r\n]*$/s.exec(readFileSync(dotGit, 'utf8'))?.[1];
        if (!link) return undefined;
        const raw = resolve(link, directory);
        paths.push(raw);
        gitdir = realpathSync(raw);
      } else if (stat) return undefined;
      else {
        paths.push(
          ...['HEAD', 'commondir', 'objects', 'refs'].map((name) => path.join(directory, name)),
        );
        if (path.dirname(directory) === directory) return undefined;
      }
    }
    let commondir = gitdir;
    if (existsSync(path.join(gitdir, 'commondir'))) {
      const link = readFileSync(path.join(gitdir, 'commondir'), 'utf8').replace(/[\r\n]+$/, '');
      const raw = resolve(link, gitdir);
      paths.push(raw);
      commondir = realpathSync(raw);
    }
    paths.push(
      gitdir,
      path.join(gitdir, 'HEAD'),
      path.join(gitdir, 'commondir'),
      path.join(gitdir, 'config.worktree'),
      commondir,
      path.join(commondir, 'objects'),
      path.join(commondir, 'refs'),
      path.join(commondir, 'config'),
    );
    return { gitdir, commondir, paths: [...new Set(paths)] };
  } catch {
    return undefined;
  }
}

function remember(key: string, entry: Entry) {
  entries.delete(key);
  if (entries.size >= LIMIT) entries.delete(entries.keys().next().value!);
  entries.set(key, entry);
}

export function cachedDriverConfig(
  cwd: string,
  workTree: string | undefined,
): { overrides: string[] } | ConfigMiss | undefined {
  const start = realpathOr(cwd, undefined);
  if (!start) return undefined;
  const key = `${start}\0${workTree ?? ''}`;
  const previous = entries.get(key);
  const now = performance.now();
  const recent = previous !== undefined && now - previous.checked < RECHECK_INTERVAL_MS;
  if (
    previous?.state &&
    (recent ||
      previous.paths.every((file) => {
        const value = signature(file);
        return value !== undefined && value === previous.state!.get(file);
      }))
  ) {
    if (!recent) previous.checked = now;
    return previous.overrides ? { overrides: previous.overrides } : undefined;
  }
  const layout = repositoryLayout(start);
  if (!layout) return undefined;
  const paths = [...new Set([...layout.paths, ...(previous?.paths ?? [])])];
  const before = snapshot(paths);
  if (!before) return undefined;
  let toplevel = '';
  return {
    key,
    located(output) {
      const [gitdir = '', commondir = '', top = '', rest] = output.split('\n');
      toplevel = realpathOr(top, undefined) ?? '';
      const known =
        rest === '' &&
        toplevel !== '' &&
        realpathOr(gitdir, undefined) === layout.gitdir &&
        realpathOr(commondir, undefined) === layout.commondir;
      if (!known) remember(key, { paths, state: before, checked: now });
      return known;
    },
    listed(output) {
      const fields = output.toString().split('\0');
      if (fields.pop() !== '' || fields.length % 2 !== 0) return undefined;
      const overrides = new Set<string>();
      const files: string[] = [];
      const targets: string[] = [];
      let cacheable = true;
      for (let index = 0; index < fields.length; index += 2) {
        const origin = fields[index]!;
        const entry = fields[index + 1]!;
        const split = entry.indexOf('\n');
        const name = split === -1 ? entry : entry.slice(0, split);
        if (driverKey.test(name)) overrides.add(name);
        const file = origin.startsWith('file:')
          ? path.isAbsolute(origin.slice(5))
            ? origin.slice(5)
            : `${toplevel}/${origin.slice(5)}`
          : undefined;
        if (file) files.push(file);
        else if (origin !== 'command line:') cacheable = false;
        const condition = /^includeif\.(.*)\.path$/s.exec(name)?.[1];
        if (name !== 'include.path' && condition === undefined) continue;
        const target = split === -1 ? '' : entry.slice(split + 1);
        if (
          !file ||
          target === '' ||
          /^[~%]/.test(target) ||
          (condition !== undefined &&
            (!/^(gitdir|gitdir\/i|hasconfig):/.test(condition) || /[~%]/.test(condition)))
        )
          cacheable = false;
        else targets.push(path.isAbsolute(target) ? target : `${path.dirname(file)}/${target}`);
      }
      const dependencies = [...new Set([...layout.paths, ...targets])];
      if (!files.every((file) => dependencies.includes(file))) cacheable = false;
      const checked = performance.now();
      const after = snapshot(dependencies);
      const settled =
        after !== undefined &&
        dependencies.every((file) => before.has(file) && after.get(file) === before.get(file));
      remember(key, {
        paths: dependencies,
        state: settled ? after : undefined,
        overrides: cacheable ? [...overrides] : undefined,
        checked,
      });
      return [...overrides];
    },
  };
}
