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

/** The settings: this computer's pages, the pages every project follows, and the projects page; the same whichever project is current. */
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
          {/* Hidden, not unmounted, while searching, so unsaved drafts survive. */}
          <div className="ps-pane" hidden={query !== ''}>
            {group === 'app' ? <AppPage page={page} /> : <GlobalPage page={page} />}
            {/* The projects page stays mounted while hidden so a page switch keeps a project's unsaved drafts. */}
            <div hidden={page !== 'projects'}>
              <ProjectListPage />
            </div>
          </div>
        </div>
      </main>
    </>
  );
}

/** The pages of the settings every project follows unless it sets its own. */
function GlobalPage({ page }: { page: SettingsPage }) {
  if (page === 'defaults') return <SessionDefaults project={null} />;
  if (page === 'permissions') return <GlobalPermissions />;
  return null;
}

/** The pages of this computer; any other page shows the theme. */
function AppPage({ page }: { page: SettingsPage }) {
  // Runtime models are listed in a project's folder, and every project lists the same ones.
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
