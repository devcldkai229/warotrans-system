import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';
import { Check, ScanLine } from 'lucide-react-native';
import type { StockVoucherDetail } from '../../shared/api/warehouseApi';
import { t } from '../../shared/i18n';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { Button, Card, CurvedChevronRight, Text, TextField } from '../../shared/ui';
import { useModalSlot } from '../../shared/ui/useModalSlot';
import { BarcodeScannerHUD } from '../monitoring/BarcodeScannerHUD';
import { InboundBatchEditor } from './InboundBatchEditor';
import { InboundBatchSummary } from './InboundBatchSummary';
import {
  applyDraftBatchGroupEdit,
  isPendingBatchForVoucher,
  newBatchGroup,
  type InboundBatchGroup,
} from './inboundBatch';
import { ReceivingProductPicker } from './ReceivingProductPicker';
import { OutboundVoucherSelection } from './OutboundVoucherSelection';
import { useVoucherPreparation } from './useVoucherPreparation';
import {
  contentProblem,
  inboundContentsProgress,
  nextIncompleteContainer,
  type PreparedContent,
} from './voucherPreparation';
import { createVoucherStyles } from './voucherStyles';

interface Props {
  data: StockVoucherDetail;
  accountId: string;
  writable: boolean;
  preparation?: ReturnType<typeof useVoucherPreparation>;
}

