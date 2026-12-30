/**
 * `/mcp` with the real /api chain behind it (auth, audit trail, Idempotency-Key, module gates, the
 * routes themselves) over HTTP on a local port, in the layer order of index.ts. The tool calls take
 * the real loopback of mcp/execute.callHandler, pointed here through PORT.
 *
 * The test file mocks lib/prisma with routeHarness.txOrRealPrisma; everything here follows it.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PrismaClient } from '@prisma/client';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type RequestHandler, type Response, type Router } from 'express';
import { authMiddleware, requirePerm, requireWrite, type AuthRequest } from '../../middleware/auth';
import { auditTrailMiddleware } from '../../middleware/auditTrail';
import { idempotencyMiddleware } from '../../middleware/idempotency';
import { oauthDiscovery, oauthEndpoints } from '../../mcp/oauth/routes';
import mcpRouter from '../../mcp/router';
import { createMcpToken } from '../../mcp/tokenService';
import { wellKnownNotFound } from '../../mcp/wellKnown';
import type { AiraTier } from '../../mcp/constants';
import { generateToken } from '../../utils/auth';
import { CAPABILITY_KEYS, MODULE_KEYS } from '../../constants/modules';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import approvalsRouter from '../../routes/approvals';
import attachmentLinksRouter from '../../routes/attachmentLinks';
import attachmentsRouter from '../../routes/attachments';
import cashBookDraftsRouter from '../../routes/cashBookDrafts';
import coaRouter from '../../routes/coa';
import customerDepositsRouter from '../../routes/customerDeposits';
import deliveryOrdersRouter from '../../routes/deliveryOrders';
import filesRouter from '../../routes/files';
import fiscalYearsRouter from '../../routes/fiscalYears';
import maintenanceRouter from '../../routes/ga/maintenance';
import fixedAssetsRouter from '../../routes/fixedAssets';
import materialRequestRouter from '../../routes/ga/materialRequest';
import vehicleRouter from '../../routes/ga/vehicle';
import goodsReceiptsRouter from '../../routes/goodsReceipts';
import inventoryRouter from '../../routes/inventory';
import journalsRouter from '../../routes/journals';
import aiChatRouter from '../../routes/ai/chat';
import aiConfigRouter from '../../routes/ai/config';
import mcpAdminRouter from '../../routes/ai/mcp';
import oauthConsentRouter from '../../routes/oauthConsent';
import inquiriesRouter from '../../routes/inquiries';
import partiesRouter from '../../routes/parties';
import notificationsRouter from '../../routes/notifications';
import paymentRequestsRouter from '../../routes/paymentRequests';
import paymentsRouter from '../../routes/payments';
import periodLockRouter from '../../routes/periodLock';
import proformaInvoicesRouter from '../../routes/proformaInvoices';
import projectGuaranteesRouter from '../../routes/projectGuarantees';
import purchaseRouter from '../../routes/purchase';
import quotationsRouter from '../../routes/quotations';
import reconciliationRouter from '../../routes/reconciliation';
import purchaseOrdersRouter from '../../routes/purchaseOrders';
import purchaseReturnsRouter from '../../routes/purchaseReturns';
import recurringRouter from '../../routes/recurring';
import salesRouter from '../../routes/sales';
import salesOrdersRouter from '../../routes/salesOrders';
import salesReturnsRouter from '../../routes/salesReturns';
import searchRouter from '../../routes/search';
import settingsRouter from '../../routes/settings';
import stockOpnameRouter from '../../routes/stockOpname';
import stockTransfersRouter from '../../routes/stockTransfers';
import systemAccountsRouter from '../../routes/systemAccounts';
import usersRouter from '../../routes/users';
import temporaryDeliveryNotesRouter from '../../routes/temporaryDeliveryNotes';
import vendorDepositsRouter from '../../routes/vendorDeposits';
import warehousesRouter from '../../routes/warehouses';
import { signActor, type ActorClaims } from './actorSigner';
import { ensureOpenYear } from './periodFixture';
import { createCapUser } from './rbacFixture';
import type { Tx } from './routeHarness';

export interface Person { userId: string; role: string }
export interface McpToken { token: string; signingSecret: string; id: string }
export interface McpAnswer { isError: boolean; body: any; text: string } // structuredContent of any tool

/**
 * What goes wrong with the next request whose path below /api starts with `path`:
 * lost = the route finishes (and settles its Idempotency-Key), its answer never arrives;
 * cut = the route has committed and still runs when the connection drops, until `release` is called;
 * error = the route answers 500 after its commit.
 */
