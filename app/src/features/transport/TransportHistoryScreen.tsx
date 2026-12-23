import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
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
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AlertTriangle, ArrowRight, Check, Search } from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import {
  getOperatingContext,
  getUserErrorMessage,
  listTransportRequests,
  queueTransportRequest,
  type TransportRequestListItem,
} from '../../shared/api';
import { useAuth } from '../auth/authContext';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { toast } from '../../shared/context/ToastContext';
import { t } from '../../shared/i18n';
import { useLanguage } from '../../shared/i18n/LanguageContext';
import {
  EASE_OUT,
  SkeletonPulse,
  useReducedMotionPreference,
} from '../../shared/motion';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { useRealtimeEvents } from '../../shared/realtime';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import {
  CurvedChevronDown,
  CurvedChevronRight,
  EmptyState,
  ScreenHeader,
  SegmentedControl,
  StatusPill,
  Text,
  TextField,
} from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import {
  formatDispatchContainerSummary,
  formatDispatchRoute,
  formatDispatchTimestamp,
  formatPlaceLabel,
  formatWorkflowDisplayName,
  requestStatusLabel,
} from './dispatchData';
import { invalidateTransportState } from './transportCache';

type CategoryFilter = 'ALL' | 'INBOUND' | 'OUTBOUND' | 'INTERNAL';
export type TabFilter = 'TOTAL' | 'ACTIVE' | 'DONE' | 'VOID';

export interface TransportOrder {
  id: string;
  rawId: string;
  requestCode: string;
  rawStatus: string;
  workflowName: string;
  category: 'INBOUND' | 'OUTBOUND' | 'INTERNAL';
  status: 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';
  statusText: string;
  source: string;
  destination: string;
  container: string;
  containerCount: number;
  completedDetailCount: number;
  showProgress: boolean;
  /** Lines that failed while the request still runs (it stays IN_PROGRESS until it closes). */
  failedLineCount: number;
  timeLabel: string;
}

function classifyCategory(workflowCode?: string | null, workflowName?: string | null): TransportOrder['category'] {
  const wf = `${workflowCode || ''} ${workflowName || ''}`.toUpperCase();
  if (wf.includes('INBOUND') || wf.includes('PUTAWAY') || wf.includes('NHẬP')) return 'INBOUND';
  if (wf.includes('OUTBOUND') || wf.includes('SHIPPING') || wf.includes('XUẤT')) return 'OUTBOUND';
  return 'INTERNAL';
}

function classifyTab(rawStatus: string): TransportOrder['status'] {
  if (rawStatus === 'COMPLETED' || rawStatus === 'PARTIALLY_COMPLETED') return 'COMPLETED';
  if (rawStatus === 'CANCELLED' || rawStatus === 'REJECTED' || rawStatus === 'FAILED') {
    return 'CANCELLED';
  }
  return 'IN_PROGRESS';
}

const CATEGORY_OPTIONS: ReadonlyArray<{ key: CategoryFilter; label: string }> = [
  { key: 'ALL', label: 'All Types' },
  { key: 'INBOUND', label: 'Inbound' },
  { key: 'OUTBOUND', label: 'Outbound' },
  { key: 'INTERNAL', label: 'Relocation' },
];

