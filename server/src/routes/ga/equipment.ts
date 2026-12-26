// GA equipment (scales): equipment data (1-1 per asset) and calibration log, mounted with requirePerm('ga_equipment') in index.ts.
// The calibration status follows the newest calibration by date (services/gaCalibration.ts).

import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { AuthRequest } from '../../middleware/auth';
import { validateGaBody } from './inputMessages';
import { handleRouteError } from '../../utils/errors';
import { isCalendarDate } from '../../utils/calendarDay';
import { businessToday } from '../../utils/businessDate';
import { calibrationAfterDelete, calibrationDates, currentCalibration, newestCalibration } from '../../services/gaCalibration';

const router = Router();

// Zod schemas
const WEIGHING_UNITS = ['KG', 'GRAM', 'TON', 'LBS'] as const;
const CALIB_RESULTS = ['PASS', 'FAIL', 'CONDITIONAL'] as const;
const CALIB_MODES = ['ON_SITE', 'SHIPPED'] as const;

const calendarDate = (message: string) => z.string({ message }).refine(isCalendarDate, message);
/** A calibration that was done: one dated after today would hide every real one until that day. */
const pastDate = (message: string, afterToday: string) =>
  calendarDate(message).refine((day) => day.slice(0, 10) <= businessToday(), afterToday);

const EquipmentDataSchema = z.object({
  maxCapacity: z.number().nonnegative().optional().nullable(),
  unit: z.enum(WEIGHING_UNITS).optional().nullable(),
  accuracy: z.number().nonnegative().optional().nullable(),
  classLabel: z.string().max(50).optional().nullable(),
  defaultCalibrator: z.string().max(200).optional().nullable(),
  intervalMonths: z.number().int().positive().default(12),
  lastCalibratedAt: z.preprocess((v) => (v === '' ? null : v), pastDate(
    'Tanggal terakhir dikalibrasi tidak valid (YYYY-MM-DD).', 'Tanggal terakhir dikalibrasi tidak boleh setelah hari ini.',
  ).nullish()).optional(),
  notes: z.string().optional().nullable(),
});

const CalibrationLogSchema = z.object({
  tanggal: pastDate('Tanggal kalibrasi tidak valid (YYYY-MM-DD).', 'Tanggal kalibrasi tidak boleh setelah hari ini.'),
  lembaga: z.string().min(1).max(200),
  noSertifikat: z.string().min(1).max(100),
  mode: z.enum(CALIB_MODES).default('ON_SITE'),
  biaya: z.number().nonnegative().optional().nullable(),
  hasil: z.enum(CALIB_RESULTS),
  deviasi: z.string().max(500).optional().nullable(),
  rangeTested: z.string().max(100).optional().nullable(),
  validUntil: calendarDate('Masa berlaku sertifikat tidak valid (YYYY-MM-DD).'),
  documentId: z.string().optional().nullable(),
  workOrderId: z.string().optional().nullable(),
});

/** A correction sends only what changes; partial() alone would keep the mode default. */
const CalibrationLogUpdateSchema = CalibrationLogSchema.partial().extend({ mode: z.enum(CALIB_MODES).optional() });

// Equipment data (1-1 with Asset, category ALAT_TIMBANG)

/** Equipment with calibrations but no data row: logs entered before a log made the row. */
const NO_EQUIPMENT_DATA = {
  maxCapacity: null, unit: null, accuracy: null, classLabel: null, defaultCalibrator: null, intervalMonths: 12, notes: null,
};

router.get('/assets/:id', async (req, res) => {
  try {
    const assetId = String(req.params.id);
    const data = await prisma.gaEquipmentData.findUnique({ where: { assetId } });
    const newest = await newestCalibration(prisma, assetId);
    if (!data && !newest) return res.json(null);
    const { result, ...dates } = currentCalibration(data, newest);
    return res.json({ ...(data ?? { ...NO_EQUIPMENT_DATA, assetId }), ...dates, lastCalibrationResult: result });
  } catch (error) {
    return handleRouteError(res, error, 'GET /ga/equipment/assets/:id', 'Gagal mengambil data alat timbang.');
  }
});

router.put('/assets/:id', async (req, res) => {
  const input = validateGaBody(EquipmentDataSchema, req.body, res);
  if (!input) return;

  const assetId = String(req.params.id);
  try {
    const lastCalibratedAt = input.lastCalibratedAt ? new Date(input.lastCalibratedAt) : null;
    let nextCalibrationDue: Date | null = null;
    if (lastCalibratedAt && input.intervalMonths) {
      nextCalibrationDue = new Date(lastCalibratedAt);
      nextCalibrationDue.setMonth(nextCalibrationDue.getMonth() + input.intervalMonths);
    }

    // The date typed here counts only when it is later than the newest calibration log.
    const { result: lastCalibrationResult, ...calibration } = currentCalibration(
      { lastCalibratedAt, nextCalibrationDue },
      await newestCalibration(prisma, assetId),
    );

    const baseData = {
      maxCapacity: input.maxCapacity != null ? new Prisma.Decimal(input.maxCapacity) : null,
      unit: input.unit ?? null,
      accuracy: input.accuracy != null ? new Prisma.Decimal(input.accuracy) : null,
      classLabel: input.classLabel ?? null,
      defaultCalibrator: input.defaultCalibrator ?? null,
      intervalMonths: input.intervalMonths,
      ...calibration,
      notes: input.notes ?? null,
    };

    const result = await prisma.gaEquipmentData.upsert({
      where: { assetId },
      create: { assetId, ...baseData },
      update: baseData,
    });
    return res.json({ ...result, lastCalibrationResult });
  } catch (error) {
    return handleRouteError(res, error, 'PUT /ga/equipment/assets/:id', 'Gagal simpan data alat timbang.');
  }
});

