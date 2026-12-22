import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireAnyPerm, requireCap } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import { CreatePartySchema, UpdatePartySchema } from '../utils/schemas';
import { clearable } from '../utils/clearable';
import { logger } from '../lib/logger';
import { handleRouteError } from '../utils/errors';
import { assertPartyTypeChangeAllowed } from '../services/ledger/partySides';
import { recalcPartyOutstanding } from '../utils/accountBalance';
import { parseListPaging } from '../utils/listQuery';
import { isOpenInvoiceSide, listOpenInvoices, type OpenInvoiceSide } from '../services/openInvoices';
import {
  buildPartyWhere,
  isPartyListQuery,
  partyOrderBy,
  parsePartySort,
  PARTY_SUMMARY_SELECT,
  summarizeParties,
  summarizePartyDashboard,
} from '../services/partyList';

const router = Router();

// Simple Levenshtein distance (edit distance) for fuzzy name matching
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const matrix: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) matrix[i][0] = i;
  for (let j = 0; j <= b.length; j++) matrix[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost,
      );
    }
  }
  return matrix[a.length][b.length];
}

// GET /api/parties
//
// Two modes, same { data, total, page, limit } envelope:
//  • List mode (any of search / sort / isActive / hasOutstanding present):
//    the "Pelanggan & Vendor" page and every party picker (client hook
//    usePartyPicker sends sort=name + search). Filters + whitelisted sort, see
//    services/partyList. Limit up to 500 (export pages through it).
//  • Legacy mode (?type=Customer&limit=…, capped at 200): older callers only.
router.get('/', async (req, res) => {
  if (isPartyListQuery(req.query as Record<string, unknown>)) {
    try {
      const query = req.query as Record<string, unknown>;
      const built = buildPartyWhere(query);
      if (!built.ok) return res.status(400).json({ error: built.error });
      const { page, limit, skip } = parseListPaging(query, { defaultLimit: 25, maxLimit: 500 });
      const orderBy = partyOrderBy(parsePartySort(query.sort), built.type);
      const [parties, total] = await Promise.all([
        prisma.party.findMany({ where: built.where, orderBy, skip, take: limit }),
        prisma.party.count({ where: built.where }),
      ]);
      return res.json({ data: parties, total, page, limit });
    } catch (error) {
      logger.error({ error }, 'GET /parties (list) error');
      return res.status(500).json({ error: 'Gagal mengambil data pihak.' });
    }
  }

  try {
    const type = typeof req.query.type === 'string' ? req.query.type : undefined;
    const { page = '1', limit = '100' } = req.query;
    const take = Math.min(Number(limit) || 100, 200);
    const skip = (Number(page) - 1) * take;

    // partyType 'Both' harus ikut muncul saat filter Customer/Supplier —
    // pihak "Pelanggan & Vendor" dipakai di dropdown kedua sisi (mis. konsumen
    // repros yang juga jadi "supplier" di STT titipan).
    const where = type && type !== 'Both'
      ? { OR: [{ partyType: type as any }, { partyType: 'Both' as any }] }
      : type
        ? { partyType: 'Both' as any }
        : {};

    const [parties, total] = await Promise.all([
      prisma.party.findMany({
        where,
        orderBy: { name: 'asc' },
        skip,
        take,
      }),
      prisma.party.count({ where }),
    ]);

    return res.json({ data: parties, total, page: Number(page), limit: take });
  } catch (error) {
    logger.error({ error }, 'GET /parties error');
    return res.status(500).json({ error: 'Gagal mengambil data pihak.' });
  }
});

// GET /api/parties/summary — KPIs for the list page, same filters as GET /
// (list mode). MUST be before /:id.
router.get('/summary', async (req, res) => {
  try {
    const built = buildPartyWhere(req.query as Record<string, unknown>);
    if (!built.ok) return res.status(400).json({ error: built.error });
    const rows = await prisma.party.findMany({ where: built.where, select: PARTY_SUMMARY_SELECT });
    return res.json(summarizeParties(rows));
  } catch (error) {
    logger.error({ error }, 'GET /parties/summary error');
    return res.status(500).json({ error: 'Gagal mengambil ringkasan mitra.' });
  }
});

