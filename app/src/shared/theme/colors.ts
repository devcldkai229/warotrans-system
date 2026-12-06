/**
 * "Calm Operations" palette — Light & Dark ("Calm Operations Dark").
 *
 * Synchronized with the WaroTrans Admin Web Console (`web/src/index.css`):
 *   - Light: neutral slate canvas `#eef1f6`, crisp `#ffffff` cards, cobalt `#3279f9`,
 *            tactile charcoal CTA `#181a20`
 *   - Dark:  obsidian cool-slate OLED canvas `#0b0c0f`, elevated `#15171c` cards,
 *            `#101216` inset wells, `#20232a` muted tracks, `#f3f5f8` primary ink,
 *            inverted ivory hardware CTA `#f2f4f8` + `#0b0c0f` ink, cobalt `#3b82f6`
 */

const LEGACY_BORDER_LIGHT = '#e2e8f0';

export const lightColors = {
  /* ---------------------------------------------------------------- */
  /* Neutral surfaces                                                  */
  /* ---------------------------------------------------------------- */
  /** Canvas behind every screen. */
  background: '#eef1f6',
  /** Cards, sheets, modals, headers. */
  surface: '#ffffff',
  /** Inset fill inside a card: route rows, detail blocks, icon wells. */
  surfaceSubtle: '#f4f6fa',
  /** Quieter still: segmented control tracks, skeleton rows, disabled fills. */
  surfaceMuted: '#e5e9f0',

  /* ---------------------------------------------------------------- */
  /* Borders                                                           */
  /* ---------------------------------------------------------------- */
  /** Default 1px hairline. Translucent so it works on any surface. */
  border: 'rgba(33, 34, 38, 0.08)',
  /** Hairlines between adjacent rows in a grouped list. */
  rowSeparator: 'rgba(33, 34, 38, 0.12)',
  /** Hairline that must read as a boundary on top of `background`. */
  borderStrong: '#c4c8d0',

  /* ---------------------------------------------------------------- */
  /* Text                                                             */
  /* ---------------------------------------------------------------- */
  textPrimary: '#121317',
  /** Black or white for controls and labels that need maximum contrast. */
  foregroundStrong: '#000000',
  textSecondary: '#45474d',
  /** Notes and placeholders only — never for content an operator must read. */
  textMuted: '#6a6a71',
  textInverse: '#ffffff',

  /* ---------------------------------------------------------------- */
  /* Brand accent                                                     */
  /* ---------------------------------------------------------------- */
  /** Primary brand blue, matching Admin Web (`--color-blue: #3279f9`). */
  primary: '#3279f9',
  /** Pressed / darker tone matching Admin Web (`--color-blue-ink: #1a5cd6`). */
  primaryDark: '#1a5cd6',
  /** Tinted surface matching Admin Web (`--color-blue-soft: #e9f1ff`). */
  primaryLight: '#e9f1ff',
  /** Hairline for accent-bordered controls. */
  primaryBorder: '#b8d5ff',
  /** Accent foreground on light backgrounds. */
  primaryText: '#1a5cd6',

  /* ---------------------------------------------------------------- */
  /* Warm Dark Gray action tokens (Tactile Hardware CTAs)             */
  /* ---------------------------------------------------------------- */
  /** Deep near-black charcoal for signature buttons — crisp without harsh #000. */
  darkAction: '#181a20',
  darkActionPressed: '#0e1014',
  darkActionBorder: 'rgba(255, 255, 255, 0.18)',
  /** High-contrast foreground rendered on top of `darkAction`. */
  darkActionText: '#ffffff',

  /* ---------------------------------------------------------------- */
  /* Semantics                                                        */
  /* ---------------------------------------------------------------- */
  success: '#059669',
  successBg: '#ecfdf5',
  successBorder: '#a7f3d0',
  /** Foreground on `successBg` (emerald-700, ~5.2:1). */
  successText: '#047857',

  warning: '#d97706',
  warningBg: '#fffbeb',
  warningBorder: '#fde68a',
  /** Foreground on `warningBg` (amber-800, ~6.8:1). */
  warningText: '#92400e',

  danger: '#dc2626',
  dangerBg: '#fef2f2',
  dangerBorder: '#fecaca',
  /** Foreground on `dangerBg` (red-700, ~6.1:1). */
  dangerText: '#b91c1c',

  info: '#0284c7',
  infoBg: '#f0f9ff',
  infoBorder: '#bae6fd',
  /** Foreground on `infoBg` (sky-800, ~5.6:1). */
  infoText: '#0369a1',

  /* ---------------------------------------------------------------- */
  /* Blueprint map tokens — used by the facility map preview and by    */
  /* JobLiveMapScreen.                                                */
  /* ---------------------------------------------------------------- */
  mapBackground: '#e9eefa',
  mapGrid: '#d5dcee',
  mapLine: '#bccae2',
  mapRack: '#64748b',
  mapZoneBg: 'rgba(255, 255, 255, 0.92)',
  mapVoid: '#dfe5ef',
  mapFloor: '#f8fafc',
  mapUnknown: '#e6ebf3',
  mapWall: '#2c3442',
  mapShelfStroke: '#1e293b',
  mapHudBg: 'rgba(255, 255, 255, 0.94)',
  mapHudBorder: 'rgba(33, 34, 38, 0.10)',
  mapLabelBg: 'rgba(255, 255, 255, 0.92)',

  /* ---------------------------------------------------------------- */
  /* Legacy aliases — remove as callers migrate                        */
  /* ---------------------------------------------------------------- */
  borderSubtle: LEGACY_BORDER_LIGHT,
  borderDark: '#9aa0a6',
  successSoft: '#d1fae5',
  warningSoft: '#fef3c7',
  dangerSoft: '#fee2e2',
  overlay: 'rgba(15, 23, 42, 0.45)',
} as const;

