import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Keyboard,
  KeyboardAvoidingView,
  LayoutAnimation,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowDownLeft, ArrowUpRight, MapPin } from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { getUserErrorMessage } from '../../shared/api/client';
import {
  createStockVoucher,
  setContainerContents,
  type ContainerListItem,
  type ListContainersResponse,
} from '../../shared/api/warehouseApi';
import { t } from '../../shared/i18n';
import { usePlaceDirectory } from '../../shared/places/usePlaceDirectory';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import type { StockVoucherType } from '../../shared/types/contracts';
import { Button, CurvedArrowRight, EmptyState, ReceiptSeam, ScreenHeader, SegmentedControl, Text } from '../../shared/ui';
import { triggerHaptic } from '../../shared/utils/haptics';
import { formatPlaceLabel } from '../transport/dispatchData';
import { canCreateVoucher, draftValidation, uncertainDraftWrite, voucherType } from './stockVoucherData';
import { useVoucherWarehouse } from './useVoucherWarehouse';
import { useVoucherPreparation } from './useVoucherPreparation';
import { emptyPreparation, contentsQuantity } from './voucherPreparation';
import { preparationDeviceStore } from './preparationDeviceStore';
import { InboundContainerSelection, inboundQuantityOf } from './InboundContainerSelection';
import { OutboundVoucherSelection } from './OutboundVoucherSelection';

