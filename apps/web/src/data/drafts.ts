import { create } from 'zustand';
import { readStorage, reportStorageFailure, writeStorage } from './local-storage';
import type { AttachmentMeta, EffortLevel, WorkbenchSession } from '@pantheon/protocol';
import type { FeedbackItem } from './feedback';
import type { RoutineInput } from './project-routines';

export type DraftAttachment = Pick<AttachmentMeta, 'id' | 'name' | 'mime'> & {
  lines?: number;
};

export interface SkillRef {
  name: string;
  path: string;
}

export interface GithubRef {
  kind: 'pr' | 'issue';
  number: number;
  title: string;
  checks?: 'passing' | 'failing' | 'pending';
}

export const githubRefKey = (ref: Pick<GithubRef, 'kind' | 'number'>) =>
  `${ref.kind}:${ref.number}`;

export interface DraftMessage {
  text: string;
  attachments: readonly DraftAttachment[];
  skills: readonly SkillRef[];
  refs?: readonly WorkbenchSession[];
  github?: readonly GithubRef[];
  comments?: readonly { id: string; revision: number }[];
}

export type DraftWorkspace = 'worktree' | 'in_place';

export type DraftStart = { branch: string } | { session_id: string };

interface DraftModel {
  runtime: string;
  backend: string | null;
  model: string | null;
  effort: EffortLevel | null;
}

export interface DraftResident {
  on?: boolean;
  instructions: string;
  routines: readonly RoutineInput[];
}

export interface Draft extends DraftMessage {
  refs: readonly WorkbenchSession[];
  github: readonly GithubRef[];
  mentions?: readonly FeedbackItem[];
  uploading: number;
  workspace?: DraftWorkspace;
  from?: DraftStart;
  model?: DraftModel;
  mode?: WorkbenchSession['permission_mode'];
  fast?: boolean;
  ultracode?: boolean;
  conductor?: boolean;
  resident?: DraftResident;
}

export interface Answers {
  picked: readonly (readonly string[])[];
  typed: readonly string[];
}

export const EMPTY_DRAFT: Draft = {
  text: '',
  attachments: [],
  skills: [],
  refs: [],
  github: [],
  uploading: 0,
};

export const draftKey = (projectId: string, sessionId: string | null, taskId?: string): string =>
  JSON.stringify([projectId, sessionId ?? 'new', taskId ?? null]);

const STORED = 'pantheon.draft.';

const isStart = (from: unknown): from is DraftStart =>
  typeof (from as { branch?: unknown } | null)?.branch === 'string' ||
  typeof (from as { session_id?: unknown } | null)?.session_id === 'string';

const isModel = (model: unknown): model is DraftModel =>
  typeof (model as { runtime?: unknown } | null)?.runtime === 'string';

const isResident = (resident: unknown): resident is DraftResident => {
  const routines = (resident as { routines?: unknown } | null)?.routines;
  return (
    typeof (resident as { instructions?: unknown } | null)?.instructions === 'string' &&
    Array.isArray(routines) &&
    routines.every((r) => {
      const routine = r as { name?: unknown; precheck?: { argv?: unknown } } | null;
      return (
        typeof routine?.name === 'string' &&
        (routine.precheck === undefined || Array.isArray(routine.precheck?.argv))
      );
    })
  );
};

