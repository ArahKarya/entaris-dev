import * as React from 'react';
import * as TabsPrimitive from '@radix-ui/react-tabs';
import { cn } from '@/lib/utils';

export const Tabs = TabsPrimitive.Root;

type TabsVariant = 'segmented' | 'underline';
const TabsVariantContext = React.createContext<TabsVariant>('segmented');

export interface TabsListProps extends React.ComponentPropsWithoutRef<typeof TabsPrimitive.List> {
  /** segmented = pill group (filters); underline = page/section tabs */
  variant?: TabsVariant;
}

/** The element that scrolls the strip sideways: the list itself or a wrapper around it. */
function sidewaysScroller(list: HTMLElement): HTMLElement | null {
  for (let el: HTMLElement | null = list; el && el.id !== 'main-content'; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth && /auto|scroll/.test(getComputedStyle(el).overflowX)) return el;
  }
  return null;
}

/** Room kept beside the active tab, so the next one shows that there is more. */
const PEEK = 24;

/** Scrolls only the strip, never the page. */
function showActiveTab(list: HTMLElement) {
  const tab = [...list.querySelectorAll<HTMLElement>('[role="tab"][data-state="active"]')].at(0);
  const scroller = tab && sidewaysScroller(list);
  if (!tab || !scroller) return;
  const tabBox = tab.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  if (tabBox.left < box.left) scroller.scrollLeft += tabBox.left - box.left - PEEK;
  else if (tabBox.right > box.right) scroller.scrollLeft += tabBox.right - box.right + PEEK;
}

export const TabsList = React.forwardRef<React.ElementRef<typeof TabsPrimitive.List>, TabsListProps>(
  ({ className, variant = 'segmented', ...props }, ref) => {
    const listRef = React.useRef<HTMLDivElement | null>(null);
    React.useImperativeHandle(ref, () => listRef.current as HTMLDivElement);
    // On load (a link can open a later tab), on every change of tab, and when tabs are added.
    React.useEffect(() => {
      const list = listRef.current;
      if (!list) return;
      showActiveTab(list);
      const changed = new MutationObserver(() => showActiveTab(list));
      changed.observe(list, { subtree: true, childList: true, attributeFilter: ['data-state'] });
      return () => changed.disconnect();
    }, []);
    return (
      <TabsVariantContext.Provider value={variant}>
        <TabsPrimitive.List
          ref={listRef}
          className={cn(
            variant === 'segmented'
              ? 'inline-flex h-9 items-center gap-1 rounded-md bg-muted p-1 text-muted-foreground'
              : 'flex h-10 items-end gap-4 overflow-x-auto border-b border-border text-muted-foreground',
            className,
          )}
          {...props}
        />
      </TabsVariantContext.Provider>
    );
  },
);
TabsList.displayName = TabsPrimitive.List.displayName;

export const TabsTrigger = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(({ className, ...props }, ref) => {
  const variant = React.useContext(TabsVariantContext);
  return (
    <TabsPrimitive.Trigger
      ref={ref}
      className={cn(
        'inline-flex items-center justify-center gap-1.5 whitespace-nowrap text-sm font-medium transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        'disabled:pointer-events-none disabled:opacity-50',
        variant === 'segmented'
          ? 'h-7 rounded-sm px-3 hover:text-foreground data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-[var(--shadow-1)]'
          : '-mb-px h-10 border-b-2 border-transparent px-1 hover:text-foreground data-[state=active]:border-primary data-[state=active]:text-foreground',
        className,
      )}
      {...props}
    />
  );
});
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName;

export const TabsContent = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn(
      'mt-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
      className,
    )}
    {...props}
  />
));
TabsContent.displayName = TabsPrimitive.Content.displayName;
