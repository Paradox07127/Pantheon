import { z } from 'zod';

export const reviewerTools = {
  review_verdict: 'review.verdict',
} as const satisfies Record<string, string>;

export const workflowInputSchemas = {
  'review.verdict': z.strictObject({
    verdict: z
      .enum(['pass', 'fail'])
      .describe('pass when nothing you found must be fixed before merge; otherwise fail.'),
    summary: z
      .string()
      .min(1)
      .max(2000)
      .describe('What you checked and what you found, up to 2000 characters.'),
  }),
} as const satisfies Record<string, z.ZodType>;