function readDraft(raw: string | null): Draft | null {
  try {
    const value = JSON.parse(raw ?? 'null') as Partial<Draft> | null;
    if (
      typeof value?.text !== 'string' ||
      !Array.isArray(value.attachments) ||
      !Array.isArray(value.skills) ||
      !Array.isArray(value.refs) ||
      !Array.isArray(value.github)
    )
      return null;
    return {
      text: value.text,
      attachments: value.attachments,
      skills: value.skills,
      refs: value.refs,
      github: value.github,
      ...(Array.isArray(value.comments) ? { comments: value.comments } : {}),
      ...(Array.isArray(value.mentions) ? { mentions: value.mentions } : {}),
      uploading: 0,
      ...(value.workspace === 'worktree' || value.workspace === 'in_place'
        ? { workspace: value.workspace }
        : {}),
      ...(isStart(value.from) ? { from: value.from } : {}),
      ...(isModel(value.model) ? { model: value.model } : {}),
      ...(typeof value.mode === 'string' ? { mode: value.mode } : {}),
      ...(value.fast === true ? { fast: true } : {}),
      ...(value.ultracode === true ? { ultracode: true } : {}),
      ...(value.conductor === true ? { conductor: true } : {}),
      ...(isResident(value.resident) ? { resident: value.resident } : {}),
    };
  } catch {
    return null;
  }
}

function loadDrafts(): Record<string, Draft> {
  const drafts: Record<string, Draft> = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      const draft = key?.startsWith(STORED) ? readDraft(readStorage(key)) : null;
      if (draft) drafts[key!.slice(STORED.length)] = draft;
    }
  } catch {
    reportStorageFailure();
  }
  return drafts;
}

function storeDraft(key: string, draft: Draft | undefined) {
  writeStorage(
    STORED + key,
    draft &&
      (draft.text ||
        draft.attachments.length ||
        draft.skills.length ||
        draft.refs.length ||
        draft.github.length ||
        draft.mentions?.length ||
        draft.workspace ||
        draft.from ||
        draft.model ||
        draft.mode ||
        draft.fast ||
        draft.ultracode ||
        draft.conductor ||
        draft.resident)
      ? JSON.stringify({
          text: draft.text,
          attachments: draft.attachments,
          skills: draft.skills,
          refs: draft.refs,
          github: draft.github,
          comments: draft.comments,
          mentions: draft.mentions,
          workspace: draft.workspace,
          from: draft.from,
          model: draft.model,
          mode: draft.mode,
          fast: draft.fast,
          ultracode: draft.ultracode,
          conductor: draft.conductor,
          resident: draft.resident,
        })
      : null,
  );
}

interface Drafts {
  drafts: Readonly<Record<string, Draft>>;
  answers: Readonly<Record<string, Answers>>;
  update: (key: string, change: (draft: Draft) => Partial<Draft>) => void;
  start: (key: string, text: string) => void;
  put: (key: string, message: DraftMessage) => void;
  sent: (
    key: string,
    message: {
      text: string;
      attachments: readonly string[];
      skills: readonly string[];
      refs?: readonly string[];
      github?: readonly string[];
      comments?: readonly string[];
      mentions?: readonly string[];
      workspace?: DraftWorkspace;
      from?: DraftStart;
      model?: DraftModel;
      mode?: WorkbenchSession['permission_mode'];
      fast?: boolean;
      ultracode?: boolean;
      conductor?: boolean;
      resident?: DraftResident;
    },
  ) => void;
  answer: (approvalId: string, answers: Answers) => void;
}

