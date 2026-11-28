import { useLayoutEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, MoreHorizontal } from 'lucide-react';
import { usePortalMenu } from '../../hooks/usePortalMenu';
import { cn } from '../../utils/cn';
import { IconButton } from './chrome';
import { getFocusableElements } from './focusTrap';
import { ICON_GLYPH } from './iconScale';

const MIN_WIDTH = 220;

export interface OverflowMenuItem {
  id: string;
  /** Radio rows draw their own check. */
  icon?: ReactNode;
  label: string;
  title?: string;
  tone?: 'warning';
  /** On: an inert checkbox row, or the current choice of a radio row. */
  checked?: boolean;
  /** One choice of a set (menuitemradio) that `run` picks. */
  radio?: boolean;
  /** A count or value after the label. */
  meta?: string;
  /** Omitted for a row that only reports state. */
  run?: () => void;
}

export interface OverflowMenuProps {
  label: string;
  items: readonly OverflowMenuItem[];
  /** Trigger test id; the menu is `<testId>-menu` and each row `<testId>-<id>`. */
  testId: string;
  /** Rows keep this test id prefix instead of the trigger's. */
  itemTestIdPrefix?: string;
  /** Marks the trigger with a warning dot. */
  attention?: boolean;
  tooltipSide?: 'top' | 'bottom';
}

/** A ⋯ trigger with a role=menu portaled under it, so clipped panes (dock, sidebar) never cut it. */
export function OverflowMenu({ label, items, testId, itemTestIdPrefix = testId, attention = false, tooltipSide }: OverflowMenuProps) {
  const { open, setOpen, triggerRef, menuRef, position, onMenuKeyDown, closeToTrigger } = usePortalMenu();
  // Leaving the page while it holds focus (a row that folds back open, its last item gone) hands focus to the next
  // control instead of the page. A layout cleanup runs while the trigger and the menu are still in the document.
  useLayoutEffect(
    () => () => {
      const trigger = triggerRef.current;
      const menu = menuRef.current;
      const active = document.activeElement;
      if (!trigger || !active || !(trigger.contains(active) || menu?.contains(active))) return;
      getFocusableElements(document.body)
        .find(
          element =>
            trigger.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING &&
            !menu?.contains(element) &&
            !element.closest('[inert]') &&
            element.checkVisibility?.() !== false
        )
        ?.focus();
    },
    [triggerRef, menuRef]
  );

  return (
    <>
      <IconButton
        ref={triggerRef}
        onClick={() => setOpen(value => !value)}
        tooltip={label}
        tooltipSide={tooltipSide}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={testId}
        className="relative"
      >
        <MoreHorizontal size={ICON_GLYPH.md} />
        {attention ? <span aria-hidden="true" className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-warning" /> : null}
      </IconButton>
      {open
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              aria-label={label}
              data-testid={`${testId}-menu`}
              onKeyDown={onMenuKeyDown}
              style={{ ...position, minWidth: Math.min(MIN_WIDTH, Number(position.maxWidth ?? MIN_WIDTH)) }}
              className="dropdown-rich z-[1000] w-max"
            >
              {items.map(item => (
                <button
                  key={item.id}
                  type="button"
                  role={item.radio ? 'menuitemradio' : item.checked ? 'menuitemcheckbox' : 'menuitem'}
                  aria-checked={item.radio ? item.checked === true : item.checked}
                  aria-disabled={item.run ? undefined : true}
                  data-testid={`${itemTestIdPrefix}-${item.id}`}
                  title={item.title}
                  onClick={() => {
                    if (!item.run) return;
                    closeToTrigger();
                    item.run();
                  }}
                  className={cn('dropdown-rich-row flex w-full items-center gap-3 text-left', item.tone === 'warning' && 'text-warning')}
                >
                  <span aria-hidden="true" className="flex shrink-0">
                    {item.radio ? <Check size={ICON_GLYPH.md} className={item.checked ? undefined : 'invisible'} /> : item.icon}
                  </span>
                  <span>{item.label}</span>
                  {item.meta !== undefined ? <span className="ml-auto pl-3 tabular-nums text-fg-subtle">{item.meta}</span> : null}
                </button>
              ))}
            </div>,
            document.body
          )
        : null}
    </>
  );
}
