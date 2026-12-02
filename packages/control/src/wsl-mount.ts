import { readFileSync } from 'node:fs';
import { realpathOr } from '@pantheon/adapters';

function automountRootFromConf(conf: string): string {
  let section = '';
  let root = '/mnt/';
  for (const line of conf.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]*)\]\s*$/.exec(line);
    if (header) section = header[1]!.trim().toLowerCase();
    const entry = /^\s*root\s*=\s*"?([^"]*?)"?\s*$/i.exec(line);
    if (section === 'automount' && entry?.[1]?.startsWith('/'))
      root = entry[1].replace(/\/*$/, '/');
  }
  return root;
}

let automountRoot: string | undefined;
export function wslAutomountRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!env.WSL_DISTRO_NAME) return undefined;
  if (automountRoot === undefined) {
    let conf = '';
    try {
      conf = readFileSync('/etc/wsl.conf', 'utf8');
    } catch {}
    automountRoot = automountRootFromConf(conf);
  }
  return automountRoot;
}

export function onWslAutomount(file: string, root = wslAutomountRoot()): boolean {
  if (root === undefined) return false;
  const real = realpathOr(file, undefined);
  if (real === undefined) return false;
  return real.startsWith(root) && /^[a-z](\/|$)/i.test(real.slice(root.length));
}

export function wslDrivePath(windowsPath: string, root: string): string | undefined {
  const drive = /^([a-z]):([\\/].*)?$/i.exec(windowsPath);
  return drive
    ? `${root}${drive[1]!.toLowerCase()}${(drive[2] ?? '').replaceAll('\\', '/')}`
    : undefined;
}
