import type { GithubItems, GithubPullDetail } from '@pantheon/protocol';
import { isObject } from '../lib/is-object';
import { useProjectQuery } from './project-read';

export type { GithubItem } from './code-refs';
export type { GithubItems, GithubPullDetail };

const PULL_KINDS: ReadonlySet<string> = new Set(['session.pr_created']);

export const useGithubPulls = (projectId: string | null) =>
  useProjectQuery<GithubItems>(
    'github.items',
    projectId,
    (value) => isObject(value) && Array.isArray(value.items),
    { kind: 'pr' },
    { kinds: PULL_KINDS },
  );

export const useGithubPullDetail = (projectId: string | null, number: number) =>
  useProjectQuery<GithubPullDetail>(
    'github.pr.detail',
    projectId,
    (value) => isObject(value) && Array.isArray(value.checks),
    { number: String(number) },
    { kinds: PULL_KINDS },
  );
