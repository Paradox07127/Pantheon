import type { GithubItems, GithubPullDetail } from '@pantheon/protocol';
import { useProjectQuery } from './project-read';

export type { GithubItem } from './code-refs';
export type { GithubItems, GithubPullDetail };

const isObject = (value: unknown) => typeof value === 'object' && value !== null;

const PULL_KINDS: ReadonlySet<string> = new Set(['session.pr_created']);

export const useGithubPulls = (projectId: string | null) =>
  useProjectQuery<GithubItems>(
    'github.items',
    projectId,
    (value) => isObject(value) && Array.isArray((value as GithubItems).items),
    { kind: 'pr' },
    { kinds: PULL_KINDS },
  );

export const useGithubPullDetail = (projectId: string | null, number: number) =>
  useProjectQuery<GithubPullDetail>(
    'github.pr.detail',
    projectId,
    (value) => isObject(value) && Array.isArray((value as GithubPullDetail).checks),
    { number: String(number) },
    { kinds: PULL_KINDS },
  );
