import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../../apps/web/src/components/Markdown.js';

const render = (text: string, inline?: boolean) =>
  renderToStaticMarkup(createElement(Markdown, { text, inline }));

describe('Markdown rendering', () => {
  it.each<[string, string, string[], string[]]>([
    [
      'never emits raw HTML elements from model output',
      '<img src=x onerror=alert(1)>\n\n<script>alert(1)</script>',
      [],
      ['<img', '<script'],
    ],
    ['drops javascript: link targets', '[x](javascript:alert(1))', ['<a'], ['javascript:']],
    [
      'leaves a path in a link label to the link',
      '[`src/a.ts`](src/b.ts:42)',
      ['href="src/b.ts:42"', '<code>src/a.ts</code>'],
      ['md-path'],
    ],
    ['does not render markdown images', '![a](https://example.com/a.png)', [], ['<img']],
    ['keeps single dollar amounts as text', '价格是$5，折后$3。', ['$5'], ['katex']],
  ])('%s', (_, text, has, hasNot) => {
    const html = render(text);
    for (const part of has) expect(html).toContain(part);
    for (const part of hasNot) expect(html).not.toContain(part);
  });
  it('renders GFM tables and task lists', () => {
    expect(render('| a | b |\n| - | - |\n| 1 | 2 |')).toContain('<table>');
    expect(render('- [ ] 待办\n- [x] 完成')).toContain('type="checkbox"');
  });
});
