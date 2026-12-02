import { expect, it } from 'vitest';
import { inputSchemas } from '@pantheon/protocol';

const comment = {
  session_id: 'session',
  path: 'src/answer.ts',
  line: 12,
  side: 'new',
  text: 'Explain this change',
};

it('accepts strict diff comment inputs and bounds text at ten thousand code points', () => {
  const schema = inputSchemas['session.comment.add'];
  expect(schema.parse(comment)).toEqual(comment);
  expect(schema.parse({ ...comment, side: 'old' }).side).toBe('old');
  for (const text of ['', '   ', 'x'.repeat(10_001), '😀'.repeat(10_001)])
    expect(schema.safeParse({ ...comment, text }).success).toBe(false);
  expect(schema.safeParse({ ...comment, text: '😀'.repeat(10_000) }).success).toBe(true);
  expect(schema.safeParse({ ...comment, extra: true }).success).toBe(false);
});
