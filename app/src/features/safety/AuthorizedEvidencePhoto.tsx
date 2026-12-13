import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Platform, StyleSheet, View } from 'react-native';
import { readAuthorizedIssuePhotoDataUrl } from '../../shared/api';
import { getAccessToken, getApiBaseUrl, getFreshAccessToken } from '../../shared/api/client';
import { t } from '../../shared/i18n';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { Button, Text } from '../../shared/ui';

function resolveIssuePhotoUrl(uri: string): string {
  const trimmed = uri.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `${getApiBaseUrl().replace(/\/+$/, '')}${trimmed.startsWith('/') ? trimmed : `/${trimmed}`}`;
}

export function AuthorizedEvidencePhoto({
  uri,
  index = 1,
  total = 4,
}: {
  uri: string;
  index?: number;
  total?: number;
}) {
  const { styles, colors } = useThemedStyles(createStyles);
  const isNative = Platform.OS !== 'web';
  const [attempt, setAttempt] = useState(0);
  const [nativeToken, setNativeToken] = useState<string | null>(() => (isNative ? getAccessToken() : null));
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const retriedAuthRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  // Native iOS/Android: stream directly into native <Image> with Bearer header (OS disk/RAM cache, zero JS base64 churn).
  useEffect(() => {
    if (!isNative) return;
    let cancelled = false;
    retriedAuthRef.current = false;
    setFailed(false);
    setLoading(true);
    void getFreshAccessToken(30)
      .then((fresh) => {
        if (cancelled) return;
        const token = fresh ?? getAccessToken();
        if (!token) {
          setFailed(true);
          setLoading(false);
          return;
        }
        setNativeToken(token);
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isNative, uri, attempt]);

  // Web: fetch with Authorization header and decode into data URL.
  useEffect(() => {
    if (isNative) return;
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    readAuthorizedIssuePhotoDataUrl(uri, controller.signal)
      .then((nextUrl) => {
        if (!controller.signal.aborted) {
          setDataUrl(nextUrl);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setFailed(true);
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [isNative, uri, attempt]);

  const handleNativeError = useCallback(() => {
    if (!retriedAuthRef.current) {
      retriedAuthRef.current = true;
      void getFreshAccessToken(Number.MAX_SAFE_INTEGER)
        .then((fresh) => {
          if (!mountedRef.current) return;
          if (fresh && fresh !== nativeToken) {
            setNativeToken(fresh);
            return;
          }
          setFailed(true);
          setLoading(false);
        })
        .catch(() => {
          if (!mountedRef.current) return;
          setFailed(true);
          setLoading(false);
        });
      return;
    }
    if (mountedRef.current) {
      setFailed(true);
      setLoading(false);
    }
  }, [nativeToken]);

  const nativeSource =
    isNative && nativeToken
      ? {
          uri: resolveIssuePhotoUrl(uri),
          headers: { Authorization: `Bearer ${nativeToken}` },
        }
      : null;

  return (
    <View style={styles.card}>
      {failed ? (
        <View style={styles.placeholder}>
          <Text variant="caption" color="warningText">{t('Could not load photo')}</Text>
          <Button
            title="Retry"
            variant="outline"
            size="sm"
            onPress={() => setAttempt(v => v + 1)}
          />
        </View>
      ) : isNative ? (
        <>
          {nativeSource ? (
            <Image
              key={`${uri}:${attempt}:${nativeToken}`}
              source={nativeSource}
              resizeMode="cover"
              accessibilityLabel={t('Photo Evidence ({count}/{max})', { count: index, max: total })}
              onLoadEnd={() => setLoading(false)}
              onError={handleNativeError}
              style={styles.image}
            />
          ) : null}
          {loading ? (
            <View style={[StyleSheet.absoluteFill, styles.placeholder]}>
              <ActivityIndicator color={colors.primary} />
            </View>
          ) : null}
        </>
      ) : loading || !dataUrl ? (
        <View style={styles.placeholder}>
          <ActivityIndicator color={colors.primary} />
        </View>
      ) : (
        <Image
          source={{ uri: dataUrl }}
          resizeMode="cover"
          accessibilityLabel={t('Photo Evidence ({count}/{max})', { count: 1, max: 4 })}
          style={styles.image}
        />
      )}
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    card: {
      width: '100%',
      height: 170,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surfaceSubtle,
      overflow: 'hidden',
    },
    image: {
      width: '100%',
      height: '100%',
    },
    placeholder: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      padding: 12,
    },
  });
