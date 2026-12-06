import React from 'react';
import type { SvgProps } from 'react-native-svg';
import Svg, { Path } from 'react-native-svg';

export interface CurvedArrowProps {
  size?: number;
  color?: string;
  strokeWidth?: number;
  style?: SvgProps['style'];
}

interface DirectionalArrowProps extends CurvedArrowProps {
  stem?: string;
  head: string;
  defaultSize?: number;
  defaultStrokeWidth?: number;
}

function CurvedGlyphBase({
  size,
  color = 'currentColor',
  strokeWidth,
  style,
  stem,
  head,
  defaultSize = 20,
  defaultStrokeWidth = 2.35,
}: DirectionalArrowProps) {
  const resolvedSize = size ?? defaultSize;
  const resolvedStroke = strokeWidth ?? defaultStrokeWidth;
  return (
    <Svg width={resolvedSize} height={resolvedSize} viewBox="0 0 24 24" fill="none" style={style}>
      {stem ? (
        <Path
          d={stem}
          stroke={color}
          strokeWidth={resolvedStroke}
          strokeLinecap="butt"
          strokeLinejoin="bevel"
        />
      ) : null}
      <Path
        d={head}
        stroke={color}
        strokeWidth={resolvedStroke}
        strokeLinecap="butt"
        strokeLinejoin="bevel"
      />
    </Svg>
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing up, with square-cut ends. */
export function CurvedArrowUp(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      stem="M12 22V3.4"
      head="M3.8 12.2C8.0 11.6 10.7 8.1 12 2.6C13.3 8.1 16.0 11.6 20.2 12.2"
    />
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing right, with square-cut ends. */
export function CurvedArrowRight(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      stem="M2 12H20.6"
      head="M11.8 3.8C12.4 8.0 15.9 10.7 21.4 12C15.9 13.3 12.4 16.0 11.8 20.2"
    />
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing down, with square-cut ends. */
export function CurvedArrowDown(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      stem="M12 2V20.6"
      head="M20.2 11.8C16.0 12.4 13.3 15.9 12 21.4C10.7 15.9 8.0 12.4 3.8 11.8"
    />
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing left, with square-cut ends. */
export function CurvedArrowLeft(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      stem="M22 12H3.4"
      head="M12.2 20.2C11.6 16.0 8.1 13.3 2.6 12C8.1 10.7 11.6 8.0 12.2 3.8"
    />
  );
}

/** Hark-style concave curved disclosure chevron pointing right, with bold square-cut strokes. */
export function CurvedChevronRight(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      defaultSize={16}
      defaultStrokeWidth={2.7}
      head="M8.2 4.2C8.8 8.2 12.1 10.8 16.4 12C12.1 13.2 8.8 15.8 8.2 19.8"
    />
  );
}

/** Hark-style concave curved disclosure chevron pointing left, with bold square-cut strokes. */
export function CurvedChevronLeft(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      defaultSize={16}
      defaultStrokeWidth={2.7}
      head="M15.8 19.8C15.2 15.8 11.9 13.2 7.6 12C11.9 10.8 15.2 8.2 15.8 4.2"
    />
  );
}

/** Hark-style concave curved disclosure chevron pointing down, with bold square-cut strokes. */
export function CurvedChevronDown(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      defaultSize={16}
      defaultStrokeWidth={2.7}
      head="M19.8 8.2C15.8 8.8 13.2 12.1 12 16.4C10.8 12.1 8.2 8.8 4.2 8.2"
    />
  );
}

/** Hark-style concave curved disclosure chevron pointing up, with bold square-cut strokes. */
export function CurvedChevronUp(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      defaultSize={16}
      defaultStrokeWidth={2.7}
      head="M4.2 15.8C8.2 15.2 10.8 11.9 12 7.6C13.2 11.9 15.8 15.2 19.8 15.8"
    />
  );
}

/** Square-cut plus glyph (`strokeLinecap="butt"`) matching the sharp industrial icon language. */
export function SharpPlus({
  size = 20,
  color = 'currentColor',
  strokeWidth = 2.25,
  style,
}: CurvedArrowProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
      <Path
        d="M12 4.5V19.5M4.5 12H19.5"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="butt"
      />
    </Svg>
  );
}

/** Square-cut minus glyph (`strokeLinecap="butt"`) paired with `SharpPlus`. */
export function SharpMinus({
  size = 20,
  color = 'currentColor',
  strokeWidth = 2.25,
  style,
}: CurvedArrowProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
      <Path
        d="M4.5 12H19.5"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="butt"
      />
    </Svg>
  );
}
