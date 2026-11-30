import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  hash,
  NOTE_IDLE_DAYS,
  requireThat,
  type MemoryItem,
  type MemoryRecord,
  type MemoryState,
  type Principal,
  type Project,
  type Session,
} from '@pantheon/domain';
import { projectAccess, type ControlContext } from './context.js';

export function rows<T>(
  ctx: ControlContext,
  table: 'memory_records' | 'memory_jobs',
  project: string,
): T[] {
  return ctx.store
    .statement(`SELECT data FROM ${table} WHERE json_extract(data,'$.project_id')=? ORDER BY rowid`)
    .all(project)
    .map((r) => JSON.parse(String(r.data)) as T);
}
export const records = (ctx: ControlContext, project: string) =>
  rows<MemoryRecord>(ctx, 'memory_records', project);
export const state = (ctx: ControlContext, project: string) =>
  ctx.store.get<MemoryState>('memory_states', project);

export function sources(ctx: ControlContext, project: string) {
  return {
    brief: ctx.store.get('project_briefs', project) ?? null,
    tasks: [],
    experiences: [],
  };
}
export function taskCurrent(r: Pick<MemoryRecord, 'task'>): boolean {
  return !r.task;
}
const NOTE_IDLE_MS = NOTE_IDLE_DAYS * 24 * 60 * 60 * 1000;
export function expired(ctx: ControlContext, r: MemoryRecord): boolean {
  const now = ctx.store.now();
  return (
    (!!r.expires_at && r.expires_at <= now) ||
    (r.authority === 'agent_reported' &&
      r.kind === 'note' &&
      !r.tags?.some((t) => t === 'handoff' || t === 'imported') &&
      !r.origin &&
      now - (r.last_used_at ?? r.created_at) > NOTE_IDLE_MS)
  );
}
export function alive(ctx: ControlContext, r: MemoryRecord): boolean {
  return r.state === 'active' && !expired(ctx, r) && taskCurrent(r);
}
export function sourceSignature(
  ctx: ControlContext,
  project: string,
  all = records(ctx, project),
): string {
  return hash({
    sources: sources(ctx, project),
    decisions: all
      .filter((r) => r.kind === 'decision' && !r.origin && alive(ctx, r))
      .map((r) => r.id),
  });
}
export function current(ctx: ControlContext, project: string, known?: string): MemoryRecord[] {
  const all = records(ctx, project),
    byId = new Map(all.map((r) => [r.id, r]));
  const stamp = known ?? sourceSignature(ctx, project, all),
    accepted = new Map<string, boolean>();
  const valid = (r: MemoryRecord, visiting = new Set<string>()): boolean => {
    if (accepted.has(r.id)) return accepted.get(r.id)!;
    if (visiting.has(r.id)) return false;
    const next = new Set(visiting).add(r.id);
    const ok =
      alive(ctx, r) &&
      (!r.source_signature || r.source_signature === stamp) &&
      r.dependencies.every((k) => {
        const source = byId.get(k);
        return !!source && valid(source, next);
      });
    accepted.set(r.id, ok);
    return ok;
  };
  return all.filter((r) => valid(r));
}
export function signature(
  ctx: ControlContext,
  project: string,
  stamp = sourceSignature(ctx, project),
  valid = current(ctx, project, stamp),
): string {
  return hash({
    epoch: state(ctx, project)?.epoch ?? 0,
    sources: stamp,
    current: valid.map((r) => r.id),
  });
}
export function memoryItemBytes(ctx: ControlContext, r: MemoryRecord): number {
  const row = ctx.store.db
    .prepare(
      'SELECT length(CAST(json_quote(body) AS BLOB))-2 AS bytes FROM memory_search WHERE id=?',
    )
    .get(r.id);
  let textBytes: number;
  if (row) textBytes = Number(row.bytes);
  else {
    const file = path.join(ctx.files.directory, r.body_hash);
    if (!statSync(file, { throwIfNoEntry: false })) return 0;
    textBytes = Buffer.byteLength(JSON.stringify(readFileSync(file, 'utf8'))) - 2;
  }
  return Buffer.byteLength(JSON.stringify({ ...r, text: '' })) + textBytes;
}
export function body(ctx: ControlContext, r: MemoryRecord): MemoryItem {
  requireThat(ctx.files.valid(r.body_hash), 'invalid_state', 'Memory body is missing or corrupt');
  return { ...r, text: readFileSync(path.join(ctx.files.directory, r.body_hash), 'utf8') };
}
export function taskScope(task?: { lead_session_id: string; id: string; generation?: number }) {
  return (
    task && { lead_session_id: task.lead_session_id, id: task.id, generation: task.generation ?? 1 }
  );
}
export function visible(r: MemoryRecord, session?: Session): boolean {
  return !r.task || !session;
}
export function sessionFor(ctx: ControlContext, p: Principal): Session | undefined {
  return p.session_id ? ctx.store.must<Session>('sessions', p.session_id) : undefined;
}
export function ensureProject(
  ctx: ControlContext,
  p: Principal,
  project: string,
  action: string,
): void {
  projectAccess(ctx, p, project, action);
  ctx.store.must<Project>('projects', project);
}
