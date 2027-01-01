import { AnimatePresence, motion } from 'framer-motion';
import { useEffect, type ReactNode } from 'react';
import { Icon } from './Icon.tsx';
import { workspaceAvailable } from '../releaseFeatures.ts';

type IconName = Parameters<typeof Icon>[0]['name'];

/** One destination, shared by the desktop sidebar and the phone tab bar / menu so they never drift apart. */
export type NavItem = {
  readonly id: string;
  readonly label: string;
  /** Short label for the phone tab bar. */
  readonly short?: string;
  readonly icon: IconName;
  readonly count?: number;
  /** The count is something waiting on the operator. */
  readonly alert?: boolean;
  /** Show the count in the sidebar even at zero. */
  readonly alwaysCount?: boolean;
  readonly active: boolean;
  readonly onSelect: () => void;
  readonly extra?: ReactNode;
};

export type MenuAction = { readonly id: string; readonly label: string; readonly icon: IconName; readonly onSelect: () => void };

type Props = {
  readonly items: readonly NavItem[];
  /** Ids shown as tabs; everything else lives in the menu sheet. */
  readonly tabIds: readonly string[];
  readonly actions: readonly MenuAction[];
  readonly status: string;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
};

const SHEET_EASE = [0.16, 1, 0.3, 1] as const;

function Badge({ item }: { readonly item: NavItem }) {
  if (!item.count) return null;
  return <span className={item.alert ? 'mobile-badge mobile-badge-alert' : 'mobile-badge'}>{item.count > 99 ? '99+' : item.count}</span>;
}

/** Phone navigation: a thumb-reach tab bar for the places that need you, and a sheet for the rest. */
export function MobileNav({ items, tabIds, actions, status, isOpen, onOpenChange }: Props) {
  const tabs = tabIds.map((id) => items.find((item) => item.id === id)).filter((item): item is NavItem => Boolean(item));
  const menuActive = items.some((item) => item.active && !tabIds.includes(item.id));
  const menuAlerts = items.filter((item) => !tabIds.includes(item.id) && item.alert).reduce((sum, item) => sum + (item.count ?? 0), 0);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onOpenChange(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onOpenChange]);

  const choose = (run: () => void) => () => { onOpenChange(false); run(); };

  return <>
    <nav className="mobile-tabbar" aria-label="Main">
      {tabs.map((item) => (
        <button disabled={!workspaceAvailable(item.id)} key={item.id} className={item.active ? 'mobile-tab mobile-tab-on' : 'mobile-tab'} aria-current={item.active ? 'page' : undefined} onClick={choose(item.onSelect)}>
          <span className="mobile-tab-icon"><Icon name={item.icon} size={20} /><Badge item={item} /></span>
          {item.short ?? item.label}
        </button>
      ))}
      <button className={menuActive || isOpen ? 'mobile-tab mobile-tab-on' : 'mobile-tab'} aria-expanded={isOpen} aria-haspopup="dialog" onClick={() => onOpenChange(!isOpen)}>
        <span className="mobile-tab-icon"><Icon name="menu" size={20} />{menuAlerts > 0 && <span className="mobile-badge mobile-badge-alert">{menuAlerts}</span>}</span>
        More
      </button>
    </nav>
    <AnimatePresence>
      {isOpen && <>
        <motion.div key="scrim" className="mobile-scrim" onClick={() => onOpenChange(false)} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }} />
        <motion.div key="sheet" className="mobile-sheet" role="dialog" aria-modal="true" aria-label="All destinations"
          initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }} transition={{ duration: 0.32, ease: SHEET_EASE }}>
          <div className="mobile-sheet-grip" aria-hidden="true" />
          <div className="mobile-sheet-list">
            {items.map((item) => (
              <button disabled={!workspaceAvailable(item.id)} key={item.id} className={item.active ? 'mobile-row mobile-row-on' : 'mobile-row'} aria-current={item.active ? 'page' : undefined} onClick={choose(item.onSelect)}>
                <Icon name={item.icon} size={18} /><span>{item.label}{!workspaceAvailable(item.id) && ' (coming soon)'}</span>{item.extra}<Badge item={item} />
              </button>
            ))}
          </div>
          {actions.length > 0 && <div className="mobile-sheet-actions">
            {actions.map((action) => <button key={action.id} className="mobile-action" onClick={choose(action.onSelect)}><Icon name={action.icon} size={17} />{action.label}</button>)}
          </div>}
          <p className="mobile-sheet-status">{status}</p>
        </motion.div>
      </>}
    </AnimatePresence>
  </>;
}
