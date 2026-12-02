import { describe, expect, it } from 'vitest';
import { defaultDataDirectory, defaultDesktopUserDataDirectory } from '@pantheon/protocol/paths';

const home = '/home/someone';

describe('default data directories', () => {
  it('keeps the Application Support folders on macOS', () => {
    expect(defaultDataDirectory('darwin', {}, '/Users/someone')).toBe(
      '/Users/someone/Library/Application Support/Pantheon',
    );
    expect(defaultDesktopUserDataDirectory('darwin', {}, '/Users/someone')).toBe(
      '/Users/someone/Library/Application Support/Pantheon Desktop',
    );
  });

  it('uses the XDG fallbacks on Linux when the XDG variables are unset', () => {
    expect(defaultDataDirectory('linux', {}, home)).toBe(
      '/home/someone/.local/share/pantheon/data',
    );
    expect(defaultDesktopUserDataDirectory('linux', {}, home)).toBe(
      '/home/someone/.config/Pantheon Desktop',
    );
  });
});
