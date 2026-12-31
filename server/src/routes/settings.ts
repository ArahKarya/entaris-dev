import { Router } from 'express';
import os from 'os';
import path from 'path';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { requirePerm, type AuthRequest } from '../middleware/auth';
import { humanOnlyWhen } from '../middleware/humanOnly';
import { validateBody } from '../utils/validate';
import { RUPIAH, UpdateCompanySettingsSchema } from '../utils/schemas';
import { logger } from '../lib/logger';
import { BusinessError, handleRouteError } from '../utils/errors';
import { FISCAL_YEAR_MISSING } from '../utils/periodGuard';
import { peekCutoverDate } from '../services/ledger/openingBalance';
import { isSuperAdminRole } from '../services/permissionService';
import { assertTaxStatusAnswered, companyTaxData } from '../services/vat/companyTaxSettings';
import dummyDataRouter from './settings/dummyData';
import demoDataRouter from './settings/demoData';
import fs from 'fs';

const router = Router();

// Destructive admin tooling lives in settings/dummyData.ts: reset-data, and delete-dummy for
// what the old dummy generator left behind (the generator itself was removed in E7-R13).
// Demo data (settings/demoData.ts) replaces it.
router.use(dummyDataRouter);
router.use(demoDataRouter);

// GET /api/settings/runtime — runtime info (platform, domain, versions).
// Requires settings view permission: nodeVersion, hostname and memory size
// are useful reconnaissance signals to anyone with read access to the system.
router.get('/runtime', requirePerm('settings'), async (req, res) => {
  try {
    const protocol = req.protocol;
    const host = req.get('host') || 'localhost';
    const origin = req.get('origin') || `${protocol}://${host}`;

    // Detect platform
    const arch = os.arch();
    const platform = os.platform();
    const cpuModel = os.cpus()[0]?.model || '';
    const totalMem = Math.round(os.totalmem() / (1024 * 1024 * 1024) * 10) / 10; // GB

    let platformLabel = `${platform} (${arch})`;
    if (cpuModel.toLowerCase().includes('raspberry') || cpuModel.toLowerCase().includes('bcm') || cpuModel.toLowerCase().includes('cortex')) {
      platformLabel = `Raspberry Pi (${arch})`;
    } else if (platform === 'linux' && arch === 'arm64') {
      platformLabel = `Linux ARM64`;
    } else if (platform === 'darwin') {
      platformLabel = `macOS (${arch})`;
    } else if (platform === 'win32') {
      platformLabel = `Windows (${arch})`;
    } else if (platform === 'linux') {
      platformLabel = `Linux (${arch})`;
    }

    // Detect if running in Docker
    const isDocker = await import('fs').then(fs =>
      fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')
    ).catch(() => false);
    if (isDocker) platformLabel += ' (Docker)';

    return res.json({
      platform: platformLabel,
      domain: origin,
      hostname: os.hostname(),
      nodeVersion: process.version,
      memory: `${totalMem} GB`,
      uptime: Math.round(process.uptime()),
      env: process.env.NODE_ENV || 'development',
    });
  } catch (error) {
    logger.error({ error }, 'GET /settings/runtime error');
    return res.status(500).json({ error: 'Gagal mengambil info runtime.' });
  }
});

// GET /api/settings/company
router.get('/company', async (req, res) => {
  try {
    const [settings, dummyParty, demoBatch, openingCutover] = await Promise.all([
      prisma.companySettings.findFirst({ where: { slug: 'default' } }),
      prisma.party.findFirst({ where: { isDummy: true }, select: { id: true } }),
      prisma.demoDataBatch.findFirst({ select: { id: true } }),
      // The opening balance cut-over date, peeked (never stored here); null without an open fiscal year.
      peekCutoverDate(prisma).catch((e: unknown) => {
        if (e instanceof BusinessError && e.code === FISCAL_YEAR_MISSING) return null;
        throw e;
      }),
    ]);
    // Bookkeeping is rupiah only: an old non-IDR code (until the next save or the e2 repair) is a
    // stale label, so it is never handed back for a client or AIRA to resend.
    return res.json(
      settings ? { ...settings, defaultCurrency: RUPIAH, hasDummyData: Boolean(dummyParty || demoBatch), openingCutover } : settings,
    );
  } catch (error) {
    logger.error({ error }, 'GET /settings/company error');
    return res.status(500).json({ error: 'Gagal mengambil pengaturan perusahaan.' });
  }
});

