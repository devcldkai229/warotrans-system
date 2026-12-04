import React, { useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Box, CheckCircle2, Package, Printer, ScanLine, Tag } from 'lucide-react-native';
import { useNavigation } from '../../app/navigation/NavigationContext';
import { useAuth } from '../auth/authContext';
import { BarcodeScannerHUD } from '../monitoring/BarcodeScannerHUD';
import { Button, CurvedChevronRight, EmptyState, ScreenHeader, SegmentedControl, SharpMinus, SharpPlus, Text } from '../../shared/ui';
import type { ThemeColors } from '../../shared/theme/colors';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { radii } from '../../shared/theme/radii';
import type { ThemeShadows } from '../../shared/theme/shadows';
import { ApiError, createContainerBatch, getOperatingContext, issueContainerLabels, type ProductItem } from '../../shared/api';
import { Scanner } from '../../shared/scan/Scanner';
import { containerLabels, printLabels } from '../../shared/scan/printLabels';
import { getUserErrorMessage } from '../../shared/api/client';
import { PERMISSIONS, sessionCan } from '../../shared/auth/permissions';
import { t } from '../../shared/i18n';
import { triggerHaptic } from '../../shared/utils/haptics';
import { ReceivingProductPicker } from './ReceivingProductPicker';
import { batchTotal, buildContainerBatchBody, createBatchRequestId, newBatchGroup } from './inboundBatch';
import { contentsQuantity } from './voucherPreparation';

type Scan = 'product' | 'package' | null;

/**
 * Create containers and put a product in them: scan (or type) the product barcode or pick it from the catalog, scan the
 * supplier's package barcode when there is one, choose how many containers, create. The system gives each container its
 * code (C + ddMMyy + number) to stick on it, and holds the quantity of goods given here. "New Inbound Voucher" takes the
 * containers just made onto the voucher. Camera scanning is the scanner screen's job; it also takes a typed code.
 */
