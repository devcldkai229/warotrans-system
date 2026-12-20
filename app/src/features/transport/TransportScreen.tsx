import React, { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import {
  ArrowRight,
  ClipboardCheck,
  FileText,
  Package,
  PackagePlus,
  Route,
  Search,
  type LucideIcon,
} from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import { canReadVouchers } from '../inventory/stockVoucherData';
import { listPublishedWorkflows, listTransportRequests } from '../../shared/api';
import { getUserErrorMessage } from '../../shared/api/client';
import { ROLES, sessionIs } from '../../shared/auth/roles';
import { t } from '../../shared/i18n';
import { useLanguage } from '../../shared/i18n/LanguageContext';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import { useRealtimeEvents } from '../../shared/realtime';
import { ThemeColors } from '../../shared/theme/colors';
import { dockReservedSpace } from '../../shared/theme/layout';
import { radii } from '../../shared/theme/radii';
import { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { typography } from '../../shared/theme/typography';
import { Card, CurvedChevronRight, EmptyState, ProgressMeter, SharpPlus, StatusPill, Text } from '../../shared/ui';
import { SkeletonPulse } from '../../shared/motion';
import { triggerHaptic } from '../../shared/utils/haptics';
import {
  formatDispatchContainerSummary,
  formatDispatchRoute,
  formatDispatchTimestamp,
  formatWorkflowDisplayName,
  requestStatusLabel,
} from './dispatchData';
import { WorkflowPickerSheet } from './WorkflowPickerSheet';

export interface RecentDispatchItem {
  id: string;
  requestId: string;
  type: string;
  status: string;
  statusLabel?: string;
  source: string;
  destination: string;
  container: string;
  containerCount: number;
  completedCount: number;
  showProgress: boolean;
  time: string;
}

interface WarehouseShortcut {
  key: string;
  label: string;
  subtitle: string;
  accessibilityLabel: string;
  icon: LucideIcon;
  tone: 'primary' | 'success' | 'neutral';
  onPress: () => void;
}

/**
 * Transport Hub Screen.
 *
 * Implements "Calm Operations" & Apple-inspired tactile hierarchy:
 *   - One signature primary CTA (`New Transport Request`) when permitted.
 *   - One inset-grouped `Warehouse` utility list with hairline dividers.
 *   - `Recent Dispatches` cards aligned with `JobCard` reading order and tokens.
 */
export function TransportScreen() {
  const { styles, colors, isDark } = useThemedStyles(createStyles);
  const { navigate, dockHeight, currentScreen } = useNavigation();
  const { session } = useAuth();
  const { language } = useLanguage();
  const places = usePlaceDirectory();
  const { lastJobUpdate, lastTransportStatus } = useRealtimeEvents();
  const isTabFocused = currentScreen === 'transport';
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [workflowPickerOpen, setWorkflowPickerOpen] = useState(false);

  const canCreateTransport = sessionIs(session, ROLES.adminOrStaff);
  const canCreateContainer = sessionIs(session, ROLES.adminOrStaff);
  const canViewVouchers = canReadVouchers(session);

  const workflowsQuery = useQuery({
    queryKey: ['published-workflows'],
    queryFn: () => listPublishedWorkflows(),
    enabled: canCreateTransport,
    staleTime: 5 * 60_000,
  });
  const staffWorkflows = useMemo(
    () => (workflowsQuery.data?.items ?? []).filter((item) => item.staffVisible !== false),
    [workflowsQuery.data?.items],
  );

  const recent = useQuery({
    queryKey: ['recent-dispatches'],
    queryFn: () => listTransportRequests({ take: 3 }),
    refetchInterval: isTabFocused ? 15_000 : false,
  });
  const { refetch } = recent;

  useEffect(() => {
    if (isTabFocused && (lastJobUpdate || lastTransportStatus)) {
      void refetch();
    }
  }, [isTabFocused, lastJobUpdate, lastTransportStatus, refetch]);

  const onRefresh = async () => {
    triggerHaptic('tap');
    setIsRefreshing(true);
    try {
      await refetch();
    } finally {
      setIsRefreshing(false);
    }
  };

  const warehouseShortcuts = useMemo<WarehouseShortcut[]>(() => {
    const items: WarehouseShortcut[] = [
      {
        key: 'lookup',
        label: 'Inventory',
        subtitle: 'Look up shelves & containers',
        accessibilityLabel: 'Inventory',
        icon: Search,
        tone: 'primary',
        onPress: () => {
          triggerHaptic('tap');
          navigate('inventory_lookup');
        },
      },
    ];

    if (canCreateContainer) {
      items.push({
        key: 'create_container',
        label: 'Create Containers',
        subtitle: 'Register & print barcode labels',
        accessibilityLabel: 'Create containers',
        icon: PackagePlus,
        tone: 'success',
        onPress: () => {
          triggerHaptic('tap');
          navigate('create_container');
        },
      });
    }

    if (canViewVouchers) {
      items.push({
        key: 'vouchers',
        label: 'Stock Vouchers',
        subtitle: 'Inbound & outbound receipts',
        accessibilityLabel: 'Stock vouchers',
        icon: FileText,
        tone: 'neutral',
        onPress: () => {
          triggerHaptic('tap');
          navigate('stock_vouchers');
        },
      });
    }

    if (canCreateTransport) {
      items.push({
        key: 'inspection_cases',
        label: 'Held at the inspection',
        subtitle: 'Photos, report, then to a shelf',
        accessibilityLabel: 'Held at the inspection',
        icon: ClipboardCheck,
        tone: 'neutral',
        onPress: () => {
          triggerHaptic('tap');
          navigate('inspection_cases');
        },
      });
    }

    return items;
  }, [canCreateContainer, canCreateTransport, canViewVouchers, navigate]);

  const totalRecords = recent.data?.total ?? 0;
  const dispatches = useMemo<RecentDispatchItem[]>(() => {
    const now = new Date();
    return (recent.data?.items ?? []).slice(0, 3).map((item) => {
      const details = item.details || [];
      const route = formatDispatchRoute(details, places);
      const cargo = formatDispatchContainerSummary(details, item.status);

      return {
        id: item.requestCode,
        requestId: item.id,
        type: formatWorkflowDisplayName(item.workflowName, item.workflowCode),
        status: item.status,
        statusLabel: requestStatusLabel(item.status),
        source: route.source,
        destination: route.destination,
        container: cargo.label,
        containerCount: cargo.total,
        completedCount: cargo.completed,
        showProgress: cargo.showProgress,
        time: formatDispatchTimestamp(item.submittedAt, now, language),
      };
    });
  }, [recent.data, places, language]);

  const bottomInset = dockReservedSpace(dockHeight);
  const heroInk = colors.darkActionText;
  const isInitialLoading =
    recent.data === undefined && !recent.error && recent.fetchStatus !== 'paused';

  return (
    <View style={styles.container}>
      <ScrollView
        style={styles.scrollArea}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingTop: 16, paddingBottom: bottomInset + 16 },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={onRefresh}
            tintColor={colors.primary}
            colors={[colors.primary]}
          />
        }
      >
        {/* 1. Signature Primary Action */}
        {canCreateTransport ? (
          <Pressable
            onPress={() => {
              triggerHaptic('tap');
              if (staffWorkflows.length === 1) {
                navigate('transport_create', { workflow: staffWorkflows[0].id });
                return;
              }
              setWorkflowPickerOpen(true);
            }}
            style={({ pressed }) => [
              styles.heroCta,
              pressed && styles.heroCtaPressed,
            ]}
            accessibilityRole="button"
            accessibilityLabel="New transport request"
          >
            <View
              style={[
                styles.heroPlusBadge,
                {
                  backgroundColor: isDark ? 'rgba(11, 12, 15, 0.08)' : 'rgba(255, 255, 255, 0.13)',
                  borderColor: isDark ? 'rgba(11, 12, 15, 0.10)' : 'rgba(255, 255, 255, 0.14)',
                },
              ]}
            >
              <SharpPlus size={16} color={heroInk} strokeWidth={2.5} />
            </View>
            <Text
              variant="headline"
              display="semibold"
              color={heroInk}
              numberOfLines={1}
              style={styles.heroCtaLabel}
            >
              New Transport Request
            </Text>
            <CurvedChevronRight size={17} color={heroInk} />
          </Pressable>
        ) : null}

        {/* 2. Warehouse Inset Grouped List */}
        {warehouseShortcuts.length > 0 ? (
          <View style={styles.section}>
            <Text variant="label" color={colors.textMuted} style={styles.sectionLabel}>
              Warehouse
            </Text>

            <View style={styles.groupedSurface}>
              {warehouseShortcuts.map((shortcut, index) => {
                const Icon = shortcut.icon;
                const wellColors =
                  shortcut.tone === 'primary'
                    ? { bg: colors.primaryLight, border: colors.primaryBorder, icon: colors.primaryText }
                    : shortcut.tone === 'success'
                      ? { bg: colors.successBg, border: colors.successBorder, icon: colors.successText }
                      : { bg: colors.surfaceSubtle, border: colors.border, icon: colors.textPrimary };
                return (
                  <React.Fragment key={shortcut.key}>
                    {index > 0 ? <View style={styles.rowDivider} /> : null}
                    <Pressable
                      onPress={shortcut.onPress}
                      style={({ pressed }) => [
                        styles.groupedRow,
                        pressed && styles.groupedRowPressed,
                      ]}
                      accessibilityRole="button"
                      accessibilityLabel={shortcut.accessibilityLabel}
                    >
                      <View
                        style={[
                          styles.shortcutIconWell,
                          {
                            backgroundColor: wellColors.bg,
                            borderColor: wellColors.border,
                          },
                        ]}
                      >
                        <Icon size={18} color={wellColors.icon} strokeWidth={2} />
                      </View>
                      <View style={styles.groupedRowText}>
                        <Text
                          variant="bodyMedium"
                          color={colors.textPrimary}
                          numberOfLines={1}
                          style={styles.groupedRowLabel}
                        >
                          {shortcut.label}
                        </Text>
                        <Text
                          variant="caption"
                          color={colors.textMuted}
                          numberOfLines={1}
                        >
                          {shortcut.subtitle}
                        </Text>
                      </View>
                      <CurvedChevronRight size={15} color={colors.textMuted} />
                    </Pressable>
                  </React.Fragment>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* 3. Recent Dispatches */}
        <View style={styles.section}>
          <View style={styles.recentSectionHeader}>
            <Text variant="label" color={colors.textMuted} style={styles.sectionLabel}>
              Recent Dispatches
            </Text>
            <Pressable
              onPress={() => {
                triggerHaptic('tap');
                navigate('transport_history');
              }}
              hitSlop={{ top: 6, bottom: 6, left: 10, right: 6 }}
              style={({ pressed }) => [
                styles.viewAllBtn,
                pressed && styles.viewAllPressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel="View history"
            >
              <Text variant="label" color={colors.primaryText} style={styles.viewAllText}>
                {recent.data === undefined
                  ? t('View All')
                  : t('View All ({count})', { count: totalRecords })}
              </Text>
              <CurvedChevronRight size={15} color={colors.primaryText} />
            </Pressable>
          </View>

          {isInitialLoading ? (
            <SkeletonPulse style={styles.recentCardsCol}>
              {[0, 1].map((slot) => (
                <Card key={slot} padding="md" gap={10}>
                  <View style={styles.skeletonHeader}>
                    <View style={styles.skeletonHeaderLeft}>
                      <View style={[styles.skeletonBar, styles.skeletonCode]} />
                      <View style={[styles.skeletonBar, styles.skeletonSub]} />
                    </View>
                    <View style={[styles.skeletonBar, styles.skeletonPill]} />
                  </View>
                  <View style={styles.skeletonInset}>
                    <View style={[styles.skeletonBar, styles.skeletonRoute]} />
                    <View style={[styles.skeletonBar, styles.skeletonMeta]} />
                  </View>
                </Card>
              ))}
            </SkeletonPulse>
          ) : recent.data === undefined ? (
            <EmptyState
              compact
              title={recent.error ? 'Dispatches Unavailable' : 'Offline'}
              message={recent.error ? recent.error.message : 'Waiting for connection…'}
              actionTitle={recent.error ? 'Retry' : undefined}
              onAction={() => {
                void refetch();
              }}
            />
          ) : (
            <>
              {recent.error ? (
                <EmptyState
                  compact
                  tone="warning"
                  title="Could Not Refresh Dispatches"
                  message="Showing the last loaded requests."
                  actionTitle="Retry"
                  onAction={() => {
                    void refetch();
                  }}
                />
              ) : null}

              {dispatches.length === 0 ? (
                <EmptyState
                  compact
                  title="No Dispatches Yet"
                  message="Create a transport request to get started."
                />
              ) : (
                <View style={styles.recentCardsCol}>
                  {dispatches.map((dispatch) => {
                    const isInProgress = dispatch.status === 'IN_PROGRESS';
                    const progressPercent = dispatch.containerCount > 0
                      ? Math.round((dispatch.completedCount / dispatch.containerCount) * 100)
                      : 0;
                    return (
                    <Card
                      key={dispatch.requestId || dispatch.id}
                      padding="md"
                      gap={10}
                      onPress={() => {
                        triggerHaptic('tap');
                        navigate('transport_detail', { requestId: dispatch.requestId });
                      }}
                      accessibilityLabel={`Dispatch ${dispatch.id}, ${dispatch.type}`}
                    >
                      <View style={styles.dispatchHeader}>
                        <View style={styles.dispatchHeaderLeft}>
                          <Text
                            variant="bodyMedium"
                            color={colors.textPrimary}
                            numberOfLines={1}
                            style={[styles.requestCode, styles.tabularNums]}
                          >
                            {dispatch.id}
                          </Text>
                          <Text
                            variant="caption"
                            color={colors.textSecondary}
                            numberOfLines={1}
                            style={styles.tabularNums}
                          >
                            {dispatch.time
                              ? `${t(dispatch.type)} · ${dispatch.time}`
                              : t(dispatch.type)}
                          </Text>
                        </View>
                        <StatusPill
                          status={dispatch.status}
                          label={dispatch.statusLabel}
                          size="sm"
                          dot={isInProgress}
                          pulse={isInProgress}
                        />
                      </View>

                      <View style={styles.insetWell}>
                        <View style={styles.insetRow}>
                          <Route size={14} color={colors.textSecondary} style={styles.insetIcon} />
                          <View style={styles.routeTrack}>
                            <Text
                              variant="bodyMedium"
                              color={colors.textPrimary}
                              numberOfLines={1}
                              style={styles.routeEndpoint}
                            >
                              {dispatch.source}
                            </Text>
                            <ArrowRight
                              size={13}
                              color={colors.textMuted}
                              style={styles.insetIcon}
                            />
                            <Text
                              variant="bodyMedium"
                              color={colors.textPrimary}
                              numberOfLines={1}
                              style={styles.routeEndpoint}
                            >
                              {dispatch.destination}
                            </Text>
                          </View>
                          <CurvedChevronRight
                            size={15}
                            color={colors.foregroundStrong}
                            style={styles.insetIcon}
                          />
                        </View>

                        <View style={styles.insetMetaRow}>
                          <View style={styles.containerLeft}>
                            <Package
                              size={14}
                              color={colors.textSecondary}
                              style={styles.insetIcon}
                            />
                            <Text
                              variant="code"
                              color={colors.textPrimary}
                              numberOfLines={1}
                              style={styles.containerCode}
                            >
                              {dispatch.container}
                            </Text>
                          </View>
                          <Text
                            variant="caption"
                            color={colors.textSecondary}
                            style={[styles.countText, styles.tabularNums]}
                          >
                            {dispatch.showProgress
                              ? t('{completed}/{total} done', {
                                  completed: dispatch.completedCount,
                                  total: dispatch.containerCount,
                                })
                              : dispatch.containerCount === 1
                                ? t('1 Container')
                                : t('{count} Containers', { count: dispatch.containerCount })}
                          </Text>
                        </View>

                        {isInProgress && dispatch.containerCount > 0 ? (
                          <ProgressMeter
                            value={progressPercent}
                            tone="primary"
                            height={3}
                            accessibilityLabel={t('{completed}/{total} done', {
                              completed: dispatch.completedCount,
                              total: dispatch.containerCount,
                            })}
                          />
                        ) : null}
                      </View>
                    </Card>
                    );
                  })}
                </View>
              )}
            </>
          )}
        </View>
      </ScrollView>

      {workflowPickerOpen ? (
        <WorkflowPickerSheet
          workflows={staffWorkflows}
          loading={workflowsQuery.isPending}
          error={
            workflowsQuery.isError
              ? getUserErrorMessage(workflowsQuery.error, 'Workflows could not be loaded.')
              : null
          }
          onRetry={() => {
            void workflowsQuery.refetch();
          }}
          onSelect={(workflowId) => {
            setWorkflowPickerOpen(false);
            navigate('transport_create', { workflow: workflowId });
          }}
          onClose={() => setWorkflowPickerOpen(false)}
        />
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: colors.background,
    },
    scrollArea: {
      flex: 1,
    },
    scrollContent: {
      paddingHorizontal: 16,
      gap: 20,
    },
    heroCta: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 58,
      paddingHorizontal: 14,
      paddingVertical: 13,
      borderRadius: radii.lg,
      backgroundColor: colors.darkAction,
      borderWidth: 1,
      borderColor: colors.darkActionBorder,
      ...shadows.md,
    },
    heroCtaPressed: {
      backgroundColor: colors.darkActionPressed,
      transform: [{ scale: 0.985 }],
    },
    heroPlusBadge: {
      width: 30,
      height: 30,
      borderRadius: 10,
      borderWidth: StyleSheet.hairlineWidth,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    heroCtaLabel: {
      flex: 1,
      fontSize: 16,
      letterSpacing: -0.25,
    },
    section: {
      gap: 8,
    },
    sectionLabel: {
      paddingLeft: 4,
      fontSize: 11.5,
      lineHeight: 16,
      fontWeight: '700',
      letterSpacing: 0.75,
      textTransform: 'uppercase',
    },
    groupedSurface: {
      backgroundColor: colors.surface,
      borderRadius: radii.lg,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: 'hidden',
      ...shadows.sm,
    },
    groupedRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 60,
      paddingHorizontal: 14,
      paddingVertical: 11,
    },
    groupedRowPressed: {
      backgroundColor: colors.surfaceSubtle,
    },
    shortcutIconWell: {
      width: 36,
      height: 36,
      borderRadius: 10,
      borderWidth: StyleSheet.hairlineWidth,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    groupedRowText: {
      flex: 1,
      minWidth: 0,
      gap: 1,
    },
    groupedRowLabel: {
      fontWeight: '600',
    },
    rowDivider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: colors.rowSeparator,
      marginLeft: 62,
    },
    recentSectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 32,
    },
    viewAllBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 2,
      minHeight: 44,
      paddingLeft: 8,
    },
    viewAllPressed: {
      opacity: 0.65,
    },
    viewAllText: {
      fontWeight: '600',
    },
    recentCardsCol: {
      gap: 12,
    },
    dispatchHeader: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 8,
    },
    dispatchHeaderLeft: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    requestCode: {
      fontWeight: '700',
    },
    tabularNums: {
      fontVariant: ['tabular-nums'],
    },
    insetWell: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.md,
      padding: 12,
      gap: 8,
    },
    insetRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    routeTrack: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    routeEndpoint: {
      flexShrink: 1,
      fontWeight: '600',
    },
    insetMetaRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    containerLeft: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    containerCode: {
      flexShrink: 1,
      fontWeight: '600',
      fontFamily: typography.fontMono,
    },
    countText: {
      flexShrink: 0,
      fontWeight: '500',
    },
    insetIcon: {
      flexShrink: 0,
    },
    skeletonHeader: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 8,
    },
    skeletonHeaderLeft: {
      flex: 1,
      gap: 6,
    },
    skeletonBar: {
      borderRadius: radii.sm,
      backgroundColor: colors.surfaceMuted,
    },
    skeletonCode: {
      width: 112,
      height: 16,
    },
    skeletonSub: {
      width: 156,
      height: 12,
    },
    skeletonPill: {
      width: 72,
      height: 22,
      borderRadius: radii.pill,
    },
    skeletonInset: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: radii.md,
      padding: 12,
      gap: 10,
    },
    skeletonRoute: {
      width: '78%',
      height: 14,
    },
    skeletonMeta: {
      width: '55%',
      height: 12,
    },
  });
