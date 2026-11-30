import { useEffect } from 'react';

type ShownWindow =
  { kind: 'main' | 'project' } | { kind: 'session'; project_id: string; session_id: string };

export function shownWindow(): ShownWindow {
  const context = globalThis.window?.pantheon?.windowContext?.();
  if (context?.kind === 'session' && context.project_id && context.session_id)
    return { kind: 'session', project_id: context.project_id, session_id: context.session_id };
  return { kind: context?.kind === 'project' ? 'project' : 'main' };
}

export function refuseStrayFiles(e: DragEvent) {
  if (e.defaultPrevented || !e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  if (e.type === 'dragover') e.dataTransfer.dropEffect = 'none';
}

export function readyAfterPaint(): () => void {
  const frame = requestAnimationFrame(() => setTimeout(() => window.pantheon?.ready()));
  return () => cancelAnimationFrame(frame);
}

export function FirstContent() {
  useEffect(readyAfterPaint, []);
  return null;
}
