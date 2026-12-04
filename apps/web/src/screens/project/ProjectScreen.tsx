import { useEffect, useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Radio } from '@base-ui/react/radio';
import { Plus } from 'lucide-react';
import { RadioGroup } from '@base-ui/react/radio-group';
import type { WorkbenchSession } from '@pantheon/protocol';
import { LoadError } from '../../components/LoadError';
import { TopBar } from '../../components/TopBar';
import { draftKey, useDrafts } from '../../data/drafts';
import { useIntroRead } from '../../data/intro-read';
import { readStorage, writeStorage } from '../../data/local-storage';
import { useProjectOverlap } from '../../data/project-overlap';
import { useProjectPlan } from '../../data/project-plan';
import { useProjectResident } from '../../data/project-resident';
import { useProjectsSummary } from '../../data/projects-summary';
import { t } from '../../i18n';
import { SCREEN_NAMES } from '../../screens';
import { DELIVERIES_OPEN_KEY, useShell } from '../../store';
import { IntroView } from '../memory/IntroView';
import { BranchReview, branchReviewTitle } from './BranchReview';
import { Channel, ChannelDrawer, channelTitle } from './Channel';
import { Deliveries, DeliveriesDrawer, deliveriesTitle } from './Deliveries';
import { AgentList } from './AgentList';
import { ConductorComposer } from './ConductorComposer';
import { ItemInspector } from './ItemInspector';
import { PlanHistory } from './PlanHistory';
import { PlanList } from './PlanList';
import { mainAgent, type ShownPlanItem } from './project-model';
import { ResidentCard } from './ResidentCard';
import { RoutinesCard } from './RoutinesCard';
import { SignalsCard } from './SignalsCard';
import { StatusPanel } from './StatusPanel';
import { UnplannedList } from './UnplannedList';
import { UsagePanel } from './UsagePanel';
import './project.css';

function IntroCard({ projectId, wanted }: { projectId: string; wanted: boolean }) {
  const [open, setOpen] = useState(false);
  const summary = useIntroRead(projectId).read?.intro?.summary;
  const first = summary?.split(/\n\s*\n/)[0]?.trim();
  const title = t({ id: 'memory.intro.title', defaultMessage: 'Project introduction' });
  if (!first && !open && !wanted) return null;
  return (
    <section className="pj-card" aria-label={title}>
      <div className="pj-ch">
        <h2 className="pj-h2">{title}</h2>
        <button
          type="button"
          className="btn ghost sm pj-end"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open
            ? t({ id: 'project.intro.collapse', defaultMessage: 'Collapse' })
            : t({ id: 'project.intro.expand', defaultMessage: 'Expand' })}
        </button>
      </div>
      {open ? <IntroView projectId={projectId} /> : first && <p className="pj-intro">{first}</p>}
    </section>
  );
}

function startMainAgent(projectId: string) {
  useDrafts.getState().update(draftKey(projectId, null), () => ({ conductor: true }));
  useShell.getState().startNewSession();
}

type PlanView = 'list' | 'flow' | 'history';

type AddedCard = 'resident' | 'routines' | 'intro' | 'inbox' | 'experiment';

const VIEW_KEY = 'pantheon.planView.';

function loadPlanView(projectId: string | null): PlanView {
  const stored = projectId ? readStorage(VIEW_KEY + projectId) : null;
  return stored === 'list' || stored === 'history' ? stored : 'flow';
}

function usePlanView(projectId: string | null) {
  const [stored, setStored] = useState(() => ({ projectId, view: loadPlanView(projectId) }));
  if (stored.projectId !== projectId) setStored({ projectId, view: loadPlanView(projectId) });
  const choose = (view: PlanView) => {
    setStored({ projectId, view });
    if (projectId) writeStorage(VIEW_KEY + projectId, view);
  };
  return [stored.view, choose] as const;
}

