import {
  Building2, Calendar, Receipt, Shield, KeyRound, Send, HardDrive, Palette, Info, HandCoins, ListChecks,
} from 'lucide-react';
import type { ComponentType } from 'react';
import { AiraIcon } from '@/components/shell/AiraIcon';
import i18n from '@/i18n';
import { LOCALE } from '@/lib/format';

export type SettingsTabId =
  | 'company' | 'fiscal' | 'tax' | 'accounts' | 'payment-request-types' | 'roles'
  | 'notifications' | 'crm' | 'backup' | 'agentic' | 'appearance' | 'about';

export type SettingsNavKey =
  | 'company' | 'fiscal' | 'tax' | 'accounts' | 'paymentRequestTypes' | 'roles'
  | 'notifications' | 'crm' | 'backup' | 'agentic' | 'appearance' | 'about';

export type SettingsNavGroupId = 'company' | 'access' | 'system';

/** Labels are not stored here; translate `settings:nav.items.<key>.label|description` at render time. */
export interface SettingsNavItem {
  id: SettingsTabId;
  key: SettingsNavKey;
  icon: ComponentType<{ className?: string; 'aria-hidden'?: boolean }>;
  /** Extra words for the quick search, in both languages (the label and description are searched too). */
  keywords: string[];
  /** Only shown to users with the rbac.manage capability. */
  rbacOnly?: boolean;
}

export interface SettingsNavGroup {
  id: SettingsNavGroupId;
  items: SettingsNavItem[];
}

export const SETTINGS_NAV: SettingsNavGroup[] = [
  {
    id: 'company',
    items: [
      { id: 'company', key: 'company', icon: Building2, keywords: ['logo', 'alamat', 'address', 'npwp', 'invoice', 'format'] },
      { id: 'fiscal', key: 'fiscal', icon: Calendar, keywords: ['tutup buku', 'kunci periode', 'period lock', 'closing', 'fiscal year'] },
      { id: 'tax', key: 'tax', icon: Receipt, keywords: ['ppn', 'pph', 'vat', 'tarif'] },
      { id: 'accounts', key: 'accounts', icon: Shield, keywords: ['mapping', 'pemetaan', 'coa', 'default account'] },
      { id: 'payment-request-types', key: 'paymentRequestTypes', icon: HandCoins, keywords: ['reimbursement', 'uang muka', 'kasbon'] },
    ],
  },
  {
    id: 'access',
    items: [
      { id: 'roles', key: 'roles', icon: KeyRound, keywords: ['role', 'peran', 'permission', 'izin', 'akses'], rbacOnly: true },
    ],
  },
  {
    id: 'system',
    items: [
      { id: 'notifications', key: 'notifications', icon: Send, keywords: ['telegram', 'bot', 'notifikasi'] },
      { id: 'crm', key: 'crm', icon: ListChecks, keywords: ['pengingat', 'follow-up', 'reminder'] },
      { id: 'backup', key: 'backup', icon: HardDrive, keywords: ['backup', 'cadangan', 'restore', 'pulihkan', 'reset data', 'data uji coba', 'demo data'] },
      { id: 'agentic', key: 'agentic', icon: AiraIcon, keywords: ['aira', 'mcp', 'token', 'agen', 'pengaman', 'guard'], rbacOnly: true },
      { id: 'appearance', key: 'appearance', icon: Palette, keywords: ['tema', 'theme', 'dark mode', 'animasi', 'bahasa', 'language'] },
      { id: 'about', key: 'about', icon: Info, keywords: ['versi', 'version', 'update', 'pembaruan', 'changelog'] },
    ],
  },
];

export const SETTINGS_PATH = '/settings';
export const DEFAULT_SETTINGS_TAB: SettingsTabId = 'company';

/** Nav filtered by what the user may see; empty groups are dropped. */
export function visibleSettingsNav(canManageRbac: boolean): SettingsNavGroup[] {
  return SETTINGS_NAV
    .map((g) => ({ ...g, items: g.items.filter((i) => !i.rbacOnly || canManageRbac) }))
    .filter((g) => g.items.length > 0);
}

/** Resolves ?tab= to a visible section, falling back to the default. */
export function resolveSettingsTab(raw: string | null, nav: SettingsNavGroup[]): SettingsNavItem {
  const items = nav.flatMap((g) => g.items);
  return items.find((i) => i.id === raw) ?? items.find((i) => i.id === DEFAULT_SETTINGS_TAB) ?? items[0];
}

const fold = (s: string) => s.toLocaleLowerCase(LOCALE).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const SEARCH_LIMIT = 4;

/** Settings sections for the quick search, best match first: label, then keywords, then description. */
export function searchSettings(query: string, canManageRbac: boolean): SettingsNavItem[] {
  const q = fold(query.trim());
  if (q.length < 2) return [];
  const score = ({ key, keywords }: SettingsNavItem) => {
    const labels = ['id', 'en'].map((lng) => fold(i18n.t(`nav.items.${key}.label`, { ns: 'settings', lng })));
    if (labels.some((l) => l.split(/\s+/).some((word) => word.startsWith(q)) || l.startsWith(q))) return 3;
    if (keywords.some((k) => fold(k).startsWith(q))) return 2;
    return fold(i18n.t(`nav.items.${key}.description`, { ns: 'settings' })).includes(q) ? 1 : 0;
  };
  return visibleSettingsNav(canManageRbac)
    .flatMap((g) => g.items)
    .map((item) => ({ item, score: score(item) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, SEARCH_LIMIT)
    .map((x) => x.item);
}