export function TransportHistoryScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const { navigate, goBack } = useNavigation();
  const { lastTransportStatus } = useRealtimeEvents();
  const queryClient = useQueryClient();
  const { session } = useAuth();
  const canQueue = sessionIs(session, ROLES.adminOrStaff);
  const insets = useSafeAreaInsets();
  const { language } = useLanguage();
  const places = usePlaceDirectory();

  const operating = useQuery({
    queryKey: ['operating-context'],
    queryFn: () => getOperatingContext(),
    retry: 1,
  });

  const historyQuery = useQuery({
    queryKey: ['transport-history'],
    queryFn: () => listTransportRequests({ take: 50 }),
    staleTime: 10_000,
    refetchInterval: 15_000,
  });
  const { refetch: refetchHistory } = historyQuery;

  const [filter, setFilter] = useState<TabFilter>('TOTAL');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('ALL');
  const [typeMenuOpen, setTypeMenuOpen] = useState(false);

  useEffect(() => {
    if (!typeMenuOpen || Platform.OS === 'web') return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      setTypeMenuOpen(false);
      return true;
    });
    return () => back.remove();
  }, [typeMenuOpen]);
  const [menuAnchorTop, setMenuAnchorTop] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [queueingId, setQueueingId] = useState<string | null>(null);
  const [renderedMenu, setRenderedMenu] = useState(false);
  const renderedMenuRef = useRef(renderedMenu);
  renderedMenuRef.current = renderedMenu;
  const menuOpenRef = useRef(typeMenuOpen);
  menuOpenRef.current = typeMenuOpen;
  const menuProgress = useSharedValue(0);

  const finishMenuClose = useCallback(() => {
    if (!menuOpenRef.current) {
      renderedMenuRef.current = false;
      setRenderedMenu(false);
    }
  }, []);

  useEffect(() => {
    cancelAnimation(menuProgress);
    if (typeMenuOpen) {
      renderedMenuRef.current = true;
      setRenderedMenu(true);
      menuProgress.value = withTiming(1, {
        duration: reducedMotion ? 100 : 160,
        easing: EASE_OUT,
      });
    } else if (renderedMenuRef.current) {
      menuProgress.value = withTiming(
        0,
        {
          duration: reducedMotion ? 85 : 120,
          easing: EASE_OUT,
        },
        (finished) => {
          if (finished) {
            scheduleOnRN(finishMenuClose);
          }
        },
      );
    }
  }, [typeMenuOpen, reducedMotion, menuProgress, finishMenuClose]);

  const menuAnimStyle = useAnimatedStyle(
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

  const chevronAnimStyle = useAnimatedStyle(
    () => ({
      transform: [{ rotate: `${interpolate(menuProgress.value, [0, 1], [0, 180])}deg` }],
    }),
    Platform.OS === 'web' ? [menuProgress] : undefined,
  );

  useEffect(() => {
    if (lastTransportStatus) {
      void refetchHistory();
    }
  }, [lastTransportStatus, refetchHistory]);

  const items = historyQuery.data?.items ?? [];
  const initialLoaded = historyQuery.data !== undefined || historyQuery.isError;
  // Only a pull by the user shows the spinner: refetchInterval 15 s made it drop by itself on Android.
  const [isRefreshing, setIsRefreshing] = useState(false);

  const orders = useMemo<TransportOrder[]>(() => {
    const now = new Date();
    return items.map((item) => {
      const details = item.details || [];
      const route = formatDispatchRoute(details, places);
      const cargo = formatDispatchContainerSummary(details, item.status);
      return {
        id: item.requestCode,
        rawId: item.id,
        requestCode: item.requestCode,
        rawStatus: item.status,
        workflowName: formatWorkflowDisplayName(item.workflowName, item.workflowCode),
        category: classifyCategory(item.workflowCode, item.workflowName),
        status: classifyTab(item.status),
        statusText: requestStatusLabel(item.status),
        source: route.source,
        destination: route.destination,
        container: cargo.label,
        containerCount: cargo.total,
        completedDetailCount: cargo.completed,
        showProgress: cargo.showProgress,
        failedLineCount: details.filter((d) => String(d.status) === 'FAILED').length,
        timeLabel: formatDispatchTimestamp(item.submittedAt, now, language),
      };
    });
  }, [items, places, language]);

  const tabMatchedOrders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return orders.filter((order) => {
      if (filter === 'ACTIVE' && order.status !== 'IN_PROGRESS') return false;
      if (filter === 'DONE' && order.status !== 'COMPLETED') return false;
      if (filter === 'VOID' && order.status !== 'CANCELLED') return false;
      if (!q) return true;
      return (
        order.requestCode.toLowerCase().includes(q) ||
        order.workflowName.toLowerCase().includes(q) ||
        order.source.toLowerCase().includes(q) ||
        order.destination.toLowerCase().includes(q) ||
        order.container.toLowerCase().includes(q) ||
        order.rawStatus.toLowerCase().includes(q)
      );
    });
  }, [orders, filter, searchQuery]);

  const categoryCounts = useMemo<Record<CategoryFilter, number>>(() => {
    const counts: Record<CategoryFilter, number> = {
      ALL: tabMatchedOrders.length,
      INBOUND: 0,
      OUTBOUND: 0,
      INTERNAL: 0,
    };
    for (const order of tabMatchedOrders) {
      counts[order.category] += 1;
    }
    return counts;
  }, [tabMatchedOrders]);

  const filteredOrders = useMemo(
    () =>
      categoryFilter === 'ALL'
        ? tabMatchedOrders
        : tabMatchedOrders.filter((order) => order.category === categoryFilter),
    [tabMatchedOrders, categoryFilter],
  );

  const handleQueueNow = async (order: TransportOrder) => {
    triggerHaptic('tap');
    setQueueingId(order.rawId);
    try {
      const res = await queueTransportRequest(order.rawId);
      toast.success(
        res.jobs.length === 1
          ? t('{code} queued (1 job).', { code: order.requestCode })
          : t('{code} queued ({count} jobs).', { code: order.requestCode, count: res.jobs.length }),
      );
      invalidateTransportState(queryClient, order.rawId);
      await refetchHistory();
    } catch (err: unknown) {
      toast.error(getUserErrorMessage(err, 'Could not queue transport request.'));
    } finally {
      setQueueingId(null);
    }
  };

  const activeCategoryLabel =
    CATEGORY_OPTIONS.find((opt) => opt.key === categoryFilter)?.label ?? 'All Types';
  const hasFilters = Boolean(searchQuery.trim() || filter !== 'TOTAL' || categoryFilter !== 'ALL');

  return (
    <View style={styles.screen}>
      <ScreenHeader
        title="Transport History"
        subtitle={operating.data?.warehouse.name ? formatPlaceLabel(operating.data.warehouse.name, 'Transport') : 'Transport'}
        canGoBack
        onBack={goBack}
      />

      {/* Pinned controls outside ScrollView so anchored menu coordinates stay exact on Web & Native */}
      <View style={styles.controlsWrap}>
        <SegmentedControl
          value={filter}
          onChange={(next) => {
            triggerHaptic('tap');
            setFilter(next);
            if (typeMenuOpen) setTypeMenuOpen(false);
          }}
          accessibilityLabel="Filter requests by status"
          options={[
            { label: t('All'), value: 'TOTAL' },
            { label: language === 'vi' ? 'Đang chạy' : 'Active', value: 'ACTIVE' },
            { label: t('Done'), value: 'DONE' },
            { label: t('Cancelled'), value: 'VOID' },
          ]}
        />

        <TextField
          accessibilityLabel="Search transport requests"
          value={searchQuery}
          onChangeText={(value) => {
            setSearchQuery(value);
            if (typeMenuOpen) setTypeMenuOpen(false);
          }}
          placeholder="Search code, route, or container…"
          fieldStyle={styles.searchField}
          inputStyle={styles.searchInput}
          leftIcon={<Search size={16} color={colors.textMuted} />}
          showClearButton
          autoCapitalize="none"
          autoCorrect={false}
        />
      </View>

      <View
        style={styles.metaBar}
        onLayout={(event) => {
          const { y, height } = event.nativeEvent.layout;
          setMenuAnchorTop(y + height + 4);
        }}
      >
        <Text variant="caption" color="textMuted" style={[styles.countLabel, styles.tabularNums]}>
          {filteredOrders.length === 1
            ? t('1 request')
            : t('{count} requests', { count: filteredOrders.length })}
        </Text>

        <Pressable
          onPress={() => {
            triggerHaptic('tap');
            setTypeMenuOpen((open) => !open);
          }}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityState={{ expanded: typeMenuOpen }}
          accessibilityLabel={t('Filter by workflow type')}
          style={({ pressed }) => [
            styles.typeTrigger,
            categoryFilter !== 'ALL' && styles.typeTriggerActive,
            pressed && styles.pressed,
          ]}
        >
          <Text
            variant="caption"
            fontWeight="600"
            color={categoryFilter !== 'ALL' ? colors.darkActionText : colors.textPrimary}
          >
            {activeCategoryLabel}
          </Text>
          <Animated.View style={chevronAnimStyle}>
            <CurvedChevronDown
              size={13}
              color={categoryFilter !== 'ALL' ? colors.darkActionText : colors.textSecondary}
            />
          </Animated.View>
        </Pressable>
      </View>

      <FlatList
        style={styles.scroll}
        data={initialLoaded ? filteredOrders : []}
        keyExtractor={(order) => order.rawId || order.id}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: Math.max(insets.bottom, 24) }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={7}
        removeClippedSubviews={Platform.OS === 'android'}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={() => {
              triggerHaptic('tap');
              setIsRefreshing(true);
              void Promise.resolve(refetchHistory()).finally(() => setIsRefreshing(false));
            }}
            tintColor={colors.textPrimary}
            colors={[colors.textPrimary]}
          />
        }
        ListHeaderComponent={
          historyQuery.isError && historyQuery.data ? (
            <View style={styles.errorBanner}>
              <AlertTriangle size={15} color={colors.dangerText} strokeWidth={2} />
              <Text variant="caption" color="dangerText" style={styles.errorBannerText}>
                {getUserErrorMessage(historyQuery.error, 'Could not refresh transport history. Showing cached data.')}
              </Text>
              <Pressable
                onPress={() => {
                  triggerHaptic('tap');
                  void refetchHistory();
                }}
                accessibilityRole="button"
                accessibilityLabel={t('Retry')}
                style={({ pressed }) => [styles.retryChip, pressed && styles.pressed]}
              >
                <Text variant="caption" fontWeight="600" color="textPrimary">
                  Retry
                </Text>
              </Pressable>
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          !initialLoaded ? (
            <SkeletonPulse style={styles.ledgerSurface}>
              {[0, 1, 2, 3].map((slot) => (
                <React.Fragment key={slot}>
                  {slot > 0 ? <View style={styles.rowDivider} /> : null}
                  <View style={styles.skeletonRow}>
                    <View style={styles.skeletonTop}>
                      <View style={[styles.skeletonBar, styles.skeletonCode]} />
                      <View style={[styles.skeletonBar, styles.skeletonPill]} />
                    </View>
                    <View style={[styles.skeletonBar, styles.skeletonRoute]} />
                    <View style={[styles.skeletonBar, styles.skeletonMeta]} />
                  </View>
                </React.Fragment>
              ))}
            </SkeletonPulse>
          ) : historyQuery.isError && !historyQuery.data ? (
            <View style={styles.emptyWrap}>
              <EmptyState
                compact
                icon={AlertTriangle}
                tone="danger"
                title="Could Not Load Requests"
                message={getUserErrorMessage(historyQuery.error, 'Transport history could not be loaded.')}
                actionTitle="Retry"
                actionVariant="primary"
                onAction={() => {
                  triggerHaptic('tap');
                  void refetchHistory();
                }}
              />
            </View>
          ) : (
            <View style={styles.emptyWrap}>
              <EmptyState
                compact
                title="No matching requests"
                message={hasFilters ? 'Try adjusting your search or filters.' : 'Create a transport request to get started.'}
                actionTitle={hasFilters ? 'Reset filters' : undefined}
                actionVariant="secondary"
                onAction={
                  hasFilters
                    ? () => {
                        triggerHaptic('tap');
                        setSearchQuery('');
                        setFilter('TOTAL');
                        setCategoryFilter('ALL');
                      }
                    : undefined
                }
              />
            </View>
          )
        }
        renderItem={({ item: order, index }) => {
          const isFirst = index === 0;
          const isLast = index === filteredOrders.length - 1;
          const cargoSummary = order.showProgress
            ? t('{completed}/{total} done', {
                completed: order.completedDetailCount,
                total: order.containerCount,
              })
            : order.containerCount === 1
              ? t('1 Container')
              : t('{count} Containers', { count: order.containerCount });
          const isSubmitted = order.rawStatus === 'SUBMITTED';

          return (
            <View
              style={[
                styles.virtualCardRow,
                isFirst && styles.virtualCardFirst,
                isLast && styles.virtualCardLast,
              ]}
            >
              {!isFirst ? <View style={styles.rowDivider} /> : null}
              <Pressable
                onPress={() => {
                  triggerHaptic('tap');
                  navigate('transport_detail', { requestId: order.rawId });
                }}
                accessibilityRole="button"
                accessibilityLabel={`${order.requestCode}, ${order.workflowName}`}
                style={({ pressed }) => [styles.ledgerRow, pressed && styles.rowPressed]}
              >
                {/* Tier 1: Code + Status + Chevron */}
                <View style={styles.rowTop}>
                  <Text
                    variant="bodyMedium"
                    display="bold"
                    color="textPrimary"
                    numberOfLines={1}
                    style={[styles.codeText, styles.tabularNums]}
                  >
                    {order.requestCode}
                  </Text>
                  <View style={styles.badgeRow}>
                    {order.rawStatus === 'IN_PROGRESS' && order.failedLineCount > 0 ? (
                      <StatusPill
                        status="FAILED"
                        label={t('Failed Line')}
                        tone="danger"
                        size="sm"
                      />
                    ) : null}
                    <StatusPill
                      status={order.rawStatus}
                      label={order.statusText}
                      size="sm"
                      dot={order.rawStatus === 'IN_PROGRESS'}
                      pulse={order.rawStatus === 'IN_PROGRESS'}
                    />
                  </View>
                  <CurvedChevronRight size={15} color={colors.textMuted} />
                </View>

                {/* Tier 2: Humanized Route */}
                <View style={styles.routeRow}>
                  <Text
                    variant="bodyMedium"
                    fontWeight="600"
                    color="textPrimary"
                    numberOfLines={1}
                    style={styles.routeStop}
                  >
                    {order.source}
                  </Text>
                  <ArrowRight size={13} color={colors.textMuted} style={styles.routeArrow} />
                  <Text
                    variant="bodyMedium"
                    fontWeight="600"
                    color="textPrimary"
                    numberOfLines={1}
                    style={styles.routeStop}
                  >
                    {order.destination}
                  </Text>
                </View>

                {/* Tier 3: Workflow · Cargo + Timestamp (or inline Queue chip if Submitted) */}
                <View style={styles.metaRow}>
                  <Text
                    variant="caption"
                    color="textSecondary"
                    numberOfLines={1}
                    style={[styles.metaLeft, styles.tabularNums]}
                  >
                    {t(order.workflowName)} · {cargoSummary}
                  </Text>
                  {isSubmitted && canQueue ? (
                    <Pressable
                      disabled={queueingId === order.rawId}
                      onPress={(event) => {
                        event.stopPropagation();
                        void handleQueueNow(order);
                      }}
                      hitSlop={6}
                      accessibilityRole="button"
                      accessibilityLabel={t('Queue Request')}
                      style={({ pressed }) => [
                        styles.queueChip,
                        queueingId === order.rawId && styles.disabled,
                        pressed && styles.pressed,
                      ]}
                    >
                      <Text variant="caption" fontWeight="600" color={colors.darkActionText}>
                        {queueingId === order.rawId ? t('Queueing…') : t('Queue')}
                      </Text>
                    </Pressable>
                  ) : order.timeLabel ? (
                    <Text
                      variant="caption"
                      color="textMuted"
                      numberOfLines={1}
                      style={styles.tabularNums}
                    >
                      {order.timeLabel}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            </View>
          );
        }}
      />

      {/* Anchored iOS-style Type Filter Dropdown */}
      {renderedMenu ? (
        <View style={styles.menuBackdropWrap} pointerEvents="box-none">
          <Pressable
            style={styles.menuBackdrop}
            onPress={() => setTypeMenuOpen(false)}
            accessibilityRole="button"
            accessibilityLabel={t('Close')}
          />
          <Animated.View
            style={[
              styles.typeMenu,
              {
                top: menuAnchorTop,
                transformOrigin: '100% 0%',
              },
              menuAnimStyle,
            ]}
          >
            {CATEGORY_OPTIONS.map((option, index) => {
              const selected = option.key === categoryFilter;
              return (
                <React.Fragment key={option.key}>
                  {index > 0 ? <View style={styles.menuDivider} /> : null}
                  <Pressable
                    onPress={() => {
                      triggerHaptic('tap');
                      setCategoryFilter(option.key);
                      setTypeMenuOpen(false);
                    }}
                    // Android knows no 'menuitemradio': an unknown role throws in native code and the app is
                    // force-stopped (2026-12-23). 'radio' + checked says the same to TalkBack and VoiceOver.
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected }}
                    style={({ pressed }) => [styles.menuItem, pressed && styles.rowPressed]}
                  >
                    <View style={styles.menuCheckCol}>
                      {selected ? <Check size={15} strokeWidth={2.4} color={colors.textPrimary} /> : null}
                    </View>
                    <Text
                      variant="bodyMedium"
                      fontWeight={selected ? '600' : '400'}
                      color="textPrimary"
                      style={styles.menuItemLabel}
                    >
                      {option.label}
                    </Text>
                    <Text variant="caption" color="textSecondary" style={styles.tabularNums}>
                      {categoryCounts[option.key]}
                    </Text>
                  </Pressable>
                </React.Fragment>
              );
            })}
          </Animated.View>
        </View>
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
    },
    controlsWrap: {
      paddingHorizontal: 16,
      paddingTop: 12,
      gap: 10,
    },
    searchField: {
      minHeight: 42,
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: radii.md,
      borderCurve: 'continuous',
    },
    searchInput: {
      paddingVertical: 8,
    },
    metaBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 18,
      paddingTop: 12,
      paddingBottom: 10,
    },
    typeTrigger: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minHeight: 32,
      paddingHorizontal: 12,
      borderRadius: radii.pill,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    typeTriggerActive: {
      backgroundColor: colors.darkAction,
      borderColor: colors.darkAction,
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      paddingHorizontal: 16,
      paddingTop: 2,
    },
    ledgerSurface: {
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    virtualCardRow: {
      backgroundColor: colors.surface,
      borderLeftWidth: 1,
      borderRightWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    virtualCardFirst: {
      borderTopWidth: 1,
      borderTopLeftRadius: radii.lg,
      borderTopRightRadius: radii.lg,
      borderCurve: 'continuous',
    },
    virtualCardLast: {
      borderBottomWidth: 1,
      borderBottomLeftRadius: radii.lg,
      borderBottomRightRadius: radii.lg,
      borderCurve: 'continuous',
    },
    ledgerRow: {
      paddingHorizontal: 16,
      paddingVertical: 13,
      gap: 5,
      backgroundColor: colors.surface,
    },
    rowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 16,
    },
    rowPressed: {
      backgroundColor: colors.surfaceSubtle,
    },
    rowTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    codeText: {
      flex: 1,
      fontSize: 15,
    },
    routeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    badgeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    routeStop: {
      flexShrink: 1,
    },
    routeArrow: {
      flexShrink: 0,
    },
    metaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      marginTop: 1,
    },
    metaLeft: {
      flex: 1,
      minWidth: 0,
    },
    queueChip: {
      minHeight: 34,
      paddingHorizontal: 13,
      borderRadius: radii.pill,
      backgroundColor: colors.darkAction,
      alignItems: 'center',
      justifyContent: 'center',
    },
    emptyWrap: {
      paddingTop: 20,
    },
    skeletonRow: {
      paddingHorizontal: 16,
      paddingVertical: 14,
      gap: 8,
    },
    skeletonTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    skeletonBar: {
      borderRadius: radii.sm,
      backgroundColor: colors.surfaceMuted,
    },
    skeletonCode: {
      width: 120,
      height: 15,
    },
    skeletonPill: {
      width: 72,
      height: 20,
      borderRadius: radii.pill,
    },
    skeletonRoute: {
      width: '62%',
      height: 14,
    },
    skeletonMeta: {
      width: '48%',
      height: 12,
    },
    menuBackdropWrap: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      zIndex: 40,
    },
    menuBackdrop: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    },
    typeMenu: {
      position: 'absolute',
      right: 16,
      width: 210,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.md,
    },
    menuItem: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minHeight: 44,
      paddingHorizontal: 14,
      paddingVertical: 10,
    },
    menuCheckCol: {
      width: 18,
      alignItems: 'center',
      justifyContent: 'center',
    },
    menuItemLabel: {
      flex: 1,
    },
    menuDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 40,
    },
    tabularNums: {
      fontVariant: ['tabular-nums'],
    },
    countLabel: {
      fontSize: 11,
      lineHeight: 15,
      fontWeight: '700',
      letterSpacing: 0.7,
      textTransform: 'uppercase',
    },
    errorBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      marginBottom: 10,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
      backgroundColor: colors.dangerBg,
    },
    errorBannerText: {
      flex: 1,
      minWidth: 0,
    },
    retryChip: {
      minHeight: 34,
      paddingHorizontal: 10,
      borderRadius: radii.sm,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    pressed: {
      opacity: 0.76,
    },
    disabled: {
      opacity: 0.45,
    },
  });
