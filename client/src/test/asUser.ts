import { vi } from 'vitest';
import type { StoredUser } from '@/lib/permissions';

/**
 * Signs a user in for the real lib/permissions: module rights by name, or a super-admin. Stubs localStorage with a
 * clean in-memory one, because Node 22 ships a global that shadows jsdom's; undo with vi.unstubAllGlobals().
 */
export function signInAs(user: { superAdmin?: boolean; edit?: string[]; view?: string[]; caps?: string[] }) {
  const permissions: StoredUser['permissions'] = {
    ...Object.fromEntries((user.view ?? []).map((m) => [m, { view: true, edit: false }])),
    ...Object.fromEntries((user.edit ?? []).map((m) => [m, { view: true, edit: true }])),
  };
  const store = new Map([['user', JSON.stringify({
    id: 'u-1', username: 'uji', fullName: 'Uji', role: 'uji', isSuperAdmin: !!user.superAdmin, permissions, caps: user.caps ?? [],
  })]]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => store.clear(),
  });
}
