import React, { memo, useEffect, useMemo, useRef } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, G, Path, Rect } from 'react-native-svg';
import type { MapVersionDetailDto } from '../../api/navigationApi';
import { EASE_OUT } from '../../motion';
import { ThemeColors } from '../../theme/colors';
import { ThemeShadows } from '../../theme/shadows';
import { useTheme, useThemedStyles } from '../../theme/ThemeContext';
import type { RobotResponse } from '../../types/contracts';
import { Text } from '../../ui';
import type { MapCameraController } from '../hooks/useMapCamera';
import {
  ROBOT_TAG_GAP,
  ROBOT_TAG_HEIGHT,
  ROBOT_TAG_WIDTH,
  resolveRobotTagPlacements,
  robotFootprintPx,
  type RobotTagPlacement,
} from '../mapArchitecture';
import { mapHeading } from '../mapModel';
import { ROBOT_COLOR } from '../mapStyle';
import { mapRobotState, type MapUpdateMode } from '../mapTelemetry';
import { createSvgViewport, worldToBase, type MapFrame, type MapPoint } from '../mapTransform';

const IS_WEB = Platform.OS === 'web';
const TELEPORT_SNAP_PX = 80;
const AnimatedG = Animated.createAnimatedComponent(G);
const AnimatedCircle = Animated.createAnimatedComponent(Circle);

interface Props {
  map: MapVersionDetailDto;
  frame: MapFrame;
  robots: RobotResponse[];
  camera: MapCameraController;
  selected: string;
  now: number;
  active?: boolean;
  reducedMotion?: boolean;
  updateMode?: MapUpdateMode;
  onSelect: (code: string) => void;
}

/**
 * Deterministic UI-thread pose interpolation shared by both the SVG robot sprite
 * and its screen-space tap hitbox + tracking pill so they glide in 1:1 lockstep.
 */
function useInterpolatedRobotPose(
  x: number,
  y: number,
  headingDeg: number,
  updateMode: MapUpdateMode,
  reducedMotion: boolean,
) {
  const xSV = useSharedValue(x);
  const ySV = useSharedValue(y);
  const headingSV = useSharedValue(headingDeg);

  const prevPosRef = useRef({ x, y });
  const prevHeadingRef = useRef(headingDeg);
  const unwrappedHeadingRef = useRef(headingDeg);
  const mountedRef = useRef(false);

  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      prevPosRef.current = { x, y };
      prevHeadingRef.current = headingDeg;
      unwrappedHeadingRef.current = headingDeg;
      xSV.value = x;
      ySV.value = y;
      headingSV.value = headingDeg;
      return;
    }

    let delta = ((headingDeg - prevHeadingRef.current + 540) % 360) - 180;
    if (delta === -180) delta = 180;
    unwrappedHeadingRef.current += delta;
    prevHeadingRef.current = headingDeg;

    const dist = Math.hypot(x - prevPosRef.current.x, y - prevPosRef.current.y);
    prevPosRef.current = { x, y };

    if (reducedMotion || dist > TELEPORT_SNAP_PX) {
      cancelAnimation(xSV);
      cancelAnimation(ySV);
      cancelAnimation(headingSV);
      xSV.value = x;
      ySV.value = y;
      headingSV.value = unwrappedHeadingRef.current;
      return;
    }

    const isLive = updateMode === 'live';
    const posDuration = isLive ? 220 : 450;
    const posEasing = isLive ? Easing.linear : EASE_OUT;
    xSV.value = withTiming(x, { duration: posDuration, easing: posEasing });
    ySV.value = withTiming(y, { duration: posDuration, easing: posEasing });
    headingSV.value = withTiming(unwrappedHeadingRef.current, {
      duration: Math.min(posDuration, 260),
      easing: EASE_OUT,
    });
  }, [x, y, headingDeg, updateMode, reducedMotion, xSV, ySV, headingSV]);

  useEffect(
    () => () => {
      cancelAnimation(xSV);
      cancelAnimation(ySV);
      cancelAnimation(headingSV);
    },
    [xSV, ySV, headingSV],
  );

  return { xSV, ySV, headingSV };
}

