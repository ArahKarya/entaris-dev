import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { Loader2 } from 'lucide-react';
import { isSecondPress, releasePress } from '@/lib/doublePress';
import { revealProblemsOf } from '@/lib/formProblems';
import { cn } from '@/lib/utils';
import { focusRing } from './styles';

const buttonVariants = cva(
  [
    'inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium',
    'transition-colors disabled:pointer-events-none disabled:opacity-50 aria-busy:cursor-progress',
    "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
    focusRing,
  ].join(' '),
  {
    variants: {
      variant: {
        primary: 'bg-primary text-primary-foreground shadow-[var(--shadow-1)] hover:bg-primary-hover',
        secondary: 'border border-border bg-secondary text-secondary-foreground hover:bg-accent',
        outline: 'border border-border-strong bg-card text-foreground hover:bg-accent',
        ghost: 'text-foreground hover:bg-accent',
        danger: 'bg-danger text-danger-foreground shadow-[var(--shadow-1)] hover:bg-danger-hover',
        link: 'h-auto px-0 text-primary underline-offset-4 hover:underline',
        /** @deprecated use `primary` */
        default: 'bg-primary text-primary-foreground shadow-[var(--shadow-1)] hover:bg-primary-hover',
        /** @deprecated use `danger` */
        destructive: 'bg-danger text-danger-foreground shadow-[var(--shadow-1)] hover:bg-danger-hover',
      },
      size: {
        sm: 'h-8 px-3 text-xs',
        md: 'h-9 px-4 text-sm',
        lg: 'h-10 px-5 text-sm',
        icon: 'size-9',
        'icon-sm': 'size-11 sm:size-8',
        /** 44px touch target for mobile toolbars */
        'icon-touch': 'size-11',
        /** @deprecated use `md` */
        default: 'h-9 px-4 text-sm',
      },
    },
    compoundVariants: [{ variant: 'link', className: 'h-auto px-0' }],
    defaultVariants: {
      variant: 'primary',
      size: 'md',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  /**
   * Shows a spinner, disables the button and sets aria-busy. A button that has it, submits a form or is marked
   * `data-saves` ignores the second click of a double click.
   */
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    { className, variant, size, asChild = false, loading, disabled, type, onClick, children, ...props },
    ref,
  ) => {
    const classes = cn(buttonVariants({ variant, size }), className);
    const pressed = React.useRef<HTMLButtonElement | null>(null);
    React.useEffect(() => {
      if (!loading) return;
      // The run is over: a new press is a new attempt.
      return () => releasePress(pressed.current);
    }, [loading]);
    if (asChild) {
      return (
        <Slot ref={ref} className={classes} onClick={onClick} {...props}>
          {children}
        </Slot>
      );
    }
    const runs = loading !== undefined || type === 'submit' || 'data-saves' in props;
    const saves = type === 'submit' || 'data-saves' in props || (runs && ['primary', 'default', 'danger'].includes(variant ?? 'primary'));
    return (
      <button
        ref={ref}
        type={type ?? 'button'}
        data-variant={!variant || variant === 'default' ? 'primary' : variant}
        className={classes}
        disabled={disabled || loading}
        aria-busy={loading || undefined}
        onClick={(event) => {
          pressed.current = event.currentTarget;
          if (runs && isSecondPress(event.currentTarget, event.timeStamp)) {
            event.preventDefault();
            return;
          }
          if (saves) revealProblemsOf(event.currentTarget);
          onClick?.(event);
        }}
        {...props}
      >
        {loading && <Loader2 className="animate-spin" aria-hidden />}
        {children}
      </button>
    );
  },
);
Button.displayName = 'Button';

export { buttonVariants };
