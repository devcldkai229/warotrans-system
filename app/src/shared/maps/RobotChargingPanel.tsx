import React, { useEffect, useRef, useState } from 'react';
import { Alert, Platform, StyleSheet, View } from 'react-native';
import { useAuth } from '../../features/auth/authContext';
import { ApiError, getUserErrorMessage } from '../api/client';
import { confirmChargerPluggedIn, confirmChargerUnplugged } from '../api/fleetApi';
import { ROLES, sessionIs } from '../auth/roles';
import { toast } from '../context/ToastContext';
import { getLocale, t } from '../i18n';
import { Button, Text } from '../ui';

interface Props {
  robotId: string;
  robotCode: string;
  status: string;
  batteryPercent: number | null | undefined;
  chargingSince?: string | null;
  chargeFullAt?: string | null;
  /** Called after a confirmation was accepted, so the caller refreshes the robot. */
  onChanged?: () => void;
}

function percent(value: number | null | undefined): string {
  return value == null || !Number.isFinite(Number(value)) ? t('unknown') : `${Math.round(Number(value))}%`;
}

function confirm(title: string, message: string, onYes: () => void, onDismiss?: () => void) {
  if (Platform.OS === 'web') {
    if (window.confirm(`${title}\n\n${message}`)) onYes();
    else onDismiss?.();
    return;
  }
  Alert.alert(
    title,
    message,
    [
      { text: t('Cancel'), style: 'cancel', onPress: onDismiss },
      { text: t('End charge'), style: 'destructive', onPress: onYes },
    ],
    { cancelable: true, onDismiss },
  );
}

/**
 * Manual charging on the robot panel (Admins and Technicians, robot.command): confirm the charger is plugged in, and
 * once the battery is full (the app is notified) confirm it is unplugged so the robot takes work again.
 */
export function RobotChargingPanel({ robotId, robotCode, status, batteryPercent, chargingSince, chargeFullAt, onChanged }: Props) {
  const { session } = useAuth();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (
    !sessionIs(session, ROLES.adminOrTechnician) ||
    status === 'MAINTENANCE' ||
    status === 'EXECUTING' ||
    status === 'RESERVED'
  ) {
    return null;
  }

  const setPending = (next: boolean) => {
    busyRef.current = next;
    if (mountedRef.current) setBusy(next);
  };

  const run = async (action: () => Promise<unknown>, done: string) => {
    if (busyRef.current) return;
    setPending(true);
    try {
      await action();
      if (!mountedRef.current) return;
      toast.success(done);
      onChanged?.();
    } catch (failure) {
      if (!mountedRef.current) return;
      toast.error(getUserErrorMessage(failure, t('The robot could not be updated.')));
    } finally {
      setPending(false);
    }
  };

  const unplug = async () => {
    if (busyRef.current) return;
    setPending(true);
    let waitingForAlert = false;
    try {
      await confirmChargerUnplugged(robotId);
      if (!mountedRef.current) return;
      toast.success(t('{robot} is back in service.', { robot: robotCode }));
      onChanged?.();
    } catch (failure) {
      if (!mountedRef.current) return;
      if (failure instanceof ApiError && failure.code === 'charge_not_full') {
        waitingForAlert = true;
        confirm(
          t('Battery not full'),
          t('The battery is not full yet ({battery}). End the charge anyway?', { battery: percent(batteryPercent) }),
          () => {
            if (!mountedRef.current) return;
            busyRef.current = false;
            void run(() => confirmChargerUnplugged(robotId, true), t('{robot} is back in service.', { robot: robotCode }));
          },
          () => {
            setPending(false);
          },
        );
      } else {
        toast.error(getUserErrorMessage(failure, t('The robot could not be updated.')));
      }
    } finally {
      if (!waitingForAlert) {
        setPending(false);
      }
    }
  };

  if (status === 'CHARGING') {
    return (
      <View style={styles.box}>
        <Text variant="bodyMedium" fontWeight="600">
          {chargeFullAt ? t('Fully charged: unplug the charger') : t('Charging')}
        </Text>
        <Text variant="caption" color="textMuted">
          {t('Plugged in since {time}. Battery {battery}.', {
            time: chargingSince ? new Date(chargingSince).toLocaleString(getLocale()) : '-',
            battery: percent(batteryPercent),
          })}
        </Text>
        <Button title={t('Charger unplugged')} variant="primary" size="md" fullWidth loading={busy} disabled={busy} onPress={() => void unplug()} />
      </View>
    );
  }

  return (
    <View style={styles.box}>
      <Button
        title={t('Charger plugged in')}
        variant="secondary"
        size="md"
        fullWidth
        loading={busy}
        disabled={busy}
        onPress={() => void run(() => confirmChargerPluggedIn(robotId), t('{robot} is charging.', { robot: robotCode }))}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 8 },
});
