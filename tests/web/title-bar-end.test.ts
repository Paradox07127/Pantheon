import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TitleBarEnd } from '@/components/TitleBarEnd';
import type { NeedsYouItem } from '@pantheon/domain';
import { zhf } from './i18n-setup.js';

const waiting = (count: number) =>
  Array.from({ length: count }, (_, i): NeedsYouItem => ({
    source: { table: 'approvals', id: `a${i}`, revision: 1 },
    kind: 'permission',
    project_id: 'alpha',
    status: 'pending',
    created_at: 0,
    reason: 'permission_requested',
    decision: 'permission',
    actions: [],
  }));
const render = (count: number) =>
  renderToStaticMarkup(createElement(TitleBarEnd, { needs: waiting(count) }));
/** The opening tags of the buttons named `name`. */
const buttons = (html: string, name: string) =>
  [...html.matchAll(/<button[^>]*>/g)]
    .map((m) => m[0])
    .filter((tag) => tag.includes(`aria-label="${name}"`));

describe('title bar end', () => {
  it('counts what waits for the user, and shows nothing while nothing does', () => {
    const name = zhf('components.titleBarEnd.needs', { count: 3 });
    expect(name).toBe('3 件事等你');
    expect(buttons(render(3), name)).toHaveLength(1);
    expect(render(0)).not.toContain('<button');
    expect(buttons(render(0), zhf('components.titleBarEnd.needs', { count: 0 }))).toEqual([]);
  });
});