// GET /api/parties/similar?name=X&type=Y — find similar parties for duplicate detection
// Returns up to 5 parties with a similarity score (0..1). Matches by substring + Levenshtein.
router.get('/similar', async (req, res) => {
  try {
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const type = typeof req.query.type === 'string' ? req.query.type : undefined;
    if (name.length < 2) return res.json({ data: [] });

    const lower = name.toLowerCase();
    const firstWord = lower.split(/\s+/)[0];

    const nameFilter = {
      OR: [
        { name: { contains: name, mode: 'insensitive' as const } },
        { name: { startsWith: firstWord, mode: 'insensitive' as const } },
      ],
    };

    const typeFilter = type && ['Customer', 'Supplier', 'Both'].includes(type)
      ? { OR: [{ partyType: type as 'Customer' | 'Supplier' | 'Both' }, { partyType: 'Both' as const }] }
      : null;

    const candidates = await prisma.party.findMany({
      where: typeFilter ? { AND: [nameFilter, typeFilter] } : nameFilter,
      select: {
        id: true, name: true, partyType: true, phone: true, isActive: true,
      },
      take: 50,
    });

    // Compute Levenshtein-based similarity score
    const scored = candidates.map((p) => {
      const pn = p.name.toLowerCase();
      const dist = levenshtein(lower, pn);
      const maxLen = Math.max(lower.length, pn.length);
      const similarity = maxLen === 0 ? 1 : 1 - dist / maxLen;
      return { ...p, similarity };
    });

    const results = scored
      .filter((p) => p.similarity >= 0.6)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 5);

    return res.json({ data: results });
  } catch (error) {
    logger.error({ error }, 'GET /parties/similar error');
    return res.status(500).json({ error: 'Gagal mencari mitra serupa.' });
  }
});

