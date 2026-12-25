import * as React from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { sameUnit } from '@/lib/purchaseOrderCalc';
import { cn } from '@/lib/utils';

export interface StockUnitFieldProps {
  id?: string;
  /** Accessible name when no label points at `id`. */
  'aria-label'?: string;
  /** Stock item of the line; without one the unit is free. */
  inventoryItemId?: string | null;
  /** The items the form loaded, to read the stock unit from. */
  stockItems?: readonly { id: string; unit?: string | null }[] | null;
  unit: string;
  onChange: (unit: string) => void;
  className?: string;
  /** Free unit picker for a line without a stock item. */
  children: React.ReactNode;
}

/**
 * Unit of a document line. A stock item is always written in its stock unit (the server refuses
 * another one, stock is not converted), so the unit is shown and cannot be changed. An older line in
 * another unit says so and offers the stock unit; its quantity and price stay for the user to correct.
 */
export function StockUnitField({ id, 'aria-label': ariaLabel, inventoryItemId, stockItems, unit, onChange, className, children }: StockUnitFieldProps) {
  const { t } = useTranslation('common');
  const autoId = React.useId();
  if (!inventoryItemId) return <>{children}</>;

  const stockUnit = stockItems?.find((i) => i.id === inventoryItemId)?.unit ?? '';
  const differs = !!stockUnit && !sameUnit(unit, stockUnit);
  const hintId = `${id ?? autoId}-stock-unit`;
  return (
    <div className="space-y-1">
      <Input
        id={id}
        aria-label={ariaLabel}
        aria-describedby={differs ? hintId : undefined}
        aria-invalid={differs || undefined}
        value={differs || !stockUnit ? unit : stockUnit}
        readOnly
        title={differs ? undefined : t('stockUnit.locked')}
        className={cn('cursor-not-allowed bg-muted text-muted-foreground', className)}
      />
      {differs && (
        <div id={hintId} className="space-y-1 text-xs text-warning-text">
          <p>{t('stockUnit.differs', { unit: stockUnit })}</p>
          <Button type="button" variant="outline" size="sm" className="max-sm:h-11" onClick={() => onChange(stockUnit)}>
            {t('stockUnit.use', { unit: stockUnit })}
          </Button>
        </div>
      )}
    </div>
  );
}