export interface Fault { kind: 'lost' | 'cut' | 'error'; path: string; release?: () => void }

const open: RequestHandler = (_req, _res, next) => next();

export type ApiMount = readonly [path: string, gate: RequestHandler, router: Router];

const ROUTES: readonly ApiMount[] = [
  ['/coa', requireWrite('coa'), coaRouter],
  ['/parties', requireWrite('parties'), partiesRouter],
  ['/period-lock', requirePerm('journal'), periodLockRouter],
  ['/journals', requirePerm('journal'), journalsRouter],
  ['/cash-book-drafts', requirePerm('journal'), cashBookDraftsRouter],
  ['/inquiries', requirePerm('quotation'), inquiriesRouter],
  ['/sales/invoices', requirePerm('sales_invoice'), salesRouter],
  ['/purchase/invoices', requirePerm('purchase_invoice'), purchaseRouter],
  ['/purchase/returns', requirePerm('purchase_return'), purchaseReturnsRouter],
  ['/purchase-orders', requirePerm('purchase_order'), purchaseOrdersRouter],
  ['/payments', requirePerm('payment'), paymentsRouter],
  ['/payment-requests', open, paymentRequestsRouter],
  ['/reconciliation', requirePerm('reconciliation'), reconciliationRouter],
  ['/customer-deposits', requirePerm('customer_deposit'), customerDepositsRouter],
  ['/vendor-deposits', requirePerm('vendor_deposit'), vendorDepositsRouter],
  ['/project-guarantees', requirePerm('project_guarantee'), projectGuaranteesRouter],
  ['/fixed-assets', requirePerm('fixed_assets'), fixedAssetsRouter],
  ['/stock-opname', requirePerm('stock_opname'), stockOpnameRouter],
  ['/stock-transfers', requirePerm('stock_transfer'), stockTransfersRouter],
  ['/recurring', requirePerm('recurring'), recurringRouter],
  ['/sales-returns', requirePerm('sales_return'), salesReturnsRouter],
  ['/goods-receipts', requirePerm('goods_receipt'), goodsReceiptsRouter],
  ['/delivery-orders', requirePerm('delivery_order'), deliveryOrdersRouter],
  ['/temporary-delivery-notes', requirePerm('delivery_order'), temporaryDeliveryNotesRouter],
  ['/inventory', open, inventoryRouter],
  ['/warehouses', requireWrite('warehouse'), warehousesRouter],
  ['/approvals', requirePerm('approvals'), approvalsRouter],
  ['/notifications', open, notificationsRouter],
  ['/fiscal-years', requireWrite('settings'), fiscalYearsRouter],
  ['/system-accounts', requireWrite('settings'), systemAccountsRouter],
  ['/settings', open, settingsRouter],
  ['/search', open, searchRouter],
  ['/sales-orders', requirePerm('sales_order'), salesOrdersRouter],
  ['/proforma-invoices', requirePerm('proforma_invoice'), proformaInvoicesRouter],
  ['/ga/maintenance', requirePerm('ga_maintenance'), maintenanceRouter],
  ['/attachments', open, attachmentLinksRouter],
  ['/attachments', open, attachmentsRouter],
  ['/ga/material-requests', requirePerm('ga_material_request'), materialRequestRouter],
  ['/ga/vehicle', requirePerm('ga_vehicle'), vehicleRouter],
  ['/ai/config', requirePerm('settings'), aiConfigRouter],
  ['/ai/mcp', requirePerm('settings'), mcpAdminRouter],
  ['/quotations', requirePerm('quotation'), quotationsRouter],
  ['/oauth', open, oauthConsentRouter],
  ['/users', open, usersRouter],
  ['/ai/chat', open, aiChatRouter],
];

export class McpHarness {
  base = '';
  /** Every non-GET request that reached /api: `body` is what the route got. */
  readonly seen: { path: string; body: Record<string, unknown>; key?: string }[] = [];
  fault: Fault | null = null;
  private server?: http.Server;
  private savedPort?: string;

