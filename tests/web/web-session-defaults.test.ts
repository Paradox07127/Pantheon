import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
// The dialog's portal draws nothing on the server; these tests read the markup inside it.
vi.mock('../../apps/web/node_modules/@base-ui/react/dialog/index.mjs', async () => {
  const { Fragment, createElement: element } = await import('react');
  const inline = ({ children }: { children?: unknown }) =>
    element(Fragment, null, children as never);
  return {
    Dialog: {
      Root: inline,
      Portal: inline,
      Backdrop: () => null,
      Popup: inline,
      Close: inline,
      Title: inline,
    },
  };
});
import { NewSession } from '@/screens/sessions/SessionsScreen';
import { zh } from './i18n-setup.js';

const render = (defaults?: { runtime: string; permission_mode: 'ask' | 'auto_edit' | 'plan' }) =>
  renderToStaticMarkup(
    createElement(NewSession, {
      projectId: 'project',
      defaults,
      focus: 0,
      onCreated: () => {},
      recent: [],
      onOpen: () => {},
      onClose: () => {},
    }),
  );
const modelButton = (html: string) => html.match(/<button[^>]*aria-label="模型：([^"]*)"/)?.[1];

describe('new session defaults', () => {
  it("selects the project's defaults in the new-session composer", () => {
    const html = render({ runtime: 'codex', permission_mode: 'plan' });
    expect(modelButton(html)).toBe(`codex，${zh('sessions.composer.defaultModel')}，只读`);
  });
});
