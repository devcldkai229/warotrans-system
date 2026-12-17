import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Check, Crosshair } from 'lucide-react-native';
import type { EndpointDto } from '../api/navigationApi';
import { getUserErrorMessage } from '../api/client';
import { t } from '../i18n';
import type { ThemeColors } from '../theme/colors';
import type { ThemeShadows } from '../theme/shadows';
import { useThemedStyles } from '../theme/ThemeContext';
import { typography } from '../theme/typography';
import { Button, Text } from '../ui';
import { humanizeEndpointCode } from '../../features/jobs/jobData';
import { localizeEndpointOptions } from './localizeOptions';

function endpointDisplayLabel(endpoint: Pick<EndpointDto, 'code' | 'name'>): string {
  const trimmedName = endpoint.name?.trim();
  if (trimmedName && !/^EP-/i.test(trimmedName)) {
    return trimmedName;
  }
  return humanizeEndpointCode(endpoint.code, endpoint.code);
}

interface RobotLocalizePanelProps {
  robotCode: string;
  isOnline: boolean;
  localizationStatus?: string | null;
  lastTelemetryAt?: string | null;
  mapVersionId: string;
  endpoints: EndpointDto[];
  /** Resolves when the server accepted the LOCALIZE command (202); throws the server error otherwise. */
  onLocalize: (endpointId: string) => Promise<void>;
}

/**
 * LOCALIZE: tell the robot it stands at a map point where someone placed it (after power-on or being moved by hand).
 * Accepted (202) is not localized: the robot reports LOCALIZED in its telemetry once its pose estimate converged.
 */
export function RobotLocalizePanel({ robotCode, isOnline, localizationStatus, lastTelemetryAt, mapVersionId, endpoints, onLocalize }: RobotLocalizePanelProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const options = useMemo(() => localizeEndpointOptions(endpoints, mapVersionId), [endpoints, mapVersionId]);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [localizeState, setLocalizeState] = useState<'pending' | 'confirmed' | null>(null);
  const seenNonLocalizedRef = useRef(false);
  const sentTelemetryAtRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const chosen = options.find(endpoint => endpoint.id === selected);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (localizeState !== 'pending') return;
    if (localizationStatus !== 'LOCALIZED') {
      seenNonLocalizedRef.current = true;
    } else if (
      seenNonLocalizedRef.current
      || (lastTelemetryAt && lastTelemetryAt !== sentTelemetryAtRef.current)
    ) {
      setLocalizeState('confirmed');
    }
  }, [localizationStatus, lastTelemetryAt, localizeState]);

  const send = async () => {
    if (!chosen || busy) return;
    setBusy(true); setError(null);
    try {
      await onLocalize(chosen.id);
      if (!mountedRef.current) return;
      seenNonLocalizedRef.current = localizationStatus !== 'LOCALIZED';
      sentTelemetryAtRef.current = lastTelemetryAt ?? null;
      setSentTo(endpointDisplayLabel(chosen));
      setLocalizeState('pending');
      setOpen(false);
    } catch (failure) {
      if (!mountedRef.current) return;
      setError(getUserErrorMessage(failure, 'The robot could not be localized.'));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return (
    <View style={styles.box}>
      {sentTo ? (
        <Text variant="caption" color={localizeState === 'confirmed' ? colors.successText : colors.textSecondary}>
          {localizeState === 'confirmed'
            ? t('{robot} is localized (set at {point}).', { robot: robotCode, point: sentTo })
            : t('Localize requested for {point} · awaiting robot confirmation…', { point: sentTo })}
        </Text>
      ) : null}
      {!open ? (
        <Button title="Localize Robot Here…" variant="secondary" size="md" icon={Crosshair} fullWidth disabled={!isOnline}
          onPress={() => { setOpen(true); setError(null); }} />
      ) : (
        <>
          <Text variant="caption" color={colors.textSecondary}>
            {t('Where does {code} stand right now? Pick the point it was placed on.', { code: robotCode })}
          </Text>
          <View style={styles.listWrap}>
            <ScrollView style={styles.list} nestedScrollEnabled>
              {options.map((endpoint, idx) => {
                const isSelected = endpoint.id === selected;
                const isLast = idx === options.length - 1;
                const displayLabel = endpointDisplayLabel(endpoint);
                return (
                  <View key={endpoint.id}>
                    <Pressable
                      onPress={() => setSelected(endpoint.id)}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: isSelected }}
                      accessibilityLabel={`Endpoint ${displayLabel}`}
                      style={({ pressed }) => [
                        styles.option,
                        isSelected && styles.optionOn,
                        pressed && styles.optionPressed,
                      ]}
                    >
                      <Text
                        variant="bodyMedium"
                        fontWeight={isSelected ? '600' : '500'}
                        style={styles.code}
                      >
                        {displayLabel}
                      </Text>
                      {isSelected ? <Check size={15} color={colors.textPrimary} strokeWidth={2.2} /> : null}
                    </Pressable>
                    {!isLast ? <View style={styles.divider} /> : null}
                  </View>
                );
              })}
              {!options.length ? (
                <View style={styles.emptyWrap}>
                  <Text variant="caption" color={colors.textSecondary}>
                    This map has no enabled points.
                  </Text>
                </View>
              ) : null}
            </ScrollView>
          </View>
          <Button title={chosen ? t('Localize At {code}', { code: endpointDisplayLabel(chosen) }) : t('Pick A Point')} variant="primary" size="md" fullWidth
            disabled={!chosen || !isOnline} loading={busy} onPress={send} />
          <Button title="Close" variant="secondary" size="md" fullWidth onPress={() => setOpen(false)} disabled={busy} />
        </>
      )}
      {!isOnline ? <Text variant="caption" color={colors.textSecondary}>The robot is offline; it cannot be localized now.</Text> : null}
      {error ? <Text variant="body" color={colors.dangerText}>{error}</Text> : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors, _shadows: ThemeShadows, isDark: boolean) => StyleSheet.create({
  box: { gap: 8 },
  listWrap: {
    borderRadius: 12,
    borderCurve: 'continuous',
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceSubtle,
    overflow: 'hidden',
  },
  list: { maxHeight: 260 },
  option: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
  },
  optionOn: {
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(18, 19, 23, 0.05)',
  },
  optionPressed: { opacity: 0.72 },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 12,
    backgroundColor: colors.rowSeparator,
  },
  emptyWrap: { paddingHorizontal: 14, paddingVertical: 12 },
  code: { fontFamily: typography.fontMono },
});
