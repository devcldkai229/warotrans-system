import { Platform, TextStyle } from 'react-native';

/**
 * Inter is bundled as static TTF weights (400/500/600/700, full Vietnamese
 * coverage) for Android & iOS via `expo-font`, and loaded from Google Fonts
 * (400-900) on Web so Web and Android render with near-identical typography.
 *
 * On Android/iOS, static TTF faces MUST pair with `fontWeight: '400'` so
 * native font resolution never synthetically double-bolds or falls back to
 * Roboto. Use `resolveFontFace()` or the pre-resolved tokens (`sansMedium`,
 * `monoSemiBold`, etc.) for raw `RNText` / `TextInput` styles.
 */
const fontSans = Platform.select({
  web: "'Inter', -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, sans-serif",
  default: 'Inter-Regular',
});

const fontMono = Platform.select({
  web: "'JetBrains Mono', Menlo, 'SF Mono', Consolas, 'Roboto Mono', monospace",
  default: 'JetBrainsMono-Medium',
});

/**
 * Geometric display face (`Space Grotesk`) reserved strictly for visual anchors:
 * primary tab titles, screen/sheet titles, brand wordmarks, and hero counters.
 * Static TTF weights are bundled via `expo-font` (full Vietnamese coverage), so
 * `fontWeight: '400'` prevents synthetic double-bolding on Android and web.
 */
const fontDisplaySemiBold = Platform.select({
  web: "'SpaceGrotesk-SemiBold', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif",
  default: 'SpaceGrotesk-SemiBold',
});

const fontDisplayBold = Platform.select({
  web: "'SpaceGrotesk-Bold', 'Inter', -apple-system, BlinkMacSystemFont, sans-serif",
  default: 'SpaceGrotesk-Bold',
});

const displaySemiBold: TextStyle = {
  fontFamily: fontDisplaySemiBold,
  fontWeight: '400',
};

const displayBold: TextStyle = {
  fontFamily: fontDisplayBold,
  fontWeight: '400',
};

function numericWeight(weight?: TextStyle['fontWeight']): number {
  if (weight === 'bold') return 700;
  if (weight === 'normal' || weight == null) return 400;
  const parsed = typeof weight === 'number' ? weight : parseInt(String(weight), 10);
  return Number.isFinite(parsed) ? parsed : 400;
}

export type FontKind = 'sans' | 'mono' | 'display';

/**
 * Resolve a family + weight pair into a platform-safe `TextStyle`.
 * - Web keeps CSS `fontWeight` for variable/multi-weight `Inter` & `JetBrains Mono`.
 * - Native Android/iOS maps every weight onto its bundled static `.ttf` face
 *   with `fontWeight: '400'` so Android never double-bolds or falls back to Roboto.
 */
export function resolveFontFace(kind: FontKind, weight?: TextStyle['fontWeight']): TextStyle {
  const w = numericWeight(weight);
  if (kind === 'display') {
    return w >= 700 ? displayBold : displaySemiBold;
  }
  if (Platform.OS === 'web') {
    return {
      fontFamily: kind === 'mono' ? fontMono : fontSans,
      ...(weight !== undefined ? { fontWeight: weight } : null),
    };
  }
  if (kind === 'mono') {
    const family =
      w >= 700
        ? 'JetBrainsMono-Bold'
        : w >= 600
          ? 'JetBrainsMono-SemiBold'
          : 'JetBrainsMono-Medium';
    return { fontFamily: family, fontWeight: '400' };
  }
  const family =
    w >= 700
      ? 'Inter-Bold'
      : w >= 600
        ? 'Inter-SemiBold'
        : w >= 500
          ? 'Inter-Medium'
          : 'Inter-Regular';
  return { fontFamily: family, fontWeight: '400' };
}

const KNOWN_NATIVE_FAMILIES = new Set<string | undefined>([
  undefined,
  fontSans,
  fontMono,
  fontDisplaySemiBold,
  fontDisplayBold,
  'Inter-Regular',
  'Inter-Medium',
  'Inter-SemiBold',
  'Inter-Bold',
  'JetBrainsMono-Medium',
  'JetBrainsMono-SemiBold',
  'JetBrainsMono-Bold',
  'SpaceGrotesk-SemiBold',
  'SpaceGrotesk-Bold',
]);

