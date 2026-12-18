import { ExternalLink } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  findDeveloperUtilityCatalogEntry,
  type DeveloperUtilityId,
} from '../../data/developerUtilityCatalog';
import { openUtilityPopout, useOpenUtilityPopouts } from '../../stores/utilityPopoutStore';
import { cn } from '../../utils/cn';
import { Tooltip } from '../ui/chrome';

interface PopoutUtilityButtonProps {
  utilityId: DeveloperUtilityId;
  variant?: 'icon' | 'pill';
  testId?: string;
  onOpened?: () => void;
  className?: string;
}

/** Desktop-only button to detach or focus a developer utility in a pop-out window. */
export function PopoutUtilityButton({
  utilityId,
  variant = 'icon',
  testId = `utility-popout-${utilityId}`,
  onOpened,
  className,
}: PopoutUtilityButtonProps) {
  const { t } = useTranslation();
  const openUtilityIds = useOpenUtilityPopouts();
  const mountedRef = useRef(true);
  const openingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const bridgeAvailable =
    typeof window !== 'undefined' && Boolean(window.lingua?.utilityPopout);

  if (!bridgeAvailable) {
    return null;
  }

  const definition = findDeveloperUtilityCatalogEntry(utilityId);
  const toolName = t(definition.titleKey);
  const isAlreadyPoppedOut = openUtilityIds.includes(utilityId);
  const label = t(
    isAlreadyPoppedOut
      ? 'utilities.popout.focusExistingLabel'
      : 'utilities.popout.actionLabel',
    { toolName }
  );

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (openingRef.current) return;
    openingRef.current = true;
    void openUtilityPopout(utilityId)
      .then((result) => {
        if (result.ok && mountedRef.current) {
          onOpened?.();
        }
      })
      .finally(() => {
        openingRef.current = false;
      });
  };

  if (variant === 'pill') {
    return (
      <button
        type="button"
        data-testid={testId}
        data-popout-open={isAlreadyPoppedOut || undefined}
        aria-label={label}
        title={label}
        onClick={handleClick}
        className={cn(
          'focus-ring inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-bg-panel-alt/70 px-2.5 py-1 text-caption font-medium text-fg-muted transition-colors hover:border-border-default hover:text-fg-base',
          isAlreadyPoppedOut && 'border-accent/40 bg-accent-tint text-accent',
          className
        )}
      >
        <ExternalLink size={12} aria-hidden />
        <span>{t(isAlreadyPoppedOut ? 'utilities.popout.activeBadge' : 'utilities.popout.action')}</span>
      </button>
    );
  }

  return (
    <Tooltip content={label} side="top">
      <button
        type="button"
        data-testid={testId}
        data-popout-open={isAlreadyPoppedOut || undefined}
        aria-label={label}
        onClick={handleClick}
        className={cn(
          'inline-flex size-6 shrink-0 items-center justify-center rounded-md text-fg-subtle hover:text-fg-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70',
          isAlreadyPoppedOut && 'text-accent',
          className
        )}
      >
        <ExternalLink size={12} aria-hidden />
      </button>
    </Tooltip>
  );
}
