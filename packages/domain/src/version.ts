import { globSync, readFileSync, statSync } from 'node:fs';

export const PANTHEON_VERSION: string = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;

export function daemonBuildTime(daemon: URL): number {
  const packages = new URL('node_modules/@pantheon/', daemon);
  const roots = [
    new URL('dist/', daemon),
    ...globSync('*', { cwd: packages }).map((name) => new URL(`${name}/dist/`, packages)),
  ];
  return Math.max(
    0,
    ...roots.flatMap((root) =>
      globSync('**/*.js', { cwd: root }).map(
        (file) => statSync(new URL(file, root), { throwIfNoEntry: false })?.mtimeMs ?? 0,
      ),
    ),
  );
}