export function VoucherDraftWorkspace({ data, accountId, writable, preparation }: Props) {
  const { styles, colors } = useThemedStyles(createVoucherStyles);
  const fallbackPrep = useVoucherPreparation(
    preparation ? '' : accountId,
    preparation ? '' : data.warehouseId,
    data.id,
    data.type,
  );
  const prep = preparation || fallbackPrep;
  const [expanded, setExpanded] = useState<string | null>(null);
  const [productFor, setProductFor] = useState<string | null>(null);
  const [scanFor, setScanFor] = useState<string | null>(null);
  const [lookup, setLookup] = useState<string | null>(null);
  const hasValidProductFor =
    Boolean(productFor) && writable && data.lines.some((line) => line.containerId === productFor);
  const modalSlot = useModalSlot<'scan' | 'product'>(
    scanFor && writable ? 'scan' : hasValidProductFor ? 'product' : null,
  );
  const [contentError, setContentError] = useState<string | null>(null);

  const ids = data.lines.map((line) => line.containerId);
  const progress = inboundContentsProgress(ids, prep.value);
  const inbound = data.type === 'INBOUND';
  const hasPendingBatch =
    inbound &&
    data.status === 'DRAFT' &&
    !data.lines.length &&
    isPendingBatchForVoucher(prep.value.pendingBatch, data.warehouseId, data.id);
  const hasServerBatchLines =
    inbound && data.lines.length > 0 && data.lines.every((line) => line.contentsQuantity != null);

  useEffect(() => {
    if (prep.ready && !prep.value.requestedCount && data.lines.length && inbound) {
      prep.update((previous) => ({ ...previous, requestedCount: String(data.lines.length) }));
    }
  }, [prep.ready, data.lines.length, inbound]);

  useEffect(() => {
    if (
      prep.ready &&
      writable &&
      inbound &&
      !data.lines.length &&
      !hasPendingBatch &&
      !prep.value.groups?.length
    ) {
      const initialCount = prep.value.requestedCount || '1';
      prep.update((previous) => ({
        ...previous,
        requestedCount: previous.requestedCount || initialCount,
        groups: [newBatchGroup([], initialCount)],
      }));
    }
  }, [prep.ready, writable, inbound, data.lines.length, hasPendingBatch, prep.value.groups?.length]);

  const editGroups = (next: InboundBatchGroup[]) => {
    if (!writable || hasPendingBatch) return;
    prep.update((previous) => applyDraftBatchGroupEdit(previous, next, data.warehouseId, data.id));
  };

  const editContent = (id: string, fields: Partial<PreparedContent>) => {
    if (!writable || !data.lines.some((line) => line.containerId === id)) return;
    setContentError(null);
    prep.update((previous) => ({
      ...previous,
      contents: {
        ...previous.contents,
        [id]: { ...(previous.contents[id] || { product: null, quantity: '' }), ...fields },
      },
    }));
  };

  if (!prep.ready) {
    return (
      <Card gap={12}>
        <View style={styles.row}>
          {!prep.error ? <ActivityIndicator size="small" color={colors.textSecondary} /> : null}
          <Text variant="body" color="textSecondary">
            {prep.error || 'Loading Preparation…'}
          </Text>
        </View>
        {prep.error ? <Button title="Retry" variant="secondary" onPress={prep.retry} /> : null}
      </Card>
    );
  }

  return (
    <>
      {prep.error ? (
        <View style={styles.error}>
          <Text variant="body" color="dangerText" accessibilityRole="alert">
            {prep.error}
          </Text>
          <Button
            title="Retry Save"
            variant="secondary"
            size="sm"
            onPress={() => {
              void prep.persist().catch(() => {});
            }}
          />
        </View>
      ) : null}

      {!writable ? (
        <Text variant="caption" color="textSecondary">
          Preparation is read-only. Check access or refresh this voucher.
        </Text>
      ) : null}

      {inbound ? (
        <>
          {!data.lines.length && hasPendingBatch ? (
            <Card gap={12} style={styles.reviewCard}>
              <Text variant="headline">Pending Barcode Allocation</Text>
              <Text variant="caption" color="warningText">
                Editing is locked until the previous allocation result is confirmed on the server.
              </Text>
              <View style={styles.batchStatBar}>
                <View style={styles.stat}>
                  <Text variant="title" style={styles.tabular}>
                    {prep.value.pendingBatch!.body.containerCount}
                  </Text>
                  <Text variant="bodyMedium" color="textSecondary">
                    Containers
                  </Text>
                </View>
                <Text variant="caption" color="textSecondary" style={[styles.tabular, { fontWeight: '600' }]}>
                  {t('{count} product groups', { count: prep.value.pendingBatch!.body.groups.length })}
                </Text>
              </View>
              {!!prep.value.groups?.length ? <InboundBatchSummary groups={prep.value.groups} /> : null}
            </Card>
          ) : null}

          {!data.lines.length && !hasPendingBatch ? (
            <InboundBatchEditor
              requestedCount={prep.value.requestedCount}
              groups={
                prep.value.groups?.length
                  ? prep.value.groups
                  : [newBatchGroup([], prep.value.requestedCount || '1')]
              }
              editable={writable}
              onChange={editGroups}
            />
          ) : null}

          {hasServerBatchLines && !!prep.value.groups?.length ? (
            <Card gap={12} style={styles.reviewCard}>
              <View style={styles.between}>
                <Text variant="headline">Inbound Batch</Text>
              </View>
              <View style={styles.batchStatBar}>
                <View style={styles.stat}>
                  <Text variant="title" style={styles.tabular}>
                    {data.containerCount}
                  </Text>
                  <Text variant="bodyMedium" color="textSecondary">
                    Containers
                  </Text>
                </View>
                <Text variant="caption" color="textSecondary" style={[styles.tabular, { fontWeight: '600' }]}>
                  {t('{count} product groups', { count: prep.value.groups.length })}
                </Text>
              </View>
              <InboundBatchSummary groups={prep.value.groups} />
            </Card>
          ) : null}

          {!!data.lines.length && !hasServerBatchLines ? (
            <Card gap={8}>
              <View style={styles.between}>
                <Text variant="headline" style={{ flex: 1 }}>
                  Container Contents
                </Text>
                <Text variant="caption" color="textSecondary" style={styles.tabular}>
                  {progress.complete}/{progress.total} complete
                </Text>
              </View>
              {data.lines.map((line, index) => {
                const value = prep.value.contents[line.containerId];
                const problem = contentProblem(value);
                return (
                  <View key={line.id} style={styles.containerRow}>
                    <Pressable
                      style={[styles.row, { minHeight: 44 }]}
                      accessibilityRole="button"
                      accessibilityState={{ expanded: expanded === line.containerId }}
                      accessibilityLabel={`Edit container ${index + 1}, ${line.containerBarcode}`}
                      onPress={() => {
                        setExpanded(expanded === line.containerId ? null : line.containerId);
                        setContentError(null);
                      }}
                    >
                      <View style={styles.flex}>
                        <Text variant="code" fontWeight="700" selectable style={styles.tabular}>
                          {line.containerBarcode}
                        </Text>
                        <Text variant="bodyMedium" numberOfLines={1}>
                          {value?.product?.name || line.productName}
                        </Text>
                        <Text variant="caption" color="textSecondary" style={styles.tabular}>
                          {!problem ? t('Qty {quantity}', { quantity: value!.quantity }) : 'Contents incomplete'}
                        </Text>
                      </View>
                      {!problem ? (
                        <Check size={18} strokeWidth={2.3} color={colors.successText} />
                      ) : (
                        <CurvedChevronRight size={16} color={colors.textSecondary} />
                      )}
                    </Pressable>
                    {expanded === line.containerId ? (
                      <View style={styles.formSection}>
                        <View style={styles.row}>
                          <Button
                            title={value?.product ? `${value.product.sku} · Change Product` : 'Select Product'}
                            variant="secondary"
                            style={{ flex: 1 }}
                            disabled={!writable}
                            onPress={() => {
                              setLookup(null);
                              setProductFor(line.containerId);
                            }}
                          />
                          <Pressable
                            style={styles.iconButton}
                            disabled={!writable}
                            accessibilityRole="button"
                            accessibilityLabel="Scan product or supplier barcode"
                            accessibilityState={{ disabled: !writable }}
                            onPress={() => setScanFor(line.containerId)}
                          >
                            <ScanLine size={20} color={colors.textPrimary} />
                          </Pressable>
                        </View>
                        <TextField
                          label="Units / container"
                          value={value?.quantity || ''}
                          onChangeText={(quantity) => editContent(line.containerId, { quantity })}
                          keyboardType="decimal-pad"
                          maxLength={16}
                          editable={writable}
                          placeholder="Enter qty"
                        />
                        {problem ? (
                          <Text
                            variant="caption"
                            color={contentError?.startsWith(`${line.containerBarcode}:`) ? 'dangerText' : 'textSecondary'}
                            accessibilityRole={contentError?.startsWith(`${line.containerBarcode}:`) ? 'alert' : undefined}
                          >
                            {problem}
                          </Text>
                        ) : null}
                        <View style={styles.row}>
                          {nextIncompleteContainer(ids, line.containerId, prep.value) ? (
                            <Button
                              title="Next"
                              variant="secondary"
                              size="sm"
                              style={{ flex: 1 }}
                              disabled={!writable}
                              onPress={() => {
                                const currentProblem = contentProblem(prep.value.contents[line.containerId]);
                                if (currentProblem) {
                                  setContentError(`${line.containerBarcode}: ${currentProblem}`);
                                  return;
                                }
                                setContentError(null);
                                setExpanded(nextIncompleteContainer(ids, line.containerId, prep.value));
                              }}
                            />
                          ) : null}
                          <Button
                            title="Done"
                            variant="secondary"
                            size="sm"
                            style={{ flex: 1 }}
                            onPress={() => setExpanded(null)}
                          />
                        </View>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </Card>
          ) : null}
        </>
      ) : null}

      {!inbound && !data.lines.length && writable ? (
        <OutboundVoucherSelection
          accountId={accountId}
          warehouseId={data.warehouseId}
          value={prep.value}
          update={prep.update}
          onReview={() => {}}
          showReviewAction={false}
        />
      ) : null}

      {contentError ? (
        <View style={styles.error}>
          <Text variant="caption" color="dangerText" accessibilityRole="alert">
            {contentError}
          </Text>
        </View>
      ) : null}

      {hasValidProductFor && modalSlot.active === 'product' ? (
        <ReceivingProductPicker
          selectedProduct={prep.value.contents[productFor!]?.product || null}
          initialBarcode={lookup}
          onClose={() => setProductFor(null)}
          onSelect={(product) => {
            editContent(productFor!, { product });
            setProductFor(null);
          }}
        />
      ) : null}

      <BarcodeScannerHUD
        visible={modalSlot.active === 'scan'}
        title="Scan Product Barcode"
        manualLabel="Product Or Supplier Barcode"
        onClose={() => setScanFor(null)}
        onDismiss={modalSlot.notifyDismissed}
        onScanResult={(barcode) => {
          const targetId = scanFor;
          if (!targetId) return;
          editContent(targetId, { product: null });
          setLookup(barcode);
          setProductFor(targetId);
          setScanFor(null);
        }}
      />
    </>
  );
}
