interface CompletionAt {
  kind: '@' | '/';
  query: string;
  start: number;
}

const MAX_SKILLS = 8;

export function completionAt(text: string, caret: number): CompletionAt | null {
  const before = text.slice(0, caret);
  const start = before.search(/\S*$/);
  const token = before.slice(start);
  if (token.startsWith('@')) return { kind: '@', query: token.slice(1), start };
  if (token.startsWith('/') && before.slice(0, start).trim() === '')
    return { kind: '/', query: token.slice(1), start };
  return null;
}

export function applyCompletion(
  text: string,
  caret: number,
  at: CompletionAt,
  insert: string,
): { text: string; caret: number } {
  const head = `${text.slice(0, at.start)}${insert} `;
  const end = caret + text.slice(caret).search(/\s|$/);
  return { text: head + text.slice(end), caret: head.length };
}

export function removeCompletion(
  text: string,
  caret: number,
  at: CompletionAt,
): { text: string; caret: number } {
  const end = caret + text.slice(caret).search(/\s|$/);
  const after = text[end] === ' ' ? end + 1 : end;
  return { text: text.slice(0, at.start) + text.slice(after), caret: at.start };
}

export function matchSkills<T extends { name: string }>(skills: readonly T[], query: string): T[] {
  const q = query.toLowerCase();
  const prefix = skills.filter((s) => s.name.toLowerCase().startsWith(q));
  const inside = skills.filter(
    (s) => !s.name.toLowerCase().startsWith(q) && s.name.toLowerCase().includes(q),
  );
  return [...prefix, ...inside].slice(0, MAX_SKILLS);
}
