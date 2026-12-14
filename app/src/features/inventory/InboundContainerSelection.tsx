import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useQuery } from '@tanstack/react-query';
import { Check, Package, ScanLine, Search } from 'lucide-react-native';
import { getUserErrorMessage } from '../../shared/api/client';
import { listContainers, type ContainerListItem } from '../../shared/api/warehouseApi';
import { t } from '../../shared/i18n';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { Button, CurvedChevronDown, CurvedChevronUp, EmptyState, SharpPlus, Text, TextField } from '../../shared/ui';
import { SkeletonPulse } from '../../shared/motion';
import { triggerHaptic } from '../../shared/utils/haptics';
import { BarcodeScannerHUD } from '../monitoring/BarcodeScannerHUD';
import { contentsQuantity, type VoucherPreparation } from './voucherPreparation';

interface Props {
  accountId: string;
  warehouseId: string;
  value: VoucherPreparation;
  update: (apply: (value: VoucherPreparation) => VoucherPreparation) => void;
  editable?: boolean;
  /** Containers just created on the Create Containers screen: ticked once they are listed. */
  preselectIds?: string[];
  onCreateContainers: () => void;
  onReadinessChange?: (ready: boolean) => void;
}

/** The quantity a selected box will be received with: the one typed here, else what the box already says. */
export function inboundQuantityOf(value: VoucherPreparation, item: { id: string; contentsQuantity?: number | null }): string {
  return value.contents[item.id]?.quantity ?? (item.contentsQuantity != null ? String(item.contentsQuantity) : '');
}

/**
 * An inbound voucher is made of boxes that were already created (Create Containers): pick them here, grouped by product,
 * and correct how many goods each holds before the voucher is confirmed. No new box is made on this screen.
 */