export function CreateContainerScreen() {
  const { styles, colors, isDark } = useThemedStyles(createStyles);
  const { goBack, replace } = useNavigation();
  const { session } = useAuth();
  const insets = useSafeAreaInsets();
  const client = useQueryClient();
  const operating = useQuery({ queryKey: ['operating-context'], queryFn: () => getOperatingContext(), retry: 1 });
  const [product, setProduct] = useState<ProductItem | null>(null);
  const [picker, setPicker] = useState<{ barcode: string | null } | null>(null);
  const [scan, setScan] = useState<Scan>(null);
  const [packageBarcode, setPackageBarcode] = useState('');
  const [count, setCount] = useState('1');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [perBox, setPerBox] = useState('');
  const [created, setCreated] = useState<{ codes: string[]; ids: string[]; product: ProductItem } | null>(null);
  const [mode, setMode] = useState<'new' | 'labels'>('new');
  const [labelScanner, setLabelScanner] = useState(false);
  const [claimed, setClaimed] = useState<{ code: string; id: string }[]>([]);
  const [blankCount, setBlankCount] = useState('24');
  const [printing, setPrinting] = useState(false);
  const lock = useRef(false);
  const allowed = sessionCan(session, PERMISSIONS.containerCreate);
  const number = Number.parseInt(count, 10) || 0;
  const setNumber = (next: number) => setCount(String(Math.max(1, Math.min(200, next))));
  const quantity = contentsQuantity(perBox);
  const onAccentInk = colors.darkActionText;

  const onScanned = (code: string) => {
    const value = code.trim();
    const target = scan;
    setScan(null);
    if (!value) return;
    triggerHaptic('success');
    if (target === 'product') setPicker({ barcode: value });
    else setPackageBarcode(value);
  };

  const create = async () => {
    if (lock.current || !product || !operating.data || number < 1) return;
    if (quantity === null) { setError(t('Enter how many goods each container holds.')); return; }
    lock.current = true; setPending(true); setError(null);
    try {
      const group = { ...newBatchGroup([], String(number), perBox.trim()), product: packageBarcode.trim() ? { ...product, supplierBarcode: packageBarcode.trim() } : product };
      const body = buildContainerBatchBody(operating.data.warehouse.id, createBatchRequestId(), batchTotal([group]), [group]);
      const result = await createContainerBatch(body);
      triggerHaptic('success');
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      setCreated({ codes: result.items.map(item => item.barcode), ids: result.items.map(item => item.id), product });
    } catch (failure) {
      setError(getUserErrorMessage(failure, 'The containers could not be created.'));
    } finally { lock.current = false; setPending(false); }
  };

  const reset = () => { setCreated(null); setProduct(null); setPackageBarcode(''); setCount('1'); setPerBox(''); setError(null); setClaimed([]); };

  // A pre-printed label scanned while a product is chosen becomes that container (the server checks the label).
  const claimLabel = async (label: string) => {
    if (!product || !operating.data) return { ok: false, message: t('Choose the product first.') };
    if (quantity === null) return { ok: false, message: t('Enter how many goods each container holds.') };
    const group = { ...newBatchGroup([], '1', perBox.trim()), product: packageBarcode.trim() ? { ...product, supplierBarcode: packageBarcode.trim() } : product };
    try {
      const body = { ...buildContainerBatchBody(operating.data.warehouse.id, createBatchRequestId(), '1', [group]), labelBarcode: label };
      const result = await createContainerBatch(body);
      setClaimed(previous => [{ code: label, id: result.items[0]?.id ?? '' }, ...previous]);
      void client.invalidateQueries({ queryKey: ['inventory-containers'] });
      return { ok: true, message: t('Now holds {product}', { product: product.name }) };
    } catch (failure) {
      const code = failure instanceof ApiError ? failure.code : null;
      return { ok: false, message: code === 'label_already_used' ? t('Already on a container') : code === 'label_not_issued' ? t('Not a WaroTrans label') : getUserErrorMessage(failure, 'Could not use this label.') };
    }
  };

  const printBlank = async () => {
    const amount = Math.max(1, Math.min(200, Number.parseInt(blankCount, 10) || 0));
    setPrinting(true); setError(null);
    try {
      const { codes } = await issueContainerLabels(amount);
      await printLabels(containerLabels(codes, 'WaroTrans', new Date().toLocaleDateString()), t('{count} container labels', { count: codes.length }));
    } catch (failure) { setError(getUserErrorMessage(failure, 'The labels could not be printed.')); }
    finally { setPrinting(false); }
  };

  if (!allowed) {
    return (
      <View style={styles.screen}>
        <ScreenHeader title="Create Containers" canGoBack onBack={goBack} />
        <EmptyState title="Not Allowed" message="Your account cannot create containers." />
      </View>
    );
  }

  if (created) {
    return (
      <View style={styles.screen}>
        <ScreenHeader
          title="Containers Created"
          subtitle={operating.data?.warehouse.name}
          canGoBack
          onBack={goBack}
        />
        <ScrollView contentContainerStyle={[styles.content, { paddingBottom: Math.max(insets.bottom, 24) }]}>
          <View style={styles.doneHero}>
            <View style={styles.doneBadge}>
              <CheckCircle2 size={28} color={colors.success} />
            </View>
            <Text variant="title" style={styles.tabularNums}>{t('{count} containers created', { count: created.codes.length })}</Text>
            <Text variant="bodyMedium" color="textSecondary" numberOfLines={1}>
              {created.product.name} · {created.product.sku}
            </Text>
          </View>

          <View style={styles.groupedSurface}>
            {created.codes.map((code, index) => (
              <React.Fragment key={code}>
                {index > 0 ? <View style={styles.insetDivider} /> : null}
                <View style={styles.codeRow}>
                  <Tag size={17} color={colors.textSecondary} />
                  <Text variant="code" fontWeight="700" selectable style={[styles.codeText, styles.tabularNums]}>
                    {code}
                  </Text>
                  <Pressable
                    style={({ pressed }) => [styles.printButton, pressed && styles.pressed]}
                    accessibilityRole="button"
                    accessibilityLabel={t('Print label for {code}', { code })}
                    onPress={() => {
                      triggerHaptic('tap');
                      void printLabels(containerLabels([code], created.product.name, created.product.sku), code).catch(() => {});
                    }}
                  >
                    <Printer size={16} color={colors.textPrimary} />
                  </Pressable>
                </View>
              </React.Fragment>
            ))}
          </View>

          <View style={styles.doneActions}>
            <Button
              title="New Inbound Voucher"
              fullWidth
              onPress={() => replace('stock_voucher_create', { voucherType: 'INBOUND', containerIds: created.ids })}
            />
            <Button
              title="Print All Labels"
              icon={Printer}
              variant="outline"
              fullWidth
              onPress={() => {
                void printLabels(containerLabels(created.codes, created.product.name, created.product.sku), created.product.name).catch(() => {});
              }}
            />
            <Button title="Create More" icon={SharpPlus} variant="ghost" fullWidth onPress={reset} />
          </View>
        </ScrollView>
      </View>
    );
  }

  const labelScanReady = Boolean(product && quantity !== null);

  return (
    <View style={styles.screen}>
      <ScreenHeader
        title="Create Containers"
        subtitle={
          operating.data?.warehouse.name ||
          (operating.isPending ? 'Loading Warehouse…' : undefined)
        }
        canGoBack
        onBack={goBack}
      />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={[styles.content, { paddingBottom: (mode === 'new' ? 110 : 28) + insets.bottom }]} keyboardShouldPersistTaps="handled">
          <SegmentedControl
            value={mode}
            onChange={(value) => {
              triggerHaptic('tap');
              setMode(value);
              setError(null);
            }}
            accessibilityLabel="How to get container codes"
            options={[
              { label: 'New Codes', value: 'new' },
              { label: 'Pre-printed Labels', value: 'labels' },
            ]}
          />

          <View style={styles.sectionBlock}>
            <Text variant="label" color="textSecondary" style={styles.sectionEyebrow}>
              Product
            </Text>
            {product ? (
              <Pressable
                style={({ pressed }) => [styles.productCard, pressed && styles.pressed]}
                onPress={() => {
                  triggerHaptic('tap');
                  setPicker({ barcode: null });
                }}
                accessibilityRole="button"
                accessibilityLabel="Change product"
              >
                <View style={styles.productIcon}>
                  <Box size={20} color={colors.textPrimary} />
                </View>
                <View style={styles.productMeta}>
                  <Text variant="bodyMedium" fontWeight="700" numberOfLines={1}>
                    {product.name}
                  </Text>
                  <Text variant="code" color="textSecondary" numberOfLines={1}>
                    {product.sku}
                    {product.supplierBarcode ? ` · ${product.supplierBarcode}` : ''}
                  </Text>
                </View>
                <CurvedChevronRight size={16} color={colors.textPrimary} />
              </Pressable>
            ) : (
              <View style={styles.productActionsRow}>
                <Pressable
                  style={({ pressed }) => [styles.productActionCard, pressed && styles.pressed]}
                  onPress={() => {
                    triggerHaptic('tap');
                    setScan('product');
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Scan product barcode"
                >
                  <ScanLine size={22} color={colors.textPrimary} />
                  <Text variant="bodyMedium" fontWeight="600">
                    Scan Product
                  </Text>
                </Pressable>
                <Pressable
                  style={({ pressed }) => [styles.productActionCard, pressed && styles.pressed]}
                  onPress={() => {
                    triggerHaptic('tap');
                    setPicker({ barcode: null });
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Choose from catalog"
                >
                  <Package size={22} color={colors.textPrimary} />
                  <Text variant="bodyMedium" fontWeight="600">
                    From Catalog
                  </Text>
                </Pressable>
              </View>
            )}
          </View>

          <View style={styles.sectionBlock}>
            <Text variant="label" color="textSecondary" style={styles.sectionEyebrow}>
              Details
            </Text>
            <View style={styles.groupedSurface}>
              <View style={styles.fieldBlock}>
                <Text variant="bodyMedium" fontWeight="600">
                  Goods per container
                </Text>
                <TextInput
                  style={[styles.fieldInput, !product && styles.inputDisabled]}
                  value={perBox}
                  onChangeText={(text) => setPerBox(text.replace(/[^0-9.,]/g, '').slice(0, 16))}
                  placeholder={t('e.g. 24')}
                  placeholderTextColor={colors.textMuted}
                  keyboardType="decimal-pad"
                  editable={!!product}
                  accessibilityLabel="Goods per container"
                />
                {!!perBox && quantity === null ? (
                  <Text variant="caption" color="dangerText">
                    Enter a quantity greater than zero.
                  </Text>
                ) : null}
              </View>

              <View style={styles.insetDivider} />

              {mode === 'new' ? (
                <View style={styles.fieldBlock}>
                  <Text variant="bodyMedium" fontWeight="600">
                    How many containers
                  </Text>
                  <View style={styles.stepperRow}>
                    <Pressable
                      style={({ pressed }) => [styles.countButton, number <= 1 && styles.disabled, pressed && styles.pressed]}
                      disabled={number <= 1}
                      onPress={() => {
                        triggerHaptic('tap');
                        setNumber(number - 1);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel="Fewer"
                    >
                      <SharpMinus size={20} color={number <= 1 ? colors.textMuted : colors.textPrimary} />
                    </Pressable>
                    <TextInput
                      style={[styles.countValue, styles.tabularNums]}
                      value={count}
                      onChangeText={(text) => setCount(text.replace(/[^0-9]/g, '').slice(0, 3))}
                      keyboardType="number-pad"
                      selectTextOnFocus
                      accessibilityLabel="Number of containers"
                    />
                    <Pressable
                      style={({ pressed }) => [styles.countButton, number >= 200 && styles.disabled, pressed && styles.pressed]}
                      disabled={number >= 200}
                      onPress={() => {
                        triggerHaptic('tap');
                        setNumber(number + 1);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel="More"
                    >
                      <SharpPlus size={20} color={number >= 200 ? colors.textMuted : colors.textPrimary} />
                    </Pressable>
                  </View>
                </View>
              ) : (
                <Pressable
                  style={({ pressed }) => [styles.actionRow, !labelScanReady && styles.disabled, pressed && styles.pressed]}
                  disabled={!labelScanReady}
                  onPress={() => {
                    triggerHaptic('tap');
                    setLabelScanner(true);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Scan QR labels"
                >
                  <ScanLine size={20} color={colors.textPrimary} />
                  <Text variant="bodyMedium" fontWeight="600" style={{ flex: 1 }}>
                    Scan QR
                  </Text>
                  <CurvedChevronRight size={16} color={colors.textPrimary} />
                </Pressable>
              )}

              <View style={styles.insetDivider} />

              <View style={styles.fieldBlock}>
                <View style={styles.fieldLabelRow}>
                  <Text variant="bodyMedium" fontWeight="600">
                    Supplier package
                  </Text>
                  <Text variant="caption" color="textMuted">
                    Optional
                  </Text>
                </View>
                <View style={styles.inputRow}>
                  <TextInput
                    style={[styles.rowInput, !product && styles.inputDisabled]}
                    value={packageBarcode}
                    onChangeText={setPackageBarcode}
                    placeholder={t('Package barcode')}
                    placeholderTextColor={colors.textMuted}
                    autoCapitalize="characters"
                    autoCorrect={false}
                    editable={!!product}
                    accessibilityLabel="Supplier package barcode"
                  />
                  <Pressable
                    style={({ pressed }) => [styles.scanSmall, !product && styles.disabled, pressed && styles.pressed]}
                    disabled={!product}
                    onPress={() => {
                      triggerHaptic('tap');
                      setScan('package');
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Scan package barcode"
                  >
                    <ScanLine size={19} color={colors.textPrimary} />
                  </Pressable>
                </View>
              </View>
            </View>
          </View>

          {mode === 'labels' && claimed.length > 0 ? (
            <View style={styles.sectionBlock}>
              <Text variant="label" color="textSecondary" style={[styles.sectionEyebrow, styles.tabularNums]}>
                {t('{count} containers created', { count: claimed.length })}
              </Text>
              <View style={styles.groupedSurface}>
                {claimed.map((item, index) => (
                  <React.Fragment key={item.code}>
                    {index > 0 ? <View style={styles.insetDivider} /> : null}
                    <View style={styles.claimedRow}>
                      <CheckCircle2 size={16} color={colors.success} />
                      <Text variant="code" fontWeight="700" style={[styles.codeText, styles.tabularNums]}>
                        {item.code}
                      </Text>
                    </View>
                  </React.Fragment>
                ))}
              </View>
              <Button
                title="New Inbound Voucher"
                fullWidth
                onPress={() => replace('stock_voucher_create', { voucherType: 'INBOUND', containerIds: claimed.map(item => item.id).filter(Boolean) })}
              />
            </View>
          ) : null}

          {mode === 'labels' ? (
            <View style={styles.sectionBlock}>
              <Text variant="label" color="textSecondary" style={styles.sectionEyebrow}>
                Print blank labels
              </Text>
              <View style={styles.printBlank}>
                <View style={styles.inputRow}>
                  <TextInput
                    style={styles.blankCountInput}
                    value={blankCount}
                    onChangeText={(text) => setBlankCount(text.replace(/[^0-9]/g, '').slice(0, 3))}
                    keyboardType="number-pad"
                    accessibilityLabel="Number of labels"
                  />
                  <Button
                    title="Print Labels"
                    icon={Printer}
                    variant="outline"
                    style={{ flex: 1 }}
                    loading={printing}
                    disabled={printing}
                    onPress={() => {
                      void printBlank();
                    }}
                  />
                </View>
              </View>
            </View>
          ) : null}

          {error ? (
            <View style={styles.error}>
              <Text variant="body" color="dangerText" accessibilityRole="alert">
                {error}
              </Text>
            </View>
          ) : null}
        </ScrollView>

        {mode === 'new' ? (
          <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 14) }]}>
            <Button
              title={number > 1 ? t('Create {count} Containers', { count: number }) : 'Create Container'}
              fullWidth
              loading={pending}
              disabled={!product || number < 1 || quantity === null || !operating.data || pending}
              textStyle={{ color: !product || number < 1 || quantity === null || !operating.data || pending ? undefined : onAccentInk }}
              onPress={() => {
                void create();
              }}
            />
          </View>
        ) : null}
      </KeyboardAvoidingView>

      {picker ? (
        <ReceivingProductPicker
          selectedProduct={product}
          initialBarcode={picker.barcode}
          onClose={() => setPicker(null)}
          onSelect={(chosen) => {
            setProduct(chosen);
            setPicker(null);
          }}
        />
      ) : null}
      <Scanner
        visible={labelScanner}
        continuous
        expect={['CONTAINER']}
        title="Scan container labels"
        manualLabel="Label code"
        placeholder="Scan or type the label code"
        onClose={() => setLabelScanner(false)}
        onScanResult={(_raw, scanned) => claimLabel(scanned.code)}
      />
      <BarcodeScannerHUD
        visible={scan !== null}
        onClose={() => setScan(null)}
        onScanResult={onScanned}
        title={scan === 'product' ? 'Scan product barcode' : 'Scan package barcode'}
        manualLabel={scan === 'product' ? 'Product barcode' : 'Package barcode'}
        placeholder={scan === 'product' ? 'Enter or scan the product barcode' : 'Enter or scan the package barcode'}
      />
    </View>
  );
}

const createStyles = (colors: ThemeColors, shadows: ThemeShadows) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  content: { padding: 16, gap: 18 },
  pressed: { opacity: 0.8 },
  disabled: { opacity: 0.45 },
  inputDisabled: { opacity: 0.5 },
  tabularNums: { fontVariant: ['tabular-nums'] },
  sectionBlock: { gap: 8 },
  sectionEyebrow: { paddingLeft: 4, fontWeight: '600' },
  productActionsRow: { flexDirection: 'row', gap: 10 },
  productActionCard: {
    flex: 1,
    minHeight: 88,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 14,
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    ...shadows.sm,
  },
  productCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 68,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    ...shadows.sm,
  },
  productIcon: {
    width: 40,
    height: 40,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceSubtle,
  },
  productMeta: { flex: 1, minWidth: 0, gap: 2 },
  groupedSurface: {
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    overflow: 'hidden',
    ...shadows.sm,
  },
  insetDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.rowSeparator,
    marginLeft: 16,
  },
  fieldBlock: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 8,
  },
  fieldLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  fieldInput: {
    height: 48,
    paddingHorizontal: 14,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceSubtle,
    color: colors.textPrimary,
    fontSize: 16,
  },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowInput: {
    flex: 1,
    height: 48,
    paddingHorizontal: 14,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceSubtle,
    color: colors.textPrimary,
    fontSize: 16,
  },
  scanSmall: {
    width: 48,
    height: 48,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceSubtle,
    borderWidth: 1,
    borderColor: colors.border,
  },
  stepperRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 4,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceSubtle,
    borderWidth: 1,
    borderColor: colors.border,
  },
  countButton: {
    width: 44,
    height: 44,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
  },
  countValue: {
    width: 96,
    height: 44,
    padding: 0,
    textAlign: 'center',
    fontSize: 22,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 56,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  error: {
    padding: 12,
    borderRadius: radii.md,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.dangerBorder,
  },
  footer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 12,
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  doneHero: {
    alignItems: 'center',
    gap: 6,
    paddingVertical: 20,
    paddingHorizontal: 16,
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    ...shadows.sm,
  },
  doneBadge: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.successBg,
    marginBottom: 4,
  },
  doneActions: { gap: 10 },
  codeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 54,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  claimedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 48,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  codeText: { flex: 1, fontSize: 16 },
  printBlank: {
    padding: 14,
    borderRadius: radii.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    ...shadows.sm,
  },
  blankCountInput: {
    width: 84,
    height: 48,
    paddingHorizontal: 12,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceSubtle,
    color: colors.textPrimary,
    fontSize: 16,
    fontWeight: '600',
    textAlign: 'center',
  },
  printButton: {
    width: 40,
    height: 40,
    borderRadius: radii.sm,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceSubtle,
  },
});