export type ColorToken = keyof typeof lightColors;
export type ThemeColors = { [K in ColorToken]: string };
export type ResolvedColorScheme = 'light' | 'dark';

export const darkColors: ThemeColors = {
  /* ---------------------------------------------------------------- */
  /* Neutral surfaces ("Obsidian Cool-Slate" OLED Tonal Ladder)       */
  /* ---------------------------------------------------------------- */
  background: '#0b0c0f',
  surface: '#15171c',
  surfaceSubtle: '#101216',
  surfaceMuted: '#20232a',

  /* ---------------------------------------------------------------- */
  /* Borders                                                           */
  /* ---------------------------------------------------------------- */
  border: 'rgba(255, 255, 255, 0.07)',
  rowSeparator: 'rgba(255, 255, 255, 0.12)',
  borderStrong: 'rgba(255, 255, 255, 0.14)',

  /* ---------------------------------------------------------------- */
  /* Text                                                             */
  /* ---------------------------------------------------------------- */
  textPrimary: '#f3f5f8',
  foregroundStrong: '#ffffff',
  textSecondary: '#9ca3af',
  textMuted: '#6b7280',
  textInverse: '#0b0c0f',

  /* ---------------------------------------------------------------- */
  /* Brand accent                                                     */
  /* ---------------------------------------------------------------- */
  primary: '#3b82f6',
  primaryDark: '#2563eb',
  primaryLight: 'rgba(59, 130, 246, 0.15)',
  primaryBorder: 'rgba(96, 165, 250, 0.28)',
  primaryText: '#60a5fa',

  /* ---------------------------------------------------------------- */
  /* Hardware CTA (Inverted Monochrome Ivory — Apple/Tesla tactile)   */
  /* ---------------------------------------------------------------- */
  darkAction: '#f2f4f8',
  darkActionPressed: '#dce0e8',
  darkActionBorder: 'rgba(255, 255, 255, 0.14)',
  darkActionText: '#0b0c0f',

  /* ---------------------------------------------------------------- */
  /* Semantics (Apple Dark Mode vibrancy — calm, legible, non-neon)   */
  /* ---------------------------------------------------------------- */
  success: '#30d158',
  successBg: 'rgba(48, 209, 88, 0.14)',
  successBorder: 'rgba(48, 209, 88, 0.20)',
  successText: '#5ce07d',

  warning: '#ff9f0a',
  warningBg: 'rgba(255, 159, 10, 0.14)',
  warningBorder: 'rgba(255, 159, 10, 0.22)',
  warningText: '#ffb340',

  danger: '#ff453a',
  dangerBg: 'rgba(255, 69, 58, 0.14)',
  dangerBorder: 'rgba(255, 69, 58, 0.22)',
  dangerText: '#ff6961',

  info: '#3b82f6',
  infoBg: 'rgba(59, 130, 246, 0.14)',
  infoBorder: 'rgba(96, 165, 250, 0.22)',
  infoText: '#60a5fa',

  /* ---------------------------------------------------------------- */
  /* Warehouse Map (Apple Maps Dark architectural contrast)           */
  /* ---------------------------------------------------------------- */
  mapBackground: '#080a0d',
  mapGrid: '#28303d',
  mapLine: '#2b3442',
  mapRack: '#2a313e',
  mapZoneBg: 'rgba(21, 23, 28, 0.92)',
  mapVoid: '#080a0d',
  mapFloor: '#1a1e26',
  mapUnknown: '#111419',
  mapWall: '#647082',
  mapShelfStroke: '#525e70',
  mapHudBg: 'rgba(18, 20, 26, 0.84)',
  mapHudBorder: 'rgba(255, 255, 255, 0.10)',
  mapLabelBg: 'rgba(11, 12, 15, 0.88)',

  /* ---------------------------------------------------------------- */
  /* Legacy aliases                                                   */
  /* ---------------------------------------------------------------- */
  borderSubtle: 'rgba(255, 255, 255, 0.07)',
  borderDark: '#4b5260',
  successSoft: 'rgba(48, 209, 88, 0.20)',
  warningSoft: 'rgba(255, 159, 10, 0.20)',
  dangerSoft: 'rgba(255, 69, 58, 0.20)',
  overlay: 'rgba(0, 0, 0, 0.72)',
};

