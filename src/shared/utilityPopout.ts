import {
  isDeveloperUtilityId,
  type DeveloperUtilityId,
} from './developerUtilityIds';

const UTILITY_POPOUT_QUERY_PARAM = 'utility-popout';
export const MAX_UTILITY_POPOUT_WINDOWS = 12;

export const POPOUT_DEFAULT_WIDTH = 760;
export const POPOUT_DEFAULT_HEIGHT = 640;
export const POPOUT_MIN_WIDTH = 440;
export const POPOUT_MIN_HEIGHT = 420;
const POPOUT_CASCADE_OFFSET = 28;
const POPOUT_CASCADE_SLOTS = 6;

export type UtilityPopoutPolarity = 'dark' | 'light';
export type UtilityPopoutPalette = 'ink' | 'paper' | null;

export interface UtilityPopoutTheme {
  readonly theme: UtilityPopoutPolarity;
  readonly palette: UtilityPopoutPalette;
  readonly recursiveCode: boolean;
  readonly backgroundColor: string;
}

export interface UtilityPopoutOpenOptions {
  readonly alwaysOnTop?: boolean;
  readonly theme?: UtilityPopoutTheme;
}

export interface UtilityPopoutState {
  readonly utilityId: DeveloperUtilityId;
  readonly alwaysOnTop: boolean;
  readonly theme: UtilityPopoutTheme;
}

export type UtilityPopoutOpenResult =
  | {
      readonly ok: true;
      readonly reused: boolean;
      readonly state: UtilityPopoutState;
    }
  | {
      readonly ok: false;
      readonly reason: 'invalid-utility' | 'window-limit' | 'unavailable';
    };

export type UtilityPopoutPinResult =
  | { readonly ok: true; readonly alwaysOnTop: boolean }
  | { readonly ok: false; readonly reason: 'not-popout-window' | 'unavailable' };

export interface UtilityPopoutBridge {
  open: (
    utilityId: DeveloperUtilityId,
    options?: UtilityPopoutOpenOptions
  ) => Promise<UtilityPopoutOpenResult>;
  getState: (utilityId?: DeveloperUtilityId) => Promise<UtilityPopoutState | null>;
  setAlwaysOnTop: (alwaysOnTop: boolean) => Promise<UtilityPopoutPinResult>;
  focusMain: () => Promise<boolean>;
  listOpen: () => Promise<DeveloperUtilityId[]>;
  syncTheme: (theme: UtilityPopoutTheme) => void;
  onStateChanged: (callback: (state: UtilityPopoutState) => void) => () => void;
  onThemeChanged: (callback: (theme: UtilityPopoutTheme) => void) => () => void;
  onOpenWindowsChanged: (
    callback: (utilityIds: DeveloperUtilityId[]) => void
  ) => () => void;
}

export interface UtilityPopoutWorkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface UtilityPopoutWindowBounds {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
}

const POPOUT_BASE_BACKGROUND_COLOR: Record<UtilityPopoutPolarity, string> = {
  dark: '#0c1017',
  light: '#f4efe7',
};

const POPOUT_PALETTE_BACKGROUND_COLOR: Record<
  Exclude<UtilityPopoutPalette, null>,
  string
> = {
  ink: '#05090a',
  paper: '#ffffff',
};

export function resolveUtilityPopoutBackgroundColor(
  theme: UtilityPopoutPolarity,
  palette: UtilityPopoutPalette
): string {
  if (palette) {
    return POPOUT_PALETTE_BACKGROUND_COLOR[palette];
  }
  return POPOUT_BASE_BACKGROUND_COLOR[theme];
}

export const DEFAULT_UTILITY_POPOUT_THEME: UtilityPopoutTheme = {
  theme: 'dark',
  palette: null,
  recursiveCode: false,
  backgroundColor: resolveUtilityPopoutBackgroundColor('dark', null),
};

export function createUtilityPopoutTheme(
  theme: UtilityPopoutPolarity,
  palette: UtilityPopoutPalette = null,
  recursiveCode = false
): UtilityPopoutTheme {
  return {
    theme,
    palette,
    recursiveCode,
    backgroundColor: resolveUtilityPopoutBackgroundColor(theme, palette),
  };
}

export function sanitizeUtilityPopoutTheme(value: unknown): UtilityPopoutTheme {
  if (typeof value !== 'object' || value === null) {
    return DEFAULT_UTILITY_POPOUT_THEME;
  }
  const candidate = value as Record<string, unknown>;
  const theme: UtilityPopoutPolarity = candidate.theme === 'light' ? 'light' : 'dark';
  const palette: UtilityPopoutPalette =
    candidate.palette === 'ink' || candidate.palette === 'paper'
      ? candidate.palette
      : null;
  const recursiveCode = candidate.recursiveCode === true;
  return createUtilityPopoutTheme(theme, palette, recursiveCode);
}

export function isValidUtilityPopoutThemePayload(
  value: unknown
): value is Pick<UtilityPopoutTheme, 'theme'> & Partial<Omit<UtilityPopoutTheme, 'theme'>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.theme !== 'dark' && candidate.theme !== 'light') {
    return false;
  }
  if (
    candidate.palette !== null &&
    candidate.palette !== undefined &&
    candidate.palette !== 'ink' &&
    candidate.palette !== 'paper'
  ) {
    return false;
  }
  if (
    candidate.recursiveCode !== undefined &&
    typeof candidate.recursiveCode !== 'boolean'
  ) {
    return false;
  }
  if (
    candidate.backgroundColor !== undefined &&
    typeof candidate.backgroundColor !== 'string'
  ) {
    return false;
  }
  return true;
}

export function parseUtilityPopoutSearch(search: string): DeveloperUtilityId | null {
  const params = new URLSearchParams(search);
  const raw = params.get(UTILITY_POPOUT_QUERY_PARAM);
  return isDeveloperUtilityId(raw) ? raw : null;
}

export function buildUtilityPopoutUrl(
  baseUrl: string,
  utilityId: DeveloperUtilityId
): string {
  const url = new URL(baseUrl);
  url.search = '';
  url.hash = '';
  url.searchParams.set(UTILITY_POPOUT_QUERY_PARAM, utilityId);
  return url.toString();
}

export function computePopoutWindowBounds(
  openCount: number,
  workArea?: UtilityPopoutWorkArea
): UtilityPopoutWindowBounds {
  if (!workArea || workArea.width <= 0 || workArea.height <= 0) {
    return {
      width: POPOUT_DEFAULT_WIDTH,
      height: POPOUT_DEFAULT_HEIGHT,
    };
  }

  const width = Math.min(
    POPOUT_DEFAULT_WIDTH,
    Math.max(Math.min(POPOUT_MIN_WIDTH, workArea.width), workArea.width - 32)
  );
  const height = Math.min(
    POPOUT_DEFAULT_HEIGHT,
    Math.max(Math.min(POPOUT_MIN_HEIGHT, workArea.height), workArea.height - 32)
  );

  const cascade = Math.max(0, openCount % POPOUT_CASCADE_SLOTS) * POPOUT_CASCADE_OFFSET;
  const centeredX = workArea.x + Math.round((workArea.width - width) / 2);
  const centeredY = workArea.y + Math.round((workArea.height - height) / 2);
  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);

  return {
    x: Math.min(Math.max(workArea.x, centeredX + cascade), maxX),
    y: Math.min(Math.max(workArea.y, centeredY + cascade), maxY),
    width,
    height,
  };
}
