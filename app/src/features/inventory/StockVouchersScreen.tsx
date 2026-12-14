import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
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
import { useInfiniteQuery } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  FileText,
  ListFilter,
  Search,
  Warehouse,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { ApiError, getUserErrorMessage } from '../../shared/api/client';
import { listStockVouchers } from '../../shared/api/warehouseApi';
import { t } from '../../shared/i18n';
import {
  EASE_OUT,
  SkeletonCardList,
  useReducedMotionPreference,
} from '../../shared/motion';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import type { StockVoucherStatus, StockVoucherType } from '../../shared/types/contracts';
import {
  Button,
  CurvedChevronRight,
  EmptyState,
  ScreenHeader,
  SegmentedControl,
  SharpPlus,
  StatusPill,
  statusLabel,
  Text,
  TextField,
} from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import {
  canCreateVoucher,
  incompleteVoucherPages,
  nextVoucherPage,
  voucherDate,
  voucherRows,
} from './stockVoucherData';
import { useVoucherWarehouse } from './useVoucherWarehouse';

const STATUSES = [
  { value: '', label: 'All Statuses' },
  { value: 'DRAFT', label: 'Draft' },
  { value: 'CONFIRMED', label: 'Confirmed' },
  { value: 'COMPLETED', label: 'Completed' },
  { value: 'CANCELLED', label: 'Cancelled' },
] as const;

const STATUS_MENU_WIDTH = 188;
const SCREEN_MARGIN = 16;

