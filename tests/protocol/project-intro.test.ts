import { expect, it } from 'vitest';
import { inputSchemas, querySchemas } from '@pantheon/protocol';

const input = {
  summary: 'A library that reads notes.',
  sources: ['file:README.md'],
  features: [
    { title: 'Read notes', text: 'Reads Markdown notes.', sources: ['file:src/index.ts'] },
  ],
  modules: [{ path: 'src', role: 'Reads notes.', entry: 'src/index.ts' }],
};

it('declares the introduction commands and keeps measured fields and project identity out of submission', () => {
  const schema = inputSchemas['project.intro.submit'];
  expect(schema).toBeDefined();
  expect(schema.parse(input)).toEqual(input);
  expect(inputSchemas['project.intro.start'].parse({ project_id: 'project' })).toEqual({
    project_id: 'project',
  });
  expect(querySchemas['project.intro.read'].parse({ project_id: 'project' })).toEqual({
    project_id: 'project',
  });
  for (const field of ['project_id', 'languages', 'weeks', 'heads', 'written_at', 'session_id'])
    expect(schema.safeParse({ ...input, [field]: 'invented' }).success, field).toBe(false);
});
