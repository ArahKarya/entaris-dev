import { isValidElement, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowDownRight, ArrowRight, ArrowUpRight, Minus, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { canOpen } from '@/lib/routeAccess';
import { useMotion } from '@/contexts/motion-context';
import { CountUp } from './count-up';

export interface StatDelta {
  /** Display text, e.g. "+12%" or "Rp 3,2 jt". */
  value: string;
  direction: 'up' | 'down' | 'flat';
  /** Whether "up" is good (revenue) or bad (overdue AR). Default true. */
  upIsGood?: boolean;
  /** Context, e.g. "vs bulan lalu". */
  label?: string;
}

export interface StatCardProps {
  label?: ReactNode;
  /** @deprecated use `label` */
  title?: ReactNode;
  /** Pre-formatted value (use lib/format). */
  value: ReactNode;
  /** Full value for the tooltip when `value` is compact. */
  valueTitle?: string;
  hint?: ReactNode;
  /** @deprecated use `hint` */
  subtitle?: ReactNode;
  icon?: LucideIcon;
  delta?: StatDelta;
  /** @deprecated use `delta` */
  trend?: { value: string; positive: boolean };
  /** Drill-down link; the whole card becomes the link. */
  href?: string;
  loading?: boolean;
  /** The data could not be read: a dash without a hint, never a zero. */
  failed?: boolean;
  className?: string;
}

/** Characters from which a value no longer fits a narrow card at full size ("Rp 404,03 jt", "Rp 1.287.654.322"). */
const MEDIUM_VALUE = 10;
const LONG_VALUE = 15;
/** From ten billion ("Rp 12.500.000.000"): full size needs a card wider than one of four in a row. */
const EXTRA_LONG_VALUE = 17;

function DeltaChip({ delta }: { delta: StatDelta }) {
  const { direction, upIsGood = true } = delta;
  const good = direction === 'flat' ? null : (direction === 'up') === upIsGood;
  const Icon = direction === 'up' ? ArrowUpRight : direction === 'down' ? ArrowDownRight : Minus;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-0.5 rounded-sm px-1.5 py-0.5 text-xs font-medium num',
        good === null && 'bg-neutral-subtle text-neutral-text',
        good === true && 'bg-success-subtle text-success-text',
        good === false && 'bg-danger-subtle text-danger-text',
      )}
    >
      <Icon className="size-3.5" aria-hidden />
      {delta.value}
    </span>
  );
}

/**
 * Classes that keep a value inside its card: a longer one gets a smaller type in a narrow card (two
 * columns on a phone), and breaks onto a second line before it is cut or covered by the next card.
 */
function valueSizeClass(value: ReactNode): string {
  const content = isValidElement<{ children?: ReactNode }>(value) ? value.props.children : value;
  const length = typeof content === 'string' || typeof content === 'number' ? String(content).length : 0;
  if (length < MEDIUM_VALUE) return 'text-[28px] leading-[34px]';
  if (length < LONG_VALUE) return 'text-xl leading-7 @[11rem]:text-[28px] @[11rem]:leading-[34px]';
  if (length >= EXTRA_LONG_VALUE) return 'text-lg leading-6 @[13rem]:text-xl @[13rem]:leading-7 @[21rem]:text-[28px] @[21rem]:leading-[34px]';
  return 'text-lg leading-6 @[13rem]:text-xl @[13rem]:leading-7 @[17rem]:text-[28px] @[17rem]:leading-[34px]';
}

export function StatCard({
  label,
  title,
  value: givenValue,
  valueTitle: givenTitle,
  hint,
  subtitle,
  icon: Icon,
  delta,
  trend,
  href: wantedHref,
  loading,
  failed = false,
  className,
}: StatCardProps) {
  const { t } = useTranslation('common');
  // A page the user may not open is no link at all.
  const href = wantedHref && canOpen(wantedHref) ? wantedHref : undefined;
  const { motion } = useMotion();
  const value = failed ? '—' : givenValue;
  const valueTitle = failed ? undefined : givenTitle;
  const countUp = motion === 'lively' && (typeof value === 'string' || typeof value === 'number');
  const shownDelta: StatDelta | undefined =
    delta ?? (trend ? { value: trend.value, direction: trend.positive ? 'up' : 'down' } : undefined);
  const effectiveDelta = failed ? undefined : shownDelta;
  const note = failed ? undefined : hint ?? subtitle;

  const body = (
    <>
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 truncate text-sm font-medium text-muted-foreground">
          {label ?? title}
        </p>
        {Icon && (
          <Icon className="mt-0.5 hidden size-4 shrink-0 text-muted-foreground sm:block" strokeWidth={1.75} aria-hidden />
        )}
      </div>
      {loading ? (
        <div className="mt-2 h-8 w-32 animate-pulse rounded-md bg-muted" aria-hidden />
      ) : (
        <>
          <p className={cn('mt-1 font-heading font-bold tracking-tight text-foreground num whitespace-normal! [overflow-wrap:anywhere]', valueSizeClass(value))}>
            {countUp ? <CountUp key={String(value)} text={String(value)} /> : value}
          </p>
          {valueTitle && valueTitle !== value && <p className="text-xs text-muted-foreground num">{valueTitle}</p>}
        </>
      )}
      {(effectiveDelta || note) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {effectiveDelta && <DeltaChip delta={effectiveDelta} />}
          {effectiveDelta?.label && <span>{effectiveDelta.label}</span>}
          {note && <span className="min-w-0 truncate">{note}</span>}
        </div>
      )}
      {href && (
        <span className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-primary">
          {t('statCard.viewDetail')} <ArrowRight className="size-3.5" aria-hidden />
        </span>
      )}
    </>
  );

  const shell = cn(
    '@container block min-w-0 rounded-lg border border-border bg-card p-4 text-card-foreground shadow-[var(--shadow-1)]',
    className,
  );

  if (href) {
    return (
      <Link
        to={href}
        className={cn(
          shell,
          'transition-colors hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        )}
      >
        {body}
      </Link>
    );
  }
  return (
    <div className={shell} aria-busy={loading || undefined}>
      {body}
    </div>
  );
}