interface RobotChassisSpriteProps {
  point: MapPoint;
  heading: number;
  tone: string;
  isSelected: boolean;
  isError: boolean;
  isExecuting: boolean;
  lastReported: boolean;
  w: number;
  l: number;
  hw: number;
  hl: number;
  noseH: number;
  noseW: number;
  strokeUnit: number;
  chassisFill: string;
  chassisStroke: string;
  deckFill: string;
  deckStroke: string;
  isDark: boolean;
  active: boolean;
  reducedMotion: boolean;
  updateMode: MapUpdateMode;
}

const RobotChassisSprite = memo(function RobotChassisSprite({
  point,
  heading,
  tone,
  isSelected,
  isError,
  isExecuting,
  lastReported,
  w,
  l,
  hw,
  hl,
  noseH,
  noseW,
  strokeUnit,
  chassisFill,
  chassisStroke,
  deckFill,
  deckStroke,
  isDark,
  active,
  reducedMotion,
  updateMode,
}: RobotChassisSpriteProps) {
  const { xSV, ySV, headingSV } = useInterpolatedRobotPose(
    point.x,
    point.y,
    heading,
    updateMode,
    reducedMotion,
  );

  const shouldPulse = active && !reducedMotion && !lastReported && (isExecuting || isError || isSelected);
  const pulse = useSharedValue(0);

  useEffect(() => {
    cancelAnimation(pulse);
    if (!shouldPulse) {
      pulse.value = 0;
      return;
    }
    pulse.value = 0;
    pulse.value = withRepeat(
      withTiming(1, {
        duration: isError ? 1400 : 2100,
        easing: Easing.out(Easing.cubic),
      }),
      -1,
      false,
    );
    return () => cancelAnimation(pulse);
  }, [shouldPulse, isError, pulse]);

  const posAnimatedProps = useAnimatedProps(
    () => {
      const m = [1, 0, 0, 1, xSV.value, ySV.value];
      return IS_WEB ? ({ transform: m } as any) : ({ matrix: m } as any);
    },
    IS_WEB ? [xSV, ySV] : undefined,
  );

  const rotAnimatedProps = useAnimatedProps(
    () => {
      const rad = (headingSV.value * Math.PI) / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      const m = [c, s, -s, c, 0, 0];
      return IS_WEB ? ({ transform: m } as any) : ({ matrix: m } as any);
    },
    IS_WEB ? [headingSV] : undefined,
  );

  const pulseBaseR = l * (isSelected ? 0.68 : 0.56);
  const pulseMaxR = l * (isSelected ? 1.05 : 0.96);
  const pulseAnimatedProps = useAnimatedProps(
    () => ({
      r: pulseBaseR + (pulseMaxR - pulseBaseR) * pulse.value,
      opacity: (1 - pulse.value) * (isError ? 0.44 : isDark ? 0.34 : 0.28),
    }),
    IS_WEB ? [pulse, pulseBaseR, pulseMaxR, isError, isDark] : undefined,
  );

  const haloColor = isError ? ROBOT_COLOR.ERROR : tone;

  return (
    <AnimatedG animatedProps={posAnimatedProps}>
      {shouldPulse ? (
        <AnimatedCircle
          cx={0}
          cy={0}
          fill={haloColor}
          animatedProps={pulseAnimatedProps}
        />
      ) : null}
      <Circle
        r={pulseBaseR}
        fill={haloColor}
        opacity={isSelected ? (isDark ? 0.24 : 0.2) : isDark ? 0.13 : 0.12}
      />
      {isSelected ? (
        <Circle
          r={l * 0.68}
          fill="none"
          stroke={tone}
          strokeWidth={1.35 * strokeUnit}
          strokeDasharray={`${3 * strokeUnit} ${2.2 * strokeUnit}`}
        />
      ) : isError ? (
        <Circle
          r={l * 0.65}
          fill="none"
          stroke={ROBOT_COLOR.ERROR}
          strokeWidth={1.35 * strokeUnit}
        />
      ) : null}
      <AnimatedG animatedProps={rotAnimatedProps}>
        <Path
          d={`M0 ${-hl - noseH} L${noseW} ${-hl - 0.5} L${-noseW} ${-hl - 0.5} Z`}
          fill={tone}
        />
        <Rect
          x={-hw}
          y={-hl}
          width={w}
          height={l}
          rx={w * 0.24}
          fill={chassisFill}
          stroke={lastReported ? tone : chassisStroke}
          strokeWidth={1.35 * strokeUnit}
          strokeDasharray={
            lastReported ? `${2.5 * strokeUnit} ${1.8 * strokeUnit}` : undefined
          }
        />
        <Rect
          x={-hw * 0.82}
          y={-hl + l * 0.04}
          width={w * 0.82}
          height={l * 0.18}
          rx={l * 0.07}
          fill={tone}
        />
        <Rect
          x={-w * 0.3}
          y={-l * 0.16}
          width={w * 0.6}
          height={l * 0.46}
          rx={w * 0.12}
          fill={deckFill}
          stroke={deckStroke}
          strokeWidth={0.75 * strokeUnit}
        />
        <Rect
          x={-w * 0.15}
          y={l * 0.03}
          width={w * 0.3}
          height={l * 0.1}
          rx={l * 0.04}
          fill={tone}
          opacity={0.45}
        />
      </AnimatedG>
    </AnimatedG>
  );
});