export function CreateStockVoucherScreen() {
  const { styles, colors } = useThemedStyles(createStyles);
  const { params, replace, goBack, navigate } = useNavigation();
  const { session, allowed, query, warehouse, selectionError } = useVoucherWarehouse(true);
  const [type, setType] = useState<StockVoucherType>(() => voucherType(params?.voucherType));
  const [review, setReview] = useState(false);
  const [outboundReady, setOutboundReady] = useState(false);
  const [inboundReady, setInboundReady] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const preparation = useVoucherPreparation(session?.id || '', warehouse?.id || '', `new-${type}`, type);
  const { referenceNo, note } = preparation.value;
  const [saving, setSaving] = useState<false | 'draft' | 'confirm'>(false);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const pending = useRef(false);
  const alive = useRef(true);
  const request = useRef<AbortController | null>(null);
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const client = useQueryClient();
  const insets = useSafeAreaInsets();
  const places = usePlaceDirectory();
  const inbound = type === 'INBOUND';
  const writable = canCreateVoucher(session) && !!warehouse && !query.isError && !selectionError;
  const editable = writable && !saving && !uncertain;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      request.current?.abort();
    };
  }, [session?.id]);

  useEffect(() => {
    setReview(false);
    setError(null);
    setOutboundReady(false);
    setInboundReady(false);
    setUncertain(false);
  }, [session?.id, warehouse?.id, type]);

  // Boxes this inbound voucher can take, as the selection last loaded them (their current quantity).
  const awaiting = (): ListContainersResponse['items'] =>
    client.getQueryData<ListContainersResponse>(['inbound-awaiting-containers', session?.id || '', warehouse?.id || ''])?.items ?? [];
  const outboundPreview = (): ContainerListItem[] =>
    client.getQueryData<{ items: ContainerListItem[] }>(['outbound-voucher-preview', session?.id || '', warehouse?.id || ''])?.items ?? [];

  const outboundShelfLabel = (box: ContainerListItem | undefined) => {
    if (!box) return null;
    const raw =
      (box.currentStorageLocationCode &&
        (places.locations.find(loc => loc.code === box.currentStorageLocationCode)?.name ?? box.currentStorageLocationCode)) ||
      (box.currentEndpointCode &&
        (places.endpoints.find(ep => ep.code === box.currentEndpointCode)?.name ?? box.currentEndpointCode)) ||
      '';
    if (!raw) return null;
    const place = formatPlaceLabel(raw, t('Not on a shelf'));
    return box.currentLevelNo != null ? `${place} · ${t('Level {level}', { level: box.currentLevelNo })}` : place;
  };

  useEffect(() => {
    if (!review && !saving) return;
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (saving) return true;
      if (review && !uncertain) {
        setReview(false);
        return true;
      }
      return false;
    });
    return () => listener.remove();
  }, [review, saving, uncertain]);

  const onRefresh = async () => {
    if (!warehouse || review) return;
    triggerHaptic('tap');
    setIsRefreshing(true);
    try {
      await client.refetchQueries({
        queryKey: [inbound ? 'inbound-awaiting-containers' : 'outbound-voucher-preview', session?.id || '', warehouse.id],
      });
    } finally {
      if (alive.current) setIsRefreshing(false);
    }
  };

  const showError = (message: string) => {
    setError(message);
    requestAnimationFrame(() => scroll.current?.scrollToEnd({ animated: false }));
  };

  const validate = () => {
    const metadata = draftValidation(referenceNo, note);
    if (metadata) return t(metadata);
    const chosen = Object.values(preparation.value.selected);
    if (!chosen.length) return t('Select at least one container.');
    if (chosen.length > 200) return t('Select between 1 and 200 unique containers for this voucher.');
    if (!inbound) return null;
    const known = new Map(awaiting().map(item => [item.id, item]));
    const bad = chosen.find(item => contentsQuantity(inboundQuantityOf(preparation.value, known.get(item.id) ?? item)) === null);
    return bad ? t('{code}: enter how many goods it holds.', { code: bad.barcode }) : null;
  };

  const animateLayout = () => {
    if (Platform.OS !== 'web') {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }
  };

  const openReview = () => {
    if (!editable || !preparation.ready || !(inbound ? inboundReady : outboundReady)) return;
    Keyboard.dismiss();
    const problem = validate();
    if (problem) {
      showError(problem);
      return;
    }
    triggerHaptic('tap');
    animateLayout();
    setError(null);
    setReview(true);
    scroll.current?.scrollTo({ y: 0, animated: false });
  };

  const back = () => {
    if (saving) return;
    if (review && !uncertain) {
      animateLayout();
      setReview(false);
      setError(null);
    } else {
      goBack();
    }
  };

  /** `confirm`: the voucher is born CONFIRMED (outbound in one call; inbound once its Container codes are allocated). */
  const create = async (confirm: boolean) => {
    if (pending.current || !editable || !warehouse || !preparation.ready || !review) return;
    const problem = validate();
    if (problem) {
      showError(problem);
      return;
    }
    pending.current = true;
    setSaving(confirm ? 'confirm' : 'draft');
    setError(null);
    const snapshot = preparation.value;
    const controller = new AbortController();
    request.current = controller;
    let contentsUpdated = false;
    try {
      const containerIds = Object.keys(snapshot.selected);
      if (inbound) {
        // The quantities corrected here go on the boxes first: a confirmed voucher locks them.
        const known = new Map(awaiting().map(item => [item.id, item]));
        const changed = containerIds
          .map(id => {
            const target = known.get(id) ?? snapshot.selected[id] ?? { id };
            return { containerId: id, quantity: contentsQuantity(inboundQuantityOf(snapshot, target))! };
          })
          .filter(item => (known.get(item.containerId)?.contentsQuantity ?? snapshot.selected[item.containerId]?.contentsQuantity) !== item.quantity);
        if (changed.length) {
          await setContainerContents(changed, controller.signal);
          contentsUpdated = true;
        }
        if (!alive.current || controller.signal.aborted) return;
      }
      // The voucher, its Containers and (if asked) the confirmation commit together.
      const created = await createStockVoucher({ warehouseId: warehouse.id, type, referenceNo, note, containerIds, confirm }, controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      preparation.reset(emptyPreparation(type));
      void preparationDeviceStore.write({ accountId: session!.id, warehouseId: warehouse.id, documentKey: `new-${type}` }, emptyPreparation(type)).catch(() => {});
      client.setQueryData(['stock-voucher', session?.id, created.id], created);
      void client.invalidateQueries({ queryKey: ['stock-vouchers', session?.id] });
      void client.invalidateQueries({ queryKey: inbound ? ['inbound-awaiting-containers'] : ['outbound-voucher-preview'] });
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      void client.invalidateQueries({ queryKey: ['inventory-stock'] });
      replace('stock_voucher_detail', { voucherId: created.id, warehouseId: warehouse.id });
    } catch (failure) {
      if (contentsUpdated) {
        void client.invalidateQueries({ queryKey: ['inbound-awaiting-containers'] });
        void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      }
      if (!alive.current || controller.signal.aborted) return;
      const unknown = uncertainDraftWrite(failure);
      setUncertain(unknown);
      setError(
        unknown
          ? t('The result could not be confirmed. Check the voucher list before creating again.')
          : getUserErrorMessage(failure, 'The draft could not be created. Try again.'),
      );
    } finally {
      pending.current = false;
      if (alive.current) setSaving(false);
    }
  };

  const selected = Object.values(preparation.value.selected);
  const canOpenReview = editable && preparation.ready && (inbound ? inboundReady : outboundReady);

  return (
    <View style={styles.screen}>
      <ScreenHeader
        title={review ? (inbound ? 'Review Inbound Voucher' : 'Review Outbound Voucher') : 'New Voucher'}
        subtitle={warehouse?.name}
        canGoBack
        onBack={back}
      />

      {!allowed ? (
        <EmptyState title="Voucher Access Unavailable" />
      ) : (
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top + 56 : 0}
        >
          <ScrollView
            ref={scroll}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            contentContainerStyle={styles.content}
            refreshControl={
              !review && warehouse ? (
                <RefreshControl refreshing={isRefreshing} onRefresh={() => { void onRefresh(); }} tintColor={colors.textPrimary} />
              ) : undefined
            }
          >
            {!warehouse || query.isError ? (
              <EmptyState
                compact
                title={query.isPending ? 'Loading Warehouse…' : 'Warehouse Unavailable'}
                message={selectionError || (query.error ? getUserErrorMessage(query.error, 'The warehouse could not be loaded.') : undefined)}
                actionTitle={query.isError ? 'Retry' : !query.isPending ? 'Back To Vouchers' : undefined}
                onAction={query.isError ? () => { void query.refetch(); } : () => replace('stock_vouchers')}
              />
            ) : (
              <>
                {!review && !saving && !uncertain ? (
                  <SegmentedControl
                    value={type}
                    onChange={(next) => {
                      triggerHaptic('tap');
                      setType(next);
                    }}
                    accessibilityLabel="New voucher type"
                    options={[
                      { label: 'Inbound', value: 'INBOUND' },
                      { label: 'Outbound', value: 'OUTBOUND' },
                    ]}
                  />
                ) : null}

                {preparation.ready ? (
                  <>
                    {!review && inbound ? (
                      <InboundContainerSelection
                        key={`${session?.id}:${warehouse.id}`}
                        accountId={session?.id || ''}
                        warehouseId={warehouse.id}
                        value={preparation.value}
                        update={preparation.update}
                        editable={editable}
                        onReadinessChange={setInboundReady}
                        preselectIds={Array.isArray(params?.containerIds) ? params.containerIds : undefined}
                        onCreateContainers={() => navigate('create_container')}
                      />
                    ) : null}

                    {!review && !inbound ? (
                      <OutboundVoucherSelection
                        key={`${session?.id}:${warehouse.id}`}
                        accountId={session?.id || ''}
                        warehouseId={warehouse.id}
                        value={preparation.value}
                        update={preparation.update}
                        onReview={openReview}
                        onReadinessChange={setOutboundReady}
                        showReviewAction={false}
                        editable={editable}
                      />
                    ) : null}

                    {review ? (() => {
                      const awaitingById = new Map(awaiting().map(box => [box.id, box]));
                      const outboundById = new Map(outboundPreview().map(box => [box.id, box]));
                      const distinctProducts = new Set(selected.map(item => item.productSku || item.productName)).size;
                      let totalUnits = 0;
                      let hasAnyQty = false;
                      selected.forEach(item => {
                        if (inbound) {
                          const qtyStr = inboundQuantityOf(preparation.value, awaitingById.get(item.id) ?? item);
                          const parsed = contentsQuantity(qtyStr);
                          if (parsed != null) {
                            totalUnits += parsed;
                            hasAnyQty = true;
                          }
                        } else {
                          const qty = outboundById.get(item.id)?.contentsQuantity;
                          if (qty != null) {
                            totalUnits += qty;
                            hasAnyQty = true;
                          }
                        }
                      });
                      const formattedUnits = hasAnyQty
                        ? Number.isInteger(totalUnits)
                          ? String(totalUnits)
                          : String(Number(totalUnits.toFixed(3)))
                        : '—';

                      return (
                        <>
                          {/* Electronic Voucher Draft Preview Slip */}
                          <View style={styles.slipPreviewCard}>
                            <View
                              style={[
                                styles.slipAccentBar,
                                { backgroundColor: inbound ? colors.success : colors.primary },
                              ]}
                            />
                            <View style={styles.slipHeader}>
                              <View
                                style={[
                                  styles.slipDirectionIcon,
                                  inbound
                                    ? { backgroundColor: colors.successBg, borderColor: colors.successBorder }
                                    : { backgroundColor: colors.primaryLight, borderColor: colors.primaryBorder },
                                ]}
                              >
                                {inbound ? (
                                  <ArrowDownLeft size={19} color={colors.successText} strokeWidth={2.2} />
                                ) : (
                                  <ArrowUpRight size={19} color={colors.primaryText} strokeWidth={2.2} />
                                )}
                              </View>
                              <View style={styles.reviewInfo}>
                                <Text variant="caption" color="textMuted" style={styles.sectionEyebrow}>
                                  {inbound ? 'Inbound Voucher Preview' : 'Outbound Voucher Preview'}
                                </Text>
                                <Text variant="headline" display="bold" numberOfLines={1}>
                                  {warehouse.name}
                                </Text>
                              </View>
                              <Pressable
                                disabled={!editable}
                                onPress={() => {
                                  triggerHaptic('tap');
                                  animateLayout();
                                  setReview(false);
                                }}
                                hitSlop={8}
                                accessibilityRole="button"
                                accessibilityLabel={t('Edit selection')}
                                style={({ pressed }) => [styles.editPillBtn, !editable && styles.disabled, pressed && { opacity: 0.7 }]}
                              >
                                <Text variant="caption" color="textPrimary" fontWeight="600">
                                  Edit
                                </Text>
                              </Pressable>
                            </View>

                            <ReceiptSeam />

                            <View style={styles.kpiStripWrap}>
                              <View style={styles.kpiStrip}>
                                <View style={styles.kpiCell}>
                                  <Text variant="caption" color="textMuted" style={styles.kpiLabel}>
                                    Containers
                                  </Text>
                                  <Text variant="bodyMedium" display="bold" style={styles.tabularNums}>
                                    {selected.length}
                                  </Text>
                                </View>
                                <View style={styles.kpiDivider} />
                                <View style={styles.kpiCell}>
                                  <Text variant="caption" color="textMuted" style={styles.kpiLabel}>
                                    Products
                                  </Text>
                                  <Text variant="bodyMedium" display="bold" style={styles.tabularNums}>
                                    {distinctProducts}
                                  </Text>
                                </View>
                                <View style={styles.kpiDivider} />
                                <View style={styles.kpiCell}>
                                  <Text variant="caption" color="textMuted" style={styles.kpiLabel}>
                                    Total units
                                  </Text>
                                  <Text variant="bodyMedium" display="bold" style={styles.tabularNums}>
                                    {formattedUnits}
                                  </Text>
                                </View>
                              </View>
                            </View>
                          </View>

                          <View style={styles.sectionBlock}>
                            <View style={styles.sectionHeaderRow}>
                              <Text variant="caption" color="textMuted" style={[styles.sectionEyebrow, styles.tabularNums]}>
                                {t('Containers ({count})', { count: selected.length })}
                              </Text>
                            </View>

                            <View style={styles.groupedSurface}>
                              {selected.map((item, index) => {
                                const outboundBox = !inbound ? outboundById.get(item.id) : undefined;
                                const shelfText = !inbound ? outboundShelfLabel(outboundBox) : null;
                                const rowQty = inbound
                                  ? inboundQuantityOf(preparation.value, awaitingById.get(item.id) ?? item)
                                  : outboundBox?.contentsQuantity != null
                                    ? String(outboundBox.contentsQuantity)
                                    : null;

                                return (
                                  <React.Fragment key={item.id}>
                                    {index > 0 ? <View style={styles.insetDivider} /> : null}
                                    <View style={styles.reviewRow}>
                                      <Text mono color="textMuted" style={[styles.indexCol, styles.tabularNums]}>
                                        {String(index + 1).padStart(2, '0')}
                                      </Text>
                                      <View style={styles.reviewInfo}>
                                        <Text variant="code" fontWeight="700" selectable style={styles.tabularNums}>
                                          {item.barcode}
                                        </Text>
                                        <Text variant="caption" color="textSecondary" numberOfLines={1}>
                                          {item.productName} · {item.productSku}
                                        </Text>
                                        {shelfText ? (
                                          <View style={styles.shelfMetaRow}>
                                            <MapPin size={12} color={colors.textMuted} />
                                            <Text variant="caption" color="textSecondary" numberOfLines={1} style={styles.tabularNums}>
                                              {shelfText}
                                            </Text>
                                          </View>
                                        ) : null}
                                      </View>
                                      {rowQty ? (
                                        <View style={styles.qtyBadge}>
                                          <Text variant="caption" fontWeight="700" color="textPrimary" style={styles.tabularNums}>
                                            {t('Qty {quantity}', { quantity: rowQty })}
                                          </Text>
                                        </View>
                                      ) : null}
                                    </View>
                                  </React.Fragment>
                                );
                              })}
                            </View>
                          </View>
                        </>
                      );
                    })() : null}
                  </>
                ) : !preparation.error ? (
                  <View style={styles.loadingState}>
                    <ActivityIndicator size="small" color={colors.textSecondary} />
                    <Text variant="caption" color="textSecondary">
                      Loading Preparation…
                    </Text>
                  </View>
                ) : null}

                {preparation.error ? (
                  <View style={styles.error}>
                    <Text variant="body" color="dangerText" accessibilityRole="alert">
                      {preparation.error}
                    </Text>
                    <Button
                      title="Retry"
                      variant="secondary"
                      onPress={() => {
                        if (preparation.ready) void preparation.persist().catch(() => {});
                        else preparation.retry();
                      }}
                    />
                  </View>
                ) : null}
              </>
            )}

            {error ? (
              <View style={styles.error}>
                <Text variant="body" color="dangerText" accessibilityRole="alert">
                  {error}
                </Text>
                {uncertain ? (
                  <Button title="Check Vouchers" variant="secondary" onPress={() => replace('stock_vouchers')} />
                ) : null}
              </View>
            ) : null}
          </ScrollView>

          <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 14) }]}>
            {!canCreateVoucher(session) ? (
              <Text variant="caption" color="textSecondary">
                Your account cannot create vouchers.
              </Text>
            ) : null}

            {review ? (
              <View style={styles.footerActionsStack}>
                <Button
                  title="Create And Confirm"
                  fullWidth
                  onPress={() => {
                    void create(true);
                  }}
                  loading={saving === 'confirm'}
                  disabled={!editable || !preparation.ready}
                />
                <Button
                  title="Save As Draft"
                  variant="secondary"
                  size="sm"
                  fullWidth
                  onPress={() => {
                    void create(false);
                  }}
                  loading={saving === 'draft'}
                  disabled={!editable || !preparation.ready}
                />
              </View>
            ) : (
              <View style={styles.footerBar}>
                <Text
                  variant="bodyMedium"
                  fontWeight="600"
                  color={selected.length ? 'textPrimary' : 'textMuted'}
                  style={styles.tabularNums}
                >
                  {t('{count} selected', { count: selected.length })}
                </Text>
                <Button
                  title="Review"
                  icon={CurvedArrowRight}
                  iconPosition="right"
                  disabled={!canOpenReview}
                  onPress={openReview}
                />
              </View>
            )}
          </View>
        </KeyboardAvoidingView>
      )}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  flex: { flex: 1 },
  disabled: { opacity: 0.45 },
  tabularNums: { fontVariant: ['tabular-nums'] },
  content: { padding: 16, gap: 14, paddingBottom: 28, flexGrow: 1 },
  sectionBlock: { gap: 8 },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 24,
    paddingHorizontal: 4,
  },
  sectionEyebrow: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '700',
    letterSpacing: 0.7,
    textTransform: 'uppercase',
  },
  slipPreviewCard: {
    borderRadius: radii.lg,
    borderCurve: 'continuous',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
    ...shadows.sm,
  },
  slipAccentBar: {
    height: 3,
    width: '100%',
  },
  slipHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 10,
  },
  slipDirectionIcon: {
    width: 38,
    height: 38,
    borderRadius: radii.md,
    borderCurve: 'continuous',
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  editPillBtn: {
    minHeight: 30,
    paddingHorizontal: 12,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceSubtle,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  kpiStripWrap: {
    paddingHorizontal: 14,
    paddingTop: 4,
    paddingBottom: 14,
  },
  kpiStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surfaceSubtle,
    borderRadius: radii.md,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingVertical: 10,
  },
  kpiCell: {
    flex: 1,
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 6,
  },
  kpiDivider: {
    width: StyleSheet.hairlineWidth,
    height: 26,
    backgroundColor: colors.rowSeparator,
  },
  kpiLabel: {
    fontSize: 10.5,
    lineHeight: 14,
    fontWeight: '700',
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  indexCol: {
    width: 24,
    fontSize: 12,
    fontWeight: '600',
  },
  shelfMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginTop: 2,
  },
  qtyBadge: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radii.sm,
    backgroundColor: colors.surfaceSubtle,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  groupedSurface: {
    borderRadius: radii.lg,
    borderCurve: 'continuous',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
    ...shadows.sm,
  },
  loadingState: {
    paddingVertical: 28,
    alignItems: 'center',
    gap: 8,
  },
  insetDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.rowSeparator,
    marginLeft: 16,
  },
  reviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 56,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  reviewInfo: { flex: 1, minWidth: 0, gap: 2 },
  error: {
    padding: 12,
    gap: 10,
    borderRadius: radii.md,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
  },
  footer: {
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 8,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  footerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  footerActionsStack: {
    gap: 8,
  },
});
