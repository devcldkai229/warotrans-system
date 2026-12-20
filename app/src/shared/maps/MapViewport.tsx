import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type PointerEvent,
  type ViewStyle,
} from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import Svg, { Circle, Defs, Pattern, Rect } from 'react-native-svg';
import {
  AlertTriangle,
  BatteryMedium,
  Bot,
  ChevronDown,
  Focus,
  Grid3X3,
  Layers,
  MapPin,
  Navigation,
  Route,
  Scan,
  Tag,
  X,
} from 'lucide-react-native';
import type { EndpointDto, MapVersionDetailDto } from '../api/navigationApi';
import type { RobotResponse } from '../types/contracts';
import { useAuth } from '../../features/auth/authContext';
import { ROLES, sessionIs } from '../auth/roles';
import { formatBattery } from '../formatBattery';
import { t, translateText } from '../i18n';
import { EASE_OUT } from '../motion';
import { ThemeColors } from '../theme/colors';
import { radii } from '../theme/radii';
import { ThemeShadows } from '../theme/shadows';
import { useTheme, useThemedStyles } from '../theme/ThemeContext';
import { typography } from '../theme/typography';
import { Button, SegmentedControl, Text, ToggleSwitch } from '../ui';
import { BottomSheet } from '../ui/BottomSheet';
import { triggerHaptic } from '../utils/haptics';
import { worldToMapPercent } from '../utils/mapCoordinates';
import { EndpointIcon, EndpointTile } from './EndpointGlyph';
import { EndpointFloatingSheet } from './EndpointFloatingSheet';
import { RobotFloatingSheet } from './RobotFloatingSheet';
import { useMapCamera } from './hooks/useMapCamera';
import { useMapEnvironment } from './hooks/useMapEnvironment';
import { useLiveRobots } from './hooks/useLiveRobots';
import { useMapJobTrail } from './hooks/useMapJobTrail';
import { useMapPreviewSource } from './hooks/useMapPreviewSource';
import { useMapTraffic } from './hooks/useMapTraffic';
import { BaseMapLayer } from './layers/BaseMapLayer';
import { GridLabels } from './layers/GridLabels';
import { InfrastructureLayer } from './layers/InfrastructureLayer';
import { RobotLayer } from './layers/RobotLayer';
import { StationArchitectureLayer } from './layers/StationArchitectureLayer';
import { MapAnchor } from './MapAnchor';
import {
  MapCameraCluster,
  MapControl,
  MapOrientationBox,
  MapToolCluster,
  MapTopStatusPill,
} from './MapHud';
import { MapLegendContent } from './MapLegendSheet';
import { robotFootprintPx } from './mapArchitecture';
import { polygonCentroid, type MapInspectTarget } from './mapHitTest';
import {
  endpointJobRole,
  endpointPriority,
  selectKeyAreaWatermarks,
  selectVisibleEndpointLabels,
  zoneShortBadge,
  type MapJobContext,
} from './mapLabels';
import { findMapModel, spacedLocations } from './mapModel';
import { zoneColor, zoneLabel } from './mapPresentation';
import {
  JOB_HIGHLIGHT_COLOR,
  LANE_BLUE,
  ZONE_DESCRIPTION,
} from './mapStyle';
import { buildJobMovement } from './mapTrails';
import {
  mapRobotState,
  mapUpdateLabel,
  sampleAgeLabel,
  type MapUpdateMode,
} from './mapTelemetry';
import {
  baseToWorld,
  createMapFrame,
  screenToWorld,
  worldToBase,
  type MapFrame,
  type MapPoint,
} from './mapTransform';

interface Props {
  active?: boolean;
  map: MapVersionDetailDto;
  robots: RobotResponse[];
  selectedRobot: string;
  onSelectRobot: (code: string) => void;
  /** The selected robot's current Job, shown in its details sheet instead of the generic Job link. */
  robotJobCard?: React.ReactNode;
  contentInsets?: { top: number; bottom: number };
  title?: string;
  updateMode?: MapUpdateMode;
  showHeader?: boolean;
  fullBleed?: boolean;
  jobContext?: MapJobContext;
  compact?: boolean;
  /** Given when the user may localize robots (robot.localize): adds "Localize Robot Here" to the robot panel. */
  onLocalizeRobot?: (robotId: string, endpointId: string) => Promise<void>;
  /** Pick mode: tapping a station hands it to the caller instead of opening its detail panel. */
  onPickEndpoint?: (endpoint: EndpointDto) => void;
  /** Given when the user may manually drive robots (robot.manual.drive). */
  onManualDrive?: (robotId: string) => void;
  /** Opens the warehouse hazard report screen, optionally pre-selecting a tapped zone or lane. */
  onReportHazard?: (preset?: { locationKind: 'edge' | 'zone' | 'endpoint'; locationId: string }) => void;
  /** Bottom offset for the non-modal floating endpoint inspection card. */
  floatingSheetBottom?: number;
  /** Notifies the host screen when the non-modal endpoint card opens/closes so bottom cards do not stack. */
  onEndpointSheetOpenChange?: (open: boolean) => void;
}

type LayerKey = 'stations' | 'labels' | 'zones' | 'lanes' | 'paths' | 'grid' | 'scan';

interface LayerItemConfig {
  key: LayerKey;
  label: string;
  icon: React.ComponentType<{ size: number; color: string }>;
}

const LAYER_ITEMS: readonly LayerItemConfig[] = [
  { key: 'stations', label: 'Stations & Docks', icon: MapPin },
  { key: 'labels', label: 'Labels & Identifiers', icon: Tag },
  { key: 'zones', label: 'Operational Zones', icon: Layers },
  { key: 'lanes', label: 'Lane Directions', icon: Navigation },
  { key: 'paths', label: 'Job Route & Paths', icon: Route },
  { key: 'grid', label: '1m Metric Grid', icon: Grid3X3 },
  { key: 'scan', label: 'SLAM Occupancy Scan', icon: Scan },
];

const PRESET_OPTIONS = [
  { label: 'Operations', value: 'operations' },
  { label: 'Minimal', value: 'minimal' },
  { label: 'SLAM / Grid', value: 'technical' },
] as const;

const MAX_ENDPOINT_SCALE = 2.6;
/** A robot pushes labels aside only after it moved this far on screen; labels do not need every pose. */
const LABEL_OBSTACLE_STEP_PX = 6;

/** The same array until a point moved at least `stepPx`. */
function useSettledPoints(points: MapPoint[], stepPx: number): MapPoint[] {
  const ref = useRef(points);
  const prev = ref.current;
  if (
    prev !== points
    && (prev.length !== points.length
      || points.some((p, i) => Math.hypot(p.x - prev[i].x, p.y - prev[i].y) >= stepPx))
  ) {
    ref.current = points;
  }
  return ref.current;
}

const WEB_HUD_GLASS_STYLE: ViewStyle | null =
  Platform.OS === 'web'
    ? ({
        backdropFilter: 'blur(20px) saturate(170%)',
        WebkitBackdropFilter: 'blur(20px) saturate(170%)',
      } as unknown as ViewStyle)
    : null;

function AnimatedInspectCard({
  reducedMotion,
  style,
  children,
}: {
  reducedMotion: boolean;
  style: ViewStyle[];
  children: React.ReactNode;
}) {
  const opacity = useSharedValue(0);
  const translateY = useSharedValue(reducedMotion ? 0 : 12);

  useEffect(() => {
    opacity.value = withTiming(1, {
      duration: reducedMotion ? 100 : 180,
      easing: EASE_OUT,
    });
    if (!reducedMotion) {
      translateY.value = withTiming(0, { duration: 180, easing: EASE_OUT });
    }
  }, [reducedMotion, opacity, translateY]);

  const animStyle = useAnimatedStyle(
    () => ({
      opacity: opacity.value,
      transform: [{ translateY: translateY.value }],
    }),
    Platform.OS === 'web' ? [opacity, translateY] : undefined,
  );

  return <Animated.View style={[...style, animStyle]}>{children}</Animated.View>;
}

function SheetContainer({
  inline,
  onClose,
  accessibilityLabel,
  children,
}: {
  inline: boolean;
  onClose: () => void;
  accessibilityLabel: string;
  children: React.ReactNode;
}) {
  const styles = useThemedStyles(createStyles);
  if (!inline) {
    return (
      <BottomSheet onClose={onClose} accessibilityLabel={accessibilityLabel} autoHeight={true}>
        {children}
      </BottomSheet>
    );
  }
  return (
    <View style={styles.inlineSheetBackdrop}>
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={onClose}
        accessibilityRole="button"
        accessibilityLabel={`Dismiss ${accessibilityLabel}`}
      />
      <View style={styles.inlineSheetCard} accessibilityViewIsModal>
        {children}
      </View>
    </View>
  );
}

