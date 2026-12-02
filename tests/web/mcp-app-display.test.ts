import { describe, expect, it } from 'vitest';
import { appAllow } from '@/components/mcp-app/AppFrame';
describe('the interface frame', () => {
  it('allows clipboard writing when asked and never camera, microphone or location', () => {
    expect(appAllow()).toBe('');
    expect(appAllow({ camera: {}, clipboardWrite: {} })).toBe('clipboard-write');
    expect(appAllow({ microphone: {}, geolocation: {} })).toBe('');
  });
});
