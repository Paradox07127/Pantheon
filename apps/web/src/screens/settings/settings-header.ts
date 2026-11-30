import type { ComponentType } from 'react';
import type { SettingsPage } from './view';

interface PageHeader {
  tools?: ComponentType;
}

const HEADERS = new Map<SettingsPage, PageHeader>();

export function registerPageHeader(page: SettingsPage, header: PageHeader) {
  HEADERS.set(page, header);
}

export const pageHeader = (page: SettingsPage): PageHeader => HEADERS.get(page) ?? {};