/** Shared presentation only: screens own API, auth, map identity and navigation. */
export function MapViewport({
  contentInsets = { top: 0, bottom: 0 },
  title = 'Warehouse Overview',
  showHeader = true,
  fullBleed = false,
  compact = false,
  ...props
}: Props) {
  const styles = useThemedStyles(createStyles);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const [headerHeight, setHeaderHeight] = useState(showHeader ? 68 : 0);
  const { map, selectedRobot, updateMode = 'polling' } = props;
  const robots = useLiveRobots(props.robots, props.active !== false && updateMode === 'live');
  const onlineRobots = useMemo(() => robots.filter(r => r.isOnline), [robots]);
  const robot = onlineRobots.find(r => r.currentMapVersionId === map.id && r.code === selectedRobot);
  const effectiveHeaderHeight = showHeader ? headerHeight : 0;
  const topOffset = contentInsets.top + (showHeader ? effectiveHeaderHeight + 8 : 12);
  const available = Math.max(0, bounds.height - topOffset - contentInsets.bottom - 36);
  const horizontal = !fullBleed && available < 270;
  const stageHeight = fullBleed ? (bounds.height || 680) : Math.max(0, available - (horizontal ? 56 : 0));
  const stageWidth = fullBleed ? (bounds.width || 390) : Math.max(0, bounds.width - (horizontal ? 24 : 80));
  const frameInsets = useMemo(() => {
    if (!fullBleed) return undefined;
    const sideEdgePad = 8;
    return {
      top: contentInsets.top + (compact ? 54 : 56),
      right: sideEdgePad,
      bottom: contentInsets.bottom + 56,
      left: sideEdgePad,
    };
  }, [fullBleed, compact, contentInsets.top, contentInsets.bottom]);
  const frame = useMemo(
    () => createMapFrame(map, stageWidth, stageHeight, frameInsets),
    [map, stageWidth, stageHeight, frameInsets],
  );

  return (
    <View style={styles.root} onLayout={event => setBounds(event.nativeEvent.layout)}>
      {showHeader ? (
        <View
          style={[styles.heading, { top: contentInsets.top }]}
          onLayout={event => setHeaderHeight(event.nativeEvent.layout.height)}
        >
          <Text variant="headline">{title}</Text>
          <Text variant="caption">
            {map.code} · V{map.versionNo}
          </Text>
          <Text variant="caption">
            {robot
              ? `${robot.code} · ${robot.isOnline ? 'Online' : 'Offline'} · ${mapUpdateLabel(updateMode)}`
              : onlineRobots.some(r => r.currentMapVersionId === map.id)
              ? `${mapUpdateLabel(updateMode)} · Select A Robot`
              : 'No Robot Linked To This Map'}
          </Text>
        </View>
      ) : null}
      {frame && (fullBleed || stageHeight >= 96) ? (
        <MapCanvas
          {...props}
          robots={onlineRobots}
          key={map.id}
          frame={frame}
          horizontal={horizontal}
          top={topOffset}
          fullBleed={fullBleed}
          compact={compact}
          topInset={contentInsets.top}
          bottomInset={contentInsets.bottom}
        />
      ) : (
        <View style={[styles.smallState, { top: topOffset, bottom: contentInsets.bottom }]}>
          <Text variant="caption" textAlign="center">
            {frame ? 'Collapse the panel to explore the map.' : 'Map Calibration Unavailable'}
          </Text>
        </View>
      )}
    </View>
  );
}

