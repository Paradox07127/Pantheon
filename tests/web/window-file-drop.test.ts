import { describe, expect, it, vi } from 'vitest';
import { refuseStrayFiles } from '@/shell/window-kind';

function drag(type: string, types: string[], defaultPrevented = false) {
  const event = {
    type,
    defaultPrevented,
    preventDefault: vi.fn(),
    dataTransfer: { types, dropEffect: 'copy' },
  };
  refuseStrayFiles(event as unknown as DragEvent);
  return event;
}

describe('the window', () => {
  it('refuses files dragged where no drop zone takes them, so the page does not open them', () => {
    const over = drag('dragover', ['Files']);
    expect(over.preventDefault).toHaveBeenCalled();
    expect(over.dataTransfer.dropEffect).toBe('none');
    expect(drag('drop', ['Files']).preventDefault).toHaveBeenCalled();
  });

  it('leaves files a drop zone took and drags of anything but files alone', () => {
    const taken = drag('dragover', ['Files'], true);
    expect(taken.preventDefault).not.toHaveBeenCalled();
    expect(taken.dataTransfer.dropEffect).toBe('copy');
    for (const type of ['dragover', 'drop']) {
      const moved = drag(type, ['text/plain']);
      expect(moved.preventDefault).not.toHaveBeenCalled();
      expect(moved.dataTransfer.dropEffect).toBe('copy');
    }
  });
});
