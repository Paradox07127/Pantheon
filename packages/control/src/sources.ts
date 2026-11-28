import path from 'node:path';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { inside } from './context.js';
import { runGit } from './git.js';

function located(root: string, relative: string): boolean {
  if (path.isAbsolute(relative)) return false;
  try {
    return inside(root, realpathSync(path.resolve(root, relative)));
  } catch {
    return false;
  }
}

/** Whether HEAD names a commit in the root. */
export async function committed(root: string): Promise<boolean> {
  const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], undefined, true);
  return head.exit_code === 0;
}

const commitRefs = (refs: string[]) =>
  refs.flatMap((ref) => /^commit:([0-9a-fA-F]{7,40})$/.exec(ref)?.[1] ?? []);

/**
 * Resolves every commit among refs with one git run per root. The returned check is true when any
 * of the references it is given resolves inside any of the roots.
 */
export async function sourcing(
  roots: string[],
  refs: string[],
): Promise<(refs: string[]) => boolean> {
  const named = [...new Set(commitRefs(refs))],
    found = new Set<string>();
  const input = Buffer.from(named.map((commit) => `${commit}^{commit}\n`).join(''));
  if (named.length)
    await Promise.all(
      roots.map(async (root) => {
        const checked = await runGit(root, ['cat-file', '--batch-check'], input, true);
        if (checked.exit_code !== 0) return;
        // Each input gets one line; a missing or ambiguous name prints its input followed by that word.
        checked.stdout
          .toString()
          .split('\n')
          .forEach((line, index) => {
            if (/^[0-9a-f]+ commit \d+$/.test(line)) found.add(named[index]!);
          });
      }),
    );
  return (list) => {
    const files = list.flatMap((ref) => /^file:(.+?)(?::[1-9][0-9]*)?$/.exec(ref)?.[1] ?? []);
    return (
      files.some((file) => roots.some((root) => located(root, file))) ||
      commitRefs(list).some((commit) => found.has(commit))
    );
  };
}

const lineCount = (text: Buffer): number =>
  text.length === 0 ? 0 : text.toString().split('\n').length - (text.at(-1) === 10 ? 1 : 0);

/**
 * Checks each reference on its own: a file must be tracked at HEAD in a git root, or be a regular
 * file in any other root, and its line must fall inside it; a commit must name a commit in a root.
 * The returned function gives the reason a reference fails, or undefined when it resolves.
 */
export async function sourceReasons(
  roots: string[],
  refs: string[],
): Promise<(ref: string) => string | undefined> {
  const exists = await sourcing(
    roots,
    commitRefs(refs).map((commit) => `commit:${commit}`),
  );
  const files = refs.flatMap((ref) => {
    const match = /^file:(.+?)(?::([1-9][0-9]*))?$/.exec(ref);
    const root = match && roots.find((root) => located(root, match[1]!));
    return match ? [{ ref, file: match[1]!, line: Number(match[2] ?? 0), root }] : [];
  });
  const reasons = new Map<string, string | undefined>();
  await Promise.all(
    roots.map(async (root) => {
      const here = files.filter((entry) => entry.root === root);
      if (!here.length) return;
      const lines = new Map<string, number | undefined>();
      if (await committed(root)) {
        // A path with a newline cannot be one line of batch input.
        const named = [...new Set(here.map((entry) => entry.file))].filter(
          (file) => !file.includes('\n'),
        );
        const input = Buffer.from(named.map((file) => `HEAD:./${file}\n`).join(''));
        const read = await runGit(root, ['cat-file', '--batch'], input, true);
        let offset = 0;
        for (const file of named) {
          if (read.exit_code !== 0) break;
          const end = read.stdout.indexOf(10, offset);
          const header = /^[0-9a-f]+ (\w+) (\d+)$/.exec(
            read.stdout.subarray(offset, end).toString(),
          );
          offset = end + 1;
          if (!header) continue;
          const size = Number(header[2]);
          if (header[1] === 'blob')
            lines.set(file, lineCount(read.stdout.subarray(offset, offset + size)));
          offset += size + 1;
        }
        for (const entry of here) {
          const count = lines.get(entry.file);
          reasons.set(
            entry.ref,
            count === undefined
              ? `${entry.ref} is not tracked by git at HEAD`
              : entry.line > count
                ? `${entry.ref} is past the end of ${entry.file} (${count} lines)`
                : undefined,
          );
        }
        return;
      }
      for (const entry of here) {
        const target = realpathSync(path.resolve(root, entry.file));
        const count = lstatSync(target).isFile() ? lineCount(readFileSync(target)) : undefined;
        reasons.set(
          entry.ref,
          count === undefined
            ? `${entry.ref} is not a file`
            : entry.line > count
              ? `${entry.ref} is past the end of ${entry.file} (${count} lines)`
              : undefined,
        );
      }
    }),
  );
  return (ref) => {
    if (ref.startsWith('file:'))
      return reasons.has(ref) ? reasons.get(ref) : `${ref} does not exist`;
    if (/^commit:[0-9a-fA-F]{7,40}$/.test(ref))
      return exists([ref]) ? undefined : `${ref} does not name a commit in a project root`;
    return `${ref} is not a file:<path>, file:<path>:<line> or commit:<sha> source`;
  };
}
