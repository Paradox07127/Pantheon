import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { LoadError } from '../../components/LoadError';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { BoardSnapshot, ProjectSettingValues } from '@pantheon/protocol';
import { runtimeName } from '../../components/RuntimeGlyph';
import { useBoard } from '../../data/board';
import { runCommand } from '../../data/commands';
import { useCurrentProject } from '../../data/current-project';
import {
  clearOverride,
  useProjectDefaults,
  type ProjectSettingKey,
} from '../../data/project-defaults';
import { removeProject, removeRejectText, visibleProjects } from '../../data/projects';
import { PARAM_LABEL } from '../../data/workflow-policy';
import { t } from '../../i18n';
import { listText } from '../../lib/list-text';
import { FolderFields, VariableFields } from '../projects/EnvironmentFields';
import {
  checkEnvironment,
  draftOf,
  environmentSetRequest,
  sameEnvironment,
  type EnvironmentDraft,
} from '../projects/environment';
import { ExtensionsPage } from './ExtensionsPage';
import { ProjectGate } from './GatesPage';
import { failureText, Loading, Row, saveLabel, Section, type Failure } from './parts';
import { allProjects } from './SettingsNav';
import { UsagePage } from './UsagePage';
import { useSettingsView } from './view';
import { WorktreesPage } from './WorktreesPage';

type Project = BoardSnapshot['projects'][number];

const SETTING_NAME: Record<ProjectSettingKey, () => string> = {
  workflow_policy: () => t({ id: 'settings.pages.workflow', defaultMessage: 'Workflow' }),
  session_defaults: () => t({ id: 'settings.pages.defaults', defaultMessage: 'Default model' }),
};

/** What a project sets itself for one setting, in a few words. */
function ownText(key: ProjectSettingKey, value: ProjectSettingValues[ProjectSettingKey]): string {
  if (key === 'workflow_policy')
    return listText(
      ...Object.keys(value as object).map((param) =>
        param in PARAM_LABEL ? PARAM_LABEL[param as keyof typeof PARAM_LABEL] : param,
      ),
    );
  const defaults = value as ProjectSettingValues['session_defaults'];
  return listText(runtimeName(defaults.runtime), defaults.model);
}

export const ownCount = (count: number) =>
  t(
    {
      id: 'settings.projectList.ownCount',
      defaultMessage: '{count, plural, one {# own value} other {# own values}}',
    },
    { count },
  );

