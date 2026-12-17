import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import Animated, {
  cancelAnimation,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Layers,
  ListFilter,
  MapPin,
  Package,
  ScanLine,
  Search,
  X,
} from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation } from '../../app/navigation/NavigationContext';
import {
  ApiError,
  type ContainerListItem,
  getContainerWithListContext,
  getOperatingContext,
  getUserErrorMessage,
  listContainers,
  listInventory,
  listStorageLocations,
  recoverContainer,
} from '../../shared/api';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { toast } from '../../shared/context/ToastContext';
import { t } from '../../shared/i18n';
import {
  EASE_OUT,
  SkeletonCardList,
  useReducedMotionPreference,
} from '../../shared/motion';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { Scanner } from '../../shared/scan/Scanner';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { Button, EmptyState, ScreenHeader, SegmentedControl, StatusPill, Text, TextField, statusLabel } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import { useAuth } from '../auth/authContext';
import { BarcodeScannerHUD } from '../monitoring/BarcodeScannerHUD';
import { formatPlaceLabel } from '../transport/dispatchData';
import { canRecoverContainer } from './containerDetailData';
import {
  containerLocationFilters,
  containerStatusFilters,
  getContainerLocation,
  groupInventoryByProduct,
  summarizeWarehouseStock,
} from './inventoryData';

export type LevelFilterKey = 'ALL' | number;
type FilterMenuKey = 'location' | 'status' | 'level';
type FilterSheetKind = FilterMenuKey | null;

const FILTER_MENU_WIDTHS: Record<FilterMenuKey, number> = {
  location: 224,
  status: 208,
  level: 168,
};
const SCREEN_MARGIN = 16;

function RotatingPillChevron({
  open,
  color,
  reducedMotion,
}: {
  open: boolean;
  color: string;
  reducedMotion: boolean;
}) {
  const rot = useSharedValue(open ? 180 : 0);

  useEffect(() => {
    rot.value = reducedMotion
      ? open ? 180 : 0
      : withTiming(open ? 180 : 0, { duration: 160, easing: EASE_OUT });
  }, [open, reducedMotion, rot]);

  const style = useAnimatedStyle(
    () => ({ transform: [{ rotate: `${rot.value}deg` }] }),
    Platform.OS === 'web' ? [rot] : undefined,
  );

  return (
    <Animated.View style={style}>
      <ChevronDown size={14} color={color} />
    </Animated.View>
  );
}