export function ProjectScreen({
  projectId,
  sessions,
}: {
  projectId: string | null;
  sessions: readonly WorkbenchSession[] | null;
}) {
  const [reviewProject, setReviewProject] = useState<string | null>(null);
  const jump = useShell((s) => (s.deliveryJump?.projectId === projectId ? s.deliveryJump : null));
  const [requested, setRequested] = useState<typeof jump>(null);
  const deliveryKey = DELIVERIES_OPEN_KEY + projectId;
  const [deliveryPanel, setDeliveryPanel] = useState(() => ({
    projectId,
    open: readStorage(deliveryKey) === '1',
  }));
  if (deliveryPanel.projectId !== projectId)
    setDeliveryPanel({ projectId, open: readStorage(deliveryKey) === '1' });
  const [channelPanel, setChannelPanel] = useState({ projectId, open: false });
  const channelOpen = channelPanel.projectId === projectId && channelPanel.open;
  useEffect(() => {
    if (!jump) return;
    setRequested(jump);
    setDeliveryPanel({ projectId, open: true });
    setChannelPanel({ projectId, open: false });
    setReviewProject(null);
    if (useShell.getState().deliveryJump === jump) useShell.setState({ deliveryJump: null });
  }, [jump, projectId]);
  const destination = requested?.projectId === projectId ? requested : null;
  const openDeliveries = (open: boolean) => {
    setRequested(null);
    setDeliveryPanel({ projectId, open });
    writeStorage(deliveryKey, open ? '1' : null);
    if (open) setReviewProject(null);
    if (open) setChannelPanel({ projectId, open: false });
  };
  const openChannel = (open: boolean) => {
    if (open) openDeliveries(false);
    setChannelPanel({ projectId, open });
  };
  const reviewing = !!projectId && reviewProject === projectId;
  const page = useRef<HTMLDivElement>(null);
  const deliveryButton = useRef<HTMLButtonElement>(null);
  const channelButton = useRef<HTMLButtonElement>(null);
  const plan = useProjectPlan(projectId);
  const overlap = useProjectOverlap(projectId);
  const shared = overlap.error ? null : overlap.read;
  const summaries = useProjectsSummary();
  const summary = summaries.data?.find((s) => s.project_id === projectId);
  const resident = useProjectResident(projectId);
  const mainKnown = !!resident.read || !!resident.error;
  const main = mainKnown ? mainAgent(sessions, resident.read?.session_id) : null;
  const [selection, setSelection] = useState<{ projectId: string; itemId: string } | null>(null);
  const selected = selection?.projectId === projectId ? selection.itemId : null;
  const setSelected = (itemId: string | null) =>
    setSelection(itemId && projectId ? { projectId, itemId } : null);
  const shown = plan.read?.plan;
  const chosen = shown?.items.find(
    (item): item is ShownPlanItem => item.id === selected && !item.dropped,
  );
  const gone = selected !== null && !!plan.read && !chosen;
  useEffect(() => {
    if (gone) setSelected(null);
  }, [gone]);
  const [chosenView, chooseView] = usePlanView(projectId);
  const [added, setAdded] = useState<{ projectId: string | null; cards: AddedCard[] }>({
    projectId,
    cards: [],
  });
  const wanted = (card: AddedCard) => added.projectId === projectId && added.cards.includes(card);
  const add = (card: AddedCard) =>
    setAdded((now) => ({
      projectId,
      cards: now.projectId === projectId ? [...now.cards, card] : [card],
    }));
  const flowable = !!shown?.items.some((item) => !item.dropped);
  const view = chosenView === 'flow' && !flowable ? 'list' : chosenView;
  const planList = (as: 'list' | 'flow') => (
    <PlanList
      plan={shown}
      sessions={sessions}
      selected={chosen ? chosen.id : null}
      onSelect={setSelected}
      view={as}
      overlap={shared}
      projectId={projectId}
      main={main}
    />
  );
  return (
    <div className="tb-pg" ref={page}>
      <TopBar title={SCREEN_NAMES.project}>
        {projectId && (
          <div className="tb-end">
            <button
              ref={deliveryButton}
              type="button"
              className="btn sm"
              aria-expanded={deliveryPanel.open}
              onClick={() => openDeliveries(!deliveryPanel.open)}
            >
              {deliveriesTitle()}
            </button>
            <button
              ref={channelButton}
              type="button"
              className="btn sm"
              aria-expanded={channelOpen}
              onClick={() => openChannel(!channelOpen)}
            >
              {channelTitle()}
            </button>
            <button
              type="button"
              className="btn sm"
              aria-expanded={reviewing}
              onClick={() => {
                openDeliveries(false);
                setReviewProject(reviewing ? null : projectId);
              }}
            >
              {branchReviewTitle()}
            </button>
            {projectId && (
              <Menu.Root>
                <Menu.Trigger
                  className="ib"
                  aria-label={t({ id: 'project.add.label', defaultMessage: 'Add to project' })}
                >
                  <Plus className="ic-sm" aria-hidden="true" />
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Positioner side="bottom" align="end" sideOffset={4} style={{ zIndex: 40 }}>
                    <Menu.Popup className="wmenu pop">
                      {main && (
                        <Menu.Item onClick={() => add('resident')}>
                          {t({ id: 'project.add.resident', defaultMessage: 'Resident' })}
                        </Menu.Item>
                      )}
                      {main && (
                        <Menu.Item onClick={() => add('routines')}>
                          {t({ id: 'project.add.routines', defaultMessage: 'Routines' })}
                        </Menu.Item>
                      )}
                      <Menu.Item
                        onClick={() => {
                          add('inbox');
                          openDeliveries(true);
                        }}
                      >
                        {t({ id: 'project.add.inbox', defaultMessage: 'Coordinator inbox' })}
                      </Menu.Item>
                      <Menu.Item
                        onClick={() => {
                          add('experiment');
                          openDeliveries(true);
                        }}
                      >
                        {t({ id: 'project.add.experiment', defaultMessage: 'Review experiment' })}
                      </Menu.Item>
                      <Menu.Item onClick={() => add('intro')}>
                        {t({ id: 'project.add.intro', defaultMessage: 'Project introduction' })}
                      </Menu.Item>
                    </Menu.Popup>
                  </Menu.Positioner>
                </Menu.Portal>
              </Menu.Root>
            )}
            {shown && (
              <RadioGroup<PlanView>
                className="tb-seg"
                aria-label={t({ id: 'project.plan.view', defaultMessage: 'Plan view' })}
                value={view}
                onValueChange={chooseView}
              >
                <Radio.Root value="list">
                  {t({ id: 'project.plan.view.list', defaultMessage: 'List' })}
                </Radio.Root>
                {flowable && (
                  <Radio.Root value="flow">
                    {t({ id: 'project.plan.view.flow', defaultMessage: 'Flow' })}
                  </Radio.Root>
                )}
                <Radio.Root value="history">
                  {t({ id: 'project.plan.view.history', defaultMessage: 'History' })}
                </Radio.Root>
              </RadioGroup>
            )}
          </div>
        )}
      </TopBar>
      <div className="pj">
        {reviewing && <BranchReview key={projectId} projectId={projectId} />}
        <StatusPanel summary={summary} main={main} latest={plan.read?.latest_landing} />
        {view === 'flow' && planList('flow')}
        <div className="pj-grid" data-inspector={chosen ? '' : undefined}>
          <div className="pj-pane">
            {sessions && mainKnown && !main && projectId && (
              <div className="pj-empty">
                <p className="pj-et">
                  {t({
                    id: 'project.empty.text',
                    defaultMessage: 'This project has no main agent yet.',
                  })}
                </p>
                <button type="button" className="btn pri" onClick={() => startMainAgent(projectId)}>
                  {t({ id: 'project.empty.start', defaultMessage: 'Start a main agent' })}
                </button>
              </div>
            )}
            {summaries.error && <LoadError message={summaries.error} onRetry={summaries.reload} />}
            {plan.error && <LoadError message={plan.error} onRetry={plan.reload} />}
            {view === 'history' && shown && projectId ? (
              <PlanHistory
                projectId={projectId}
                plan={shown}
                selected={chosen ? chosen.id : null}
                onSelect={setSelected}
              />
            ) : (
              view === 'list' && planList('list')
            )}
            {projectId && <UsagePanel projectId={projectId} />}
            <UnplannedList
              rows={plan.read?.unplanned ?? null}
              sessions={sessions}
              overlap={shared}
            />
            {main && <ConductorComposer key={main.id} main={main} />}
          </div>
          <div className="pj-pane">
            {chosen && shown && projectId ? (
              <ItemInspector
                key={chosen.id}
                item={chosen}
                plan={shown}
                projectId={projectId}
                sessions={sessions}
                overlap={overlap}
                onClose={() => setSelected(null)}
              />
            ) : (
              <>
                {main && <AgentList main={main} sessions={sessions} overlap={shared} />}
                {main && projectId && (
                  <ResidentCard
                    key={`resident-${projectId}`}
                    projectId={projectId}
                    main={main}
                    sessions={sessions}
                    resident={resident}
                    wanted={wanted('resident')}
                  />
                )}
                {main && projectId && (
                  <RoutinesCard
                    key={`routines-${projectId}`}
                    projectId={projectId}
                    wanted={wanted('routines')}
                  />
                )}
                {projectId && <SignalsCard key={`signals-${projectId}`} projectId={projectId} />}
                {projectId && <IntroCard projectId={projectId} wanted={wanted('intro')} />}
              </>
            )}
          </div>
        </div>
      </div>
      {projectId && (
        <DeliveriesDrawer
          open={deliveryPanel.open}
          onOpenChange={openDeliveries}
          container={page}
          finalFocus={deliveryButton}
        >
          <Deliveries
            key={destination?.key ?? projectId}
            projectId={projectId}
            initialId={destination?.id}
            wantInbox={wanted('inbox')}
            wantExperiment={wanted('experiment')}
          />
        </DeliveriesDrawer>
      )}
      {projectId && (
        <ChannelDrawer
          open={channelOpen}
          onOpenChange={openChannel}
          container={page}
          finalFocus={channelButton}
        >
          <Channel key={projectId} projectId={projectId} sessions={sessions} />
        </ChannelDrawer>
      )}
    </div>
  );
}
