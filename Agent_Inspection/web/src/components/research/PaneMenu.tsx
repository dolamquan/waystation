import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../Icon.tsx';

/** The less common actions of a pane. Closes after a button in it is used, on Esc and on a click elsewhere. */
export function PaneMenu({ label, icon = 'more', children }: { readonly label: string; readonly icon?: IconName; readonly children: ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!isOpen) return undefined;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as globalThis.Node)) setIsOpen(false); };
    window.addEventListener('pointerdown', outside);
    return () => window.removeEventListener('pointerdown', outside);
  }, [isOpen]);
  return <div className="research-menu" ref={root} onKeyDown={(event) => { if (event.key === 'Escape' && isOpen) { event.stopPropagation(); setIsOpen(false); trigger.current?.focus(); } }}>
    <button ref={trigger} type="button" className="icon-btn" aria-label={label} title={label} aria-expanded={isOpen} onClick={() => setIsOpen((open) => !open)}><Icon name={icon} size={15} /></button>
    {isOpen && <div className="research-menu-items" role="group" aria-label={label} onClick={(event) => { if ((event.target as Element).closest('button, a')) setIsOpen(false); }}>{children}</div>}
  </div>;
}