/** Every project with how many settings it sets itself; a project opens its own page. */
export function ProjectListPage() {
  const detail = useSettingsView((s) => s.detail);
  const setDetail = useSettingsView((s) => s.setDetail);
  const board = useBoard((s) => s.board);
  const read = useProjectDefaults();
  const project = detail
    ? visibleProjects(board?.projects ?? []).find((p) => p.id === detail)
    : undefined;
  if (project) return <ProjectDetail key={project.id} project={project} />;
  if (!read.data)
    return read.error !== null ? (
      <div className="ps-grp">
        <LoadError message={read.error} onRetry={read.reload} />
      </div>
    ) : (
      <Loading />
    );
  return (
    <div className="ps-grp">
      <div
        className="ps-rows"
        role="list"
        aria-label={t({ id: 'settings.pages.projects', defaultMessage: 'Projects' })}
      >
        {read.data.projects.map((p) => (
          <div key={p.project_id} role="listitem" className="pl-it">
            <button type="button" className="pl-row" onClick={() => setDetail(p.project_id)}>
              <span className="pl-nm">{p.name}</span>
              {p.overridden > 0 && <span className="pl-n">{ownCount(p.overridden)}</span>}
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

/** One project's own page: the settings it sets itself, then its gates, worktrees, budget, extensions and environment. */
function ProjectDetail({ project }: { project: Project }) {
  const read = useProjectDefaults();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const own = (read.data?.settings ?? []).flatMap((setting) => {
    const found = setting.overrides.find((o) => o.project_id === project.id);
    return found ? [{ key: setting.key, value: found.value }] : [];
  });

  const clear = async (key: ProjectSettingKey) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    const result = await clearOverride(project, key);
    setBusy(false);
    if (!result.ok) setFailure(result.error);
  };

  return (
    <div className="pl-pg">
      <div className="pl-top">
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => useSettingsView.getState().setDetail(null)}
        >
          <ChevronLeft aria-hidden="true" />
          {allProjects()}
        </button>
      </div>
      {own.length > 0 && (
        <Section title={t({ id: 'settings.projectList.own', defaultMessage: 'Own values' })}>
          <div className="ps-rows">
            {own.map(({ key, value }) => (
              <Row key={key} label={SETTING_NAME[key]()}>
                <span className="pl-val">{ownText(key, value)}</span>
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy}
                  aria-label={t(
                    {
                      id: 'settings.projectList.clearNamed',
                      defaultMessage: 'Clear own value: {setting}',
                    },
                    { setting: SETTING_NAME[key]() },
                  )}
                  onClick={() => void clear(key)}
                >
                  {t({ id: 'settings.overrides.clear', defaultMessage: 'Clear' })}
                </button>
              </Row>
            ))}
          </div>
          {failure && (
            <div className="ps-err" role="alert">
              {failureText(failure)}
            </div>
          )}
        </Section>
      )}
      <div className="ps-pane">
        <ProjectGate project={project} />
      </div>
      <WorktreesPage project={project} />
      <Section>
        <UsagePage project={project} />
      </Section>
      <ExtensionsPage project={project} />
      <ProjectEnvironment project={project} />
      <RemoveProject project={project} />
    </div>
  );
}

export function ProjectEnvironment({ project }: { project: Project }) {
  // from: the project revision the rows were numbered at; draftOf numbers them afresh.
  const [edit, setEdit] = useState<{
    name: string;
    draft: EnvironmentDraft;
    from: number;
  } | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  // Keep the submitted edit until the board catches up; edits made meanwhile stay drafts.
  const [savedAt, setSavedAt] = useState<{ revision: number; edit: typeof edit } | null>(null);

  useEffect(() => {
    if (!savedAt || project.revision < savedAt.revision) return;
    setEdit((e) => (e === savedAt.edit ? null : e));
    setSavedAt(null);
  }, [project.revision, savedAt]);

  const current = edit ?? { name: project.name, draft: draftOf(project), from: project.revision };
  const name = current.name.trim();
  const { environment } = checkEnvironment(current.draft);
  const busy = saving || savedAt !== null;
  const ready =
    !busy && !!name && environment !== null && !sameEnvironment(project, name, environment);

  const save = async () => {
    if (sending.current || savedAt || !ready || !environment) return;
    sending.current = true;
    setSaving(true);
    const request = environmentSetRequest(project, name, environment);
    const result = await runCommand(request.type, request.input, request.expected_revision);
    sending.current = false;
    setSaving(false);
    setFailure(result.ok ? null : result.error);
    if (result.ok)
      setSavedAt({
        revision: (result.value as Project).revision ?? request.expected_revision + 1,
        edit,
      });
  };

  return (
    <Section
      title={t({ id: 'settings.environment.title', defaultMessage: 'Environment' })}
      footer={
        <>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            className="btn pri"
            disabled={!ready}
            aria-disabled={!ready}
            onClick={ready ? () => void save() : undefined}
          >
            {saveLabel(busy)}
          </button>
        </>
      }
    >
      {failure && (
        <div className="ps-err" role="alert">
          {failureText(failure)}
        </div>
      )}
      <div className="ev">
        <label className="pj-lb" htmlFor="ps-env-name">
          {t({ id: 'settings.environment.name', defaultMessage: 'Project name' })}
        </label>
        <span className="pj-inp" data-setting-id="project.name">
          <input
            id="ps-env-name"
            disabled={busy}
            value={current.name}
            onChange={(e) => setEdit({ ...current, name: e.target.value })}
          />
        </span>
        <div data-setting-id="project.folders">
          <FolderFields
            value={current.draft.roots}
            onChange={(roots) => setEdit({ ...current, draft: { ...current.draft, roots } })}
            disabled={busy}
          />
        </div>
        <div data-setting-id="project.variables">
          {/* Row ids name other rows once renumbered, so values shown before stay hidden. */}
          <VariableFields
            key={current.from}
            value={current.draft.env}
            onChange={(env) => setEdit({ ...current, draft: { ...current.draft, env } })}
            disabled={busy}
          />
        </div>
      </div>
    </Section>
  );
}

/** Removes the project from Pantheon once confirmed, then closes the settings; its folders stay on disk. */
export function RemoveProject({ project }: { project: Project }) {
  const close = useSettingsView((s) => s.close);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = t({ id: 'settings.general.remove', defaultMessage: 'Remove project' });

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = await removeProject(project);
    setBusy(false);
    if (!result.ok) {
      setError(removeRejectText(result.error));
      return;
    }
    if (useCurrentProject.getState().projectId === project.id) useCurrentProject.getState().clear();
    setOpen(false);
    close();
  };

  return (
    <div className="ps-end" data-setting-id="project.remove">
      <button type="button" className="btn dng" onClick={() => setOpen(true)}>
        {label}
      </button>
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => {
          if (next) return;
          setError(null);
          setOpen(false);
        }}
        title={t(
          { id: 'projects.remove.title', defaultMessage: 'Remove “{name}”' },
          { name: project.name },
        )}
        description={t({
          id: 'settings.general.removeBody',
          defaultMessage:
            'Pantheon stops listing the project; its folders and files on disk stay as they are.',
        })}
        error={error}
        cancelClassName="btn ghost"
        cancelLabel={t({ id: 'projects.cancel', defaultMessage: 'Cancel' })}
        confirmClassName="btn dng"
        confirmLabel={t({ id: 'projects.remove.confirm', defaultMessage: 'Remove' })}
        onConfirm={() => void remove()}
        disabled={busy}
        ariaDisabled
      />
    </div>
  );
}