export const useDrafts = create<Drafts>()((set, get) => {
  const update: Drafts['update'] = (key, change) => {
    set((s) => {
      const draft = s.drafts[key] ?? EMPTY_DRAFT;
      return { drafts: { ...s.drafts, [key]: { ...draft, ...change(draft) } } };
    });
    storeDraft(key, get().drafts[key]);
  };
  return {
    drafts: loadDrafts(),
    answers: {},
    update,
    start: (key, text) => {
      if (!get().drafts[key]) update(key, () => ({ text }));
    },
    put: (key, message) =>
      update(key, (draft) => ({
        text:
          draft.text.trim() === '' ? message.text : `${draft.text.trimEnd()}\n\n${message.text}`,
        attachments: [
          ...draft.attachments,
          ...message.attachments.filter((a) => !draft.attachments.some((b) => b.id === a.id)),
        ],
        skills: [
          ...draft.skills.filter((s) => !message.skills.some((b) => b.name === s.name)),
          ...message.skills,
        ],
        refs: [
          ...draft.refs,
          ...(message.refs ?? []).filter((r) => !draft.refs.some((b) => b.id === r.id)),
        ],
        github: [
          ...draft.github,
          ...(message.github ?? []).filter(
            (r) => !draft.github.some((b) => githubRefKey(b) === githubRefKey(r)),
          ),
        ],
        ...(draft.comments || message.comments
          ? {
              comments: [
                ...(draft.comments ?? []),
                ...(message.comments ?? []).filter(
                  (c) => !draft.comments?.some((b) => b.id === c.id),
                ),
              ],
            }
          : {}),
      })),
    sent: (key, message) => {
      set((s) => {
        const { [key]: draft = EMPTY_DRAFT, ...rest } = s.drafts;
        const left: Draft = {
          text: draft.text === message.text ? '' : draft.text,
          attachments: draft.attachments.filter((a) => !message.attachments.includes(a.id)),
          skills: draft.skills.filter((skill) => !message.skills.includes(skill.name)),
          refs: draft.refs.filter((r) => !message.refs?.includes(r.id)),
          github: draft.github.filter((r) => !message.github?.includes(githubRefKey(r))),
          uploading: draft.uploading,
          ...(draft.comments
            ? { comments: draft.comments.filter((c) => !message.comments?.includes(c.id)) }
            : {}),
          ...(draft.mentions
            ? { mentions: draft.mentions.filter((m) => !message.mentions?.includes(m.id)) }
            : {}),
          ...(draft.workspace && draft.workspace !== message.workspace
            ? { workspace: draft.workspace }
            : {}),
          ...(draft.from && JSON.stringify(draft.from) !== JSON.stringify(message.from)
            ? { from: draft.from }
            : {}),
          ...(draft.model && JSON.stringify(draft.model) !== JSON.stringify(message.model)
            ? { model: draft.model }
            : {}),
          ...(draft.mode && draft.mode !== message.mode ? { mode: draft.mode } : {}),
          ...(draft.fast && !message.fast ? { fast: true } : {}),
          ...(draft.ultracode && !message.ultracode ? { ultracode: true } : {}),
          ...(draft.conductor && !message.conductor ? { conductor: true } : {}),
          ...(draft.resident && JSON.stringify(draft.resident) !== JSON.stringify(message.resident)
            ? { resident: draft.resident }
            : {}),
        };
        const kept =
          left.text ||
          left.attachments.length ||
          left.skills.length ||
          left.refs.length ||
          left.github.length ||
          left.mentions?.length ||
          left.uploading ||
          left.workspace ||
          left.from ||
          left.model ||
          left.mode ||
          left.fast ||
          left.ultracode ||
          left.conductor ||
          left.resident;
        return { drafts: kept ? { ...rest, [key]: left } : rest };
      });
      storeDraft(key, get().drafts[key]);
    },
    answer: (approvalId, answers) =>
      set((s) => ({ answers: { ...s.answers, [approvalId]: answers } })),
  };
});

if (typeof window !== 'undefined')
  window.addEventListener('storage', (e) => {
    if (!e.key?.startsWith(STORED)) return;
    const key = e.key.slice(STORED.length);
    const draft = readDraft(e.newValue);
    useDrafts.setState((s) => {
      const { [key]: was, ...rest } = s.drafts;
      const uploading = was?.uploading ?? 0;
      if (!draft && !uploading) return { drafts: rest };
      return { drafts: { ...rest, [key]: { ...(draft ?? EMPTY_DRAFT), uploading } } };
    });
  });

export const whenUploaded = (key: string): Promise<void> =>
  new Promise((resolve) => {
    const done = () => !useDrafts.getState().drafts[key]?.uploading;
    if (done()) return resolve();
    const stop = useDrafts.subscribe(() => {
      if (!done()) return;
      stop();
      resolve();
    });
  });
