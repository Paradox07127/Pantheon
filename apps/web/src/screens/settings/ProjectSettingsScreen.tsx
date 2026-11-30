import { ShortcutSettings } from '../../components/Shortcuts';
import { useBoard } from '../../data/board';
import { visibleProjects } from '../../data/projects';
import { AboutPage } from './AboutPage';
import { AppearancePage } from './AppearancePage';
import { CategoryHeader } from './CategoryHeader';
import { ConnectionsPage } from './ConnectionsPage';
import { DataPage } from './DataPage';
import { DevicesPage } from './DevicesPage';
import { DiffPage } from './DiffPage';
import { EditorPage } from './EditorPage';
import { GeneralPage } from './GeneralPage';
import { HarnessPage } from './HarnessPage';
import { NotificationsPage } from './NotificationsPage';
import { GlobalPermissions } from './PermissionsPage';
import { ProjectListPage } from './ProjectListPage';
import { SearchResults } from './SearchResults';
import { SessionDefaults } from './SessionDefaultsPage';
import { SessionDisplayPage } from './SessionDisplayPage';
import { pageHeader } from './settings-header';
import { SettingsNav } from './SettingsNav';
import { navPage, SETTINGS_PAGES, useSettingsView, type SettingsPage } from './view';
import './settings-frame.css';

export function ProjectSettingsScreen() {
  const chosen = useSettingsView((s) => s.page);
  const query = useSettingsView((s) => s.query);
  const detail = useSettingsView((s) => s.detail);
  const detailName = useBoard((s) => s.board?.projects.find((p) => p.id === detail)?.name);
  const page = navPage(chosen);
  const { tools: Tools } = pageHeader(page);
  const group = SETTINGS_PAGES.find((p) => p.key === page)?.group;
  return (
    <>
      <SettingsNav page={page} />
      <main className="ps-main" aria-label={SETTINGS_PAGES.find((p) => p.key === page)?.label}>
        <CategoryHeader
          page={page}
          scope={page === 'projects' ? detailName : undefined}
          end={Tools && <Tools />}
        />
        <div className="ps-cg">
          <SearchResults />
          <div className="ps-pane" hidden={query !== ''}>
            {group === 'app' ? <AppPage page={page} /> : <GlobalPage page={page} />}
            <div hidden={page !== 'projects'}>
              <ProjectListPage />
            </div>
          </div>
        </div>
      </main>
    </>
  );
}

function GlobalPage({ page }: { page: SettingsPage }) {
  if (page === 'defaults') return <SessionDefaults project={null} />;
  if (page === 'permissions') return <GlobalPermissions />;
  return null;
}

function AppPage({ page }: { page: SettingsPage }) {
  const listedIn = useBoard((s) => visibleProjects(s.board?.projects ?? [])[0]?.id ?? null);
  if (page === 'general') return <GeneralPage />;
  if (page === 'sessionDisplay') return <SessionDisplayPage />;
  if (page === 'connections') return <ConnectionsPage />;
  if (page === 'editor') return <EditorPage />;
  if (page === 'diff') return <DiffPage />;
  if (page === 'notifications') return <NotificationsPage />;
  if (page === 'harness') return <HarnessPage projectId={listedIn} />;
  if (page === 'devices') return <DevicesPage />;
  if (page === 'shortcuts') return <ShortcutSettings />;
  if (page === 'data') return <DataPage />;
  if (page === 'about') return <AboutPage />;
  return <AppearancePage />;
}