/**
 * Normalize an arbitrary flattened `TextStyle` on native so raw `RNText` callers
 * (`RawText`, legacy HUDs) using `typography.fontSans`/`fontMono` + `fontWeight`
 * render with the exact bundled static weight and never trigger Android Roboto fallback.
 */
export function resolveNativeTextStyle(flatStyle: Readonly<TextStyle> | null | undefined): TextStyle | null {
  if (Platform.OS === 'web') return null;
  const family = flatStyle?.fontFamily;
  if (!KNOWN_NATIVE_FAMILIES.has(family)) return null;
  if (family === fontDisplayBold || family === 'SpaceGrotesk-Bold') return displayBold;
  if (family === fontDisplaySemiBold || family === 'SpaceGrotesk-SemiBold') return displaySemiBold;
  if (
    family === fontMono ||
    family === 'JetBrainsMono-Medium' ||
    family === 'JetBrainsMono-SemiBold' ||
    family === 'JetBrainsMono-Bold'
  ) {
    const fallbackWeight =
      family === 'JetBrainsMono-Bold'
        ? '700'
        : family === 'JetBrainsMono-SemiBold'
          ? '600'
          : '500';
    return resolveFontFace('mono', flatStyle?.fontWeight ?? fallbackWeight);
  }
  const fallbackWeight =
    family === 'Inter-Bold'
      ? '700'
      : family === 'Inter-SemiBold'
        ? '600'
        : family === 'Inter-Medium'
          ? '500'
          : '400';
  return resolveFontFace('sans', flatStyle?.fontWeight ?? fallbackWeight);
}

const sansRegular: TextStyle = resolveFontFace('sans', '400');
const sansMedium: TextStyle = resolveFontFace('sans', '500');
const sansSemiBold: TextStyle = resolveFontFace('sans', '600');
const sansBold: TextStyle = resolveFontFace('sans', '700');
const monoMedium: TextStyle = resolveFontFace('mono', '500');
const monoSemiBold: TextStyle = resolveFontFace('mono', '600');
const monoBold: TextStyle = resolveFontFace('mono', '700');

/**
 * Type scale.
 *
 * RULE: nothing below 12pt. Body copy is 14pt and titles are 16pt+ because the
 * app is read at arm's length on a handheld, in bad light, by someone walking.
 * `code` is the one monospaced step — IDs, barcodes and telemetry values — and
 * it sits at 12pt so it never becomes the smallest thing on screen.
 *
 * Legacy screens still declare their own `fontSize` inline; they migrate to the
 * `Text` primitive in later phases.
 */
const typeScale = {
  /** Screen-level statement. One per screen, never two. */
  display: {
    fontSize: 24,
    lineHeight: 30,
    fontWeight: '700',
  },
  /** Section title / modal title. */
  title: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '600',
  },
  /** Card heading, header title. */
  headline: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: '600',
  },
  /** Default paragraph text. */
  body: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '400',
  },
  /** Body that carries meaning the operator must not skim past. */
  bodyMedium: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '500',
  },
  /** Field labels, control labels, section eyebrows. */
  label: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
  },
  /** Supporting text: timestamps, hints, metadata. */
  caption: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '400',
  },
  /** Monospaced identifiers: barcodes, endpoint codes, telemetry. */
  code: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
  },
} satisfies Record<string, TextStyle>;

export const typography = {
  fontSans,
  fontMono,
  fontDisplaySemiBold,
  fontDisplayBold,
  sansRegular,
  sansMedium,
  sansSemiBold,
  sansBold,
  monoMedium,
  monoSemiBold,
  monoBold,
  displaySemiBold,
  displayBold,
  resolveFontFace,
  resolveNativeTextStyle,
  ...typeScale,
};

/** The typographic step a `<Text variant="...">` renders. */
export type TextVariant = keyof typeof typeScale;

/** Alias kept for callers that think in "type scale" rather than "text". */
export type TypographyVariant = TextVariant;

export type TypeScale = typeof typeScale;
