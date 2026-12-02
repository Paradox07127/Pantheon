import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { landUsage } from '../../apps/cli/src/land.js';
import { resolveUsage, reviewUsage } from '../../apps/cli/src/review.js';

it('names only flags and outcomes the review and land commands accept in the review skill', () => {
  const skill = readFileSync(
    new URL('../../docs/skills/pantheon-review/SKILL.md', import.meta.url),
    'utf8',
  );
  const usage = [reviewUsage, landUsage, resolveUsage].join(' ');
  const flags = [...new Set(skill.match(/--[a-z][a-z-]+/g))];
  expect(flags.length).toBeGreaterThan(5);
  for (const flag of flags) expect(usage, flag).toContain(flag);
  for (const outcome of ['fixed', 'intentional', 'not_worth_it', 'wrong'])
    expect(skill).toContain(outcome);
});
