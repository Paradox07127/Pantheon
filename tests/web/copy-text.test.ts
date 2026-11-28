import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from '../../apps/web/src/lib/clipboard';

describe('copyText', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('answers false when there is no clipboard', async () => {
    vi.stubGlobal('navigator', {});
    await expect(copyText('abc')).resolves.toBe(false);
  });

  it('answers false when the write is refused', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await expect(copyText('abc')).resolves.toBe(false);
    expect(writeText).toHaveBeenCalledWith('abc');
  });

  it('answers true once the text is written', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    await expect(copyText('abc')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('abc');
  });
});