function MapCanvas({
  active: isActiveProp = true,
  map,
  robots,
  selectedRobot,
  onSelectRobot,
  frame,
  horizontal,
  top,
  updateMode = 'polling',
  fullBleed = false,
  compact = false,
  topInset = 0,
  bottomInset = 0,
  jobContext,
  onLocalizeRobot,
  onPickEndpoint,
  onManualDrive,
  onReportHazard,
  floatingSheetBottom,
  onEndpointSheetOpenChange,
  robotJobCard,
}: Omit<Props, 'contentInsets' | 'title'> & {
  frame: MapFrame;
  horizontal: boolean;
  top: number;
  topInset?: number;
  bottomInset?: number;
}) {
  const { colors, isDark } = useTheme();
  const styles = useThemedStyles(createStyles);
  const { session } = useAuth();
  const canReadTraffic = !onPickEndpoint && sessionIs(session, ROLES.everyone);
  const { now, active, reducedMotion } = useMapEnvironment(isActiveProp);
  const [following, setFollowing] = useState(false);
  const stopFollowing = useCallback(() => setFollowing(false), []);
  const identity = [
    map.id,
    map.resolution,
    map.originX,
    map.originY,
    map.originYaw,
    map.imageWidthPixels,
    map.imageHeightPixels,
  ].join(':');

  const [layers, setLayers] = useState<Record<LayerKey, boolean>>({
    stations: true,
    labels: true,
    zones: true,
    lanes: true,
    paths: true,
    grid: false,
    scan: false,
  });
  const [sheet, setSheet] = useState<'layers' | 'legend' | 'endpoint' | 'robot' | null>(null);
  const [sheetOrigin, setSheetOrigin] = useState<'map' | 'layers'>('map');
  const [floatingSheetHeight, setFloatingSheetHeight] = useState(0);
  const [endpointId, setEndpointId] = useState<string | null>(null);
  const [labelsDetailed, setLabelsDetailed] = useState(false);
  const [inspected, setInspected] = useState<MapInspectTarget | null>(null);
  const [cursorWorld, setCursorWorld] = useState<MapPoint | null>(null);
  const [tappedWorld, setTappedWorld] = useState<MapPoint | null>(null);
  const lastCursorKeyRef = useRef('');

  const lastEntityPressRef = useRef(0);
  const tapContextRef = useRef({
    map,
    frame,
    zoom: 1,
    zones: layers.zones,
    lanes: layers.lanes,
    sheet,
    lastGestureAt: 0,
  });

  // Must exceed `useMapCamera`'s `doubleTap.maxDelay(250)` + Android JS bridge latency so
  // the delayed `singleTap` from a child Pressable (robot/station) never immediately dismisses
  // the floating sheet that was just opened.
  const ENTITY_TAP_SUPPRESS_MS = 500;

  const handleSingleTap = useCallback((_screenPoint: MapPoint, basePoint: MapPoint) => {
    const ctx = tapContextRef.current;
    if (ctx.sheet !== null && ctx.sheet !== 'endpoint' && ctx.sheet !== 'robot') return;
    if (Date.now() - lastEntityPressRef.current < ENTITY_TAP_SUPPRESS_MS) return;
    if (Date.now() - ctx.lastGestureAt < 220) return;

    const worldPt = baseToWorld(basePoint, ctx.map, ctx.frame);
    if (worldPt) {
      setTappedWorld(worldPt);
    }

    setInspected(null);
    if (ctx.sheet === 'endpoint' || ctx.sheet === 'robot') {
      setSheet(null);
    }
  }, []);

  const camera = useMapCamera(frame, identity, reducedMotion, stopFollowing, handleSingleTap);
  const cameraZoom = camera.zoom;

  const endpointZoomStyle = useAnimatedStyle(() => {
    const s = Math.min(MAX_ENDPOINT_SCALE, Math.max(1, cameraZoom.get()));
    return { transform: [{ scale: s }] };
  }, Platform.OS === 'web' ? [cameraZoom] : undefined);

  const labelBelowOffsetStyle = useAnimatedStyle(() => {
    const s = Math.min(MAX_ENDPOINT_SCALE, Math.max(1, cameraZoom.get()));
    return { transform: [{ translateY: (s - 1) * 19 }] };
  }, Platform.OS === 'web' ? [cameraZoom] : undefined);

  const labelAboveOffsetStyle = useAnimatedStyle(() => {
    const s = Math.min(MAX_ENDPOINT_SCALE, Math.max(1, cameraZoom.get()));
    return { transform: [{ translateY: -(s - 1) * 19 }] };
  }, Platform.OS === 'web' ? [cameraZoom] : undefined);

  const handlePointerMove = useCallback(
    (event: PointerEvent) => {
      const ev = event as unknown as {
        currentTarget?: { getBoundingClientRect?: () => { left: number; top: number } };
        nativeEvent?: { locationX?: number; locationY?: number; clientX?: number; clientY?: number };
        clientX?: number;
        clientY?: number;
      };
      let sx = ev.nativeEvent?.locationX;
      let sy = ev.nativeEvent?.locationY;
      const clientX = ev.clientX ?? ev.nativeEvent?.clientX;
      const clientY = ev.clientY ?? ev.nativeEvent?.clientY;
      if (
        typeof clientX === 'number' &&
        typeof clientY === 'number' &&
        typeof ev.currentTarget?.getBoundingClientRect === 'function'
      ) {
        const rect = ev.currentTarget.getBoundingClientRect();
        sx = clientX - rect.left;
        sy = clientY - rect.top;
      }
      if (typeof sx !== 'number' || typeof sy !== 'number') return;

      const world = screenToWorld(
        { x: sx, y: sy },
        map,
        frame,
        { zoom: camera.zoom.get(), x: camera.x.get(), y: camera.y.get() },
      );
      if (!world) {
        if (lastCursorKeyRef.current !== '') {
          lastCursorKeyRef.current = '';
          setCursorWorld(null);
        }
        return;
      }
      const key = `${world.x.toFixed(2)},${world.y.toFixed(2)}`;
      if (key !== lastCursorKeyRef.current) {
        lastCursorKeyRef.current = key;
        setCursorWorld(world);
      }
    },
    [camera.zoom, camera.x, camera.y, map, frame],
  );

  const handlePointerLeave = useCallback(() => {
    if (lastCursorKeyRef.current !== '') {
      lastCursorKeyRef.current = '';
      setCursorWorld(null);
    }
  }, []);

  useEffect(() => {
    tapContextRef.current = {
      map,
      frame,
      zoom: camera.settledZoom,
      zones: layers.zones,
      lanes: layers.lanes,
      sheet,
      lastGestureAt: camera.lastGestureAt,
    };
  }, [map, frame, camera.settledZoom, camera.lastGestureAt, layers.zones, layers.lanes, sheet]);

  useEffect(() => {
    setInspected(null);
    setCursorWorld(null);
    setTappedWorld(null);
    lastCursorKeyRef.current = '';
  }, [identity]);

  useEffect(() => {
    setInspected(prev => {
      if (!prev) return null;
      if (prev.kind === 'zone' && !layers.zones) return null;
      if (prev.kind === 'lane' && !layers.lanes) return null;
      return prev;
    });
  }, [layers.zones, layers.lanes]);

  const { plannedPaths } = useMapTraffic({
    enabled: canReadTraffic && layers.paths && active,
    robots,
    mapId: map.id,
  });
  // Staff see where a robot is about to drive (its plan), not where it has been: the recorded trail is for Admins
  // and Technicians looking into what happened.
  const canReadRobot = !onPickEndpoint && session?.role !== 'STAFF' && sessionIs(session, ROLES.everyone);
  const { trailSegments } = useMapJobTrail({
    enabled: canReadRobot && layers.paths && active,
    jobContext,
    robots,
    mapId: map.id,
    mapCode: map.code,
  });
  const jobMovement = useMemo(
    () => (!onPickEndpoint ? buildJobMovement(map, jobContext) : null),
    [onPickEndpoint, map, jobContext],
  );

  const model = useMemo(() => findMapModel(map), [map]);
  const raster = !model || layers.scan;
  const preview = useMapPreviewSource(map.id, map.previewImageUri, raster);
  const robot = robots.find(r => r.code === selectedRobot && r.currentMapVersionId === map.id);
  const state = robot ? mapRobotState(robot, map, now, updateMode) : null;
  const endpoint = map.endpoints.find(
    e => e.id === endpointId && e.isEnabled && e.mapVersionId === map.id,
  );
  const endpointSheetActive = sheet === 'endpoint' && Boolean(endpoint);
  const robotSheetActive = sheet === 'robot' && Boolean(robot && state);
  const floatingInspectActive = endpointSheetActive || robotSheetActive;
  useEffect(() => {
    onEndpointSheetOpenChange?.(floatingInspectActive);
  }, [floatingInspectActive, onEndpointSheetOpenChange]);
  useEffect(() => () => {
    onEndpointSheetOpenChange?.(false);
  }, [onEndpointSheetOpenChange]);
  const mapCenterWorld = useMemo(
    () => baseToWorld({ x: frame.left + frame.mapWidth / 2, y: frame.top + frame.mapHeight / 2 }, map, frame),
    [map, frame],
  );
  const readoutCoord: MapPoint | null =
    cursorWorld ??
    tappedWorld ??
    (endpoint ? { x: endpoint.x, y: endpoint.y } : null) ??
    (robot && state?.showPose ? { x: robot.poseX, y: robot.poseY } : null) ??
    mapCenterWorld;

  const endpoints = useMemo(
    () =>
      map.endpoints
        .filter(e => e.isEnabled && e.mapVersionId === map.id)
        .flatMap(ep => {
          const percent = worldToMapPercent(ep.x, ep.y, map);
          const p = worldToBase(ep, map, frame);
          return p && percent && percent.x >= 0 && percent.x <= 100 && percent.y >= 0 && percent.y <= 100
            ? [{ ...p, endpoint: ep }]
            : [];
        }),
    [map, frame],
  );

  const visibleEndpoints = useMemo(() => {
    const ordered = [...endpoints].sort(
      (a, b) =>
        endpointPriority(a.endpoint, endpointId, jobContext)
        - endpointPriority(b.endpoint, endpointId, jobContext),
    );
    return spacedLocations(ordered, [], 26 / camera.settledZoom);
  }, [endpoints, endpointId, jobContext, camera.settledZoom]);

  const robotPoints = useMemo(
    () =>
      robots
        .filter(r => r.currentMapVersionId === map.id && r.isOnline)
        .flatMap(r => {
          const p = worldToBase({ x: r.poseX, y: r.poseY }, map, frame);
          return p ? [p] : [];
        }),
    [robots, map, frame],
  );

  const obstaclePoints = useSettledPoints(robotPoints, LABEL_OBSTACLE_STEP_PX);
  const labelObstacles = useMemo(() => {
    const footprint = robotFootprintPx(map, frame);
    const tagOffsetY = footprint.length * 0.56 + 14 / Math.max(1, camera.settledZoom);
    return [
      ...obstaclePoints.flatMap(p => [p, { x: p.x, y: p.y + tagOffsetY }]),
      ...visibleEndpoints.map(e => ({ x: e.x, y: e.y })),
    ];
  }, [map, frame, obstaclePoints, visibleEndpoints, camera.settledZoom]);

  const visibleEndpointLabels = useMemo(
    () =>
      layers.labels && layers.stations
        ? selectVisibleEndpointLabels(
            visibleEndpoints,
            camera.settledZoom,
            endpointId,
            jobContext,
            labelsDetailed,
            labelObstacles,
            labelsDetailed || Boolean(onPickEndpoint) ? 3 : 1,
          )
        : [],
    [
      layers.labels,
      layers.stations,
      visibleEndpoints,
      camera.settledZoom,
      endpointId,
      jobContext,
      labelsDetailed,
      labelObstacles,
      onPickEndpoint,
    ],
  );

  const areaWatermarks = useMemo(
    () =>
      layers.labels && layers.stations && !labelsDetailed && !onPickEndpoint
        ? selectKeyAreaWatermarks(
            visibleEndpoints,
            labelObstacles,
            new Set(visibleEndpointLabels.map(l => l.endpoint.id)),
          )
        : [],
    [
      layers.labels,
      layers.stations,
      labelsDetailed,
      onPickEndpoint,
      visibleEndpoints,
      labelObstacles,
      visibleEndpointLabels,
    ],
  );

  const floorAreaLabels = useMemo(() => {
    if (!model || layers.scan || !layers.labels || !labelsDetailed) return [];
    return (model.floorPaint || [])
      .filter(area => area.name === 'inbound' || area.name === 'outbound')
      .flatMap(area => {
        const p = worldToBase(
          { x: (area.x0 + area.x1) / 2, y: (area.y0 + area.y1) / 2 },
          map,
          frame,
        );
        return p
          ? [
              {
                key: area.name,
                label: area.name === 'inbound' ? 'Inbound' : 'Outbound',
                point: p,
              },
            ]
          : [];
      });
  }, [model, layers.scan, layers.labels, labelsDetailed, map, frame]);

  const shelfLabels = useMemo(() => {
    if (!model || layers.scan || !layers.labels || (!labelsDetailed && camera.settledZoom < 1.4)) {
      return [];
    }
    return (model.shelves || []).flatMap(rack => {
      const p = worldToBase({ x: rack.x, y: rack.y }, map, frame);
      return p ? [{ code: rack.code, point: p }] : [];
    });
  }, [model, layers.scan, layers.labels, labelsDetailed, camera.settledZoom, map, frame]);

  useEffect(() => {
    setLabelsDetailed(value =>
      value ? camera.settledZoom >= 2.0 : camera.settledZoom >= 2.2,
    );
  }, [camera.settledZoom]);

  useEffect(() => {
    setFollowing(false);
  }, [selectedRobot, identity]);

  useEffect(() => {
    if (!following) return;
    if (!active || !robot || !state?.canFollow) {
      setFollowing(false);
      return;
    }
    const p = worldToBase({ x: robot.poseX, y: robot.poseY }, map, frame);
    if (p) camera.center(p);
  }, [
    following,
    active,
    robot?.poseX,
    robot?.poseY,
    robot?.lastTelemetryAt,
    state?.canFollow,
    frame,
    camera.center,
    map,
  ]);

  const selectRobot = (code: string) => {
    lastEntityPressRef.current = Date.now();
    tapContextRef.current.sheet = 'robot';
    setInspected(null);
    triggerHaptic('tap');
    onSelectRobot(code);
    setSheetOrigin('map');
    setSheet('robot');
  };

  const selectEndpoint = (item: EndpointDto) => {
    lastEntityPressRef.current = Date.now();
    if (Date.now() - camera.lastGestureAt > 200) {
      setInspected(null);
      triggerHaptic('tap');
      if (onPickEndpoint) {
        onPickEndpoint(item);
        return;
      }
      tapContextRef.current.sheet = 'endpoint';
      setEndpointId(item.id);
      setSheetOrigin('map');
      setSheet('endpoint');
    }
  };

  // The markers below are kept between renders, so they call the latest handlers through a ref.
  const selectRef = useRef({ robot: selectRobot, endpoint: selectEndpoint });
  selectRef.current = { robot: selectRobot, endpoint: selectEndpoint };
  const onSelectRobotStable = useCallback((code: string) => selectRef.current.robot(code), []);

  const close = useCallback(() => {
    triggerHaptic('tap');
    setSheet(null);
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android' || !active) return;
    if (!sheet && !inspected) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (sheet) {
        setSheet(null);
        return true;
      }
      if (inspected) {
        setInspected(null);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [active, sheet, inspected]);

  const backToLayers = () => {
    triggerHaptic('tap');
    setSheet('layers');
  };

  const activeZones = useMemo(
    () => (map.zones || []).filter(z => z.mapVersionId === map.id && z.isActive),
    [map],
  );
  const mapRobots = useMemo(
    () => robots.filter(r => r.currentMapVersionId === map.id),
    [robots, map.id],
  );
  const enabledEndpoints = useMemo(
    () => map.endpoints.filter(e => e.isEnabled && e.mapVersionId === map.id),
    [map],
  );
  const [directoryExpanded, setDirectoryExpanded] = useState(false);

  const activePreset = useMemo(() => {
    if (
      layers.stations &&
      layers.labels &&
      layers.zones &&
      layers.lanes &&
      layers.paths &&
      !layers.grid &&
      !layers.scan
    ) {
      return 'operations';
    }
    if (
      layers.stations &&
      !layers.labels &&
      !layers.zones &&
      layers.lanes &&
      layers.paths &&
      !layers.grid &&
      !layers.scan
    ) {
      return 'minimal';
    }
    if (
      layers.stations &&
      layers.labels &&
      layers.zones &&
      layers.lanes &&
      layers.paths &&
      layers.grid &&
      layers.scan
    ) {
      return 'technical';
    }
    return '';
  }, [layers]);

  const applyPreset = (preset: string) => {
    triggerHaptic('tap');
    if (preset === 'operations') {
      setLayers({
        stations: true,
        labels: true,
        zones: true,
        lanes: true,
        paths: true,
        grid: false,
        scan: false,
      });
    } else if (preset === 'minimal') {
      setLayers({
        stations: true,
        labels: false,
        zones: false,
        lanes: true,
        paths: true,
        grid: false,
        scan: false,
      });
    } else if (preset === 'technical') {
      setLayers({
        stations: true,
        labels: true,
        zones: true,
        lanes: true,
        paths: true,
        grid: true,
        scan: true,
      });
    }
  };

  const showFollow = !onPickEndpoint && !compact;
  const visibleMapHeight = fullBleed ? frame.height - topInset - bottomInset : frame.height;
  const showOrientationFooter = !fullBleed || visibleMapHeight >= 175;
  const showCameraCluster = !fullBleed || visibleMapHeight >= 120;
  const hudTop = fullBleed ? topInset + 10 : top;
  const scaleBottom = fullBleed ? bottomInset + 10 : undefined;
  const scaleTop = fullBleed ? undefined : top + (horizontal ? 56 : 0) + frame.height + 6;
  const inspectBottom = fullBleed ? bottomInset + 62 : 64;
  const endpointBottom = floatingSheetBottom ?? (fullBleed ? bottomInset + 10 : 12);
  const cameraBottom = floatingInspectActive
    ? endpointBottom + (floatingSheetHeight || 168) + 10
    : fullBleed
      ? bottomInset + 10
      : 12;

  // A pose arrives several times a second; the up to ~100 station and label markers only change with the map, the zoom
  // step or the selection, so they are built once and React skips them on every other render.
  const markerCamera = useMemo(
    () => ({ zoom: camera.zoom, x: camera.x, y: camera.y }),
    [camera.zoom, camera.x, camera.y],
  );
  const markers = useMemo(
    () => (
      <>
        {floorAreaLabels.map(area => (
          <MapAnchor
            key={`area-${area.key}`}
            point={area.point}
            camera={markerCamera}
            width={96}
            height={24}
            passThrough
          >
            <View style={styles.floorAreaPill}>
              <Text variant="caption" fontWeight="700" color="textSecondary" numberOfLines={1}>
                {area.label}
              </Text>
            </View>
          </MapAnchor>
        ))}

        {shelfLabels.map(rack => (
          <MapAnchor
            key={`rack-${rack.code}`}
            point={rack.point}
            camera={markerCamera}
            width={76}
            height={20}
            passThrough
          >
            <View style={styles.shelfPill}>
              <Text
                variant="caption"
                fontWeight="700"
                numberOfLines={1}
                maxFontSizeMultiplier={1.15}
                style={styles.shelfText}
              >
                {rack.code}
              </Text>
            </View>
          </MapAnchor>
        ))}

        {layers.stations
          ? visibleEndpoints.map(({ x, y, endpoint: item }) => (
              <MapAnchor key={item.id} point={{ x, y }} camera={markerCamera} width={44} height={44}>
                <MapControl
                  label={`${item.name}, ${item.code}, ${item.endpointType}`}
                  onPress={() => selectRef.current.endpoint(item)}
                  selected={endpointId === item.id}
                  width={44}
                  height={44}
                  style={styles.station}
                >
                  <Animated.View pointerEvents="none" style={endpointZoomStyle}>
                    <EndpointTile
                      type={item.endpointType}
                      code={item.code}
                      name={item.name}
                      selected={endpointId === item.id}
                      isDark={isDark}
                      surface={colors.surface}
                      jobRole={endpointJobRole(item, jobContext)}
                    />
                  </Animated.View>
                </MapControl>
              </MapAnchor>
            ))
          : null}

        {visibleEndpointLabels.map(({ x, y, endpoint: item, displayText, role, placement }) => {
          const roleAccent = role ? JOB_HIGHLIGHT_COLOR[role] : null;
          return (
            <MapAnchor
              key={`label-${item.id}`}
              point={{ x, y }}
              camera={markerCamera}
              width={126}
              height={66}
              passThrough
            >
              <Animated.View
                style={[
                  placement === 'above' ? styles.stationLabelAbove : styles.stationLabelBelow,
                  placement === 'above' ? labelAboveOffsetStyle : labelBelowOffsetStyle,
                ]}
              >
                {role ? (
                  <View style={[styles.jobRolePill, { backgroundColor: roleAccent! }]}>
                    <Text
                      variant="caption"
                      fontWeight="700"
                      maxFontSizeMultiplier={1.15}
                      style={styles.jobRoleText}
                    >
                      {role === 'pickup' ? 'Pickup' : 'Destination'}
                    </Text>
                  </View>
                ) : null}
                <View
                  style={[
                    styles.stationLabelPill,
                    roleAccent ? { borderColor: roleAccent } : null,
                  ]}
                >
                  <Text
                    variant="caption"
                    fontWeight="600"
                    numberOfLines={1}
                    maxFontSizeMultiplier={1.2}
                    style={styles.stationLabelText}
                  >
                    {displayText}
                  </Text>
                </View>
              </Animated.View>
            </MapAnchor>
          );
        })}

        {areaWatermarks.map(area => (
          <MapAnchor
            key={`watermark-${area.id}`}
            point={{ x: area.x, y: area.y }}
            camera={markerCamera}
            width={108}
            height={62}
            passThrough
          >
            <View
              style={
                area.placement === 'above'
                  ? styles.areaWatermarkAbove
                  : styles.areaWatermarkBelow
              }
            >
              <View style={styles.areaWatermarkPill}>
                <Text
                  variant="caption"
                  fontWeight="600"
                  numberOfLines={1}
                  maxFontSizeMultiplier={1.15}
                  style={styles.areaWatermarkText}
                >
                  {area.label}
                </Text>
              </View>
            </View>
          </MapAnchor>
        ))}
      </>
    ),
    [
      floorAreaLabels,
      shelfLabels,
      layers.stations,
      visibleEndpoints,
      visibleEndpointLabels,
      areaWatermarks,
      endpointId,
      jobContext,
      markerCamera,
      endpointZoomStyle,
      labelAboveOffsetStyle,
      labelBelowOffsetStyle,
      isDark,
      colors,
      styles,
    ],
  );

  return (
    <>
      <View
        style={
          fullBleed
            ? [StyleSheet.absoluteFill, { backgroundColor: colors.mapVoid }]
            : {
                position: 'absolute',
                left: 12,
                top: top + (horizontal ? 56 : 0),
                width: frame.width,
                height: frame.height,
                overflow: 'hidden',
                borderRadius: 12,
                backgroundColor: colors.mapVoid,
              }
        }
      >
        <Svg style={StyleSheet.absoluteFill} pointerEvents="none">
          <Defs>
            <Pattern
              id={`void-dots-${map.id}`}
              width="22"
              height="22"
              patternUnits="userSpaceOnUse"
            >
              <Circle
                cx="1"
                cy="1"
                r="0.8"
                fill={colors.borderStrong}
                opacity={isDark ? 0.14 : 0.35}
              />
            </Pattern>
          </Defs>
          <Rect width="100%" height="100%" fill={colors.mapVoid} />
          <Rect width="100%" height="100%" fill={`url(#void-dots-${map.id})`} />
        </Svg>

        <GestureDetector gesture={camera.gesture} touchAction="none">
          <View
            style={StyleSheet.absoluteFill}
            accessibilityLabel="Interactive warehouse map"
            onPointerMove={handlePointerMove}
            onPointerLeave={handlePointerLeave}
          >
            <Animated.View
              pointerEvents="none"
              style={[StyleSheet.absoluteFill, { transformOrigin: '0px 0px' }, camera.sceneStyle]}
            >
              <BaseMapLayer
                map={map}
                frame={frame}
                model={model}
                scan={layers.scan}
                grid={layers.grid}
                zoom={camera.settledZoom}
                sceneCamera={camera.sceneCamera}
                uri={preview.uri}
                headers={preview.headers}
                imageAttempt={preview.imageAttempt}
                onImageLoad={preview.onImageLoad}
                onImageError={preview.onImageError}
              />
              <InfrastructureLayer
                map={map}
                frame={frame}
                zones={layers.zones}
                lanes={layers.lanes}
                zoom={camera.settledZoom}
                sceneCamera={camera.sceneCamera}
                isDark={isDark}
                active={active}
                reducedMotion={reducedMotion}
                selectedZoneId={inspected?.kind === 'zone' ? inspected.zone.id : null}
                selectedEdgeId={inspected?.kind === 'lane' ? inspected.edge.id : null}
                plannedPaths={plannedPaths}
                showPaths={canReadTraffic && layers.paths}
                jobMovement={jobMovement}
                trailSegments={trailSegments}
                showJobRoute={!onPickEndpoint && layers.paths}
              />
              {layers.stations ? (
                <StationArchitectureLayer
                  map={map}
                  frame={frame}
                  endpoints={endpoints}
                  zoom={camera.settledZoom}
                  sceneCamera={camera.sceneCamera}
                  isDark={isDark}
                />
              ) : null}
            </Animated.View>

            {layers.grid ? <GridLabels map={map} frame={frame} camera={camera} /> : null}

            {markers}

            {!onPickEndpoint ? (
              <RobotLayer
                map={map}
                frame={frame}
                robots={robots}
                camera={camera}
                selected={selectedRobot}
                now={now}
                active={active}
                reducedMotion={reducedMotion}
                updateMode={updateMode}
                onSelect={onSelectRobotStable}
              />
            ) : null}
          </View>
        </GestureDetector>

        {preview.isLoading ? (
          <ActivityIndicator style={styles.loading} color={colors.primary} pointerEvents="none" />
        ) : null}
        {preview.hasError ? (
          <View style={styles.imageError}>
            <Text variant="caption" color="warningText">
              {preview.hasPreviewAsset
                ? 'Map Image Could Not Be Loaded'
                : 'No Preview Image · Geometry Only'}
            </Text>
            {preview.hasPreviewAsset ? (
              <Button title="Retry Image" variant="outline" size="sm" onPress={preview.retry} />
            ) : null}
          </View>
        ) : null}
      </View>

      {/* Top-Left: Live / Map Version Status Pill */}
      <View
        style={[
          styles.topLeftHud,
          { top: hudTop + 7, right: showFollow ? 142 : 103 },
        ]}
        pointerEvents="box-none"
      >
        <MapTopStatusPill
          mapCode={map.code}
          versionNo={map.versionNo}
          updateMode={updateMode}
          zonesVisible={layers.zones}
          onPressZonesHidden={() => setSheet('layers')}
        />
      </View>

      {/* Top-Right: Tool Cluster (Layers, Map Legend, Follow) */}
      <View
        style={{ position: 'absolute', right: 12, top: hudTop, zIndex: 12 }}
        pointerEvents="box-none"
      >
        <MapToolCluster
          horizontal={true}
          legendOpen={sheet === 'legend'}
          showFollow={showFollow}
          following={following}
          canFollow={!!state?.canFollow && active}
          onLayers={() => {
            triggerHaptic('tap');
            setInspected(null);
            setSheet('layers');
          }}
          onLegend={() => {
            triggerHaptic('tap');
            setInspected(null);
            setSheet(prev => (prev === 'legend' ? null : 'legend'));
          }}
          onFollow={() => {
            triggerHaptic('tap');
            setFollowing(value => !value);
          }}
        />
      </View>

      {/* Bottom-Right: Camera Cluster (+, -, Fit) */}
      {showCameraCluster ? (
        <View
          style={{
            position: 'absolute',
            right: 12,
            bottom: cameraBottom,
            zIndex: 12,
          }}
          pointerEvents="box-none"
        >
          <MapCameraCluster
            horizontal={true}
            zoom={camera.settledZoom}
            onFit={() => {
              triggerHaptic('tap');
              camera.fit();
            }}
            onZoom={factor => {
              triggerHaptic('tap');
              camera.zoomBy(factor);
            }}
          />
        </View>
      ) : null}

      {/* Quick-Inspect Banner for Zones & Lanes */}
      {inspected && !sheet ? (
        <AnimatedInspectCard
          key={inspected.kind === 'zone' ? `zone:${inspected.zone.id}` : `lane:${inspected.edge.id}`}
          reducedMotion={reducedMotion}
          style={[
            styles.inspectCard,
            ...(WEB_HUD_GLASS_STYLE ? [WEB_HUD_GLASS_STYLE] : []),
            {
              bottom: inspectBottom,
              right: 12,
            },
          ]}
        >
          <View style={styles.inspectBody}>
            <View style={styles.inspectHeader}>
              <View
                style={[
                  styles.inspectDot,
                  {
                    backgroundColor:
                      inspected.kind === 'zone' ? zoneColor(inspected.zone.zoneType) : LANE_BLUE,
                  },
                ]}
              />
              <Text variant="bodyMedium" fontWeight="600" numberOfLines={1} style={styles.inspectTitle}>
                {inspected.kind === 'zone'
                  ? inspected.zone.name || inspected.zone.code
                  : inspected.edge.name || inspected.edge.code}
              </Text>
              <View style={styles.inspectBadge}>
                <Text variant="caption" color="textSecondary" style={styles.inspectBadgeText}>
                  {inspected.kind === 'zone'
                    ? zoneLabel(inspected.zone.zoneType)
                    : inspected.edge.direction === 'ONE_WAY'
                    ? 'One-way lane'
                    : 'Two-way lane'}
                </Text>
              </View>
            </View>
            {inspected.kind === 'zone' ? (
              <Text variant="caption" color="textSecondary" numberOfLines={2}>
                {ZONE_DESCRIPTION[inspected.zone.zoneType] ?? zoneShortBadge(inspected.zone)}
                {inspected.zone.maxSpeed != null ? ` · Max ${inspected.zone.maxSpeed} m/s` : ''}
              </Text>
            ) : (
              <Text variant="caption" color="textSecondary" numberOfLines={1}>
                Width {(inspected.edge.widthMeters || 1).toFixed(1)} m
                {inspected.edge.maxSpeed != null ? ` · Max ${inspected.edge.maxSpeed} m/s` : ''}
              </Text>
            )}
            {onReportHazard && !onPickEndpoint ? (
              <Pressable
                onPress={() => {
                  triggerHaptic('tap');
                  const preset =
                    inspected.kind === 'zone'
                      ? { locationKind: 'zone' as const, locationId: inspected.zone.id }
                      : { locationKind: 'edge' as const, locationId: inspected.edge.id };
                  setInspected(null);
                  onReportHazard(preset);
                }}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel={t('Report Hazard')}
                style={({ pressed }) => [styles.inspectHazardBtn, pressed && styles.btnPressed]}
              >
                <AlertTriangle size={13} color={colors.warningText} strokeWidth={2} />
                <Text variant="caption" color="warningText" fontWeight="600">
                  Report Hazard
                </Text>
              </Pressable>
            ) : null}
          </View>
          <Pressable
            onPress={() => setInspected(null)}
            accessibilityRole="button"
            accessibilityLabel="Close inspection"
            hitSlop={10}
            style={({ pressed }) => [styles.inspectClose, pressed && styles.btnPressed]}
          >
            <X size={15} color={colors.foregroundStrong} />
          </Pressable>
        </AnimatedInspectCard>
      ) : null}

      {/* Bottom-Left: OTTO Orientation Crosshair & Metric Coordinate Readout */}
      {showOrientationFooter && !(inspected && !sheet) && !floatingInspectActive ? (
        <View
          pointerEvents="none"
          style={[
            styles.footer,
            scaleBottom !== undefined ? { bottom: scaleBottom } : { top: scaleTop },
            { right: 142 },
          ]}
        >
          <MapOrientationBox
            x={readoutCoord?.x ?? null}
            y={readoutCoord?.y ?? null}
            compact={compact}
          />

          {state && (following || state.lastReported) ? (
            <View style={[styles.telemetryChip, WEB_HUD_GLASS_STYLE]}>
              <Text
                variant="caption"
                color={state.lastReported ? 'warningText' : 'textSecondary'}
                numberOfLines={1}
                maxFontSizeMultiplier={1.2}
              >
                {`${following ? `${t('Following')} · ` : ''}${t(state.label)} · ${translateText(sampleAgeLabel(state.ageSeconds))}`}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {endpointSheetActive && endpoint ? (
        <EndpointFloatingSheet
          endpoint={endpoint}
          robots={robots}
          jobContext={jobContext}
          bottomOffset={endpointBottom}
          compact={compact}
          showBackToLayers={sheetOrigin === 'layers'}
          onBackToLayers={backToLayers}
          onFocus={() => {
            const p = worldToBase(endpoint, map, frame);
            if (p) {
              stopFollowing();
              camera.center(p);
            }
          }}
          onClose={close}
          onInspectRobot={selectRobot}
          onLocalizeRobot={onLocalizeRobot}
          onLayoutHeight={setFloatingSheetHeight}
        />
      ) : null}

      {robotSheetActive && robot && state ? (
        <RobotFloatingSheet
          robot={robot}
          state={state}
          map={map}
          jobContext={jobContext}
          jobCard={robotJobCard}
          active={active}
          following={following}
          bottomOffset={endpointBottom}
          compact={compact}
          showBackToLayers={sheetOrigin === 'layers'}
          onBackToLayers={backToLayers}
          onFocus={() => {
            if (!state.showPose) return;
            const p = worldToBase({ x: robot.poseX, y: robot.poseY }, map, frame);
            if (p) {
              stopFollowing();
              camera.center(p);
            }
          }}
          onClose={close}
          onToggleFollow={() => {
            if (following) {
              setFollowing(false);
            } else if (state.canFollow && active) {
              setFollowing(true);
              close();
            }
          }}
          onManualDrive={onManualDrive}
          onLocalizeRobot={onLocalizeRobot}
          onLayoutHeight={setFloatingSheetHeight}
        />
      ) : null}

      {sheet === 'layers' || sheet === 'legend' ? (
        <SheetContainer inline={compact} onClose={close} accessibilityLabel="map details">
          {/* Header */}
          <View style={styles.sheetHeader}>
            <View style={styles.sheetHeaderTitleGroup}>
              <Text variant="title" numberOfLines={1}>
                {sheet === 'layers' ? 'Map Layers & View' : 'Map Legend'}
              </Text>
            </View>
            <Pressable
              onPress={close}
              accessibilityRole="button"
              accessibilityLabel="Close sheet"
              style={({ pressed }) => [styles.circleBtn, pressed && styles.btnPressed]}
            >
              <X size={18} color={colors.foregroundStrong} />
            </Pressable>
          </View>

          {/* Scrollable Content */}
          <ScrollView style={styles.sheetScroll} contentContainerStyle={styles.sheetContent}>
            {sheet === 'legend' ? (
              <MapLegendContent map={map} isDark={isDark} showLivePaths={canReadTraffic} />
            ) : (
              <>
                {/* 1. Quick Presets */}
                <View style={styles.sectionBlock}>
                  <Text variant="caption" color="textSecondary" style={styles.sectionHeaderTitle}>
                    View Presets
                  </Text>
                  <SegmentedControl
                    options={PRESET_OPTIONS}
                    value={activePreset}
                    onChange={applyPreset}
                    size="sm"
                    accessibilityLabel="Map view presets"
                  />
                </View>

                {/* 2. Inset Grouped Layers */}
                <View style={styles.sectionBlock}>
                  <Text variant="caption" color="textSecondary" style={styles.sectionHeaderTitle}>
                    Display Layers
                  </Text>
                  <View style={styles.groupedCard}>
                    {LAYER_ITEMS.map((item, idx) => {
                      const isLast = idx === LAYER_ITEMS.length - 1;
                      const isActive = layers[item.key];
                      const Icon = item.icon;
                      return (
                        <View key={item.key}>
                          <Pressable
                            onPress={() => {
                              triggerHaptic('tap');
                              setLayers(prev => ({ ...prev, [item.key]: !prev[item.key] }));
                            }}
                            style={({ pressed }) => [styles.layerRow, pressed && styles.rowPressed]}
                            accessibilityRole="switch"
                            accessibilityState={{ checked: isActive }}
                            accessibilityLabel={`Toggle ${item.label}`}
                          >
                            <View style={[styles.layerIconBox, isActive && styles.layerIconBoxActive]}>
                              <Icon size={16} color={isActive ? colors.textPrimary : colors.textMuted} />
                            </View>
                            <View style={styles.layerInfo}>
                              <Text variant="bodyMedium" fontWeight="600">
                                {item.label}
                              </Text>
                            </View>
                            <ToggleSwitch
                              value={isActive}
                              onValueChange={(next) => {
                                triggerHaptic('tap');
                                setLayers(prev => ({ ...prev, [item.key]: next }));
                              }}
                              accessibilityLabel={`Toggle ${item.label}`}
                            />
                          </Pressable>
                          {!isLast && <View style={styles.insetDivider} />}
                        </View>
                      );
                    })}
                  </View>
                </View>

                {!layers.zones ? (
                  <View style={styles.noticeBox}>
                    <AlertTriangle size={15} color={colors.warning} />
                    <Text variant="caption" color="warningText">
                      Zones layer is currently hidden on the map.
                    </Text>
                  </View>
                ) : null}

                {/* 3. Collapsible Map Directory (AMR, Stations & Zones) */}
                <View style={styles.sectionBlock}>
                  <Pressable
                    onPress={() => {
                      triggerHaptic('tap');
                      setDirectoryExpanded(v => !v);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Toggle locations and fleet directory"
                    style={({ pressed }) => [styles.directoryToggle, pressed && styles.rowPressed]}
                  >
                    <View style={styles.directoryToggleLeft}>
                      <View style={styles.directoryIconWell}>
                        <MapPin size={16} color={colors.textPrimary} />
                      </View>
                      <View style={styles.directoryToggleText}>
                        <Text variant="bodyMedium" fontWeight="600">
                          Locations & Fleet Directory
                        </Text>
                        <Text variant="caption" color="textSecondary">
                          {activeZones.length > 0
                            ? t('{robots} AMR · {stations} Stations · {zones} Zones', {
                                robots: mapRobots.length,
                                stations: enabledEndpoints.length,
                                zones: activeZones.length,
                              })
                            : t('{robots} AMR · {stations} Stations', {
                                robots: mapRobots.length,
                                stations: enabledEndpoints.length,
                              })}
                        </Text>
                      </View>
                    </View>
                    <ChevronDown
                      size={18}
                      color={colors.textSecondary}
                      style={{ transform: [{ rotate: directoryExpanded ? '180deg' : '0deg' }] }}
                    />
                  </Pressable>

                  {directoryExpanded ? (
                    <View style={styles.directoryContent}>
                      {/* AMR Fleet */}
                      <Text variant="caption" color="textSecondary" style={styles.subSectionTitle}>
                        Active AMRs on Map ({mapRobots.length})
                      </Text>
                      {mapRobots.length === 0 ? (
                        <View style={styles.emptyCard}>
                          <Text variant="caption" color="textMuted">
                            No AMR currently operating on this map.
                          </Text>
                        </View>
                      ) : (
                        <View style={styles.cardList}>
                          {mapRobots.map(r => {
                            const rState = mapRobotState(r, map, now, updateMode);
                            const isSelected = selectedRobot === r.code;
                            return (
                              <View
                                key={r.id}
                                style={[styles.robotCard, isSelected && styles.robotCardSelected]}
                              >
                                <View style={styles.robotIconBox}>
                                  <Bot
                                    size={18}
                                    color={r.isOnline ? colors.textPrimary : colors.textMuted}
                                  />
                                </View>
                                <View style={styles.robotInfo}>
                                  <View style={styles.robotHeaderRow}>
                                    <Text
                                      variant="bodyMedium"
                                      fontWeight="700"
                                      style={{ fontFamily: typography.fontMono }}
                                    >
                                      {r.code}
                                    </Text>
                                    <View
                                      style={[
                                        styles.statusDot,
                                        {
                                          backgroundColor: r.isOnline
                                            ? colors.success
                                            : colors.textMuted,
                                        },
                                      ]}
                                    />
                                    <Text
                                      variant="caption"
                                      color={r.isOnline ? 'successText' : 'textMuted'}
                                      fontWeight="600"
                                    >
                                      {r.isOnline ? 'Online' : 'Offline'}
                                    </Text>
                                  </View>
                                  <View style={styles.robotSubRow}>
                                    <Text variant="caption" color="textSecondary">
                                      {rState.label}
                                    </Text>
                                    <Text variant="caption" color="textMuted">
                                      ·
                                    </Text>
                                    <View style={styles.batteryInline}>
                                      <BatteryMedium
                                        size={12}
                                        color={
                                          r.batteryPercent === null
                                            ? colors.textSecondary
                                            : r.batteryPercent > 20
                                            ? colors.successText
                                            : colors.dangerText
                                        }
                                      />
                                      <Text variant="caption" color="textSecondary">
                                        {formatBattery(r.batteryPercent)}
                                      </Text>
                                    </View>
                                  </View>
                                </View>
                                <Button
                                  title={
                                    following && isSelected
                                      ? 'Following'
                                      : rState.canFollow
                                      ? 'Track'
                                      : 'Inspect'
                                  }
                                  variant={isSelected ? 'primary' : 'secondary'}
                                  size="sm"
                                  icon={Navigation}
                                  onPress={() => {
                                    triggerHaptic('tap');
                                    onSelectRobot(r.code);
                                    if (rState.canFollow && active) {
                                      setFollowing(true);
                                      close();
                                    } else {
                                      setSheetOrigin('layers');
                                      setSheet('robot');
                                    }
                                  }}
                                />
                              </View>
                            );
                          })}
                        </View>
                      )}

                      {/* Stations */}
                      <Text
                        variant="caption"
                        color="textSecondary"
                        style={[styles.subSectionTitle, { marginTop: 12 }]}
                      >
                        Stations & Docks ({enabledEndpoints.length})
                      </Text>
                      <View style={styles.groupedCard}>
                        {enabledEndpoints.map((e, idx) => {
                          const isLast = idx === enabledEndpoints.length - 1;
                          const isSelected = endpointId === e.id;
                          return (
                            <View key={e.id}>
                              <View
                                style={[styles.stationItem, isSelected && styles.stationItemSelected]}
                              >
                                <View style={styles.stationIconBox}>
                                  <EndpointIcon
                                    type={e.endpointType}
                                    code={e.code}
                                    name={e.name}
                                    size={16}
                                    isDark={isDark}
                                  />
                                </View>
                                <Pressable
                                  style={styles.stationInfo}
                                  onPress={() => {
                                    triggerHaptic('tap');
                                    setEndpointId(e.id);
                                    setSheetOrigin('layers');
                                    setSheet('endpoint');
                                  }}
                                >
                                  <View style={styles.stationHeaderRow}>
                                    <Text variant="bodyMedium" fontWeight="700">
                                      {e.name || e.code}
                                    </Text>
                                    <View style={styles.typeTag}>
                                      <Text variant="caption" color="textSecondary">
                                        {e.endpointType}
                                      </Text>
                                    </View>
                                  </View>
                                  <Text
                                    variant="caption"
                                    color="textMuted"
                                    style={{ fontFamily: typography.fontMono }}
                                  >
                                    {e.code} · X {e.x.toFixed(2)}m · Y {e.y.toFixed(2)}m
                                  </Text>
                                </Pressable>
                                <Pressable
                                  onPress={() => {
                                    triggerHaptic('tap');
                                    const p = worldToBase(e, map, frame);
                                    if (p) {
                                      stopFollowing();
                                      camera.center(p);
                                    }
                                    setEndpointId(e.id);
                                    close();
                                  }}
                                  accessibilityRole="button"
                                  accessibilityLabel={`${t('Locate')} ${e.name || e.code}`}
                                  hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                                  style={({ pressed }) => [
                                    styles.locatePill,
                                    pressed && styles.btnPressed,
                                  ]}
                                >
                                  <Focus size={13} color={colors.textSecondary} />
                                  <Text variant="caption" color={colors.textPrimary} fontWeight="600">
                                    Locate
                                  </Text>
                                </Pressable>
                              </View>
                              {!isLast && <View style={styles.insetDivider} />}
                            </View>
                          );
                        })}
                      </View>

                      {/* Operational Zones */}
                      {activeZones.length > 0 ? (
                        <>
                          <Text
                            variant="caption"
                            color="textSecondary"
                            style={[styles.subSectionTitle, { marginTop: 12 }]}
                          >
                            Operational Zones ({activeZones.length})
                          </Text>
                          <View style={styles.groupedCard}>
                            {activeZones.map((z, idx) => {
                              const isLast = idx === activeZones.length - 1;
                              return (
                                <View key={z.id}>
                                  <Pressable
                                    onPress={() => {
                                      triggerHaptic('tap');
                                      let anchor: MapPoint | null = null;
                                      if (
                                        z.geometry?.type === 'Polygon' &&
                                        z.geometry.coordinates?.[0]?.length
                                      ) {
                                        const outer = z.geometry.coordinates[0]
                                          .map(pt => worldToBase({ x: pt[0], y: pt[1] }, map, frame))
                                          .filter((pt): pt is MapPoint => pt !== null);
                                        if (outer.length >= 3) {
                                          anchor = polygonCentroid(outer);
                                        }
                                      }
                                      setLayers(prev => (prev.zones ? prev : { ...prev, zones: true }));
                                      if (anchor) {
                                        stopFollowing();
                                        camera.center(anchor);
                                        setInspected({ kind: 'zone', zone: z, anchor });
                                      }
                                      close();
                                    }}
                                    style={({ pressed }) => [
                                      styles.zoneDirRow,
                                      pressed && styles.rowPressed,
                                    ]}
                                    accessibilityRole="button"
                                    accessibilityLabel={z.name || z.code}
                                  >
                                    <View style={styles.zoneDirLeft}>
                                      <View
                                        style={[
                                          styles.zoneDot,
                                          { backgroundColor: zoneColor(z.zoneType) },
                                        ]}
                                      />
                                      <Text
                                        variant="bodyMedium"
                                        fontWeight="600"
                                        numberOfLines={1}
                                        style={styles.zoneDirName}
                                      >
                                        {z.name || z.code}
                                      </Text>
                                    </View>
                                    <Text variant="caption" color="textSecondary" numberOfLines={1}>
                                      {zoneLabel(z.zoneType)}
                                    </Text>
                                  </Pressable>
                                  {!isLast && <View style={styles.zoneDivider} />}
                                </View>
                              );
                            })}
                          </View>
                        </>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              </>
            )}
          </ScrollView>
        </SheetContainer>
      ) : null}
    </>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    root: { ...StyleSheet.absoluteFill, backgroundColor: colors.mapVoid, overflow: 'hidden' },
    heading: {
      position: 'absolute',
      left: 16,
      right: 16,
      gap: 3,
      paddingTop: 8,
      paddingBottom: 6,
    },
    smallState: { position: 'absolute', left: 24, right: 24, justifyContent: 'center' },
    station: { backgroundColor: 'transparent', borderColor: 'transparent', borderRadius: 20 },

    topLeftHud: {
      position: 'absolute',
      left: 12,
      zIndex: 12,
    },

    floorAreaPill: {
      alignSelf: 'center',
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 6,
      backgroundColor: 'rgba(128, 138, 154, 0.14)',
    },
    shelfPill: {
      alignSelf: 'center',
      paddingHorizontal: 5,
      paddingVertical: 1,
      borderRadius: 4,
      borderWidth: 1,
      backgroundColor: colors.mapLabelBg,
      borderColor: colors.mapHudBorder,
    },
    shelfText: {
      fontSize: 9.5,
      lineHeight: 12,
      fontFamily: typography.fontMono,
      color: colors.textSecondary,
    },

    stationLabelBelow: {
      position: 'absolute',
      top: 44,
      left: 0,
      right: 0,
      alignItems: 'center',
      gap: 2,
    },
    stationLabelAbove: {
      position: 'absolute',
      bottom: 44,
      left: 0,
      right: 0,
      alignItems: 'center',
      gap: 2,
    },
    jobRolePill: {
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 4,
    },
    jobRoleText: {
      fontSize: 9,
      lineHeight: 11,
      color: '#ffffff',
    },
    stationLabelPill: {
      paddingHorizontal: 5,
      paddingVertical: 1.5,
      borderRadius: 5,
      borderWidth: 1,
      backgroundColor: colors.mapLabelBg,
      borderColor: colors.mapHudBorder,
    },
    stationLabelText: {
      fontSize: 9.5,
      lineHeight: 12.5,
      color: colors.textPrimary,
      textAlign: 'center',
    },
    areaWatermarkBelow: {
      position: 'absolute',
      top: 49,
      left: 0,
      right: 0,
      alignItems: 'center',
    },
    areaWatermarkAbove: {
      position: 'absolute',
      bottom: 49,
      left: 0,
      right: 0,
      alignItems: 'center',
    },
    areaWatermarkPill: {
      paddingHorizontal: 6,
      paddingVertical: 1.5,
      borderRadius: 6,
      backgroundColor: colors.mapLabelBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.mapHudBorder,
    },
    areaWatermarkText: {
      fontSize: 9.5,
      lineHeight: 12.5,
      fontWeight: '600',
      letterSpacing: 0.25,
      color: isDark ? 'rgba(243, 245, 248, 0.88)' : 'rgba(18, 19, 23, 0.82)',
      textAlign: 'center',
    },

    inspectCard: {
      position: 'absolute',
      left: 12,
      zIndex: 14,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 13,
      paddingVertical: 11,
      borderRadius: 16,
      borderCurve: 'continuous',
      borderWidth: 1,
      backgroundColor:
        Platform.OS === 'web'
          ? isDark
            ? 'rgba(21, 23, 28, 0.92)'
            : 'rgba(255, 255, 255, 0.92)'
          : colors.surface,
      borderColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(18, 19, 23, 0.08)',
      ...shadows.md,
    },
    inspectBody: {
      flex: 1,
      minWidth: 0,
      gap: 3,
    },
    inspectHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      flexWrap: 'wrap',
    },
    inspectDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      flexShrink: 0,
    },
    inspectTitle: {
      flexShrink: 1,
    },
    inspectBadge: {
      paddingHorizontal: 7,
      paddingVertical: 1.5,
      borderRadius: 999,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(18, 19, 23, 0.06)',
    },
    inspectBadgeText: {
      fontSize: 10.5,
      fontWeight: '600',
    },
    inspectClose: {
      width: 28,
      height: 28,
      borderRadius: 14,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(18, 19, 23, 0.06)',
    },
    inspectHazardBtn: {
      alignSelf: 'flex-start',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      marginTop: 4,
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: colors.warningBg,
      borderWidth: 1,
      borderColor: colors.warningBorder,
    },

    footer: {
      position: 'absolute',
      left: 12,
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: 8,
      zIndex: 10,
    },
    telemetryChip: {
      flexShrink: 1,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
      borderWidth: 1,
      backgroundColor: isDark ? 'rgba(18, 20, 26, 0.84)' : 'rgba(255, 255, 255, 0.88)',
      borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(18, 19, 23, 0.08)',
      ...shadows.sm,
    },

    loading: { position: 'absolute', left: 12, top: 60 },
    imageError: {
      position: 'absolute',
      left: 12,
      right: 76,
      top: 60,
      gap: 8,
      padding: 10,
      backgroundColor: isDark ? 'rgba(45, 34, 18, 0.95)' : colors.warningBg,
      borderWidth: 1,
      borderColor: colors.warningBorder,
      borderRadius: 8,
    },

    // Sheet Header
    sheetHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 20,
      paddingTop: 6,
      paddingBottom: 14,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      gap: 12,
    },
    sheetHeaderTitleGroup: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    circleBtn: {
      width: 36,
      height: 36,
      borderRadius: 18,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    btnPressed: {
      opacity: 0.6,
    },

    // Sheet Content
    sheetScroll: {
      flexShrink: 1,
    },
    sheetContent: {
      padding: 20,
      gap: 16,
      paddingBottom: 28,
    },
    sectionBlock: {
      gap: 8,
    },
    sectionHeaderTitle: {
      fontSize: 12,
      lineHeight: 16,
      fontWeight: '600',
      letterSpacing: -0.1,
      color: colors.textSecondary,
    },
    subSectionTitle: {
      fontSize: 12,
      lineHeight: 16,
      fontWeight: '600',
      letterSpacing: -0.1,
      color: colors.textSecondary,
      marginBottom: 4,
    },

    // Grouped Card
    groupedCard: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    layerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 46,
      paddingHorizontal: 14,
      paddingVertical: 8,
      gap: 12,
    },
    rowPressed: {
      backgroundColor: colors.surfaceMuted,
    },
    layerIconBox: {
      width: 30,
      height: 30,
      borderRadius: 8,
      alignItems: 'center',
      justifyContent: 'center',
    },
    layerIconBoxActive: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(18, 19, 23, 0.06)',
    },
    layerInfo: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    insetDivider: {
      height: 1,
      backgroundColor: colors.rowSeparator,
      marginLeft: 56,
    },

    // Operational Zones in Directory
    zoneDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
    },
    zoneDirRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 14,
      paddingVertical: 11,
      gap: 10,
    },
    zoneDirLeft: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    zoneDirName: {
      flex: 1,
    },
    zoneDivider: {
      height: 1,
      backgroundColor: colors.rowSeparator,
      marginLeft: 32,
    },
    noticeBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      padding: 10,
      backgroundColor: colors.warningBg,
      borderRadius: radii.sm,
      borderWidth: 1,
      borderColor: colors.warningBorder,
    },

    // Directory Collapsible Accordion
    directoryToggle: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 14,
      paddingVertical: 12,
    },
    directoryToggleLeft: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
    directoryIconWell: {
      width: 32,
      height: 32,
      borderRadius: 8,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    directoryToggleText: {
      gap: 1,
    },
    directoryContent: {
      marginTop: 8,
      gap: 8,
    },

    // Robot Card List
    cardList: {
      gap: 8,
    },
    robotCard: {
      flexDirection: 'row',
      alignItems: 'center',
      padding: 12,
      borderRadius: radii.md,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
      gap: 12,
    },
    robotCardSelected: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(18, 19, 23, 0.05)',
      borderColor: isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(18, 19, 23, 0.16)',
    },
    robotIconBox: {
      width: 36,
      height: 36,
      borderRadius: 10,
      borderCurve: 'continuous',
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(18, 19, 23, 0.05)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    robotInfo: {
      flex: 1,
      minWidth: 0,
      gap: 3,
    },
    robotHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    statusDot: {
      width: 6,
      height: 6,
      borderRadius: 3,
    },
    robotSubRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    batteryInline: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 3,
    },

    // Grouped Station List Items
    stationItem: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 14,
      paddingVertical: 10,
      gap: 12,
      minHeight: 52,
    },
    stationItemSelected: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(18, 19, 23, 0.05)',
    },
    stationIconBox: {
      width: 32,
      height: 32,
      borderRadius: 9,
      borderCurve: 'continuous',
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(18, 19, 23, 0.05)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    stationInfo: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    stationHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    typeTag: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(18, 19, 23, 0.06)',
      paddingHorizontal: 6.5,
      paddingVertical: 1.5,
      borderRadius: 999,
    },
    locatePill: {
      minHeight: 32,
      paddingHorizontal: 9,
      borderRadius: 8,
      borderCurve: 'continuous',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(18, 19, 23, 0.05)',
    },

    // Empty Card
    emptyCard: {
      padding: 16,
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },

    inlineSheetBackdrop: {
      ...StyleSheet.absoluteFill,
      zIndex: 40,
      backgroundColor: colors.overlay,
      justifyContent: 'flex-end',
    },
    inlineSheetCard: {
      maxHeight: '88%',
      backgroundColor: colors.surface,
      borderTopLeftRadius: 20,
      borderTopRightRadius: 20,
      borderTopWidth: 1,
      borderTopColor: colors.border,
      overflow: 'hidden',
      paddingTop: 8,
    },
  });