// GET /api/parties/dashboard — MUST be before /:id routes
router.get('/dashboard', async (_req, res) => {
  try {
    const now = new Date();

    // Totals and top lists per side (receivableOutstanding / payableOutstanding, E5-R3).
    const parties = await prisma.party.findMany({
      where: { isActive: true, isDummy: false },
      select: { id: true, name: true, ...PARTY_SUMMARY_SELECT },
    });
    const { summary, topCustomers, topVendors } = summarizePartyDashboard(parties);

    // Aging piutang
    const salesInvoices = await prisma.salesInvoice.findMany({
      where: { status: { in: ['Submitted', 'PartiallyPaid'] }, outstanding: { gt: 0 } },
      select: {
        id: true, invoiceNumber: true, date: true, dueDate: true,
        grandTotal: true, outstanding: true,
        customer: { select: { id: true, name: true } },
      },
    });

    const aging = { current: 0, d30: 0, d60: 0, d90: 0, over90: 0 };
    const agingInvoices: any[] = [];
    for (const inv of salesInvoices) {
      const refDate = inv.dueDate || inv.date;
      const days = Math.floor((now.getTime() - new Date(refDate).getTime()) / 86400000);
      const amt = Number(inv.outstanding);
      if (days <= 0) aging.current += amt;
      else if (days <= 30) aging.d30 += amt;
      else if (days <= 60) aging.d60 += amt;
      else if (days <= 90) aging.d90 += amt;
      else aging.over90 += amt;
      if (days > 0) {
        agingInvoices.push({
          id: inv.id, invoiceNumber: inv.invoiceNumber,
          customerName: inv.customer.name,
          outstanding: amt, daysOverdue: days,
          dueDate: inv.dueDate || inv.date,
        });
      }
    }
    agingInvoices.sort((a, b) => b.daysOverdue - a.daysOverdue);

    // Aging hutang
    const purchaseInvoices = await prisma.purchaseInvoice.findMany({
      where: { status: { in: ['Submitted', 'PartiallyPaid'] }, outstanding: { gt: 0 } },
      select: {
        id: true, invoiceNumber: true, date: true, dueDate: true,
        grandTotal: true, outstanding: true,
        supplier: { select: { id: true, name: true } },
      },
    });

    const agingHutang = { current: 0, d30: 0, d60: 0, d90: 0, over90: 0 };
    const agingHutangInvoices: any[] = [];
    for (const inv of purchaseInvoices) {
      const refDate = inv.dueDate || inv.date;
      const days = Math.floor((now.getTime() - new Date(refDate).getTime()) / 86400000);
      const amt = Number(inv.outstanding);
      if (days <= 0) agingHutang.current += amt;
      else if (days <= 30) agingHutang.d30 += amt;
      else if (days <= 60) agingHutang.d60 += amt;
      else if (days <= 90) agingHutang.d90 += amt;
      else agingHutang.over90 += amt;
      if (days > 0) {
        agingHutangInvoices.push({
          id: inv.id, invoiceNumber: inv.invoiceNumber,
          supplierName: inv.supplier.name,
          outstanding: amt, daysOverdue: days,
          dueDate: inv.dueDate || inv.date,
        });
      }
    }
    agingHutangInvoices.sort((a, b) => b.daysOverdue - a.daysOverdue);

    // Recent payments
    const recentPayments = await prisma.payment.findMany({
      where: { status: 'Submitted' },
      include: {
        party: { select: { name: true } },
        account: { select: { name: true, accountNumber: true } },
      },
      orderBy: { date: 'desc' },
      take: 10,
    });

    return res.json({
      summary,
      topCustomers,
      topVendors,
      agingPiutang: aging,
      agingPiutangInvoices: agingInvoices.slice(0, 10),
      agingHutang,
      agingHutangInvoices: agingHutangInvoices.slice(0, 10),
      recentPayments: recentPayments.map(p => ({
        id: p.id,
        paymentNumber: p.paymentNumber,
        date: p.date,
        paymentType: p.paymentType,
        amount: Number(p.amount),
        partyName: p.party.name,
        accountName: p.account.name,
      })),
    });
  } catch (error) {
    logger.error({ error }, 'GET /parties/dashboard error');
    return res.status(500).json({ error: 'Gagal mengambil data dashboard.' });
  }
});

// POST /api/parties
router.post('/', async (req, res) => {
  const body = validateBody(CreatePartySchema, req.body, res);
  if (!body) return;

  try {
    const party = await prisma.party.create({
      data: {
        name: body.name,
        partyType: body.partyType,
        phone: body.phone || null,
        email: body.email || null,
        address: body.address || null,
        taxId: body.taxId || null,
        isWapu: body.isWapu ?? false,
      },
    });
    return res.status(201).json(party);
  } catch (error) {
    logger.error({ error }, 'POST /parties error');
    return res.status(500).json({ error: 'Gagal membuat data pihak.' });
  }
});

// GET /api/parties/:id/open-invoices?side=sales|purchase (E4-R13) — every open invoice of the party on
// that side, oldest first, without a page limit (services/openInvoices.ts); the payment form reads it.
// The router's GET is open (reference data), so this route gates itself: view on the invoice module
// of the side, or on payments (whoever records a payment picks the invoices it settles).
const OPEN_INVOICE_MODULES: Readonly<Record<OpenInvoiceSide, string[]>> = {
  sales: ['sales_invoice', 'payment'],
  purchase: ['purchase_invoice', 'payment'],
};
router.get(
  '/:id/open-invoices',
  (req, res, next) => {
    const side = req.query.side;
    if (!isOpenInvoiceSide(side)) {
      return res.status(400).json({ error: 'Parameter side harus sales atau purchase.', code: 'OPEN_INVOICES_SIDE' });
    }
    return requireAnyPerm(OPEN_INVOICE_MODULES[side])(req, res, next);
  },
  async (req, res) => {
    try {
      const side = req.query.side as OpenInvoiceSide;
      const party = await prisma.party.findUnique({ where: { id: String(req.params.id) }, select: { id: true } });
      if (!party) return res.status(404).json({ error: 'Pihak tidak ditemukan.' });
      const data = await listOpenInvoices(prisma, party.id, side);
      return res.json({ data, total: data.length });
    } catch (error) {
      return handleRouteError(res, error, 'GET /parties/:id/open-invoices', 'Gagal mengambil daftar Invoice terbuka.');
    }
  },
);

