import { spawn } from 'node:child_process';
import { lstat, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { DomainError } from '@pantheon/domain';
import { globalExcludes } from './checkpoint.js';
import { gitFailure, runGit } from './git.js';

function copy(flags: string[], from: string, to: string, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('/bin/cp', [...flags, from, to], { stdio: 'ignore', signal });
    child.on('error', () => {
      if (!child.pid) resolve(false);
    });
    child.on('close', (code) => resolve(code === 0));
  });
}

async function remove(folder: string): Promise<void> {
  await new Promise((resolve) => {
    const child = spawn('/bin/chmod', ['-R', 'u+rwx', folder], { stdio: 'ignore' });
    child.on('error', resolve);
    child.on('close', resolve);
  });
  await rm(folder, { recursive: true, force: true });
}

async function inspect(clone: string, entry: string): Promise<{ link?: string; exists: boolean }> {
  let current = clone;
  for (const segment of entry.split('/').filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink())
        return { link: path.relative(clone, current), exists: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
      throw error;
    }
  }
  return { exists: true };
}

export async function copyDependencyFolders(
  source: string,
  clone: string,
  signal?: AbortSignal,
): Promise<void> {
  const listed = await runGit(
    source,
    [
      ...(await globalExcludes()),
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '-z',
    ],
    undefined,
    true,
  );
  if (listed.exit_code !== 0) throw new Error(gitFailure(listed));
  const skipped: string[] = [];
  for (const entry of listed.stdout.toString().split('\0')) {
    const segments = entry.split('/').filter(Boolean);
    if (
      !segments.slice(0, -1).includes('node_modules') &&
      !(entry.endsWith('/') && segments.at(-1) === 'node_modules')
    )
      continue;
    const target = await inspect(clone, entry);
    if (target.link) {
      skipped.push(`${entry} (${target.link} is a symbolic link)`);
      continue;
    }
    const from = path.join(source, entry) + (entry.endsWith('/') ? '.' : ''),
      to = path.join(clone, entry);
    await mkdir(path.dirname(to), { recursive: true });
    const cloning = process.platform === 'linux' ? ['--reflink=auto', '-RP'] : ['-cRP'];
    try {
      if (await copy(cloning, from, to, signal)) continue;
      signal?.throwIfAborted();
      if (!target.exists) await remove(to);
      if (!(await copy(['-RP'], from, to, signal))) {
        signal?.throwIfAborted();
        throw new Error(`Could not copy dependency folder ${entry}`);
      }
    } catch (error) {
      if (!target.exists) await remove(to);
      throw error;
    }
  }
  if (skipped.length)
    throw new DomainError(
      'dependency_folder_skipped',
      `Skipped dependency folders ${skipped.join(', ')}`,
    );
}