// PUT /api/settings/company (requires settings edit permission)
router.put('/company', humanOnlyWhen('kendali_oleh_orang'), requirePerm('settings'), async (req: AuthRequest, res) => {
  const rawBody = req.body;
  const mergedBody = {
    ...rawBody,
    companyName: rawBody.companyName || rawBody.name,
    currency: rawBody.defaultCurrency || rawBody.currency,
    fiscalYearStartMonth: rawBody.fiscalYearStartMonth,
  };

  const body = validateBody(UpdateCompanySettingsSchema, mergedBody, res);
  if (!body) return;

  if (body.logoUrl && typeof body.logoUrl === 'string' && body.logoUrl.length > 5 * 1024 * 1024) {
    return res.status(400).json({ error: 'Ukuran logo terlalu besar (maks. ~4MB setelah encoding).' });
  }
  if (body.logoUrlDark && typeof body.logoUrlDark === 'string' && body.logoUrlDark.length > 5 * 1024 * 1024) {
    return res.status(400).json({ error: 'Ukuran logo (dark mode) terlalu besar (maks. ~4MB setelah encoding).' });
  }

  try {
    const data = {
      companyName: body.companyName ?? rawBody.name ?? 'Perusahaan Anda',
      address: body.address || null,
      phone: body.phone || null,
      email: body.email || null,
      taxId: body.taxId || null,
      // Rupiah only: the validated currency may only be IDR, and an old non-IDR row is normalised
      // on the next save.
      defaultCurrency: RUPIAH,
      fiscalYearStartMonth: body.fiscalYearStartMonth ?? 1,
      ...(body.defaultLanguage !== undefined && { defaultLanguage: body.defaultLanguage }),
      ...(body.smallBalanceLimit !== undefined && { smallBalanceLimit: body.smallBalanceLimit }),
      ...(body.logoUrl !== undefined && { logoUrl: body.logoUrl || null }),
      ...(body.logoUrlDark !== undefined && { logoUrlDark: body.logoUrlDark || null }),
      ...(body.invoiceSettings !== undefined && {
        invoiceSettings: body.invoiceSettings === null
          ? Prisma.DbNull
          : (body.invoiceSettings as Prisma.InputJsonValue),
      }),
    };

    const isSuperAdmin = await isSuperAdminRole(req.user!.role);
    const result = await prisma.$transaction(async (tx) => {
      const saved = { ...data, ...(await companyTaxData(tx, body, isSuperAdmin)) };
      return tx.companySettings.upsert({ where: { slug: 'default' }, update: saved, create: { ...saved, slug: 'default' } });
    }, { timeout: 15000 }); // a change of the tax status waits for running postings

    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'PUT /settings/company', 'Gagal menyimpan pengaturan perusahaan.');
  }
});

// POST /api/settings/company/onboarding: mark initial setup done or skipped.
// Requires settings edit permission and an answered tax status (COMPANY_TAX_STATUS_REQUIRED).
// Idempotent: the first timestamp is kept.
// Minimal response so the audit log does not store the base64 logo.
router.post('/company/onboarding', requirePerm('settings'), async (_req, res) => {
  try {
    const existing = await prisma.companySettings.findFirst({
      where: { slug: 'default' },
      select: { id: true, onboardedAt: true, taxStatus: true },
    });
    if (existing?.onboardedAt) {
      return res.json({ id: existing.id, onboardedAt: existing.onboardedAt });
    }
    assertTaxStatusAnswered(existing);

    const result = await prisma.companySettings.update({
      where: { slug: 'default' },
      data: { onboardedAt: new Date() },
      select: { id: true, onboardedAt: true },
    });
    return res.json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /settings/company/onboarding', 'Gagal menyimpan status penyiapan awal.');
  }
});

router.get('/check-update', requirePerm('settings'), async (_req, res) => {
  try {
    const currentVersion = (() => {
      try {
        const versionFile = fs.readFileSync(
          path.resolve(__dirname, '../../../client/src/lib/version.ts'), 'utf-8'
        );
        const match = versionFile.match(/APP_VERSION\s*=\s*'([^']+)'/);
        return match?.[1] || 'unknown';
      } catch {
        return 'unknown';
      }
    })();

    // Fetch latest version from GitHub
    const response = await fetch(
      'https://raw.githubusercontent.com/ArahKarya/entaris/main/client/src/lib/version.ts',
      { signal: AbortSignal.timeout(10000) }
    );

    if (!response.ok) {
      return res.json({ currentVersion, remoteVersion: null, updateAvailable: false, error: 'Gagal memeriksa GitHub.' });
    }

    const content = await response.text();
    const remoteMatch = content.match(/APP_VERSION\s*=\s*'([^']+)'/);
    const remoteVersion = remoteMatch?.[1] || 'unknown';

    // Get current git info
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const execFileAsync = promisify(execFile);
    const gitOpts = { cwd: path.resolve(__dirname, '../../..'), timeout: 15000 };

    let localCommit = 'unknown';
    let remoteCommit = 'unknown';
    try {
      await execFileAsync('git', ['fetch', 'origin', 'main', '--quiet'], gitOpts);
      localCommit = (await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], gitOpts)).stdout.trim();
      remoteCommit = (await execFileAsync('git', ['rev-parse', '--short', 'origin/main'], gitOpts)).stdout.trim();
    } catch { /* git not available in container */ }

    const compareSemver = (a: string, b: string) => {
      const pa = a.split('.').map(Number);
      const pb = b.split('.').map(Number);
      for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) > (pb[i] || 0)) return 1;
        if ((pa[i] || 0) < (pb[i] || 0)) return -1;
      }
      return 0;
    };

    const updateAvailable = compareSemver(remoteVersion, currentVersion) > 0 || localCommit !== remoteCommit;

    return res.json({
      currentVersion,
      remoteVersion,
      localCommit,
      remoteCommit,
      updateAvailable,
    });
  } catch (error) {
    logger.error({ error }, 'GET /settings/check-update error');
    return res.status(500).json({ error: 'Gagal memeriksa versi baru.' });
  }
});

export default router;