// Calibration log (1-many)

router.get('/assets/:id/calibration-logs', async (req, res) => {
  try {
    const items = await prisma.gaCalibrationLog.findMany({
      where: { assetId: String(req.params.id) },
      orderBy: [{ tanggal: 'desc' }, { createdAt: 'desc' }],
      include: {
        document: { select: { id: true, code: true, title: true } },
        workOrder: { select: { id: true, code: true } },
      },
    });
    return res.json(items);
  } catch (error) {
    return handleRouteError(res, error, 'GET /ga/equipment/assets/:id/calibration-logs', 'Gagal mengambil log kalibrasi.');
  }
});

router.post('/assets/:id/calibration-logs', async (req: AuthRequest, res) => {
  const input = validateGaBody(CalibrationLogSchema, req.body, res);
  if (!input) return;

  const assetId = String(req.params.id);
  try {
    const result = await prisma.$transaction(async (tx) => {
      const log = await tx.gaCalibrationLog.create({
        data: {
          assetId,
          tanggal: new Date(input.tanggal),
          lembaga: input.lembaga,
          noSertifikat: input.noSertifikat,
          mode: input.mode,
          biaya: input.biaya != null ? new Prisma.Decimal(input.biaya) : null,
          hasil: input.hasil,
          deviasi: input.deviasi ?? null,
          rangeTested: input.rangeTested ?? null,
          validUntil: new Date(input.validUntil),
          documentId: input.documentId ?? null,
          workOrderId: input.workOrderId ?? null,
          createdById: req.user!.userId,
        },
      });

      // The newest calibration, which is not this one when an older certificate is entered later.
      const calibration = calibrationDates(
        await tx.gaEquipmentData.findUnique({ where: { assetId } }),
        await newestCalibration(tx, assetId),
      );
      await tx.gaEquipmentData.upsert({ where: { assetId }, create: { assetId, ...calibration }, update: calibration });

      return log;
    });

    return res.status(201).json(result);
  } catch (error) {
    return handleRouteError(res, error, 'POST /ga/equipment/assets/:id/calibration-logs', 'Gagal simpan log kalibrasi.');
  }
});

// Corrects a log (14.69). The equipment's calibration dates follow, as after a delete and a new entry.
router.patch('/assets/:id/calibration-logs/:lid', async (req, res) => {
  const input = validateGaBody(CalibrationLogUpdateSchema, req.body, res);
  if (!input) return;

  const assetId = String(req.params.id);
  try {
    const updated = await prisma.$transaction(async (tx) => {
      const before = await tx.gaCalibrationLog.findFirst({ where: { id: String(req.params.lid), assetId } });
      if (!before) return null;
      const { tanggal, validUntil, ...rest } = input;
      const log = await tx.gaCalibrationLog.update({
        where: { id: before.id },
        data: {
          ...rest,
          tanggal: tanggal ? new Date(tanggal) : undefined,
          validUntil: validUntil ? new Date(validUntil) : undefined,
        },
      });
      const newest = await newestCalibration(tx, assetId);
      const stored = await tx.gaEquipmentData.findUnique({ where: { assetId } });
      const calibration = stored ? calibrationAfterDelete(stored, before.tanggal, newest) : calibrationDates(null, newest);
      await tx.gaEquipmentData.upsert({ where: { assetId }, create: { assetId, ...calibration }, update: calibration });
      return log;
    });
    if (!updated) return res.status(404).json({ error: 'Log kalibrasi tidak ditemukan.' });
    return res.json(updated);
  } catch (error) {
    return handleRouteError(res, error, 'PATCH /ga/equipment/assets/:id/calibration-logs/:lid', 'Gagal simpan log kalibrasi.');
  }
});

router.delete('/assets/:id/calibration-logs/:lid', async (req, res) => {
  try {
    await prisma.$transaction(async (tx) => {
      const { assetId, tanggal } = await tx.gaCalibrationLog.delete({ where: { id: String(req.params.lid) } });
      const stored = await tx.gaEquipmentData.findUnique({ where: { assetId } });
      if (!stored) return;
      const calibration = calibrationAfterDelete(stored, tanggal, await newestCalibration(tx, assetId));
      await tx.gaEquipmentData.update({ where: { assetId }, data: calibration });
    });
    return res.status(204).end();
  } catch (error) {
    return handleRouteError(res, error, 'DELETE /ga/equipment/assets/:id/calibration-logs/:lid', 'Gagal hapus log kalibrasi.');
  }
});

export default router;
