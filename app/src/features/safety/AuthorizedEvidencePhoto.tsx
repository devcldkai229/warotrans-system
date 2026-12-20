import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Image, StyleSheet, View } from 'react-native';
import { readAuthorizedIssuePhotoDataUrl } from '../../shared/api';
import { t } from '../../shared/i18n';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import { Button, Text } from '../../shared/ui';

/**
 * An issue photo needs the sign-in. It is read with the app's own `fetch`, as every other request, on phones too:
 * in Expo Go on Android a native `<Image>` drops its `headers`, so the server answered 401 to every photo.
 */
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
  const [attempt, setAttempt] = useState(0);
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setDataUrl(null);
    setFailed(false);
    readAuthorizedIssuePhotoDataUrl(uri, controller.signal)
      .then(next => {
        if (!controller.signal.aborted) setDataUrl(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [uri, attempt]);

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
      ) : dataUrl ? (
        <Image
          source={{ uri: dataUrl }}
          resizeMode="cover"
          accessibilityLabel={t('Photo Evidence ({count}/{max})', { count: index, max: total })}
          onError={() => setFailed(true)}
          style={styles.image}
        />
      ) : (
        <View style={styles.placeholder}>
          <ActivityIndicator color={colors.primary} />
        </View>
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
