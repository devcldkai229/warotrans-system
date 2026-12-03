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
  defaultStrokeWidth = 2.15,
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
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : null}
      <Path
        d={head}
        stroke={color}
        strokeWidth={resolvedStroke}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing up. */
export function CurvedArrowUp(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      stem="M12 20V4"
      head="M5.5 11.8C8.8 11.4 11 8.4 12 4C13 8.4 15.2 11.4 18.5 11.8"
    />
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing right. */
export function CurvedArrowRight(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      stem="M4 12H20"
      head="M12.2 5.5C12.6 8.8 15.6 11 20 12C15.6 13 12.6 15.2 12.2 18.5"
    />
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing down. */
export function CurvedArrowDown(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      stem="M12 4V20"
      head="M18.5 12.2C15.2 12.6 13 15.6 12 20C11 15.6 8.8 12.6 5.5 12.2"
    />
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing left. */
export function CurvedArrowLeft(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      stem="M20 12H4"
      head="M11.8 18.5C11.4 15.2 8.4 13 4 12C8.4 11 11.4 8.8 11.8 5.5"
    />
  );
}

/** Hark-style concave curved disclosure chevron pointing right. */
export function CurvedChevronRight(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      defaultSize={16}
      defaultStrokeWidth={2.35}
      head="M9.2 5.5C9.7 8.8 12.4 11 15.8 12C12.4 13 9.7 15.2 9.2 18.5"
    />
  );
}

/** Hark-style concave curved disclosure chevron pointing left. */
export function CurvedChevronLeft(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      defaultSize={16}
      defaultStrokeWidth={2.35}
      head="M14.8 18.5C14.3 15.2 11.6 13 8.2 12C11.6 11 14.3 8.8 14.8 5.5"
    />
  );
}

/** Hark-style concave curved disclosure chevron pointing down. */
export function CurvedChevronDown(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      defaultSize={16}
      defaultStrokeWidth={2.35}
      head="M18.5 9.2C15.2 9.7 13 12.4 12 15.8C11 12.4 8.8 9.7 5.5 9.2"
    />
  );
}

/** Hark-style concave curved disclosure chevron pointing up. */
export function CurvedChevronUp(props: CurvedArrowProps) {
  return (
    <CurvedGlyphBase
      {...props}
      defaultSize={16}
      defaultStrokeWidth={2.35}
      head="M5.5 14.8C8.8 14.3 11 11.6 12 8.2C13 11.6 15.2 14.3 18.5 14.8"
    />
  );
}