export function StockVouchersScreen() {
  const { styles, colors, isDark } = useThemedStyles(createStyles);
  const reducedMotion = useReducedMotionPreference();
  const { navigate, goBack, params } = useNavigation();
  const insets = useSafeAreaInsets();
  const { session, allowed, query: warehouseQuery, warehouse, selectionError } = useVoucherWarehouse();
  const [type, setType] = useState<StockVoucherType | 'ALL'>(() =>
    params?.voucherType === 'INBOUND' || params?.voucherType === 'OUTBOUND' ? params.voucherType : 'ALL',
  );
  const [status, setStatus] = useState<StockVoucherStatus | ''>('');
  const [search, setSearch] = useState('');
  const [serverSearch, setServerSearch] = useState('');
  const [dropdownOpen, setDropdownOpen] = useState(false);

  const screenLayoutRef = useRef({ width: 390, height: 844 });
  const statusBarLayoutRef = useRef({ y: 224, height: 38 });
  const [renderedDropdown, setRenderedDropdown] = useState(false);
  const renderedDropdownRef = useRef(renderedDropdown);
  renderedDropdownRef.current = renderedDropdown;
  const dropdownOpenRef = useRef(dropdownOpen);
  dropdownOpenRef.current = dropdownOpen;
  const menuProgress = useSharedValue(0);
  const [menuAnchor, setMenuAnchor] = useState({ top: 266, right: SCREEN_MARGIN, maxHeight: 260 });

  const finishDropdownClose = useCallback(() => {
    if (!dropdownOpenRef.current) {
      renderedDropdownRef.current = false;
      setRenderedDropdown(false);
    }
  }, []);

  useEffect(() => {
    cancelAnimation(menuProgress);
    if (dropdownOpen) {
      renderedDropdownRef.current = true;
      setRenderedDropdown(true);
      menuProgress.value = withTiming(1, {
        duration: reducedMotion ? 100 : 160,
        easing: EASE_OUT,
      });
    } else if (renderedDropdownRef.current) {
      menuProgress.value = withTiming(
        0,
        {
          duration: reducedMotion ? 85 : 120,
          easing: EASE_OUT,
        },
        (finished) => {
          if (finished) {
            scheduleOnRN(finishDropdownClose);
          }
        },
      );
    }
  }, [dropdownOpen, reducedMotion, menuProgress, finishDropdownClose]);

  const menuCardAnimStyle = useAnimatedStyle(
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

  const toggleStatusMenu = useCallback(() => {
    triggerHaptic('tap');
    Keyboard.dismiss();
    if (dropdownOpen) {
      setDropdownOpen(false);
      return;
    }
    const { height: screenH } = screenLayoutRef.current;
    const { y: barY, height: barH } = statusBarLayoutRef.current;
    const top = Math.max(88, barY + barH + 4);
    const maxHeight = Math.max(160, Math.min(280, screenH - top - Math.max(insets.bottom, 16) - 12));
    setMenuAnchor({ top, right: SCREEN_MARGIN, maxHeight });
    setDropdownOpen(true);
  }, [dropdownOpen, insets.bottom]);

  useEffect(() => {
    if (!dropdownOpen) return;
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      setDropdownOpen(false);
      return true;
    });
    return () => back.remove();
  }, [dropdownOpen]);

  useEffect(() => {
    const timer = setTimeout(() => setServerSearch(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const vouchers = useInfiniteQuery({
    queryKey: ['stock-vouchers', session?.id, warehouse?.id, type, status, serverSearch],
    queryFn: ({ pageParam, signal }) =>
      listStockVouchers(
        {
          warehouseId: warehouse!.id,
          type: type === 'ALL' ? undefined : type,
          status: status || undefined,
          search: serverSearch || undefined,
          skip: pageParam,
          take: 25,
        },
        signal,
      ),
    initialPageParam: 0,
    getNextPageParam: nextVoucherPage,
    enabled: allowed && !!warehouse && !warehouseQuery.isError,
    staleTime: 0,
    // Pause background auto-polling once the user loads additional pages so scrolling deep never multiplies network traffic.
    refetchInterval: (q) => (q.state.data && q.state.data.pages.length > 1 ? false : 15_000),
    retry: false,
  });

  const denied = vouchers.error instanceof ApiError && [401, 403].includes(vouchers.error.status);
  const pages = denied ? [] : vouchers.data?.pages || [];
  const rows = voucherRows(pages);
  const filtered = type !== 'ALL' || !!status || !!search.trim();
  const canCreate = canCreateVoucher(session) && !!warehouse && !warehouseQuery.isError;
  const onAccentInk = colors.darkActionText;

  const newVoucher = () => {
    if (!canCreate) return;
    triggerHaptic('tap');
    navigate('stock_voucher_create', {
      warehouseId: warehouse!.id,
      voucherType: type === 'OUTBOUND' ? 'OUTBOUND' : 'INBOUND',
    });
  };
  const clearFilters = () => {
    setType('ALL');
    setStatus('');
    setSearch('');
    setServerSearch('');
  };
  const refresh = () => {
    void warehouseQuery.refetch();
    if (warehouse) void vouchers.refetch();
  };
  const warehouseError =
    selectionError ||
    (warehouseQuery.error ? getUserErrorMessage(warehouseQuery.error, 'Warehouses could not be loaded.') : null);
  const activeStatusLabel = STATUSES.find(item => item.value === status)?.label ?? 'All Statuses';

  return (
    <View
      style={styles.screen}
      onAccessibilityEscape={() => setDropdownOpen(false)}
      onLayout={(e) => {
        screenLayoutRef.current = {
          width: e.nativeEvent.layout.width,
          height: e.nativeEvent.layout.height,
        };
      }}
    >
      <ScreenHeader
        title="Stock Vouchers"
        subtitle={
          allowed
            ? warehouse?.name || (warehouseQuery.isPending ? 'Loading Warehouse…' : 'Warehouse Unavailable')
            : undefined
        }
        canGoBack
        onBack={() => {
          if (dropdownOpen) setDropdownOpen(false);
          else goBack();
        }}
        rightAction={
          allowed ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('Create stock voucher')}
              accessibilityState={{ disabled: !canCreate }}
              disabled={!canCreate}
              hitSlop={6}
              onPress={() => {
                if (dropdownOpen) setDropdownOpen(false);
                else newVoucher();
              }}
              style={({ pressed }) => [
                styles.createBtn,
                !canCreate && styles.createBtnDisabled,
                pressed && canCreate && styles.createBtnPressed,
              ]}
            >
              <SharpPlus
                size={19}
                strokeWidth={2.4}
                color={canCreate ? onAccentInk : colors.textMuted}
              />
            </Pressable>
          ) : undefined
        }
      />

      {!allowed ? (
        <EmptyState title="Voucher Access Unavailable" message="Sign in with a Staff or Admin account." />
      ) : (
        <>
          <View style={styles.controlsHeader}>
            <SegmentedControl
              value={type}
              onChange={(value) => {
                triggerHaptic('tap');
                setDropdownOpen(false);
                setType(value);
              }}
              accessibilityLabel="Voucher type"
              options={[
                { label: 'All', value: 'ALL' },
                { label: 'Inbound', value: 'INBOUND' },
                { label: 'Outbound', value: 'OUTBOUND' },
              ]}
            />
            <TextField
              value={search}
              onFocus={() => setDropdownOpen(false)}
              onChangeText={(value) => {
                setSearch(value);
                if (!value.trim()) setServerSearch('');
              }}
              placeholder="Voucher code or reference"
              accessibilityLabel="Search vouchers"
              maxLength={100}
              autoCapitalize="none"
              autoCorrect={false}
              showClearButton
              leftIcon={<Search size={18} color={colors.textMuted} />}
            />
          </View>

          {warehouse ? (
            <View
              style={styles.statusBar}
              onLayout={(e) => {
                statusBarLayoutRef.current = {
                  y: e.nativeEvent.layout.y,
                  height: e.nativeEvent.layout.height,
                };
              }}
            >
              <Text variant="caption" color="textMuted" style={[styles.countLabel, styles.tabular]}>
                {pages.length
                  ? pages[0].total === 1
                    ? t('1 voucher')
                    : t('{count} vouchers', { count: pages[0].total })
                  : t('Vouchers')}
              </Text>
              <Pressable
                hitSlop={5}
                accessibilityRole="button"
                accessibilityState={{ expanded: dropdownOpen }}
                accessibilityLabel={t('Filter voucher status')}
                onPress={toggleStatusMenu}
                style={({ pressed }) => [
                  styles.statusPill,
                  Boolean(status) && styles.statusPillActive,
                  pressed && styles.pressed,
                ]}
              >
                <ListFilter
                  size={13}
                  color={status ? onAccentInk : colors.textPrimary}
                  strokeWidth={2.1}
                />
                <Text
                  variant="caption"
                  fontWeight="600"
                  style={status ? { color: onAccentInk } : undefined}
                >
                  {activeStatusLabel}
                </Text>
                <Animated.View style={chevronAnimStyle}>
                  <ChevronDown
                    size={14}
                    color={status ? onAccentInk : colors.textSecondary}
                  />
                </Animated.View>
              </Pressable>
            </View>
          ) : null}

          <FlatList
            style={styles.listScroll}
            data={warehouse ? rows : []}
            keyExtractor={(item) => item.id}
            scrollEnabled={!dropdownOpen}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            showsVerticalScrollIndicator={false}
            initialNumToRender={12}
            maxToRenderPerBatch={10}
            windowSize={7}
            removeClippedSubviews={Platform.OS === 'android'}
            onEndReachedThreshold={0.4}
            onEndReached={() => {
              if (vouchers.hasNextPage && !vouchers.isFetchingNextPage && !vouchers.isFetchNextPageError) {
                void vouchers.fetchNextPage();
              }
            }}
            contentContainerStyle={[styles.content, { paddingBottom: Math.max(insets.bottom, 16) + 20 }]}
            refreshControl={
              <RefreshControl
                refreshing={warehouseQuery.isRefetching || (vouchers.isRefetching && !vouchers.isFetchingNextPage)}
                onRefresh={refresh}
                tintColor={colors.textPrimary}
              />
            }
            ListHeaderComponent={
              <>
                {warehouseError ? (
                  <View style={[styles.errorCard, styles.listHeaderGap]}>
                    <Text variant="body" color="dangerText">
                      {warehouseError}
                    </Text>
                    <Button title="Retry" variant="outline" size="sm" onPress={() => { void warehouseQuery.refetch(); }} />
                  </View>
                ) : null}

                {warehouse && vouchers.error && rows.length > 0 ? (
                  <View style={[styles.errorCard, styles.listHeaderGap]}>
                    <Text variant="caption" color="dangerText">
                      {vouchers.isFetchNextPageError
                        ? 'Could not load more vouchers.'
                        : 'Could not refresh. Showing the last loaded vouchers.'}
                    </Text>
                    <Button
                      title="Retry"
                      variant="outline"
                      size="sm"
                      onPress={() => {
                        if (vouchers.isFetchNextPageError) void vouchers.fetchNextPage();
                        else void vouchers.refetch();
                      }}
                    />
                  </View>
                ) : null}
              </>
            }
            ListEmptyComponent={
              !warehouse && !warehouseError ? (
                warehouseQuery.isPending ? (
                  <SkeletonCardList count={4} />
                ) : (
                  <EmptyState
                    compact
                    icon={Warehouse}
                    title="No Published Warehouse"
                    actionTitle="Retry"
                    onAction={() => { void warehouseQuery.refetch(); }}
                  />
                )
              ) : warehouse ? (
                vouchers.isPending && !warehouseQuery.isError ? (
                  <SkeletonCardList count={4} />
                ) : vouchers.error ? (
                  <EmptyState
                    compact
                    icon={FileText}
                    title="Vouchers Unavailable"
                    message={getUserErrorMessage(vouchers.error, 'Vouchers could not be loaded.')}
                    actionTitle="Retry"
                    onAction={() => { void vouchers.refetch(); }}
                  />
                ) : incompleteVoucherPages(pages) ? (
                  <EmptyState
                    compact
                    icon={FileText}
                    title="Vouchers Could Not Be Loaded"
                    actionTitle="Refresh"
                    onAction={() => { void vouchers.refetch(); }}
                  />
                ) : !warehouseQuery.isError ? (
                  <EmptyState
                    compact
                    icon={FileText}
                    title={filtered ? 'No Matching Vouchers' : 'No Vouchers Yet'}
                    message={filtered ? undefined : 'Create an inbound or outbound draft.'}
                    actionTitle={filtered ? 'Clear Filters' : canCreate ? 'New Voucher' : undefined}
                    onAction={filtered ? clearFilters : newVoucher}
                  />
                ) : undefined
              ) : undefined
            }
            ListFooterComponent={
              warehouse ? (
                <View style={styles.listFooter}>
                  {vouchers.hasNextPage ? (
                    <Button
                      title={vouchers.isFetchingNextPage ? 'Loading…' : 'Load More'}
                      variant="outline"
                      loading={vouchers.isFetchingNextPage}
                      disabled={vouchers.isFetchingNextPage}
                      onPress={() => { void vouchers.fetchNextPage(); }}
                    />
                  ) : null}

                  {rows.length > 0 && incompleteVoucherPages(pages) ? (
                    <View style={styles.errorCard}>
                      <Text variant="caption" color="textSecondary">
                        Some vouchers could not be loaded.
                      </Text>
                      <Button title="Refresh" variant="outline" size="sm" onPress={() => { void vouchers.refetch(); }} />
                    </View>
                  ) : null}
                </View>
              ) : undefined
            }
            renderItem={({ item, index }) => {
              const isInbound = item.type === 'INBOUND';
              const isFirst = index === 0;
              const isLast = index === rows.length - 1;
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
                      navigate('stock_voucher_detail', { voucherId: item.id, warehouseId: warehouse!.id });
                    }}
                    disabled={search.trim() !== serverSearch}
                    accessibilityRole="button"
                    accessibilityLabel={t('{code}, {type}, {status}, {count} containers', {
                      code: item.code,
                      type: isInbound ? t('Inbound') : t('Outbound'),
                      status: statusLabel(item.status),
                      count: item.containerCount,
                    })}
                    style={({ pressed }) => [styles.ledgerRow, pressed && styles.rowPressed]}
                  >
                    <View style={[styles.directionBadge, !isInbound && styles.directionBadgeOutbound]}>
                      {isInbound ? (
                        <ArrowDownLeft size={18} color={colors.successText} strokeWidth={2.1} />
                      ) : (
                        <ArrowUpRight size={18} color={colors.warningText} strokeWidth={2.1} />
                      )}
                    </View>

                    <View style={styles.rowBody}>
                      <View style={styles.rowTop}>
                        <Text
                          variant="bodyMedium"
                          display="bold"
                          numberOfLines={1}
                          style={[styles.voucherCode, styles.tabular]}
                        >
                          {item.code}
                        </Text>
                        <StatusPill status={item.status} size="sm" />
                      </View>

                      <View style={styles.rowBottom}>
                        <Text variant="caption" color="textSecondary" numberOfLines={1} style={[styles.rowMeta, styles.tabular]}>
                          {isInbound ? t('Inbound') : t('Outbound')}
                          {` · ${item.containerCount} ${
                            item.containerCount === 1 ? t('container') : t('containers')
                          }`}
                        </Text>
                        <Text variant="caption" color="textMuted" style={styles.dateText}>
                          {voucherDate(item.createdAt)}
                        </Text>
                      </View>

                      {item.referenceNo ? (
                        <Text variant="caption" color="textSecondary" numberOfLines={1} style={styles.refLine}>
                          {item.referenceNo}
                        </Text>
                      ) : null}
                    </View>

                    <CurvedChevronRight size={15} color={colors.textMuted} />
                  </Pressable>
                </View>
              );
            }}
          />
        </>
      )}

      {renderedDropdown ? (
        <View style={styles.menuOverlay} pointerEvents="box-none">
          <Pressable
            style={styles.menuBackdrop}
            accessibilityRole="button"
            accessibilityLabel={t('Close dropdown')}
            onPress={() => setDropdownOpen(false)}
          />
          <Animated.View
            accessibilityLabel={t('Voucher status')}
            style={[
              styles.menuCard,
              {
                top: menuAnchor.top,
                right: menuAnchor.right,
                transformOrigin: '100% 0%',
              },
              menuCardAnimStyle,
            ]}
          >
            <View style={[styles.menuInner, { maxHeight: menuAnchor.maxHeight }]}>
              <ScrollView bounces={false} showsVerticalScrollIndicator={false}>
                {STATUSES.map((item, index) => {
                  const chosen = status === item.value;
                  return (
                    <React.Fragment key={item.value || 'all'}>
                      {index > 0 ? <View style={styles.menuDivider} /> : null}
                      <Pressable
                        accessibilityRole="radio"
                        accessibilityState={{ checked: chosen }}
                        onPress={() => {
                          triggerHaptic('tap');
                          setStatus(item.value);
                          setDropdownOpen(false);
                        }}
                        style={({ pressed }) => [
                          styles.menuRow,
                          chosen && styles.menuRowActive,
                          pressed && styles.menuRowPressed,
                        ]}
                      >
                        <View style={styles.menuCheckSlot}>
                          {chosen ? <Check size={14} color={colors.textPrimary} strokeWidth={2.5} /> : null}
                        </View>
                        <Text
                          variant="bodyMedium"
                          fontWeight={chosen ? '600' : '400'}
                          numberOfLines={1}
                          style={styles.menuText}
                        >
                          {item.label}
                        </Text>
                      </Pressable>
                    </React.Fragment>
                  );
                })}
              </ScrollView>
            </View>
          </Animated.View>
        </View>
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) =>
  StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
    },
    controlsHeader: {
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 6,
      gap: 10,
    },
    statusBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 18,
      paddingVertical: 6,
    },
    listScroll: {
      flex: 1,
    },
    content: {
      paddingHorizontal: 16,
      paddingTop: 4,
      gap: 12,
      flexGrow: 1,
    },
    tabular: {
      fontVariant: ['tabular-nums'],
    },
    pressed: {
      opacity: 0.78,
    },
    createBtn: {
      width: 38,
      height: 38,
      borderRadius: radii.full,
      backgroundColor: colors.darkAction,
      alignItems: 'center',
      justifyContent: 'center',
    },
    createBtnDisabled: {
      backgroundColor: colors.surfaceMuted,
    },
    createBtnPressed: {
      opacity: 0.8,
      transform: [{ scale: 0.94 }],
    },
    statusPill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      height: 34,
      paddingHorizontal: 12,
      borderRadius: radii.pill,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    statusPillActive: {
      backgroundColor: colors.darkAction,
      borderColor: colors.darkAction,
    },
    chevronOpen: {
      transform: [{ rotate: '180deg' }],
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
    listHeaderGap: {
      marginBottom: 12,
    },
    listFooter: {
      gap: 12,
      marginTop: 12,
    },
    rowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 58,
    },
    ledgerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 14,
      paddingVertical: 13,
      minHeight: 68,
    },
    rowPressed: {
      backgroundColor: colors.surfaceSubtle,
    },
    directionBadge: {
      width: 36,
      height: 36,
      borderRadius: 10,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.successBorder,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.successBg,
      flexShrink: 0,
    },
    directionBadgeOutbound: {
      backgroundColor: colors.warningBg,
      borderColor: colors.warningBorder,
    },
    countLabel: {
      fontSize: 11,
      lineHeight: 15,
      fontWeight: '700',
      letterSpacing: 0.7,
      textTransform: 'uppercase',
    },
    rowBody: {
      flex: 1,
      minWidth: 0,
      gap: 4,
    },
    rowTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
    },
    voucherCode: {
      flex: 1,
      fontSize: 14.5,
      lineHeight: 19,
      letterSpacing: -0.3,
      fontVariant: ['tabular-nums'],
    },
    rowBottom: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 6,
    },
    rowMeta: {
      flex: 1,
      minWidth: 0,
    },
    dateText: {
      fontSize: 11.5,
      lineHeight: 15,
      fontVariant: ['tabular-nums'],
      flexShrink: 0,
    },
    refLine: {
      marginTop: 1,
    },
    errorCard: {
      padding: 14,
      gap: 10,
      backgroundColor: colors.surface,
      borderRadius: radii.md,
      borderCurve: 'continuous',
      borderWidth: 1,
      borderColor: colors.warningBorder,
    },
    state: {
      paddingVertical: 32,
      gap: 12,
      alignItems: 'center',
    },
    menuOverlay: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      zIndex: 40,
      elevation: 20,
    },
    menuBackdrop: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      backgroundColor: isDark ? 'rgba(0, 0, 0, 0.26)' : 'rgba(15, 23, 42, 0.06)',
    },
    menuCard: {
      position: 'absolute',
      width: STATUS_MENU_WIDTH,
      borderRadius: 14,
      borderCurve: 'continuous',
      backgroundColor: colors.surface,
      ...shadows.float,
    },
    menuInner: {
      borderRadius: 14,
      borderCurve: 'continuous',
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: isDark ? colors.borderStrong : colors.border,
      overflow: 'hidden',
    },
    menuDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.border,
    },
    menuRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minHeight: 44,
      paddingHorizontal: 13,
      paddingVertical: 10,
    },
    menuRowActive: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(18, 19, 23, 0.04)',
    },
    menuRowPressed: {
      backgroundColor: isDark ? 'rgba(255, 255, 255, 0.11)' : colors.surfaceMuted,
    },
    menuCheckSlot: {
      width: 16,
      alignItems: 'center',
      justifyContent: 'center',
    },
    menuText: {
      flex: 1,
    },
  });
