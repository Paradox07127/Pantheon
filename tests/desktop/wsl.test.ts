import { describe, expect, it } from 'vitest';
import {
  parseDistroList,
  parsePrerequisites,
  wslPathFromWindows,
} from '../../apps/desktop/src/main/wsl.js';

const utf16 = (text: string) => Buffer.from(text, 'utf16le');
const verboseList =
  '  NAME              STATE           VERSION\r\n' +
  '* Ubuntu            Running         2\r\n' +
  '  docker-desktop    Stopped         2\r\n';

describe('distro list', () => {
  it('reads the UTF-16 list, marks the default distro and leaves out Docker Desktop', () => {
    expect(parseDistroList(utf16(verboseList))).toEqual([
      { name: 'Ubuntu', state: 'Running', version: 2, isDefault: true },
    ]);
  });
});

describe('prerequisites', () => {
  const report = (overrides: Record<string, string> = {}) =>
    Object.entries({
      home: '/home/ada',
      git: '/usr/bin/git',
      bwrap: '/usr/bin/bwrap',
      socat: '/usr/bin/socat',
      claude: '/home/ada/.local/bin/claude',
      codex: '/usr/local/bin/codex',
      claude_version: '2.1.0 (Claude Code)',
      codex_version: 'codex-cli 0.50.0',
      userns: '1',
      libatomic: '1',
      ...overrides,
    })
      .map(([key, value]) => `${key}=${value}`)
      .join('\n');

  it('reports nothing missing when every tool is there', () => {
    expect(parsePrerequisites(`profile noise\n${report()}\n`)).toEqual({
      home: '/home/ada',
      git: '/usr/bin/git',
      bwrap: '/usr/bin/bwrap',
      socat: '/usr/bin/socat',
      claude: '/home/ada/.local/bin/claude',
      codex: '/usr/local/bin/codex',
      claudeVersion: '2.1.0 (Claude Code)',
      codexVersion: 'codex-cli 0.50.0',
      userns: true,
      missing: [],
    });
  });
});

describe('path conversion', () => {
  it('reads a folder of the distro or of a Windows drive as its Linux path', () => {
    expect(wslPathFromWindows('\\\\wsl.localhost\\Ubuntu\\home\\u\\proj', 'Ubuntu')).toBe(
      '/home/u/proj',
    );
    expect(wslPathFromWindows('\\\\WSL$\\ubuntu\\home\\u', 'Ubuntu')).toBe('/home/u');
    expect(wslPathFromWindows('\\\\wsl.localhost\\Ubuntu\\', 'Ubuntu')).toBe('/');
    expect(wslPathFromWindows('C:\\x y\\z', 'Ubuntu')).toBe('/mnt/c/x y/z');
    expect(wslPathFromWindows('D:/coding warehouse/x', 'Ubuntu')).toBe('/mnt/d/coding warehouse/x');
    expect(wslPathFromWindows('\\\\?\\D:\\x\\y', 'Ubuntu')).toBe('/mnt/d/x/y');
  });
});
