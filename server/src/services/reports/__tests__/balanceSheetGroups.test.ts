import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { assembleGroups, assembleSection, type BsAccount, type BsGroup, type BsNode } from '../balanceSheet';
import type { ReportGroup } from '../../coa/reportAttributes';

const D = (n: number) => new Prisma.Decimal(n);

const acc = (id: string, accountNumber: string, rootType: BsAccount['rootType'], parentId: string | null = null, isGroup = false): BsAccount => ({
  id, name: `Akun ${accountNumber}`, accountNumber, isGroup, parentId, rootType,
});

// Seed-like chart: 1 Aset (no group of its own) over 1.1 cash, 1.2 receivables with 1.2.3 owner
// receivable (non-current), 1.6 fixed assets with its accumulated depreciation (contra, negative);
// 2 Liabilitas over 2.1 trade payables and 2.3 long-term loans.
const accounts: BsAccount[] = [
  acc('g1', '1', 'ASSET', null, true),
  acc('g11', '1.1', 'ASSET', 'g1', true),
  acc('a111', '1.1.1', 'ASSET', 'g11'),
  acc('g12', '1.2', 'ASSET', 'g1', true),
  acc('a121', '1.2.1', 'ASSET', 'g12'),
  acc('a123', '1.2.3', 'ASSET', 'g12'),
  acc('g16', '1.6', 'ASSET', 'g1', true),
  acc('a162', '1.6.2', 'ASSET', 'g16'),
  acc('a172', '1.7.2', 'ASSET', 'g16'),
  acc('g2', '2', 'LIABILITY', null, true),
  acc('g21', '2.1', 'LIABILITY', 'g2', true),
  acc('l211', '2.1.1', 'LIABILITY', 'g21'),
  acc('l23', '2.3', 'LIABILITY', 'g2'),
];

const groupsOf: Record<string, ReportGroup | null> = {
  g1: null, g11: 'CURRENT_ASSET', a111: 'CURRENT_ASSET', g12: 'CURRENT_ASSET', a121: 'CURRENT_ASSET', a123: 'NON_CURRENT_ASSET',
  g16: 'NON_CURRENT_ASSET', a162: 'NON_CURRENT_ASSET', a172: 'NON_CURRENT_ASSET',
  g2: null, g21: 'CURRENT_LIABILITY', l211: 'CURRENT_LIABILITY', l23: 'NON_CURRENT_LIABILITY',
};
const reportGroups = (over: Record<string, ReportGroup | null> = {}) => new Map(Object.entries({ ...groupsOf, ...over }));

const own = new Map([
  ['a111', D(100)], ['a121', D(40)], ['a123', D(25)], ['a162', D(500)], ['a172', D(-120)],
  ['l211', D(70)], ['l23', D(300)],
]);

const ids = (nodes: BsNode[]): string[] => nodes.flatMap((n) => [n.id, ...ids(n.children)]);
const byKey = (groups: BsGroup[], key: string) => groups.find((g) => g.key === key);
const total = (nodes: BsNode[]) => nodes.reduce((s, n) => s + n.balance, 0);

