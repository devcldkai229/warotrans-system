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
  stem: string;
  head: string;
}

function CurvedArrowBase({
  size = 20,
  color = 'currentColor',
  strokeWidth = 1.85,
  style,
  stem,
  head,
}: DirectionalArrowProps) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" style={style}>
      <Path
        d={stem}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d={head}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing up. */
export function CurvedArrowUp(props: CurvedArrowProps) {
  return (
    <CurvedArrowBase
      {...props}
      stem="M12 19V5"
      head="M6.5 11C9.2 10.8 11.2 8.2 12 5C12.8 8.2 14.8 10.8 17.5 11"
    />
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing right. */
export function CurvedArrowRight(props: CurvedArrowProps) {
  return (
    <CurvedArrowBase
      {...props}
      stem="M5 12H19"
      head="M13 6.5C13.2 9.2 15.8 11.2 19 12C15.8 12.8 13.2 14.8 13 17.5"
    />
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing down. */
export function CurvedArrowDown(props: CurvedArrowProps) {
  return (
    <CurvedArrowBase
      {...props}
      stem="M12 5V19"
      head="M17.5 13C14.8 13.2 12.8 15.8 12 19C11.2 15.8 9.2 13.2 6.5 13"
    />
  );
}

/** Hugeicons-inspired concave curved arrowhead pointing left. */
export function CurvedArrowLeft(props: CurvedArrowProps) {
  return (
    <CurvedArrowBase
      {...props}
      stem="M19 12H5"
      head="M11 17.5C10.8 14.8 8.2 12.8 5 12C8.2 11.2 10.8 9.2 11 6.5"
    />
  );
}
