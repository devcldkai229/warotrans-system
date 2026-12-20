import React from 'react';
import {
  StyleProp,
  StyleSheet,
  Text as RNText,
  TextProps as RNTextProps,
  TextStyle,
} from 'react-native';
import { ColorToken, LIGHT_HEX_TO_TOKEN, ThemeColors } from '../theme/colors';
import { translateNode } from '../i18n';
import { hideIds } from '../displayCode';
import { useThemeColors } from '../theme/ThemeContext';
import { TextVariant, typography } from '../theme/typography';

/**
 * A token name (`'textPrimary'`, `'primary'`) or any raw string (`'#121317'`,
 * `'rgba(15,23,42,0.7)'`).
 *
 * The `string & {}` arm keeps editor autocomplete for the tokens while still
 * accepting one-off values from a caller that already has a colour in hand.
 *
 * Token *names* resolve against `colors` at render time, so a value can be
 * passed by name and still follow the palette. `hasOwnProperty` is used rather
 * than a truthiness check so an inherited key such as `'constructor'` resolves
 * to `undefined` (fall through to the raw string) instead of leaking
 * `Object.prototype`.
 */
export type TextColor = ColorToken | (string & {});

/**
 * Resolve a `Text` `color` prop: token name first, then the literal string,
 * then the per-variant default.
 */
function resolveColor(
  color: TextColor | undefined,
  fallback: string,
  activeColors: ThemeColors,
): string {
  if (color == null) return fallback;
  if (Object.prototype.hasOwnProperty.call(activeColors, color)) {
    const token = (activeColors as Record<string, unknown>)[color];
    if (typeof token === 'string') return token;
  }
  const normalized = color.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(LIGHT_HEX_TO_TOKEN, normalized)) {
    const mappedToken = LIGHT_HEX_TO_TOKEN[normalized];
    return activeColors[mappedToken];
  }
  return color;
}

function defaultColorForVariant(variant: TextVariant, activeColors: ThemeColors): string {
  if (variant === 'label' || variant === 'caption') {
    return activeColors.textSecondary;
  }
  return activeColors.textPrimary;
}

/** A code that could not be found must not turn into a database id on the screen. */
function withoutIds(node: React.ReactNode): React.ReactNode {
  if (typeof node === 'string') return hideIds(node);
  const changes = Array.isArray(node) && node.some(child => typeof child === 'string' && hideIds(child) !== child);
  return changes ? (node as React.ReactNode[]).map(child => (typeof child === 'string' ? hideIds(child) : child)) : node;
}

export interface TextProps extends Omit<RNTextProps, 'style'> {
  /** Typographic step. Defaults to `body`. */
  variant?: TextVariant;
  /** Token name or raw colour. Defaults per variant (see `DEFAULT_COLOR`). */
  color?: TextColor;
  textAlign?: TextStyle['textAlign'];
  numberOfLines?: number;
  /** Force the monospace face. Defaults to true for `variant="code"`. */
  mono?: boolean;
  /** Use geometric display face (`Space Grotesk`). Enabled automatically for `display` and `title` unless `mono` is set. */
  display?: boolean | 'semibold' | 'bold';
  /** Weight override for the rare case a step needs more or less presence. */
  fontWeight?: TextStyle['fontWeight'];
  style?: StyleProp<TextStyle>;
  children?: React.ReactNode;
}

/**
 * The only text element new screens should import.
 *
 * Every `fontSize` in the app comes from `typography` — the scale bottoms out
 * at 12pt, so nothing an operator has to read can drop below that.
 *
 * There is deliberately **no `uppercase` prop**. Phase 0 set `textTransform:
 * 'uppercase'` with wide tracking on every eyebrow and status tag, which reads
 * as shouting on a screen an operator glances at while walking. Title Case is
 * the rule now; a label that genuinely needs emphasis gets a heavier weight.
 */
export function Text({
  variant = 'body',
  color,
  textAlign,
  numberOfLines,
  mono,
  display,
  fontWeight,
  maxFontSizeMultiplier = 1.25,
  style,
  children,
  ...rest
}: TextProps) {
  const activeColors = useThemeColors();
  const flatStyle = style ? StyleSheet.flatten(style) : undefined;
  const callerFontFamily = flatStyle?.fontFamily;
  const isMonoFromStyle = Boolean(
    callerFontFamily &&
      (callerFontFamily === typography.fontMono ||
        callerFontFamily === 'JetBrainsMono-Medium' ||
        callerFontFamily === 'JetBrainsMono-SemiBold' ||
        callerFontFamily === 'JetBrainsMono-Bold'),
  );
  const hasCustomThirdPartyFont = Boolean(
    callerFontFamily &&
      !isMonoFromStyle &&
      callerFontFamily !== typography.fontSans &&
      callerFontFamily !== typography.fontDisplaySemiBold &&
      callerFontFamily !== typography.fontDisplayBold &&
      !callerFontFamily.startsWith('Inter-') &&
      !callerFontFamily.startsWith('SpaceGrotesk-'),
  );
  const useMono = (mono ?? variant === 'code') || isMonoFromStyle;
  const useDisplay =
    !useMono &&
    (display !== undefined
      ? Boolean(display)
      : !callerFontFamily && (variant === 'display' || variant === 'title'));
  const requestedWeight = fontWeight ?? flatStyle?.fontWeight ?? typography[variant].fontWeight;
  const isBoldWeight =
    requestedWeight === '700' ||
    requestedWeight === '800' ||
    requestedWeight === '900' ||
    requestedWeight === 'bold';
  const displayFace =
    display === 'bold' || (display !== 'semibold' && (variant === 'display' || isBoldWeight))
      ? typography.displayBold
      : typography.displaySemiBold;
  const resolvedFace = useDisplay
    ? displayFace
    : hasCustomThirdPartyFont
      ? null
      : typography.resolveFontFace(useMono ? 'mono' : 'sans', requestedWeight);

  return (
    <RNText
      numberOfLines={numberOfLines}
      maxFontSizeMultiplier={maxFontSizeMultiplier}
      style={[
        typography[variant],
        { color: resolveColor(color, defaultColorForVariant(variant, activeColors), activeColors) },
        textAlign ? { textAlign } : null,
        style,
        // Applied after caller style so static Android TTF faces always pair with fontWeight '400'
        // and never trigger synthetic double-bolding or Roboto fallback.
        resolvedFace,
      ]}
      {...rest}
    >
      {withoutIds(translateNode(children) as React.ReactNode)}
    </RNText>
  );
}

/**
 * Drop-in replacement for React Native's `Text` that preserves caller styles
 * verbatim while translating text children through the active i18n dictionary.
 */
export function RawText({ style, maxFontSizeMultiplier = 1.25, children, ...rest }: RNTextProps) {
  useThemeColors();
  const flatStyle = style ? StyleSheet.flatten(style) : undefined;
  const nativeFace = typography.resolveNativeTextStyle(flatStyle);
  return (
    <RNText
      maxFontSizeMultiplier={maxFontSizeMultiplier}
      style={nativeFace ? [style, nativeFace] : style}
      {...rest}
    >
      {withoutIds(translateNode(children) as React.ReactNode)}
    </RNText>
  );
}