  /** `routes`: what is mounted under /api; helpers/apiMounts.ts gives every mount of index.ts. */
  constructor(private readonly routes: readonly ApiMount[] = ROUTES) {}

  async start(): Promise<this> {
    this.server = http.createServer(this.app());
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    const { port } = this.server.address() as AddressInfo;
    this.base = `http://127.0.0.1:${port}`;
    this.savedPort = process.env.PORT;
    process.env.PORT = String(port);
    return this;
  }

  async stop(): Promise<void> {
    if (this.savedPort === undefined) delete process.env.PORT;
    else process.env.PORT = this.savedPort;
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  private app() {
    const app = express();
    app.use(cookieParser());
    app.use('/mcp', mcpRouter);
    app.use('/.well-known', oauthDiscovery);
    app.use('/oauth', oauthEndpoints);
    app.use('/.well-known', wellKnownNotFound);
    app.use(express.json({ limit: '5mb' }));
    app.use('/api/files', filesRouter);
    app.use('/api', authMiddleware);
    app.use('/api', (req, res, next) => this.breakAnswer(req, res, next));
    app.use('/api', auditTrailMiddleware, idempotencyMiddleware);
    app.use('/api', (req, res, next) => this.breakRoute(req, res, next));
    for (const [path, gate, router] of this.routes) app.use(`/api${path}`, gate, router);
    return app;
  }

  /** Outside the idempotency layer: what happens to an answer it has settled. */
  private breakAnswer(req: AuthRequest, res: Response, next: NextFunction): void {
    if (req.method !== 'GET') this.seen.push({ path: req.path, body: req.body as Record<string, unknown>, key: req.get('idempotency-key') });
    if (this.fault?.kind === 'lost' && req.path.startsWith(this.fault.path)) {
      this.fault = null;
      res.json = () => { req.socket.destroy(); return res; };
    }
    next();
  }

  /** Inside the idempotency layer: what the route itself does after its commit. */
  private breakRoute(req: AuthRequest, res: Response, next: NextFunction): void {
    const { fault } = this;
    if (!fault || fault.kind === 'lost' || !req.path.startsWith(fault.path)) return next();
    this.fault = null;
    const send = res.json.bind(res);
    res.json = ((body: unknown) => {
      if (fault.kind === 'error') {
        res.statusCode = 500;
        return send({ error: 'Galat uji sesudah commit.' });
      }
      fault.release = () => { send(body); };
      req.socket.destroy();
      return res;
    }) as Response['json'];
    next();
  }

  async rpc(token: McpToken, body: unknown, as?: ActorClaims): Promise<{ status: number; body: any }> {
    const res = await fetch(`${this.base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(as ? signActor(token.signingSecret, as) : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  async call(token: McpToken, name: string, args: Record<string, unknown> = {}, as?: ActorClaims): Promise<McpAnswer> {
    const { status, body } = await this.rpc(token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, as);
    if (!body.result) throw new Error(`/mcp HTTP ${status}: ${JSON.stringify(body)}`);
    return answerOf(body.result);
  }

  /** A person's own request to /api (a session without `via`), with `key` as its Idempotency-Key. */
  async api(person: Person, method: string, path: string, body?: unknown, { key, ...extra }: { via?: 'mcp'; key?: string } = {}): Promise<{ status: number; body: any }> {
    const res = await fetch(`${this.base}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${generateToken({ ...person, ...extra })}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: /json/.test(res.headers.get('content-type') ?? '') ? JSON.parse(text) : text };
  }

  /** The same from a browser: session cookie and CSRF token instead of an Authorization header. */
  async browser(person: Person, method: string, path: string, body?: unknown, { via, csrf = true, headers = {} }: BrowserOptions = {}): Promise<{ status: number; body: any }> {
    const res = await fetch(`${this.base}/api${path}`, {
      method,
      headers: {
        cookie: `token=${generateToken({ ...person, ...(via && { via }) })}; csrf-token=uji-csrf`, ...(csrf && { 'x-csrf-token': 'uji-csrf' }), 'content-type': 'application/json', ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  /** An address outside /api, without a session. */
  async open(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any; headers: Headers }> {
    const res = await fetch(`${this.base}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  }

  /** A form, as clients send to the token and revoke addresses. */
  async form(path: string, params: Record<string, string> | [string, string][]): Promise<{ status: number; body: any; headers: Headers }> {
    const res = await fetch(`${this.base}${path}`, { method: 'POST', body: new URLSearchParams(params) });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  }
}

/** What a browser sends: the session cookie, and the CSRF token unless a test leaves it out. */
export interface BrowserOptions { via?: 'mcp'; csrf?: boolean; headers?: Record<string, string> }

export const answerOf = (result: any): McpAnswer => ({ isError: !!result.isError, body: result.structuredContent, text: result.content[0].text });

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** AIRA switched on, no guard options, tool settings or approval rules, whatever the database holds. */
export async function resetAira(tx: Tx): Promise<void> {
  await tx.aiToolConfig.deleteMany();
  await tx.airaSwitch.deleteMany();
  await tx.approvalRule.updateMany({ where: { isActive: true }, data: { isActive: false } });
  const { count } = await tx.aiSetting.updateMany({ data: { agenticEnabled: true } });
  if (count === 0) await tx.aiSetting.create({ data: { agenticEnabled: true } });
}

/**
 * Books a delivery note can be posted in, for a test without a sales or payment world: COGS on a detail
 * account, `year` and the year after it open.
 */
export async function openBooks(tx: Tx, year: number): Promise<{ fyId: string; nextFyId: string; cogsId: string }> {
  const cogs = await tx.account.create({ data: { name: 'IT-MCP COGS', accountNumber: `IT-MCP-COGS-${tag()}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
  await tx.systemAccountMapping.deleteMany({ where: { role: 'COGS' } });
  await tx.systemAccountMapping.create({ data: { role: 'COGS', accountId: cogs.id } });
  systemAccounts.invalidateCache();
  return { fyId: (await ensureOpenYear(tx, year)).id, nextFyId: (await ensureOpenYear(tx, year + 1)).id, cogsId: cogs.id };
}

/** A super-admin with AIRA access at `level`. */
export async function airaAdmin(tx: Tx, level: AiraTier): Promise<Person> {
  const key = `it-aira-${tag()}`;
  await tx.role.create({ data: { key, name: `Uji ${key}`, isSuperAdmin: true } });
  const user = await tx.user.create({
    data: { username: key, fullName: `Uji ${key}`, email: `${key}@test.invalid`, passwordHash: '-', role: key, airaEnabled: true, airaTier: level },
  });
  invalidatePermissionCache();
  return { userId: user.id, role: key };
}

/** Every module right and capability except approval.bypass: the documents it makes wait for approval. */
export async function airaAccountant(tx: Tx, level: AiraTier): Promise<Person> {
  const person = await createCapUser(tx, CAPABILITY_KEYS.filter((c) => c !== 'approval.bypass'), {
    perms: Object.fromEntries(MODULE_KEYS.map((m) => [m, 'edit' as const])),
  });
  await tx.user.update({ where: { id: person.userId }, data: { airaEnabled: true, airaTier: level } });
  return person;
}

/** A token whose default actor is `person`: calls need no signature. */
export async function mcpToken(person: Person): Promise<McpToken> {
  const { record, token, signingSecret } = await createMcpToken({ name: `it-${tag()}`, defaultActorUserId: person.userId, createdById: person.userId, rateLimitPerMin: 6000 });
  return { id: record.id, token, signingSecret };
}

class RollbackSentinel extends Error {}

/** Runs `fn` with lib/prisma on one transaction that is always rolled back, `timeout` ms at most. */
export async function inRollback(state: { tx: Tx | null; real: PrismaClient | null; block?: string | null }, fn: (tx: Tx) => Promise<void>, timeout = 170_000): Promise<void> {
  const forget = () => { invalidatePermissionCache(); systemAccounts.invalidateCache(); };
  try {
    await state.real!.$transaction(async (tx) => {
      state.tx = tx;
      forget();
      try {
        await resetAira(tx);
        await fn(tx);
      } finally {
        state.tx = null;
        state.block = null;
        forget();
      }
      throw new RollbackSentinel();
    }, { timeout, maxWait: 20_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}
