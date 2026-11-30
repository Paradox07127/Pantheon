import { create } from 'zustand';
import { reducedMotion } from '../../lib/motion';
import { useShell } from '../../store';
import { searchSettings, type SettingHit } from './settings-search';
import { navPage, useSettingsView, type SettingsPage } from './view';

export const useSearchCursor = create<{ active: number; setActive: (active: number) => void }>(
  (set) => ({ active: 0, setActive: (active) => set({ active }) }),
);

export function hitGroups(query: string): { page: SettingsPage; hits: SettingHit[] }[] {
  const groups = new Map<SettingsPage, SettingHit[]>();
  for (const hit of searchSettings(query))
    groups.set(hit.page, [...(groups.get(hit.page) ?? []), hit]);
  return [...groups].map(([page, hits]) => ({ page, hits }));
}

export function revealSetting(id: string, block: 'center' | 'start'): HTMLElement | null {
  const anchor = document.querySelector<HTMLElement>(`[data-setting-id="${id}"]`);
  const target = block === 'start' ? (anchor?.closest<HTMLElement>('.ps-sec') ?? anchor) : anchor;
  target?.scrollIntoView({ block, behavior: reducedMotion() ? 'auto' : 'smooth' });
  return anchor;
}

export function openSettingsPage(projectId: string, page: SettingsPage) {
  const view = useSettingsView.getState();
  view.setPage(page);
  if (navPage(page) === 'projects') view.setDetail(projectId);
  useShell.getState().openSettings(projectId);
}

export function jumpTo(hit: SettingHit) {
  const view = useSettingsView.getState();
  view.setPage(hit.page);
  view.setQuery('');
  useSearchCursor.getState().setActive(0);
  if (hit.pageOnly) return;
  const until = Date.now() + 10_000;
  const reveal = () =>
    requestAnimationFrame(() => {
      const anchor = revealSetting(hit.id, 'center');
      if (!anchor) {
        if (Date.now() < until) reveal();
        return;
      }
      anchor.dataset.flash = 'on';
      setTimeout(() => {
        anchor.dataset.flash = 'off';
        anchor.addEventListener('transitionend', () => delete anchor.dataset.flash, { once: true });
      }, 1200);
    });
  reveal();
}
