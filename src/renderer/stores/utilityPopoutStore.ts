import { useEffect } from 'react';
import { create } from 'zustand';
import type { DeveloperUtilityId } from '../../shared/developerUtilityIds';
import {
  createUtilityPopoutTheme,
  type UtilityPopoutOpenOptions,
  type UtilityPopoutOpenResult,
  type UtilityPopoutTheme,
} from '../../shared/utilityPopout';
import { isRecursiveFontFamily } from '../utils/editorFontVariations';
import {
  identityPaletteFor,
  isDarkEditorTheme,
} from '../utils/editorThemeCatalog';
import { useSettingsStore } from './settingsStore';
import { useUIStore } from './uiStore';

interface UtilityPopoutStoreState {
  openUtilityIds: readonly DeveloperUtilityId[];
  setOpenUtilityIds: (utilityIds: readonly DeveloperUtilityId[]) => void;
}

let openWindowsVersion = 0;

export const useUtilityPopoutStore = create<UtilityPopoutStoreState>((set) => ({
  openUtilityIds: [],
  setOpenUtilityIds: (openUtilityIds) => {
    openWindowsVersion += 1;
    set({ openUtilityIds });
  },
}));

function readCurrentUtilityPopoutTheme(): UtilityPopoutTheme {
  const { editorTheme, fontFamily } = useSettingsStore.getState();
  const polarity = isDarkEditorTheme(editorTheme) ? 'dark' : 'light';
  const palette = identityPaletteFor(editorTheme) ?? null;
  const recursiveCode = isRecursiveFontFamily(fontFamily);
  return createUtilityPopoutTheme(polarity, palette, recursiveCode);
}

export async function openUtilityPopout(
  utilityId: DeveloperUtilityId,
  options: UtilityPopoutOpenOptions = {}
): Promise<UtilityPopoutOpenResult> {
  const bridge =
    typeof window !== 'undefined' ? window.lingua?.utilityPopout : undefined;
  if (!bridge) {
    return { ok: false, reason: 'unavailable' };
  }

  try {
    const result = await bridge.open(utilityId, {
      alwaysOnTop: options.alwaysOnTop,
      theme: options.theme ?? readCurrentUtilityPopoutTheme(),
    });
    if (!result.ok) {
      useUIStore.getState().pushStatusNotice({
        tone: 'warning',
        messageKey:
          result.reason === 'window-limit'
            ? 'utilities.popout.limitReached'
            : 'utilities.popout.unavailable',
      });
      return result;
    }

    const current = useUtilityPopoutStore.getState().openUtilityIds;
    if (!current.includes(utilityId)) {
      useUtilityPopoutStore.getState().setOpenUtilityIds([...current, utilityId]);
    }
    return result;
  } catch {
    useUIStore.getState().pushStatusNotice({
      tone: 'warning',
      messageKey: 'utilities.popout.unavailable',
    });
    return { ok: false, reason: 'unavailable' };
  }
}

let activeSubscribers = 0;
let bridgeUnsubscribe: (() => void) | null = null;

function subscribeOpenPopoutBridge(): () => void {
  const bridge =
    typeof window !== 'undefined' ? window.lingua?.utilityPopout : undefined;
  if (!bridge) return () => {};

  activeSubscribers += 1;
  if (activeSubscribers === 1) {
    let cancelled = false;
    const initialVersion = openWindowsVersion;
    const unsubscribeEvents = bridge.onOpenWindowsChanged((utilityIds) => {
      if (!cancelled) {
        useUtilityPopoutStore.getState().setOpenUtilityIds(utilityIds);
      }
    });
    void bridge
      .listOpen()
      .then((utilityIds) => {
        if (!cancelled && openWindowsVersion === initialVersion) {
          useUtilityPopoutStore.getState().setOpenUtilityIds(utilityIds);
        }
      })
      .catch(() => {
        // Ignored if desktop bridge tears down mid-flight.
      });
    bridgeUnsubscribe = () => {
      cancelled = true;
      unsubscribeEvents();
    };
  }

  return () => {
    activeSubscribers = Math.max(0, activeSubscribers - 1);
    if (activeSubscribers === 0) {
      bridgeUnsubscribe?.();
      bridgeUnsubscribe = null;
    }
  };
}

export function useOpenUtilityPopouts(): readonly DeveloperUtilityId[] {
  const openUtilityIds = useUtilityPopoutStore((state) => state.openUtilityIds);

  useEffect(() => subscribeOpenPopoutBridge(), []);

  return openUtilityIds;
}