/**
 * Reverse lookup from light palette hex values to semantic token names so
 * components like `<Text color={colors.textSecondary}>` resolve dynamically
 * to the active theme palette even if the caller passed a resolved hex value.
 */
export const LIGHT_HEX_TO_TOKEN: Readonly<Record<string, ColorToken>> = {
  '#121317': 'textPrimary',
  '#0f172a': 'textPrimary',
  '#45474d': 'textSecondary',
  '#475569': 'textSecondary',
  '#6a6a71': 'textMuted',
  '#64748b': 'textMuted',
  '#3279f9': 'primary',
  '#1a5cd6': 'primaryText',
  '#059669': 'success',
  '#047857': 'successText',
  '#d97706': 'warning',
  '#92400e': 'warningText',
  '#dc2626': 'danger',
  '#b91c1c': 'dangerText',
  '#0284c7': 'info',
  '#0369a1': 'infoText',
};

/**
 * Active mutable palette object. Synchronized in-place via `syncActiveColors`
 * whenever `ThemeProvider` changes the resolved scheme so pure utility helpers
 * (`zoneColor()`, etc.) always read the current scheme's tokens.
 */
export const colors: ThemeColors = { ...lightColors };

let currentResolvedScheme: ResolvedColorScheme = 'light';

export function getActiveColorScheme(): ResolvedColorScheme {
  return currentResolvedScheme;
}

export function syncActiveColors(scheme: ResolvedColorScheme): ThemeColors {
  currentResolvedScheme = scheme;
  const source = scheme === 'dark' ? darkColors : lightColors;
  Object.assign(colors, source);
  return source;
}

/** Semantic tone shared by `StatusPill`, `Badge`, and screen-level tone maps. */
export type SemanticTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** Every value in the palette, typed as a plain string for style props. */
export type ColorValue = string;