export function InboundContainerSelection({
  accountId,
  warehouseId,
  value,
  update,
  editable = true,
  preselectIds,
  onCreateContainers,
  onReadinessChange,
}: Props) {
  const { styles, colors } = useThemedStyles(createStyles);
  const [search, setSearch] = useState('');
  const [scanner, setScanner] = useState(false);
  const [notFound, setNotFound] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const preselected = useRef(false);
  const query = useQuery({
    queryKey: ['inbound-awaiting-containers', accountId, warehouseId],
    queryFn: ({ signal }) => listContainers({ warehouseId, awaitingInbound: true, take: 200 }, signal),
    staleTime: 0,
    retry: false,
  });
  const usable = !query.isError && !!query.data;
  const candidates = useMemo(() => (usable ? query.data!.items : []), [usable, query.data]);
  const truncated = usable && query.data!.total > candidates.length;
  const byId = useMemo(() => new Map(candidates.map(item => [item.id, item])), [candidates]);
  const selected = Object.values(value.selected);
  const missing = usable && !query.isFetching ? selected.filter(item => !byId.has(item.id)) : [];
  const overLimit = selected.length > 200;
  const badQuantity = selected.filter(item => contentsQuantity(inboundQuantityOf(value, byId.get(item.id) ?? item)) === null);
  const ready = usable && !query.isFetching && selected.length > 0 && !overLimit && !missing.length && !badQuantity.length;
  useEffect(() => { onReadinessChange?.(ready); }, [ready, onReadinessChange]);

  const toPrepared = (item: ContainerListItem) => ({
    id: item.id,
    barcode: item.barcode,
    productName: item.productName,
    productSku: item.productSku,
    endpointId: item.currentEndpointId ?? '',
    contentsQuantity: item.contentsQuantity ?? null,
  });

  const toggle = (item: ContainerListItem, on?: boolean) => {
    triggerHaptic('tap');
    update(previous => {
      const next = { ...previous.selected };
      const isOn = on ?? !next[item.id];
      if (!isOn) delete next[item.id];
      else next[item.id] = toPrepared(item);
      return { ...previous, selected: next };
    });
  };
  const toggleGroupSelection = (items: ContainerListItem[], selectAll: boolean) => {
    triggerHaptic('tap');
    update(previous => {
      const next = { ...previous.selected };
      for (const item of items) {
        if (selectAll) next[item.id] = toPrepared(item);
        else delete next[item.id];
      }
      return { ...previous, selected: next };
    });
  };
  const removeMissing = () => {
    if (!missing.length) return;
    triggerHaptic('tap');
    const missingIds = new Set(missing.map(item => item.id));
    update(previous => {
      const nextSelected = { ...previous.selected };
      const nextContents = { ...previous.contents };
      for (const id of missingIds) {
        delete nextSelected[id];
        delete nextContents[id];
      }
      return { ...previous, selected: nextSelected, contents: nextContents };
    });
  };
  const setQuantity = (ids: string[], quantity: string) => update(previous => {
    const contents = { ...previous.contents };
    for (const id of ids) contents[id] = { product: null, quantity };
    return { ...previous, contents };
  });

  // Boxes made on the Create Containers screen come ticked.
  useEffect(() => {
    if (preselected.current || !usable || query.isFetching || !preselectIds?.length) return;
    preselected.current = true;
    const found = preselectIds.map(id => byId.get(id)).filter((item): item is ContainerListItem => !!item);
    if (found.length) update(previous => {
      const next = { ...previous.selected };
      for (const item of found) next[item.id] = toPrepared(item);
      return { ...previous, selected: next };
    });
  }, [usable, query.isFetching, preselectIds, byId, update]);

  const term = search.trim().toLocaleLowerCase();
  const visible = candidates.filter(item => !term || [item.barcode, item.productSku, item.productName].some(field => field.toLocaleLowerCase().includes(term)));
  const groups = useMemo(() => {
    const map = new Map<string, { productId: string; productName: string; productSku: string; items: ContainerListItem[] }>();
    for (const item of visible) {
      const group = map.get(item.productId) ?? { productId: item.productId, productName: item.productName, productSku: item.productSku, items: [] };
      group.items.push(item);
      map.set(item.productId, group);
    }
    return [...map.values()].sort((a, b) => a.productName.localeCompare(b.productName));
  }, [visible]);

  const onScanned = (code: string) => {
    setScanner(false);
    const match = candidates.find(item => item.barcode.toLocaleLowerCase() === code.trim().toLocaleLowerCase());
    if (match) { toggle(match, true); setNotFound(null); }
    else setNotFound(t('{code} is not a received container waiting for a voucher.', { code: code.trim() }));
  };

  const onAccentInk = colors.darkActionText;

  return (
    <View style={styles.root}>
      <View style={styles.searchRow}>
        <TextField
          containerStyle={styles.searchField}
          accessibilityLabel="Search received containers"
          placeholder="Barcode, product or SKU"
          value={search}
          onChangeText={setSearch}
          editable={editable}
          showClearButton
          autoCapitalize="none"
          autoCorrect={false}
          leftIcon={<Search size={18} color={colors.textMuted} />}
        />
        <Pressable
          disabled={!editable}
          style={({ pressed }) => [styles.scanButton, !editable && styles.disabled, pressed && editable && styles.pressed]}
          accessibilityRole="button"
          accessibilityState={{ disabled: !editable }}
          accessibilityLabel={t('Scan container barcode')}
          onPress={() => {
            triggerHaptic('tap');
            setScanner(true);
          }}
        >
          <ScanLine size={20} color={colors.textPrimary} />
        </Pressable>
      </View>

      {notFound ? (
        <Text variant="caption" color="dangerText" accessibilityRole="alert">
          {notFound}
        </Text>
      ) : null}

      {query.isPending ? (
        <SkeletonPulse style={styles.groupedSurface}>
          {[0, 1, 2].map((slot) => (
            <React.Fragment key={slot}>
              {slot > 0 ? <View style={styles.containerDivider} /> : null}
              <View style={styles.skeletonRow}>
                <View style={styles.skeletonCheck} />
                <View style={styles.skeletonTextCol}>
                  <View style={[styles.skeletonBar, styles.skeletonCode]} />
                  <View style={[styles.skeletonBar, styles.skeletonMeta]} />
                </View>
              </View>
            </React.Fragment>
          ))}
        </SkeletonPulse>
      ) : query.isError ? (
        <EmptyState
          compact
          title="Containers Unavailable"
          message={getUserErrorMessage(query.error, 'Refresh to try again.')}
          actionTitle="Retry"
          onAction={() => { void query.refetch(); }}
        />
      ) : !groups.length ? (
        <View style={styles.emptyCanvas}>
          <Package size={36} color={colors.textMuted} />
          <Text variant="headline" style={styles.emptyTitle}>
            {term ? 'No Matching Containers' : 'No Containers Waiting'}
          </Text>
          {!term ? (
            <>
              <Text variant="caption" color="textSecondary" textAlign="center">
                Create containers first to add them to a voucher.
              </Text>
              <Button
                title="Create Containers"
                icon={SharpPlus}
                disabled={!editable}
                onPress={onCreateContainers}
                style={styles.emptyAction}
              />
            </>
          ) : null}
        </View>
      ) : (
        <View style={styles.groupsStack}>
          {groups.map((group) => {
            const chosen = group.items.filter(item => !!value.selected[item.id]);
            const all = chosen.length === group.items.length;
            const chosenQuantities = new Set(chosen.map(item => inboundQuantityOf(value, item)));
            const shared = chosenQuantities.size === 1 ? [...chosenQuantities][0] : '';
            const expanded = term ? true : (expandedGroups[group.productId] ?? groups.length <= 2);

            return (
              <View key={group.productId} style={styles.groupedSurface}>
                <Pressable
                  onPress={() => {
                    triggerHaptic('tap');
                    setExpandedGroups(prev => ({ ...prev, [group.productId]: !expanded }));
                  }}
                  accessibilityRole="button"
                  accessibilityState={{ expanded }}
                  accessibilityLabel={`${group.productName}, ${group.items.length}`}
                  style={({ pressed }) => [styles.accordionHeader, pressed && styles.rowPressed]}
                >
                  <View style={styles.accordionTitle}>
                    <Text variant="bodyMedium" fontWeight="700" numberOfLines={1}>
                      {group.productName}
                    </Text>
                    <Text variant="code" color="textSecondary" numberOfLines={1}>
                      {group.productSku}
                    </Text>
                  </View>
                  {chosen.length > 0 ? (
                    <View style={styles.countBadgeActive}>
                      <Text variant="caption" fontWeight="700" style={[{ color: onAccentInk }, styles.tabularNums]}>
                        {chosen.length}
                      </Text>
                    </View>
                  ) : null}
                  <Text variant="caption" color="textSecondary" style={styles.tabularNums}>
                    {group.items.length}
                  </Text>
                  {expanded ? <CurvedChevronUp size={15} color={colors.textPrimary} /> : <CurvedChevronDown size={15} color={colors.textPrimary} />}
                </Pressable>

                {expanded ? (
                  <>
                    <View style={styles.groupUtilityRow}>
                      <Pressable
                        disabled={!editable}
                        onPress={() => toggleGroupSelection(group.items, !all)}
                        hitSlop={8}
                        accessibilityRole="button"
                        accessibilityLabel={all ? `Clear ${group.productName}` : `Select all ${group.productName}`}
                        style={({ pressed }) => [styles.groupUtilityBtn, pressed && editable && { opacity: 0.65 }]}
                      >
                        <Text variant="caption" color="textPrimary" fontWeight="600">
                          {all ? 'Clear' : 'Select All'}
                        </Text>
                      </Pressable>
                    </View>

                    {chosen.length > 1 ? (
                      <View style={styles.batchQtyWrap}>
                        <TextField
                          label="Goods Per Container (Selected)"
                          value={shared}
                          placeholder={t('Different quantities')}
                          keyboardType="decimal-pad"
                          maxLength={16}
                          editable={editable}
                          onChangeText={quantity => setQuantity(chosen.map(item => item.id), quantity)}
                        />
                      </View>
                    ) : null}

                    {group.items.map((item) => {
                      const checked = !!value.selected[item.id];
                      const quantity = inboundQuantityOf(value, item);
                      const invalid = checked && contentsQuantity(quantity) === null;
                      return (
                        <React.Fragment key={item.id}>
                          <View style={styles.containerDividerWrap}>
                            <View style={styles.containerDivider} />
                          </View>
                          <Pressable
                            disabled={!editable}
                            style={({ pressed }) => [styles.containerRow, checked && styles.containerRowOn, pressed && editable && styles.rowPressed]}
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked }}
                            accessibilityLabel={`${item.barcode}, ${item.productName}`}
                            onPress={() => toggle(item)}
                          >
                            <View style={[styles.check, checked && styles.checkOn]}>
                              {checked ? <Check size={14} strokeWidth={2.6} color={onAccentInk} /> : null}
                            </View>
                            <Text variant="code" fontWeight="700" numberOfLines={1} style={[styles.barcodeText, styles.tabularNums]}>
                              {item.barcode}
                            </Text>
                            <Text variant="caption" color="textSecondary" numberOfLines={1} style={styles.tabularNums}>
                              {quantity ? t('Qty {quantity}', { quantity }) : t('Quantity not set')}
                            </Text>
                          </Pressable>
                          {checked && chosen.length === 1 ? (
                            <View style={styles.inlineQtyWrap}>
                              <TextField
                                label="Goods Per Container"
                                value={quantity}
                                keyboardType="decimal-pad"
                                maxLength={16}
                                editable={editable}
                                onChangeText={next => setQuantity([item.id], next)}
                              />
                              {invalid ? (
                                <Text variant="caption" color="dangerText">
                                  Enter a quantity greater than zero.
                                </Text>
                              ) : null}
                            </View>
                          ) : invalid ? (
                            <View style={styles.inlineQtyWrap}>
                              <Text variant="caption" color="dangerText">
                                Enter a quantity greater than zero.
                              </Text>
                            </View>
                          ) : null}
                        </React.Fragment>
                      );
                    })}
                  </>
                ) : null}
              </View>
            );
          })}
          <Button title="Create Containers" icon={SharpPlus} variant="secondary" disabled={!editable} onPress={onCreateContainers} />
        </View>
      )}

      {truncated ? (
        <Text variant="caption" color="warningText">
          {t('Showing first {shown} of {total} waiting containers. Search or scan a barcode to find others.', {
            shown: candidates.length,
            total: query.data!.total,
          })}
        </Text>
      ) : null}

      {overLimit ? (
        <Text variant="caption" color="dangerText" accessibilityRole="alert">
          {t('Select between 1 and 200 unique containers for this voucher.')}
        </Text>
      ) : null}

      {usable && !!missing.length ? (
        <View style={styles.missingBanner}>
          <Text variant="caption" color="dangerText" accessibilityRole="alert">
            {t('{count} selected container(s) are no longer waiting for a voucher. Remove them or refresh.', { count: missing.length })}
          </Text>
          <Button
            title="Remove Unavailable"
            variant="outline"
            size="sm"
            disabled={!editable}
            onPress={removeMissing}
            style={{ alignSelf: 'flex-start' }}
          />
        </View>
      ) : null}

      {scanner ? (
        <BarcodeScannerHUD
          visible
          expect={['CONTAINER']}
          title="Scan container barcode"
          manualLabel="Container code"
          placeholder="Scan or type a container code"
          onClose={() => setScanner(false)}
          onScanResult={onScanned}
        />
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows, isDark: boolean) => StyleSheet.create({
  root: { gap: 12 },
  pressed: { opacity: 0.78 },
  rowPressed: { backgroundColor: colors.surfaceSubtle },
  disabled: { opacity: 0.45 },
  tabularNums: { fontVariant: ['tabular-nums'] },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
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
  groupsStack: { gap: 12 },
  missingBanner: {
    gap: 8,
    padding: 12,
    borderRadius: radii.md,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
  },
  groupedSurface: {
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
    ...shadows.sm,
  },
  accordionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 54,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  accordionTitle: { flex: 1, minWidth: 0, gap: 2 },
  countBadgeActive: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radii.pill,
    backgroundColor: colors.darkAction,
  },
  groupUtilityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    minHeight: 40,
    paddingHorizontal: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.rowSeparator,
    backgroundColor: colors.surfaceSubtle,
  },
  groupUtilityBtn: {
    minHeight: 36,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  batchQtyWrap: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.rowSeparator,
  },
  containerDividerWrap: { backgroundColor: colors.surface },
  containerDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.rowSeparator,
    marginLeft: 46,
  },
  containerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 50,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  containerRowOn: {
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : colors.surfaceSubtle,
  },
  check: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.8,
    borderColor: colors.borderStrong,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
  },
  checkOn: {
    backgroundColor: colors.darkAction,
    borderColor: colors.darkAction,
  },
  barcodeText: { flex: 1, minWidth: 0 },
  inlineQtyWrap: {
    paddingLeft: 46,
    paddingRight: 14,
    paddingBottom: 12,
    gap: 6,
  },
  emptyCanvas: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 40,
    paddingHorizontal: 20,
    gap: 8,
  },
  emptyTitle: { marginTop: 4 },
  emptyAction: { marginTop: 8 },
  skeletonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  skeletonCheck: { width: 22, height: 22, borderRadius: 6, backgroundColor: colors.surfaceMuted },
  skeletonTextCol: { flex: 1, gap: 6 },
  skeletonBar: { height: 12, borderRadius: 6, backgroundColor: colors.surfaceMuted },
  skeletonCode: { width: '48%' },
  skeletonMeta: { width: '72%' },
});
