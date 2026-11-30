import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';

const PLAIN_WORD = /^[A-Za-z0-9@%+:,./_-]+$/;
const SCRIPT = /^(?:pnpm|npm) (?:(test)|run ([A-Za-z0-9][A-Za-z0-9:._-]*))$/;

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
    fd = openSync(
      path.join(worktree, 'package.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1_000_000) return false;
    manifest = JSON.parse(readFileSync(fd, 'utf8'));
  } catch (error) {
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
