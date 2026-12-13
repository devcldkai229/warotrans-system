import React, { memo, useMemo } from 'react';
import Svg, { G, Path, Rect } from 'react-native-svg';
import type { EndpointDto, MapVersionDetailDto } from '../../api/navigationApi';
import { computeStationArchitecture } from '../mapArchitecture';
import { visualKindColor } from '../mapStyle';
import { createSvgViewport, FIT_CAMERA, type MapCamera, type MapFrame } from '../mapTransform';

interface Props {
  map: MapVersionDetailDto;
  frame: MapFrame;
  endpoints: readonly { x: number; y: number; endpoint: EndpointDto }[];
  zoom: number;
  sceneCamera?: MapCamera;
  isDark: boolean;
}

/**
 * Architectural CAD overlay drawn in world scale inside the zoomed scene:
 * OTTO-style floor docking brackets (`[ ]`) sized to the robot clearance envelope.
 */
export const StationArchitectureLayer = memo(function StationArchitectureLayer({
  map,
  frame,
  endpoints,
  zoom,
  sceneCamera = FIT_CAMERA,
  isDark,
}: Props) {
  const { dockBays } = useMemo(
    () =>
      computeStationArchitecture(map, frame, endpoints, {
        includeWallShelves: false,
      }),
    [map, frame, endpoints],
  );

  if (dockBays.length === 0) return null;

  const svgViewport = createSvgViewport(frame, sceneCamera);
  const strokeUnit = 1 / Math.sqrt(Math.max(1, zoom));

  return (
    <Svg
      width={svgViewport.width}
      height={svgViewport.height}
      viewBox={svgViewport.viewBox}
      style={{ position: 'absolute', left: svgViewport.left, top: svgViewport.top }}
      pointerEvents="none"
      accessibilityLabel="Station docking bays"
    >
      {dockBays.map(bay => {
        const hw = bay.width / 2;
        const hl = bay.length / 2;
        const arm = 0.24 * Math.min(bay.width, bay.length);
        const color = visualKindColor(bay.kind, bay.endpointType, isDark);
        const isSemanticBay =
          bay.kind === 'INBOUND' || bay.kind === 'OUTBOUND' || bay.kind === 'CHARGER';
        const bracketsPath = [
          `M${-hw + arm} ${-hl} L${-hw} ${-hl} L${-hw} ${-hl + arm}`,
          `M${hw - arm} ${-hl} L${hw} ${-hl} L${hw} ${-hl + arm}`,
          `M${-hw + arm} ${hl} L${-hw} ${hl} L${-hw} ${hl - arm}`,
          `M${hw - arm} ${hl} L${hw} ${hl} L${hw} ${hl - arm}`,
        ].join(' ');

        return (
          <G key={`bay-${bay.id}`} transform={`translate(${bay.cx} ${bay.cy}) rotate(${bay.headingDeg})`}>
            <Rect
              x={-hw}
              y={-hl}
              width={bay.width}
              height={bay.length}
              rx={2 * strokeUnit}
              fill={color}
              fillOpacity={isDark ? (isSemanticBay ? 0.05 : 0.03) : 0.03}
            />
            <Path
              d={bracketsPath}
              fill="none"
              stroke={color}
              strokeOpacity={isDark ? (isSemanticBay ? 0.78 : 0.52) : 0.38}
              strokeWidth={1.1 * strokeUnit}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </G>
        );
      })}
    </Svg>
  );
});