interface RobotInteractiveOverlayProps {
  robot: RobotResponse;
  point: MapPoint;
  heading: number;
  halfLength: number;
  tone: string;
  isSelected: boolean;
  stateLabel: string;
  camera: MapCameraController;
  hitSize: number;
  placement: RobotTagPlacement;
  tagWidth: number;
  reducedMotion: boolean;
  updateMode: MapUpdateMode;
  onSelect: (code: string) => void;
}

const RobotInteractiveOverlay = memo(function RobotInteractiveOverlay({
  robot,
  point,
  heading,
  halfLength,
  tone,
  isSelected,
  stateLabel,
  camera,
  hitSize,
  placement,
  tagWidth,
  reducedMotion,
  updateMode,
  onSelect,
}: RobotInteractiveOverlayProps) {
  const styles = useThemedStyles(createStyles);
  const { zoom, x: camX, y: camY } = camera;
  const { xSV, ySV } = useInterpolatedRobotPose(
    point.x,
    point.y,
    heading,
    updateMode,
    reducedMotion,
  );

  const hitPos = useAnimatedStyle(
    () => {
      const z = zoom.get();
      return {
        transform: [
          { translateX: xSV.value * z + camX.get() - hitSize / 2 },
          { translateY: ySV.value * z + camY.get() - hitSize / 2 },
        ],
      };
    },
    IS_WEB ? [xSV, ySV, zoom, camX, camY, hitSize] : undefined,
  );

  const tagPos = useAnimatedStyle(
    () => {
      const z = zoom.get();
      const cx = xSV.value * z + camX.get();
      const cy = ySV.value * z + camY.get();
      const r = (halfLength + 2) * z;

      let tx = cx - ROBOT_TAG_WIDTH / 2;
      let ty = cy + r + ROBOT_TAG_GAP;

      if (placement === 'above') {
        ty = cy - r - ROBOT_TAG_GAP - ROBOT_TAG_HEIGHT;
      } else if (placement === 'right') {
        tx = cx + r + ROBOT_TAG_GAP + tagWidth / 2 - ROBOT_TAG_WIDTH / 2;
        ty = cy - ROBOT_TAG_HEIGHT / 2;
      } else if (placement === 'left') {
        tx = cx - r - ROBOT_TAG_GAP - tagWidth / 2 - ROBOT_TAG_WIDTH / 2;
        ty = cy - ROBOT_TAG_HEIGHT / 2;
      } else if (placement === 'below-far') {
        ty = cy + r + ROBOT_TAG_GAP + ROBOT_TAG_HEIGHT + 4;
      } else if (placement === 'above-far') {
        ty = cy - r - ROBOT_TAG_GAP - ROBOT_TAG_HEIGHT * 2 - 4;
      }

      return {
        transform: [{ translateX: tx }, { translateY: ty }],
      };
    },
    IS_WEB
      ? [xSV, ySV, halfLength, zoom, camX, camY, placement, tagWidth]
      : undefined,
  );

  return (
    <>
      <Animated.View
        pointerEvents="box-none"
        style={[
          { position: 'absolute', left: 0, top: 0, width: hitSize, height: hitSize },
          hitPos,
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Robot ${robot.code}, ${robot.status}, ${stateLabel}`}
          accessibilityState={{ selected: isSelected }}
          onPress={() => {
            if (Date.now() - camera.lastGestureAt > 200) onSelect(robot.code);
          }}
          style={({ pressed }) => [styles.hit, pressed && styles.hitPressed]}
        />
      </Animated.View>

      <Animated.View
        pointerEvents="box-none"
        style={[styles.tagAnchor, isSelected && styles.tagAnchorSelected, tagPos]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Robot ${robot.code}, ${robot.status}, ${stateLabel}`}
          accessibilityState={{ selected: isSelected }}
          hitSlop={6}
          onPress={() => {
            if (Date.now() - camera.lastGestureAt > 200) onSelect(robot.code);
          }}
          style={({ pressed }) => [
            styles.tag,
            styles.tagDefault,
            isSelected && styles.tagSelected,
            pressed && styles.hitPressed,
          ]}
        >
          <View
            style={[
              styles.tagDot,
              { backgroundColor: tone },
            ]}
          />
          <Text
            variant="caption"
            fontWeight="700"
            numberOfLines={1}
            maxFontSizeMultiplier={1.2}
            style={[styles.tagText, isSelected && styles.tagTextSelected]}
          >
            {robot.code}
          </Text>
        </Pressable>
      </Animated.View>
    </>
  );
});

/**
 * OTTO-inspired top-down AMR sprite rendered in real-world scale (`0.26m × 0.32m`) inside the
 * zoomed camera scene, paired with a screen-sized tap target and crisp tracking code pill.
 */
export function RobotLayer({
  map,
  frame,
  robots,
  camera,
  selected,
  now,
  active = true,
  reducedMotion = false,
  updateMode = 'polling',
  onSelect,
}: Props) {
  const { colors, isDark } = useTheme();
  const footprint = useMemo(() => robotFootprintPx(map, frame), [map, frame]);

  const entries = useMemo(
    () =>
      robots
        .filter(robot => robot.currentMapVersionId === map.id && robot.isOnline)
        .flatMap(robot => {
          const state = mapRobotState(robot, map, now, updateMode);
          const point = worldToBase({ x: robot.poseX, y: robot.poseY }, map, frame);
          if (!state.showPose || !point) return [];
          const tone = state.lastReported
            ? colors.textMuted
            : ROBOT_COLOR[robot.status] ?? colors.primary;
          return [
            {
              robot,
              point,
              state,
              tone,
              isSelected: selected === robot.code,
              isError: robot.status === 'ERROR',
              isExecuting: robot.status === 'EXECUTING',
              heading: mapHeading(robot.poseYaw, map.originYaw, frame.rotated),
            },
          ];
        }),
    [robots, map, frame, now, updateMode, selected, colors.textMuted, colors.primary],
  );

  const w = footprint.width;
  const l = footprint.length;
  const hw = w / 2;
  const hl = l / 2;

  const tagLayouts = useMemo(
    () =>
      resolveRobotTagPlacements(
        entries.map(({ robot, point, isSelected }) => ({
          id: robot.id,
          code: robot.code,
          x: point.x,
          y: point.y,
          isSelected,
        })),
        hl,
        camera.settledZoom,
      ),
    [entries, hl, camera.settledZoom],
  );

  if (entries.length === 0) return null;

  const svgViewport = createSvgViewport(frame, camera.sceneCamera);
  const noseH = Math.max(3, l * 0.24);
  const noseW = Math.max(2.6, w * 0.24);
  const strokeUnit = 1 / Math.sqrt(Math.max(1, camera.settledZoom));
  const hitSize = Math.min(96, Math.max(48, Math.round(l * camera.settledZoom)));

  const chassisFill = isDark ? '#edf1f7' : '#1e293b';
  const chassisStroke = isDark ? '#090b10' : '#ffffff';
  const deckFill = isDark ? '#cfd8e5' : '#334155';
  const deckStroke = isDark ? '#8a96a8' : '#475569';

  return (
    <>
      <Animated.View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { transformOrigin: '0px 0px' }, camera.sceneStyle]}
      >
        <Svg
          width={svgViewport.width}
          height={svgViewport.height}
          viewBox={svgViewport.viewBox}
          style={{ position: 'absolute', left: svgViewport.left, top: svgViewport.top }}
          pointerEvents="none"
          accessibilityLabel="Live robots"
        >
          {entries.map(({ robot, point, tone, isSelected, isError, isExecuting, state, heading }) => (
            <RobotChassisSprite
              key={`chassis-${robot.id}`}
              point={point}
              heading={heading}
              tone={tone}
              isSelected={isSelected}
              isError={isError}
              isExecuting={isExecuting}
              lastReported={state.lastReported}
              w={w}
              l={l}
              hw={hw}
              hl={hl}
              noseH={noseH}
              noseW={noseW}
              strokeUnit={strokeUnit}
              chassisFill={chassisFill}
              chassisStroke={chassisStroke}
              deckFill={deckFill}
              deckStroke={deckStroke}
              isDark={isDark}
              active={active}
              reducedMotion={reducedMotion}
              updateMode={updateMode}
            />
          ))}
        </Svg>
      </Animated.View>

      <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
        {entries.map(({ robot, point, heading, tone, isSelected, state }) => {
          const layout = tagLayouts[robot.id];
          return (
            <RobotInteractiveOverlay
              key={robot.id}
              robot={robot}
              point={point}
              heading={heading}
              halfLength={hl}
              tone={tone}
              isSelected={isSelected}
              stateLabel={state.label}
              camera={camera}
              hitSize={hitSize}
              placement={layout?.placement ?? 'below'}
              tagWidth={layout?.tagWidth ?? ROBOT_TAG_WIDTH}
              reducedMotion={reducedMotion}
              updateMode={updateMode}
              onSelect={onSelect}
            />
          );
        })}
      </View>
    </>
  );
}