export function InventoryLookupScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const { goBack, navigate, params } = useNavigation();
  const { session } = useAuth();
  const client = useQueryClient();
  const canMove = sessionIs(session, ROLES.adminOrStaff);
  const insets = useSafeAreaInsets();
  const mountedRef = useRef(true);
  const [recoveringLocationId, setRecoveringLocationId] = useState<string | null>(null);
  const recovering = recoveringLocationId !== null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const screenRef = useRef<React.ComponentRef<typeof View>>(null);
  const filterBarWrapRef = useRef<React.ComponentRef<typeof View>>(null);
  const screenLayoutRef = useRef({ width: 390, height: 844 });
  const filterBarLayoutRef = useRef({ y: 216, height: 52 });
  const filterScrollXRef = useRef(0);
  const filterPillLayoutsRef = useRef<Record<FilterMenuKey, { x: number; width: number }>>({
    location: { x: 16, width: 120 },
    status: { x: 144, width: 112 },
    level: { x: 264, width: 100 },
  });
  const [renderedFilterSheet, setRenderedFilterSheet] = useState<FilterSheetKind>(null);
  const menuProgress = useSharedValue(0);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState(() => (typeof params?.search === 'string' ? params.search : ''));
  const [shelfScan, setShelfScan] = useState(false);
  const [shelfCheck, setShelfCheck] = useState<{ scanned: string; ok: boolean } | null>(null);
  const [inventoryTab, setInventoryTab] = useState<'containers' | 'skus'>('containers');
  const [selectedLocation, setSelectedLocation] = useState('ALL');
  const [selectedStatus, setSelectedStatus] = useState('ALL');
  const [selectedLevel, setSelectedLevel] = useState<LevelFilterKey>('ALL');
  const [filterSheet, setFilterSheet] = useState<FilterSheetKind>(null);

  useEffect(() => {
    if (!filterSheet || Platform.OS === 'web') return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      setFilterSheet(null);
      return true;
    });
    return () => back.remove();
  }, [filterSheet]);
  const [filterAnchor, setFilterAnchor] = useState<{
    left: number;
    top: number;
    width: number;
    maxHeight: number;
  }>({
    left: SCREEN_MARGIN,
    top: 266,
    width: FILTER_MENU_WIDTHS.location,
    maxHeight: 280,
  });

  const filterSheetRef = useRef(filterSheet);
  filterSheetRef.current = filterSheet;
  const renderedFilterSheetRef = useRef(renderedFilterSheet);
  renderedFilterSheetRef.current = renderedFilterSheet;

  const finishFilterClose = useCallback(() => {
    if (!filterSheetRef.current) {
      renderedFilterSheetRef.current = null;
      setRenderedFilterSheet(null);
    }
  }, []);

  useEffect(() => {
    cancelAnimation(menuProgress);
    if (filterSheet) {
      renderedFilterSheetRef.current = filterSheet;
      setRenderedFilterSheet(filterSheet);
      menuProgress.value = withTiming(1, {
        duration: reducedMotion ? 100 : 160,
        easing: EASE_OUT,
      });
    } else if (renderedFilterSheetRef.current) {
      menuProgress.value = withTiming(
        0,
        {
          duration: reducedMotion ? 85 : 120,
          easing: EASE_OUT,
        },
        (finished) => {
          if (finished) {
            scheduleOnRN(finishFilterClose);
          }
        },
      );
    }
  }, [filterSheet, reducedMotion, menuProgress, finishFilterClose]);

  const filterMenuAnimStyle = useAnimatedStyle(
    () => {
      if (reducedMotion) {
        return { opacity: menuProgress.value };
      }
      return {
        opacity: menuProgress.value,
        transform: [
          { scale: interpolate(menuProgress.value, [0, 1], [0.95, 1]) },
          { translateY: interpolate(menuProgress.value, [0, 1], [-4, 0]) },
        ],
      };
    },
    Platform.OS === 'web' ? [menuProgress, reducedMotion] : undefined,
  );

  const openFilterMenu = useCallback(
    (kind: FilterMenuKey) => {
      Keyboard.dismiss();
      triggerHaptic('tap');
      if (filterSheet === kind) {
        setFilterSheet(null);
        return;
      }
      const applyAnchor = (barY: number, barH: number) => {
        const { width: screenW, height: screenH } = screenLayoutRef.current;
        const pill = filterPillLayoutsRef.current[kind];
        const menuWidth = Math.min(FILTER_MENU_WIDTHS[kind], Math.max(150, screenW - SCREEN_MARGIN * 2));
        const rawLeft = pill.x - filterScrollXRef.current;
        const left = Math.max(SCREEN_MARGIN, Math.min(rawLeft, screenW - menuWidth - SCREEN_MARGIN));
        // Filter bar has 8px vertical padding; subtract 2px so the popup sits cleanly 6px below the pill border.
        const top = barY + barH - 2;
        const maxHeight = Math.max(160, Math.min(288, screenH - top - Math.max(insets.bottom, 16) - 12));
        setFilterAnchor({ left, top, width: menuWidth, maxHeight });
        setFilterSheet(kind);
      };

      const barNode = filterBarWrapRef.current;
      const rootNode = screenRef.current;
      if (barNode && rootNode && typeof barNode.measureLayout === 'function') {
        try {
          barNode.measureLayout(
            rootNode,
            (_x: number, y: number, _w: number, h: number) => {
              if (!mountedRef.current) return;
              filterBarLayoutRef.current = { y, height: h };
              applyAnchor(y, h);
            },
            () => {
              if (!mountedRef.current) return;
              const { y: barY, height: barH } = filterBarLayoutRef.current;
              applyAnchor(barY, barH);
            },
          );
          return;
        } catch {
          // Fall back to cached layout metrics below.
        }
      }
      const { y: barY, height: barH } = filterBarLayoutRef.current;
      applyAnchor(barY, barH);
    },
    [filterSheet, insets.bottom],
  );
  const places = usePlaceDirectory();
  const shelfName = (code: string) => {
    const raw = places.locations.find(location => location.code === code)?.name ?? code;
    return formatPlaceLabel(raw, code);
  };
  const [verifiedContainer, setVerifiedContainer] = useState<ContainerListItem | null>(null);
  const [isVerifyingBarcode, setIsVerifyingBarcode] = useState(false);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [serverSearch, setServerSearch] = useState('');
  const verificationRequest = useRef(0);

  const operatingQuery = useQuery({
    queryKey: ['operating-context'],
    queryFn: () => getOperatingContext(),
    refetchInterval: 30_000,
  });
  const activeWarehouseId = operatingQuery.data?.warehouse.id || '';

  const containersQuery = useQuery({
    queryKey: ['inventory-containers', activeWarehouseId, serverSearch],
    queryFn: ({ signal }) => listContainers({ warehouseId: activeWarehouseId, search: serverSearch || undefined, eligibleOnly: false, take: 500 }, signal),
    enabled: Boolean(activeWarehouseId) && inventoryTab === 'containers',
  });
  const inventoryQuery = useInfiniteQuery({
    queryKey: ['inventory-stock', activeWarehouseId, serverSearch],
    queryFn: ({ pageParam, signal }) => listInventory({ warehouseId: activeWarehouseId, search: serverSearch || undefined, skip: pageParam, take: 200 }, signal),
    initialPageParam: 0,
    getNextPageParam: (page, pages) => {
      const loaded = pages.reduce((count, item) => count + item.items.length, 0);
      return page.items.length > 0 && loaded < page.total ? loaded : undefined;
    },
    enabled: Boolean(activeWarehouseId) && inventoryTab === 'skus',
  });
  const canRecoverVerified = Boolean(verifiedContainer && canRecoverContainer(verifiedContainer, canMove));
  const recoverLocations = useQuery({
    queryKey: ['recover-locations', activeWarehouseId],
    queryFn: ({ signal }) => listStorageLocations({ warehouseId: activeWarehouseId, activeOnly: true }, signal),
    enabled: Boolean(activeWarehouseId) && canRecoverVerified,
  });

  const containers = containersQuery.data?.items || [];
  const containerTotal = containersQuery.data?.total || 0;
  const stockSummary = summarizeWarehouseStock(inventoryQuery.data?.pages[0]);
  const catalogProducts = useMemo(
    () => groupInventoryByProduct(inventoryQuery.data?.pages.flatMap(page => page.items) || []),
    [inventoryQuery.data],
  );
  const levelOptions: { value: LevelFilterKey; label: string }[] = [
    { value: 'ALL', label: 'All Levels' },
    ...[...new Set(containers.flatMap(container => container.currentLevelNo == null ? [] : [container.currentLevelNo]))]
      .sort((a, b) => a - b)
      .map(value => ({ value, label: `Level ${value}` })),
  ];
  const activeQuery = inventoryTab === 'containers' ? containersQuery : inventoryQuery;
  const loading = operatingQuery.isPending || (Boolean(activeWarehouseId) && activeQuery.isPending);
  const loadError = operatingQuery.error || (activeWarehouseId ? activeQuery.error : null);

  useEffect(() => {
    const timer = setTimeout(() => setServerSearch(searchTerm.trim().slice(0, 100)), 250);
    return () => clearTimeout(timer);
  }, [searchTerm]);

  useEffect(() => {
    if (typeof params?.search === 'string') {
      setSearchTerm(params.search);
    }
  }, [params?.search]);

  useEffect(() => {
    verificationRequest.current++;
    setVerifiedContainer(null);
    setVerificationError(null);
    setSelectedLocation(typeof params?.locationId === 'string' && params.locationId ? `storage:${params.locationId}` : 'ALL');
    setSelectedStatus('ALL');
    setSelectedLevel('ALL');
    setIsVerifyingBarcode(false);
    return () => {
      verificationRequest.current++;
    };
  }, [activeWarehouseId, params?.locationId]);

  const handleRecoverVerified = async (storageLocationId: string) => {
    if (!verifiedContainer || recovering) return;
    triggerHaptic('tap');
    setRecoveringLocationId(storageLocationId);
    setVerificationError(null);
    try {
      await recoverContainer(verifiedContainer.id, { storageLocationId, levelNo: 1 });
      if (!mountedRef.current) return;
      triggerHaptic('success');
      toast.success(t('Container location updated.'));
      setVerifiedContainer(null);
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      void client.invalidateQueries({ queryKey: ['inventory-stock'] });
      void client.invalidateQueries({ queryKey: ['container-detail'] });
      void client.invalidateQueries({ queryKey: ['stock-vouchers'] });
      void client.invalidateQueries({ queryKey: ['stock-voucher'] });
      void client.invalidateQueries({ queryKey: ['outbound-voucher-preview'] });
    } catch (failure) {
      if (!mountedRef.current) return;
      triggerHaptic('error');
      setVerificationError(getUserErrorMessage(failure, 'The container could not be recovered.'));
    } finally {
      if (mountedRef.current) setRecoveringLocationId(null);
    }
  };

  const handleVerifyBarcode = async (codeToVerify?: string) => {
    const raw = (codeToVerify ?? searchTerm).trim();
    if (!raw) {
      setVerificationError('Enter a container barcode to verify.');
      return;
    }

    if (isVerifyingBarcode) return;
    triggerHaptic('tap');
    setVerifiedContainer(null);
    setVerificationError(null);
    setIsVerifyingBarcode(true);
    const request = ++verificationRequest.current;
    try {
      const res = await getContainerWithListContext(raw, activeWarehouseId);
      if (request !== verificationRequest.current) return;
      if (res && res.barcode) {
        setVerifiedContainer(res);
        triggerHaptic('success');
        toast.success(`Container ${res.barcode} verified with backend!`);
        return;
      }
      throw new ApiError(404, 'container_not_found', t('Container "{code}" was not found in the registry.', { code: raw }));
    } catch (error) {
      if (request !== verificationRequest.current) return;
      setVerificationError(
        error instanceof ApiError && error.status === 404
          ? t('Container "{code}" was not found in the registry.', { code: raw })
          : getUserErrorMessage(error, 'Container could not be verified. Try again.'),
      );
    } finally {
      if (request === verificationRequest.current) setIsVerifyingBarcode(false);
    }
  };

  const endpointLabel = (endpointId: string, fallbackCode?: string | null) => {
    const raw = places.endpoints.find(ep => ep.id === endpointId)?.name ?? fallbackCode;
    return raw ? formatPlaceLabel(raw, raw) : t('At Station');
  };
  const locationOptions = useMemo(() => containerLocationFilters(containers), [containers]);
  const statusOptions = useMemo(() => containerStatusFilters(containers), [containers]);

  const locationLabel = (key: string) => {
    if (key === 'ALL') return t('All locations');
    if (key === 'UNLOCATED') return t('Not on a shelf');
    if (key.startsWith('endpoint:')) {
      const endpointId = key.slice('endpoint:'.length);
      return endpointLabel(endpointId, locationOptions.find(option => option.key === key)?.label);
    }
    return shelfName(locationOptions.find(option => option.key === key)?.label ?? key);
  };
  const statusFilterLabel = (key: string) => (key === 'ALL' ? t('All statuses') : statusLabel(key));

  const activeLocationFilter =
    selectedLocation === 'ALL'
    || locationOptions.some(location => location.key === selectedLocation)
    || selectedLocation.startsWith('storage:')
      ? selectedLocation
      : 'ALL';
  const activeStatusFilter = statusOptions.some(status => status.key === selectedStatus) ? selectedStatus : 'ALL';

  const filteredContainers = useMemo(() => {
    return containers.filter((c) => {
      if (activeLocationFilter !== 'ALL' && getContainerLocation(c).key !== activeLocationFilter) return false;
      if (activeStatusFilter !== 'ALL' && String(c.status || 'UNKNOWN') !== activeStatusFilter) return false;
      if (selectedLevel !== 'ALL' && c.currentLevelNo !== selectedLevel) return false;
      return true;
    });
  }, [containers, activeLocationFilter, activeStatusFilter, selectedLevel]);

  const onAccentInk = colors.darkActionText;
  const hasActiveFilters = activeLocationFilter !== 'ALL' || activeStatusFilter !== 'ALL' || selectedLevel !== 'ALL';

  const activeSheetKind = filterSheet ?? renderedFilterSheet;
  const sheetOptions = activeSheetKind === 'location'
    ? locationOptions.map(opt => ({ key: opt.key, label: locationLabel(opt.key), count: opt.count }))
    : activeSheetKind === 'status'
      ? statusOptions.map(opt => ({ key: opt.key, label: statusFilterLabel(opt.key), count: opt.count }))
      : levelOptions.map(opt => ({
          key: String(opt.value),
          label: opt.value === 'ALL' ? t('All levels') : t('Level {level}', { level: opt.value }),
          count: null as number | null,
        }));

  return (
    <View
      ref={screenRef}
      style={styles.screen}
      onLayout={(e) => {
        screenLayoutRef.current = {
          width: e.nativeEvent.layout.width,
          height: e.nativeEvent.layout.height,
        };
      }}
    >
      <ScreenHeader
        title="Inventory"
        subtitle={
          operatingQuery.data?.warehouse.name ||
          (operatingQuery.isPending ? 'Loading Warehouse…' : undefined)
        }
        canGoBack
        onBack={() => {
          if (filterSheet) setFilterSheet(null);
          else goBack();
        }}
      />

      <View style={styles.controlsHeader}>
        <View style={styles.searchRow}>
          <TextField
            containerStyle={styles.searchField}
            accessibilityLabel="Search inventory"
            value={searchTerm}
            onChangeText={setSearchTerm}
            onSubmitEditing={() => {
              void handleVerifyBarcode();
            }}
            placeholder={inventoryTab === 'containers' ? 'Search container or SKU...' : 'Search product, SKU, or location...'}
            maxLength={100}
            showClearButton
            autoCapitalize="none"
            autoCorrect={false}
            leftIcon={<Search size={18} color={colors.textMuted} />}
          />
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              setScannerOpen(true);
            }}
            style={({ pressed }) => [styles.scanButton, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel="Open barcode scanner"
          >
            <ScanLine size={20} color={colors.textPrimary} />
          </Pressable>
        </View>

        <SegmentedControl
          options={[
            { label: t('Containers ({count})', { count: filteredContainers.length }), value: 'containers' },
            {
              label: inventoryQuery.data
                ? t('By SKU ({count})', { count: catalogProducts.length })
                : t('By SKU'),
              value: 'skus',
            },
          ]}
          value={inventoryTab}
          onChange={(val) => {
            triggerHaptic('tap');
            setFilterSheet(null);
            setInventoryTab(val as 'containers' | 'skus');
          }}
        />
      </View>

      {isVerifyingBarcode ? (
        <Text variant="caption" color="textSecondary" style={styles.statusBannerText}>
          Verifying Container…
        </Text>
      ) : null}
      {verificationError ? (
        <Text variant="body" color="dangerText" accessibilityRole="alert" style={styles.statusBannerText}>
          {verificationError}
        </Text>
      ) : null}
      {loading && !activeWarehouseId ? (
        <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
          <SkeletonCardList count={4} />
        </View>
      ) : null}
      {loadError ? (
        <View style={styles.errorBox}>
          <Text variant="body" color="dangerText" accessibilityRole="alert">
            {getUserErrorMessage(loadError, 'Could not load inventory. Try again.')}
          </Text>
          <Button
            title="Retry"
            variant="outline"
            onPress={() => {
              void operatingQuery.refetch();
              if (activeWarehouseId) void activeQuery.refetch();
            }}
          />
        </View>
      ) : null}

      {verifiedContainer ? (
        <View style={styles.verifiedCard}>
          <View style={styles.verifiedCardHeader}>
            <View style={styles.verifiedBadgeRow}>
              <CheckCircle2 size={17} color={colors.success} />
              <Text variant="bodyMedium" fontWeight="700" color="successText" numberOfLines={1} style={{ flexShrink: 1 }}>
                {verifiedContainer.barcode}
              </Text>
            </View>
            <StatusPill status={verifiedContainer.status || 'UNKNOWN'} size="sm" />
            <Pressable
              onPress={() => {
                triggerHaptic('tap');
                setVerifiedContainer(null);
              }}
              hitSlop={10}
              style={styles.verifiedCloseBtn}
              accessibilityRole="button"
              accessibilityLabel={t('Dismiss verified card')}
            >
              <X size={16} color={colors.foregroundStrong} />
            </Pressable>
          </View>

          <View style={styles.verifiedBody}>
            <Text variant="bodyMedium" fontWeight="600" numberOfLines={1}>
              {verifiedContainer.productName} · {verifiedContainer.productSku}
            </Text>
            <Text variant="caption" color="textSecondary">
              {verifiedContainer.currentStorageLocationCode
                ? `${shelfName(verifiedContainer.currentStorageLocationCode)}${
                    verifiedContainer.currentLevelNo ? ` · ${t('Level {level}', { level: verifiedContainer.currentLevelNo })}` : ''
                  }`
                : verifiedContainer.currentEndpointCode
                  ? formatPlaceLabel(verifiedContainer.currentEndpointCode, verifiedContainer.currentEndpointCode)
                  : t('Not on a shelf')}
            </Text>
          </View>

          <View style={styles.verifiedActions}>
            <Pressable
              onPress={() => {
                triggerHaptic('tap');
                setShelfCheck(null);
                setShelfScan(true);
              }}
              style={({ pressed }) => [styles.verifiedSecondaryBtn, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel={t('Scan the shelf to compare')}
            >
              <ScanLine size={14} color={colors.textPrimary} />
              <Text variant="caption" fontWeight="600" color="textPrimary">
                Check shelf
              </Text>
            </Pressable>

            {canMove && verifiedContainer.status === 'STORED' && verifiedContainer.currentStorageLocationId && !verifiedContainer.inActiveTransport ? (
              <Button
                title="Move To Another Shelf"
                icon={ArrowUpRight}
                size="sm"
                onPress={() => {
                  triggerHaptic('tap');
                  navigate('transport_create', { workflow: 'INTERNAL_RELOCATION', containers: [verifiedContainer.barcode] });
                }}
              />
            ) : null}
          </View>

          {shelfCheck ? (
            <Text variant="caption" fontWeight="600" color={shelfCheck.ok ? 'successText' : 'dangerText'}>
              {shelfCheck.ok
                ? t('Matches {shelf}', { shelf: shelfName(shelfCheck.scanned) })
                : t('Scanned {scanned}, recorded {recorded}', {
                    scanned: shelfName(shelfCheck.scanned),
                    recorded: verifiedContainer.currentStorageLocationCode
                      ? shelfName(verifiedContainer.currentStorageLocationCode)
                      : t('Not on a shelf'),
                  })}
            </Text>
          ) : null}

          {canRecoverVerified ? (
            <View style={styles.recoverBlock}>
              <Text variant="caption" color="textSecondary">
                This container lost its place. Which shelf is it on now? (level 1)
              </Text>
              {recoverLocations.isPending ? (
                <ActivityIndicator color={colors.textPrimary} />
              ) : recoverLocations.isError ? (
                <EmptyState
                  compact
                  tone="danger"
                  title="Shelves Unavailable"
                  message={getUserErrorMessage(recoverLocations.error, 'Could not load active shelves.')}
                  actionTitle="Retry"
                  onAction={() => { void recoverLocations.refetch(); }}
                />
              ) : (recoverLocations.data?.items ?? []).filter(location => location.isActive).length === 0 ? (
                <Text variant="caption" color="textSecondary">
                  No active shelves are configured in this warehouse.
                </Text>
              ) : (
                (recoverLocations.data?.items ?? [])
                  .filter(location => location.isActive)
                  .map(location => (
                    <Button
                      key={location.id}
                      title={`${location.code} · ${location.name}`}
                      variant="outline"
                      size="sm"
                      disabled={recovering}
                      loading={recoveringLocationId === location.id}
                      onPress={() => {
                        void handleRecoverVerified(location.id);
                      }}
                    />
                  ))
              )}
            </View>
          ) : null}
        </View>
      ) : null}

      {inventoryTab === 'containers' && Boolean(activeWarehouseId) ? (
        <>
          <View
            ref={filterBarWrapRef}
            collapsable={false}
            onLayout={(e) => {
              filterBarLayoutRef.current = {
                y: e.nativeEvent.layout.y,
                height: e.nativeEvent.layout.height,
              };
            }}
          >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterBar}
            style={styles.filterBarScroll}
            scrollEventThrottle={16}
            onScroll={(e) => {
              filterScrollXRef.current = e.nativeEvent.contentOffset.x;
            }}
          >
            <View
              onLayout={(e) => {
                filterPillLayoutsRef.current.location = {
                  x: e.nativeEvent.layout.x,
                  width: e.nativeEvent.layout.width,
                };
              }}
            >
              <Pressable
                onPress={() => openFilterMenu('location')}
                style={({ pressed }) => [
                  styles.filterPill,
                  activeLocationFilter !== 'ALL' && styles.filterPillActive,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="button"
                accessibilityState={{ expanded: filterSheet === 'location' }}
                accessibilityLabel="Filter by location"
              >
                <MapPin size={14} color={activeLocationFilter !== 'ALL' ? onAccentInk : colors.textPrimary} />
                <Text
                  variant="caption"
                  fontWeight="600"
                  numberOfLines={1}
                  style={[styles.filterPillText, activeLocationFilter !== 'ALL' && { color: onAccentInk }]}
                >
                  {locationLabel(activeLocationFilter)}
                </Text>
                <RotatingPillChevron
                  open={filterSheet === 'location'}
                  color={activeLocationFilter !== 'ALL' ? onAccentInk : colors.foregroundStrong}
                  reducedMotion={reducedMotion}
                />
              </Pressable>
            </View>

            <View
              onLayout={(e) => {
                filterPillLayoutsRef.current.status = {
                  x: e.nativeEvent.layout.x,
                  width: e.nativeEvent.layout.width,
                };
              }}
            >
              <Pressable
                onPress={() => openFilterMenu('status')}
                style={({ pressed }) => [
                  styles.filterPill,
                  activeStatusFilter !== 'ALL' && styles.filterPillActive,
                  pressed && styles.pressed,
                ]}
                accessibilityRole="button"
                accessibilityState={{ expanded: filterSheet === 'status' }}
                accessibilityLabel="Filter by status"
              >
                <ListFilter size={14} color={activeStatusFilter !== 'ALL' ? onAccentInk : colors.textPrimary} />
                <Text
                  variant="caption"
                  fontWeight="600"
                  numberOfLines={1}
                  style={[styles.filterPillText, activeStatusFilter !== 'ALL' && { color: onAccentInk }]}
                >
                  {statusFilterLabel(activeStatusFilter)}
                </Text>
                <RotatingPillChevron
                  open={filterSheet === 'status'}
                  color={activeStatusFilter !== 'ALL' ? onAccentInk : colors.foregroundStrong}
                  reducedMotion={reducedMotion}
                />
              </Pressable>
            </View>

            {levelOptions.length > 1 ? (
              <View
                onLayout={(e) => {
                  filterPillLayoutsRef.current.level = {
                    x: e.nativeEvent.layout.x,
                    width: e.nativeEvent.layout.width,
                  };
                }}
              >
                <Pressable
                  onPress={() => openFilterMenu('level')}
                  style={({ pressed }) => [
                    styles.filterPill,
                    selectedLevel !== 'ALL' && styles.filterPillActive,
                    pressed && styles.pressed,
                  ]}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: filterSheet === 'level' }}
                  accessibilityLabel="Filter by level"
                >
                  <Layers size={14} color={selectedLevel !== 'ALL' ? onAccentInk : colors.textPrimary} />
                  <Text
                    variant="caption"
                    fontWeight="600"
                    numberOfLines={1}
                    style={[styles.filterPillText, selectedLevel !== 'ALL' && { color: onAccentInk }]}
                  >
                    {selectedLevel === 'ALL' ? t('All levels') : t('Level {level}', { level: selectedLevel })}
                  </Text>
                  <RotatingPillChevron
                    open={filterSheet === 'level'}
                    color={selectedLevel !== 'ALL' ? onAccentInk : colors.foregroundStrong}
                    reducedMotion={reducedMotion}
                  />
                </Pressable>
              </View>
            ) : null}

            {hasActiveFilters ? (
              <Pressable
                onPress={() => {
                  triggerHaptic('tap');
                  setSelectedLocation('ALL');
                  setSelectedStatus('ALL');
                  setSelectedLevel('ALL');
                }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Clear filters"
                style={styles.clearFilters}
              >
                <Text variant="caption" fontWeight="600" color="textSecondary">
                  Clear
                </Text>
              </Pressable>
            ) : null}
          </ScrollView>
          </View>

          {loading ? (
            <View style={{ paddingHorizontal: 16, paddingTop: 4 }}>
              <SkeletonCardList count={4} />
            </View>
          ) : (
          <FlatList
            data={filteredContainers}
            keyExtractor={(item) => item.id || item.barcode}
            style={styles.listArea}
            contentContainerStyle={[styles.listContent, { paddingBottom: Math.max(insets.bottom, 28) }]}
            keyboardShouldPersistTaps="handled"
            initialNumToRender={20}
            windowSize={7}
            refreshControl={
              <RefreshControl
                refreshing={containersQuery.isRefetching}
                onRefresh={() => {
                  void containersQuery.refetch();
                }}
                tintColor={colors.textPrimary}
              />
            }
            ListHeaderComponent={
              containerTotal > containers.length ? (
                <Text variant="caption" color="textMuted" style={styles.truncationBanner}>
                  {t('Showing {shown} of {total} containers.', { shown: containers.length, total: containerTotal })}
                </Text>
              ) : undefined
            }
            ListEmptyComponent={
              !loading && !loadError ? (
                <View style={styles.emptyState}>
                  <Package size={36} color={colors.textMuted} />
                  <Text variant="headline" style={styles.emptyTitle}>
                    No matching containers found
                  </Text>
                  <Text variant="caption" color="textSecondary" textAlign="center">
                    Try searching with a different container barcode or SKU.
                  </Text>
                </View>
              ) : undefined
            }
            renderItem={({ item: c, index }) => {
              const statusText = String(c.status || 'UNKNOWN');
              const isStored = statusText === 'STORED';
              const isFirst = index === 0;
              const isLast = index === filteredContainers.length - 1;
              const placeText = c.currentStorageLocationCode
                ? shelfName(c.currentStorageLocationCode)
                : c.currentEndpointId
                  ? endpointLabel(c.currentEndpointId, c.currentEndpointCode)
                  : c.status === 'ISSUED'
                    ? t('Issued')
                    : t('Not on a shelf');
              const levelSuffix = c.currentStorageLocationCode && c.currentLevelNo
                ? ` · ${t('Level {level}', { level: c.currentLevelNo })}`
                : '';

              const showMove = Boolean(canMove && isStored && c.currentStorageLocationId && !c.inActiveTransport);

              return (
                <View
                  style={[
                    styles.insetRowWrap,
                    isFirst && styles.insetRowFirst,
                    isLast && styles.insetRowLast,
                  ]}
                >
                  {index > 0 ? <View style={styles.insetRowDivider} /> : null}
                  <View style={styles.containerRowShell}>
                    <Pressable
                      onPress={() => {
                        triggerHaptic('tap');
                        navigate('container_detail', { containerId: c.id, barcode: c.barcode });
                      }}
                      style={({ pressed }) => [
                        styles.containerRow,
                        showMove && styles.containerRowWithAction,
                        pressed && styles.rowPressed,
                      ]}
                      accessibilityRole="button"
                      accessibilityLabel={`Open container ${c.barcode} details`}
                    >
                      <View style={styles.containerRowIdentity}>
                        <Text variant="bodyMedium" display="bold" numberOfLines={1} style={[styles.containerBarcodeTitle, styles.tabularValue]}>
                          {c.barcode}
                        </Text>
                        <StatusPill status={c.status || 'UNKNOWN'} size="sm" />
                      </View>

                      <Text variant="bodyMedium" numberOfLines={1} style={styles.productLine}>
                        {c.productName || t('Product Unavailable')}
                        <Text variant="caption" color="textSecondary">
                          {` · ${c.productSku || t('SKU Unavailable')}`}
                          {c.contentsQuantity != null ? ` · ${t('Qty {quantity}', { quantity: c.contentsQuantity })}` : ''}
                        </Text>
                      </Text>

                      <View style={styles.locationRow}>
                        <MapPin
                          size={13}
                          color={c.currentStorageLocationCode || c.currentEndpointId ? colors.textSecondary : colors.textMuted}
                        />
                        <Text
                          variant="caption"
                          color={c.currentStorageLocationCode || c.currentEndpointId ? 'textPrimary' : 'textMuted'}
                          fontWeight={c.currentStorageLocationCode || c.currentEndpointId ? '600' : '400'}
                          numberOfLines={1}
                          style={styles.locationText}
                        >
                          {placeText}
                          {levelSuffix}
                        </Text>
                      </View>
                    </Pressable>
                    {showMove ? (
                      <Pressable
                        onPress={() => {
                          triggerHaptic('tap');
                          navigate('transport_create', { workflow: 'INTERNAL_RELOCATION', containers: [c.barcode] });
                        }}
                        hitSlop={8}
                        style={({ pressed }) => [styles.moveChip, styles.moveChipAccessory, pressed && styles.pressed]}
                        accessibilityRole="button"
                        accessibilityLabel={`Move container ${c.barcode} to another shelf`}
                      >
                        <ArrowUpRight size={13} color={colors.primaryText} strokeWidth={2.2} />
                        <Text variant="caption" fontWeight="600" color="primaryText">
                          Move
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              );
            }}
          />
          )}
        </>
      ) : null}

      {inventoryTab === 'skus' && Boolean(activeWarehouseId) ? (
        loading ? (
          <View style={{ paddingHorizontal: 16, paddingTop: 8 }}>
            <SkeletonCardList count={4} />
          </View>
        ) : (
        <FlatList
          style={styles.listArea}
          data={catalogProducts}
          keyExtractor={(prod) => prod.id}
          contentContainerStyle={[styles.skuListContent, { paddingBottom: Math.max(insets.bottom, 28) }]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          initialNumToRender={10}
          maxToRenderPerBatch={8}
          windowSize={7}
          removeClippedSubviews={Platform.OS === 'android'}
          onEndReachedThreshold={0.4}
          onEndReached={() => {
            if (inventoryQuery.hasNextPage && !inventoryQuery.isFetchingNextPage && !inventoryQuery.isFetchNextPageError) {
              void inventoryQuery.fetchNextPage();
            }
          }}
          refreshControl={
            <RefreshControl
              refreshing={inventoryQuery.isRefetching && !inventoryQuery.isFetchingNextPage}
              onRefresh={() => {
                void inventoryQuery.refetch();
              }}
              tintColor={colors.textPrimary}
            />
          }
          ListHeaderComponent={
            stockSummary ? (
              <View style={styles.stockSummaryCard}>
                <View style={styles.stockMetric}>
                  <Text display="bold" style={[styles.stockMetricValue, styles.tabularValue]}>
                    {stockSummary.totalContainers}
                  </Text>
                  <Text variant="caption" color="textMuted" style={styles.stockMetricLabel}>
                    Total Stock
                  </Text>
                </View>
                <View style={styles.stockMetricDivider} />
                <View style={styles.stockMetric}>
                  <Text display="bold" style={[styles.stockMetricValue, styles.tabularValue]}>
                    {stockSummary.allocatedContainers}
                  </Text>
                  <Text variant="caption" color="textMuted" style={styles.stockMetricLabel}>
                    Allocated
                  </Text>
                </View>
                <View style={styles.stockMetricDivider} />
                <View style={styles.stockMetric}>
                  <Text display="bold" style={[styles.stockMetricValue, styles.tabularValue]}>
                    {stockSummary.unallocatedContainers}
                  </Text>
                  <Text variant="caption" color="textMuted" style={styles.stockMetricLabel}>
                    Unallocated
                  </Text>
                </View>
              </View>
            ) : undefined
          }
          renderItem={({ item: prod }) => (
            <View style={styles.productCard}>
              <View style={styles.productCardHeader}>
                <View style={styles.productHeaderText}>
                  <Text variant="bodyMedium" fontWeight="700" numberOfLines={1}>
                    {prod.name}
                  </Text>
                  <Text variant="code" color="textSecondary" numberOfLines={1}>
                    {prod.sku}
                  </Text>
                </View>
                <View style={styles.stockCountBadge}>
                  <Text variant="bodyMedium" fontWeight="700" style={styles.tabularValue}>
                    {prod.containerCount}
                  </Text>
                </View>
              </View>

              {prod.locations.map((sp, locIndex) => (
                <React.Fragment key={sp.id}>
                  {locIndex > 0 ? <View style={styles.skuDivider} /> : null}
                  <View style={styles.startpointRow}>
                    <MapPin size={13} color={colors.textSecondary} />
                    <View style={styles.startpointInfo}>
                      <Text variant="caption" fontWeight="600" numberOfLines={1} style={styles.tabularValue}>
                        {shelfName(sp.storageLocationCode)} · {t('Level {level}', { level: sp.levelNo })}
                      </Text>
                    </View>
                    <Text variant="caption" color="textSecondary" style={styles.tabularValue}>
                      {sp.containerCount}
                    </Text>
                  </View>
                </React.Fragment>
              ))}
            </View>
          )}
          ListEmptyComponent={
            !loading && !loadError ? (
              <View style={styles.emptyState}>
                <Package size={36} color={colors.textMuted} />
                {!serverSearch && stockSummary && stockSummary.unallocatedContainers > 0 ? (
                  <>
                    <Text variant="headline" style={styles.emptyTitle}>
                      {t('All Confirmed Stock Awaits Putaway')}
                    </Text>
                    <Text variant="caption" color="textSecondary" textAlign="center">
                      {t('{count} containers are in warehouse stock and waiting to be put away onto shelves.', {
                        count: stockSummary.unallocatedContainers,
                      })}
                    </Text>
                  </>
                ) : (
                  <>
                    <Text variant="headline" style={styles.emptyTitle}>
                      No matching products found
                    </Text>
                    <Text variant="caption" color="textSecondary" textAlign="center">
                      Try searching with a different product name, SKU, or storage location.
                    </Text>
                  </>
                )}
              </View>
            ) : undefined
          }
          ListFooterComponent={
            inventoryQuery.hasNextPage ? (
              <Button
                title={inventoryQuery.isFetchingNextPage ? 'Loading…' : 'Load More Stock'}
                variant="outline"
                disabled={inventoryQuery.isFetchingNextPage}
                onPress={() => {
                  void inventoryQuery.fetchNextPage();
                }}
              />
            ) : undefined
          }
        />
        )
      ) : null}

      {renderedFilterSheet ? (
        <View style={styles.filterOverlay} pointerEvents="box-none">
          <Pressable
            style={styles.filterBackdrop}
            onPress={() => setFilterSheet(null)}
            accessibilityRole="button"
            accessibilityLabel={t('Close filters')}
          />
          <Animated.View
            accessibilityLabel={
              activeSheetKind === 'location'
                ? 'Choose a location'
                : activeSheetKind === 'status'
                  ? 'Filter by status'
                  : 'Choose a level'
            }
            style={[
              styles.filterMenu,
              {
                left: filterAnchor.left,
                top: filterAnchor.top,
                width: filterAnchor.width,
                transformOrigin: '0% 0%',
              },
              filterMenuAnimStyle,
            ]}
          >
            <View style={[styles.filterMenuInner, { maxHeight: filterAnchor.maxHeight }]}>
              <ScrollView bounces={false} showsVerticalScrollIndicator={false}>
                {sheetOptions.map((option, index) => {
                  const chosen =
                    activeSheetKind === 'location'
                      ? activeLocationFilter === option.key
                      : activeSheetKind === 'status'
                        ? activeStatusFilter === option.key
                        : String(selectedLevel) === option.key;
                  return (
                    <React.Fragment key={option.key}>
                      {index > 0 ? <View style={styles.filterMenuDivider} /> : null}
                      <Pressable
                        style={({ pressed }) => [
                          styles.filterMenuRow,
                          chosen && styles.filterMenuRowActive,
                          pressed && styles.filterMenuRowPressed,
                        ]}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: chosen }}
                        onPress={() => {
                          triggerHaptic('tap');
                          if (activeSheetKind === 'location') setSelectedLocation(option.key);
                          else if (activeSheetKind === 'status') setSelectedStatus(option.key);
                          else setSelectedLevel(option.key === 'ALL' ? 'ALL' : (Number(option.key) as LevelFilterKey));
                          setFilterSheet(null);
                        }}
                      >
                        <View style={styles.filterMenuCheckSlot}>
                          {chosen ? <Check size={14} color={colors.textPrimary} strokeWidth={2.5} /> : null}
                        </View>
                        <Text
                          variant="bodyMedium"
                          fontWeight={chosen ? '600' : '400'}
                          numberOfLines={1}
                          style={styles.filterMenuText}
                        >
                          {option.label}
                        </Text>
                        {option.count !== null ? (
                          <Text
                            variant="caption"
                            color={chosen ? 'textPrimary' : 'textSecondary'}
                            fontWeight={chosen ? '600' : '400'}
                            style={styles.filterMenuCount}
                          >
                            {option.count}
                          </Text>
                        ) : null}
                      </Pressable>
                    </React.Fragment>
                  );
                })}
              </ScrollView>
            </View>
          </Animated.View>
        </View>
      ) : null}

      <Scanner
        visible={shelfScan}
        expect={['LOCATION']}
        title="Scan the shelf label"
        manualLabel="Shelf code"
        placeholder="Scan or type the shelf code"
        onClose={() => setShelfScan(false)}
        onScanResult={(_raw, scanned) => {
          setShelfScan(false);
          const recorded = verifiedContainer?.currentStorageLocationCode?.toUpperCase() ?? '';
          const location = places.locations.find(
            item => item.code.toUpperCase() === scanned.code.toUpperCase() || item.endpointCode.toUpperCase() === scanned.code.toUpperCase(),
          );
          const ok = !!recorded && (scanned.code.toUpperCase() === recorded || location?.code.toUpperCase() === recorded);
          triggerHaptic(ok ? 'success' : 'error');
          setShelfCheck({ scanned: location?.code ?? scanned.code, ok });
        }}
      />
      <BarcodeScannerHUD
        visible={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanResult={(barcode) => {
          setScannerOpen(false);
          setSearchTerm(barcode);
          void handleVerifyBarcode(barcode);
        }}
      />
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) => StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  pressed: { opacity: 0.78 },
  rowPressed: { backgroundColor: colors.surfaceSubtle },
  tabularValue: { fontVariant: ['tabular-nums'] },
  controlsHeader: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 6,
    gap: 10,
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  searchField: { flex: 1 },
  scanButton: {
    width: 48,
    height: 48,
    borderRadius: radii.control,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    ...shadows.sm,
  },
  statusBannerText: {
    paddingHorizontal: 16,
    paddingVertical: 6,
  },
  loader: { padding: 16 },
  errorBox: {
    marginHorizontal: 16,
    padding: 12,
    gap: 10,
    borderRadius: radii.md,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
  },
  filterBarScroll: { flexGrow: 0 },
  filterBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  filterPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 36,
    paddingHorizontal: 12,
    borderRadius: radii.pill,
    maxWidth: 200,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  filterPillActive: {
    backgroundColor: colors.darkAction,
    borderColor: colors.darkAction,
  },
  filterPillText: { flexShrink: 1 },
  clearFilters: {
    paddingHorizontal: 6,
    height: 36,
    justifyContent: 'center',
  },
  listArea: { flex: 1 },
  listContent: {
    paddingHorizontal: 16,
    paddingTop: 4,
  },
  skuListContent: {
    paddingHorizontal: 16,
    paddingTop: 8,
    gap: 12,
  },
  truncationBanner: {
    paddingHorizontal: 4,
    paddingBottom: 8,
  },
  insetRowWrap: {
    backgroundColor: colors.surface,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
  },
  insetRowFirst: {
    borderTopWidth: 1,
    borderTopLeftRadius: radii.lg,
    borderTopRightRadius: radii.lg,
  },
  insetRowLast: {
    borderBottomWidth: 1,
    borderBottomLeftRadius: radii.lg,
    borderBottomRightRadius: radii.lg,
  },
  insetRowDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.rowSeparator,
    marginLeft: 16,
  },
  containerRowShell: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  containerRow: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 4,
  },
  containerRowWithAction: {
    paddingRight: 10,
  },
  containerRowIdentity: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
  },
  moveChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 28,
    paddingHorizontal: 10,
    borderRadius: radii.pill,
    backgroundColor: colors.primaryLight,
    borderWidth: 1,
    borderColor: colors.primaryBorder,
  },
  moveChipAccessory: {
    marginTop: 12,
    marginRight: 16,
  },
  productLine: { fontWeight: '500' },
  locationRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 2,
  },
  locationText: { flex: 1 },
  stockSummaryCard: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    ...shadows.sm,
  },
  stockMetric: {
    flex: 1,
    alignItems: 'center',
    gap: 3,
  },
  stockMetricValue: {
    fontSize: 20,
    lineHeight: 24,
    letterSpacing: -0.45,
    color: colors.textPrimary,
  },
  stockMetricLabel: {
    fontSize: 10,
    lineHeight: 13,
    fontWeight: '700',
    letterSpacing: 0.65,
    textTransform: 'uppercase',
  },
  containerBarcodeTitle: {
    fontSize: 14.5,
    lineHeight: 19,
    letterSpacing: -0.3,
  },
  stockMetricDivider: {
    width: StyleSheet.hairlineWidth,
    height: 28,
    backgroundColor: colors.border,
  },
  productCard: {
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
    ...shadows.sm,
  },
  productCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.rowSeparator,
  },
  productHeaderText: { flex: 1, minWidth: 0, gap: 2 },
  stockCountBadge: {
    minWidth: 36,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceSubtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  skuDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.rowSeparator,
    marginLeft: 16,
  },
  startpointRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  startpointInfo: { flex: 1, minWidth: 0 },
  chevronOpen: {
    transform: [{ rotate: '180deg' }],
  },
  filterOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 40,
    elevation: 20,
  },
  filterBackdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: isDark ? 'rgba(0, 0, 0, 0.26)' : 'rgba(15, 23, 42, 0.06)',
  },
  filterMenu: {
    position: 'absolute',
    borderRadius: 14,
    borderCurve: 'continuous',
    backgroundColor: colors.surface,
    ...shadows.float,
  },
  filterMenuInner: {
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: isDark ? colors.borderStrong : colors.border,
    overflow: 'hidden',
  },
  filterMenuDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.rowSeparator,
  },
  filterMenuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
    paddingHorizontal: 13,
    paddingVertical: 10,
  },
  filterMenuRowActive: {
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(18, 19, 23, 0.04)',
  },
  filterMenuRowPressed: {
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.11)' : colors.surfaceMuted,
  },
  filterMenuCheckSlot: {
    width: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterMenuText: { flex: 1 },
  filterMenuCount: {
    minWidth: 24,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 48,
    paddingHorizontal: 24,
    gap: 8,
  },
  emptyTitle: { marginTop: 4 },
  verifiedCard: {
    marginHorizontal: 16,
    marginTop: 6,
    backgroundColor: colors.surface,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.successBorder,
    padding: 14,
    gap: 10,
    ...shadows.sm,
  },
  verifiedCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  verifiedBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  verifiedCloseBtn: {
    padding: 4,
    borderRadius: radii.sm,
    backgroundColor: colors.surfaceSubtle,
  },
  verifiedBody: { gap: 2 },
  verifiedActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingTop: 4,
  },
  verifiedSecondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceSubtle,
    borderWidth: 1,
    borderColor: colors.border,
  },
  recoverBlock: {
    marginTop: 4,
    gap: 8,
  },
});
