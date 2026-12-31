/** Which started lines of the production run form are incomplete, per list (useLineCheck). */
import { useTranslation } from 'react-i18next';
import { useLineCheck } from '@/hooks/useLineCheck';
import { DEFAULT_DOWNTIME_CATEGORY, type CostLine, type DowntimeLine, type LineItem, type MachineLine, type OutputLineItem } from './run-form-utils';

const positive = (value: string) => parseFloat(value) > 0;

export interface RunLines {
  inputs: LineItem[];
  outputs: OutputLineItem[];
  runMachines: MachineLine[];
  downtimes: DowntimeLine[];
  inputCostRows: { c: CostLine; idx: number }[];
  outputCostRows: { c: CostLine; idx: number }[];
  /** A machine line starts with the shift hours, so those alone do not make it a started line. */
  plannedStart: string;
  plannedEnd: string;
  canAdhoc: boolean;
  /** A run for a Customer: a by-product has no value to type. */
  consigned?: boolean;
}

export function useRunLineChecks({ inputs, outputs, runMachines, downtimes, inputCostRows, outputCostRows, plannedStart, plannedEnd, canAdhoc, consigned = false }: RunLines) {
  const { t } = useTranslation('production');
  const item = t('runLinesSections.item');

  const inputCheck = useLineCheck(inputs, {
    isBlank: (l) => !l.itemId && !positive(l.quantity),
    missing: (l) => [!l.itemId && 'item', !positive(l.quantity) && 'qty'],
    labels: { item, qty: 'Qty' },
    section: t('runLinesSections.inputsHeading'),
  });
  const outputCheck = useLineCheck(outputs, {
    isBlank: (l) => !l.itemId && !positive(l.quantity) && !positive(l.unitPrice),
    // Main outputs may omit unitPrice: the server back-fills it from the loaded HPP. A by-product needs its NRV.
    missing: (l) => [!l.itemId && 'item', !positive(l.quantity) && 'qty', !consigned && l.isByProduct && !(parseFloat(l.unitPrice) >= 0) && 'nrv'],
    labels: { item, qty: 'Qty', nrv: t('runLinesSections.nrv') },
    section: t('runLinesSections.outputsHeading'),
  });
  const machineCheck = useLineCheck(runMachines, {
    isBlank: (m) => !m.machineId && [plannedStart, ''].includes(m.startAt) && [plannedEnd, ''].includes(m.endAt),
    missing: (m) => [!m.machineId && 'machine'],
    labels: { machine: t('runOeeSection.colMachine') },
    section: t('runOeeSection.machinesHeading'),
  });
  const downtimeCheck = useLineCheck(downtimes, {
    isBlank: (d) => !d.machineId && d.category === DEFAULT_DOWNTIME_CATEGORY && !d.durationMin.trim() && !d.reason.trim(),
    missing: (d) => [!(parseFloat(d.durationMin) >= 0) && 'duration'],
    labels: { duration: t('runOeeSection.duration') },
    section: t('runOeeSection.downtimeHeading'),
  });
  const costRule = {
    isBlank: ({ c }: { c: CostLine }) => !c.standardId && !c.description.trim() && !(Math.abs(parseFloat(c.rate)) > 0),
    // A typed 0 is a rate, an empty field is not. With a standard the server takes the rate from the standard.
    missing: ({ c }: { c: CostLine }) => [
      !c.description.trim() && 'description',
      (parseFloat(c.rate) < 0 || (!c.standardId && !c.rate.trim())) && 'rate',
    ] as const,
    // Without the ad hoc right a description only comes with a standard.
    labels: { description: t(canAdhoc ? 'runCostSections.description' : 'runCostSections.standard'), rate: t('runCostSections.ratePlaceholder') },
  };
  const inputCostCheck = useLineCheck(inputCostRows, { ...costRule, section: t('productionRunModal.inputCostTitle') });
  const outputCostCheck = useLineCheck(outputCostRows, { ...costRule, section: t('productionRunModal.outputCostTitle') });

  return {
    inputCheck, outputCheck, machineCheck, downtimeCheck, inputCostCheck, outputCostCheck,
    messages: [inputCheck, outputCheck, machineCheck, downtimeCheck, inputCostCheck, outputCostCheck].flatMap((check) => check.messages),
    /** Marks every list, not only the first with a problem. `oee`: one is in the collapsible section. */
    refuses: () => {
      const lines = [inputCheck, outputCheck, inputCostCheck, outputCostCheck].map((check) => check.refuses());
      const oee = [machineCheck, downtimeCheck].map((check) => check.refuses()).some(Boolean);
      return { any: oee || lines.some(Boolean), oee };
    },
  };
}