const createStyles = (colors: ThemeColors, _shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    hit: { flex: 1, borderRadius: 24 },
    hitPressed: { opacity: 0.78, transform: [{ scale: 0.96 }] },
    tagAnchor: {
      position: 'absolute',
      left: 0,
      top: 0,
      width: ROBOT_TAG_WIDTH,
      alignItems: 'center',
    },
    tagAnchorSelected: {
      zIndex: 2,
    },
    tag: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4.5,
      paddingHorizontal: 6.5,
      paddingVertical: 2,
      borderRadius: 999,
      borderWidth: 1,
    },
    tagDefault: {
      backgroundColor: colors.mapLabelBg,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.12)' : colors.mapHudBorder,
    },
    tagSelected: {
      backgroundColor: isDark ? '#F3F4F6' : '#18191B',
      borderColor: isDark ? '#FFFFFF' : 'rgba(255, 255, 255, 0.16)',
      shadowColor: '#000000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: isDark ? 0.36 : 0.18,
      shadowRadius: 4,
      elevation: 3,
    },
    tagDot: { width: 4.5, height: 4.5, borderRadius: 2.25 },
    tagText: {
      fontSize: 9.5,
      lineHeight: 12,
      fontVariant: ['tabular-nums'],
      letterSpacing: 0.15,
      color: colors.textPrimary,
    },
    tagTextSelected: { color: isDark ? '#111317' : '#FFFFFF' },
  });