describe('assembleGroups', () => {
  it('splits assets and liabilities into current and non-current; each side adds up to its legacy total', () => {
    const { groups, unclassified } = assembleGroups(accounts, own, reportGroups());
    expect(groups.map((g) => [g.section, g.key, g.label, g.total])).toEqual([
      ['ASSET', 'CURRENT_ASSET', 'Aset Lancar', 140],
      ['ASSET', 'NON_CURRENT_ASSET', 'Aset Tidak Lancar', 405],
      ['LIABILITY', 'CURRENT_LIABILITY', 'Liabilitas Jangka Pendek', 70],
      ['LIABILITY', 'NON_CURRENT_LIABILITY', 'Liabilitas Jangka Panjang', 300],
    ]);
    expect(unclassified).toEqual([]);
    for (const section of ['ASSET', 'LIABILITY'] as const) {
      const legacy = total(assembleSection(accounts, own, section));
      expect(groups.filter((g) => g.section === section).reduce((s, g) => s + g.total, 0)).toBe(legacy);
    }
  });

  it('keeps the nesting inside a group and starts a tree where the parent sits in another group', () => {
    const { groups } = assembleGroups(accounts, own, reportGroups());
    const current = byKey(groups, 'CURRENT_ASSET')!;
    expect(current.accounts.map((n) => n.id)).toEqual(['g11', 'g12']);
    expect(ids(current.accounts)).toEqual(['g11', 'a111', 'g12', 'a121']);
    expect(current.accounts[1].balance).toBe(40);
    const nonCurrent = byKey(groups, 'NON_CURRENT_ASSET')!;
    expect(nonCurrent.accounts.map((n) => n.id)).toEqual(['a123', 'g16']);
    expect(nonCurrent.accounts[1]).toMatchObject({ balance: 380, isGroup: true });
    expect(ids(nonCurrent.accounts)).not.toContain('g1');
  });

  it('a group posting stays a groupDirect row under its group', () => {
    const { groups } = assembleGroups(accounts, new Map([...own, ['g16', D(10)]]), reportGroups());
    const fixed = byKey(groups, 'NON_CURRENT_ASSET')!.accounts.find((n) => n.id === 'g16')!;
    expect(fixed.balance).toBe(390);
    expect(fixed.children.map((n) => [n.id, n.kind, n.detail, n.accountId])).toContainEqual(['g16:direct', 'detail', 'groupDirect', 'g16']);
  });

  it('an account without a fitting group goes to its side\'s unclassified group and meta list; an empty one is left out', () => {
    const extra = [...accounts, acc('a19', '1.9', 'ASSET', 'g1'), acc('l29', '2.9', 'LIABILITY', 'g12')];
    const balances = new Map([...own, ['a19', D(7)], ['l29', D(3)], ['g1', D(2)]]);
    const { groups, unclassified } = assembleGroups(extra, balances, reportGroups({ a19: null, l29: null }));
    const other = byKey(groups, 'UNCLASSIFIED_ASSET')!;
    expect(other).toMatchObject({ section: 'ASSET', label: 'Aset Belum Diklasifikasi', total: 12 });
    // 1 Aset holds its own direct posting and 1.9; the mismatched liability under 1.2 is its own root.
    expect(other.accounts.map((n) => n.id)).toEqual(['g1', 'l29']);
    expect(ids(other.accounts[0].children)).toEqual(['a19', 'g1:direct']);
    expect(other.accounts[1]).toMatchObject({ rootTypeMismatch: true, balance: 3 });
    expect(unclassified.map((u) => [u.accountNumber, u.rootType, u.balance, u.reason])).toEqual([
      ['1', 'ASSET', 2, 'noGroup'], ['1.9', 'ASSET', 7, 'noGroup'], ['2.9', 'LIABILITY', 3, 'rootTypeMismatch'],
    ]);
    expect(byKey(groups, 'UNCLASSIFIED_LIABILITY')).toBeUndefined();
    expect(groups.filter((g) => g.section === 'ASSET').reduce((s, g) => s + g.total, 0)).toBe(total(assembleSection(extra, balances, 'ASSET')));
  });

  it('a liability with its own liability group under an asset parent is unclassified for its placement, not a missing group', () => {
    const extra = [...accounts, acc('l29', '2.9', 'LIABILITY', 'g12')];
    const { groups, unclassified } = assembleGroups(extra, new Map([...own, ['l29', D(3)]]), reportGroups({ l29: 'CURRENT_LIABILITY' }));
    expect(byKey(groups, 'UNCLASSIFIED_ASSET')!.accounts.map((n) => [n.id, n.rootTypeMismatch])).toEqual([['l29', true]]);
    expect(unclassified).toEqual([{ id: 'l29', accountNumber: '2.9', name: 'Akun 2.9', rootType: 'LIABILITY', balance: 3, reason: 'rootTypeMismatch' }]);
  });

  it('a group of the other side does not count: an asset carrying a liability group is unclassified', () => {
    const { groups } = assembleGroups(accounts, own, reportGroups({ a121: 'CURRENT_LIABILITY' }));
    expect(byKey(groups, 'UNCLASSIFIED_ASSET')!.accounts.map((n) => [n.id, n.balance])).toEqual([['a121', 40]]);
    expect(byKey(groups, 'CURRENT_ASSET')!.total).toBe(100);
  });

  it('drops zero rows and empty containers, keeps both classified groups when empty', () => {
    const { groups } = assembleGroups(accounts, new Map(), reportGroups());
    expect(groups.map((g) => [g.key, g.accounts.length, g.total])).toEqual([
      ['CURRENT_ASSET', 0, 0], ['NON_CURRENT_ASSET', 0, 0], ['CURRENT_LIABILITY', 0, 0], ['NON_CURRENT_LIABILITY', 0, 0],
    ]);
  });
});