// PUT /api/parties/:id
// GET /api/parties/:id — single party (incl. cached outstandingAmount), used by
// the deposit refund/offset modals. Same fields as each row of GET /parties.
router.get('/:id', async (req, res) => {
  try {
    const party = await prisma.party.findUnique({ where: { id: String(req.params.id) } });
    if (!party) return res.status(404).json({ error: 'Pihak tidak ditemukan.' });
    return res.json(party);
  } catch (error) {
    logger.error({ error }, 'GET /parties/:id error');
    return res.status(500).json({ error: 'Gagal mengambil data pihak.' });
  }
});

router.put('/:id', async (req, res) => {
  const id = req.params.id as string;
  const body = validateBody(UpdatePartySchema, req.body, res);
  if (!body) return;

  try {
    const party = await prisma.$transaction(async (tx) => {
      // A type change must not drop a side that still holds a balance (PARTY_TYPE_HAS_BALANCE).
      // Every writer posting to a party side re-reads the type under this row lock
      // (assertPartySideLocked, loadPartyTypes { lock }), so a posting either commits before the
      // check below sees it or sees the new type and is refused.
      let typeChanged = false;
      if (body.partyType) {
        const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM parties WHERE id = ${id} FOR UPDATE`;
        if (locked.length === 0) return null;
        await assertPartyTypeChangeAllowed(tx, id, body.partyType);
        const current = await tx.party.findUnique({ where: { id }, select: { partyType: true } });
        typeChanged = current?.partyType !== body.partyType;
      }
      const updated = await tx.party.update({
        where: { id },
        data: {
          name: body.name,
          partyType: body.partyType,
          phone: clearable(body.phone),
          email: clearable(body.email),
          address: clearable(body.address),
          taxId: clearable(body.taxId),
          isActive: body.isActive,
          isWapu: body.isWapu,
        },
      });
      // A gained side starts counting what the party already holds there; refresh the side columns.
      if (!typeChanged) return updated;
      await recalcPartyOutstanding(tx, id);
      return tx.party.findUniqueOrThrow({ where: { id } });
    });
    if (!party) return res.status(404).json({ error: 'Data pihak tidak ditemukan.' });
    return res.json(party);
  } catch (error: any) {
    if (error?.code === 'P2025') return res.status(404).json({ error: 'Data pihak tidak ditemukan.' });
    return handleRouteError(res, error, 'PUT /parties/:id error', 'Gagal mengupdate data pihak.');
  }
});

// DELETE /api/parties/:id
router.delete('/:id', requireCap('doc.cancel'), async (req, res) => {
  const id = req.params.id as string;

  try {
    const [salesCount, purchaseCount, paymentCount] = await Promise.all([
      prisma.salesInvoice.count({ where: { partyId: id } }),
      prisma.purchaseInvoice.count({ where: { partyId: id } }),
      prisma.payment.count({ where: { partyId: id } }),
    ]);

    const totalLinked = salesCount + purchaseCount + paymentCount;

    if (totalLinked > 0) {
      await prisma.party.update({
        where: { id },
        data: { isActive: false },
      });
      return res.json({
        message: `Mitra dinonaktifkan karena memiliki ${totalLinked} transaksi terkait.`,
        deactivated: true,
      });
    }

    await prisma.party.delete({ where: { id } });
    return res.json({ message: 'Mitra dihapus.', deleted: true });
  } catch (error: any) {
    logger.error({ error }, 'DELETE /parties/:id error');
    if (error.code === 'P2025') return res.status(404).json({ error: 'Data mitra tidak ditemukan.' });
    return res.status(500).json({ error: 'Gagal menghapus data mitra.' });
  }
});

export default router;
