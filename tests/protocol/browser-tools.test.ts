import { expect, it } from 'vitest';
import { inputSchemas } from '@pantheon/protocol';

it('accepts only http and https addresses for the page a session opens', () => {
  const open = inputSchemas['browser.open'];
  for (const url of ['http://localhost:3000/', 'https://example.com/docs?q=1'])
    expect(open.safeParse({ url }).success, url).toBe(true);
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hello',
    'chrome://settings',
    'ftp://example.com/file',
    'example.com',
  ])
    expect(open.safeParse({ url }).success, url).toBe(false);
  expect(open.safeParse({ url: 'https://example.com', extra: 1 }).success).toBe(false);
});
