import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Words Bash splits and passes on unchanged, so the gate's argv and the shell command run alike.
const PLAIN_WORD = /^[A-Za-z0-9@%+:,./_-]+$/;
const SCRIPT = /^(?:pnpm|npm) (?:(test)|run ([A-Za-z0-9][A-Za-z0-9:._-]*))$/;

/**
 * Whether a main agent may decide this shell command: one of the project's gate commands word for
 * word, or a package test or run of a script the worktree's package.json declares. What the gate or
 * the script then does is the project's own code, as when the gate runs at landing.
 */
export function delegableCommand(
  command: string,
  worktree: string,
  gate: readonly { argv: readonly string[] }[],
): boolean {
  if (
    gate.some(
      ({ argv }) => argv.every((word) => PLAIN_WORD.test(word)) && argv.join(' ') === command,
    )
  )
    return true;
  const [, test, run] = SCRIPT.exec(command) ?? [];
  const script = test ?? run;
  if (!script) return false;
  let manifest: { scripts?: unknown } | null;
  let fd: number | undefined;
  try {
    // One descriptor that follows no link and never blocks, so the file checked is the file read.
    fd = openSync(
      path.join(worktree, 'package.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    // A package.json over 1 MB is no project manifest; reading it would hold up every request.
    if (!stat.isFile() || stat.size > 1_000_000) return false;
    manifest = JSON.parse(readFileSync(fd, 'utf8'));
  } catch (error) {
    // The session can remove, replace or break its own package.json; its scripts are then unknown.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code) return false;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const scripts = manifest?.scripts;
  return (
    !!scripts &&
    typeof scripts === 'object' &&
    !Array.isArray(scripts) &&
    Object.hasOwn(scripts, script) &&
    typeof (scripts as Record<string, unknown>)[script] === 'string'
  );
}
