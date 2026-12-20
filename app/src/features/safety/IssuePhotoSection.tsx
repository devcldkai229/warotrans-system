import React, { useEffect, useRef, useState } from 'react';
import * as ImagePicker from 'expo-image-picker';
import { Linking, Platform, Pressable, StyleSheet, View } from 'react-native';
import { Camera, Image as ImageIcon, X } from 'lucide-react-native';
import { getUserErrorMessage, uploadIssuePhoto } from '../../shared/api';
import { t } from '../../shared/i18n';
import type { ThemeColors } from '../../shared/theme/colors';
import { radii } from '../../shared/theme/radii';
import { useThemedStyles } from '../../shared/theme/ThemeContext';
import type { IssueReportResponse } from '../../shared/types/contracts';
import { Button, SharpPlus, Text } from '../../shared/ui';
import { BottomSheet } from '../../shared/ui/BottomSheet';
import { triggerHaptic } from '../../shared/utils/haptics';
import { withReturnPoint } from '../../shared/utils/returnPoint';
import { AuthorizedEvidencePhoto } from './AuthorizedEvidencePhoto';
import {
  createIssuePhotoId,
  decodeBase64ToBytes,
  isIssuePhotoPath,
  MAX_ISSUE_PHOTO_BYTES,
  MAX_ISSUE_PHOTOS,
  validatePhotoUploadBytes,
  type IssuePhotoMimeType,
} from './issuePhotoData';

export interface IssuePhotoSectionProps {
  issue: Pick<IssueReportResponse, 'id' | 'version' | 'status' | 'evidence'>;
  canUpload: boolean;
  compact?: boolean;
  onUploaded?: (updated: IssueReportResponse) => Promise<unknown> | void;
  onRefreshIssue?: () => Promise<unknown> | void;
}

interface PendingIssuePhoto {
  photoId: string;
  bytes: Uint8Array;
  mimeType: IssuePhotoMimeType;
}

export function IssuePhotoSection({
  issue,
  canUpload,
  compact = false,
  onUploaded,
  onRefreshIssue,
}: IssuePhotoSectionProps) {
  const { styles, colors } = useThemedStyles(createStyles);
  const [pendingPhoto, setPendingPhoto] = useState<PendingIssuePhoto | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [permissionBlocked, setPermissionBlocked] = useState(false);
  const [sourceSheetOpen, setSourceSheetOpen] = useState(false);
  const mountedRef = useRef(true);
  const issueIdRef = useRef(issue.id);
  issueIdRef.current = issue.id;
  const pickingRef = useRef(false);
  const pendingSourceRef = useRef<'camera' | 'library' | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    mountedRef.current = false;
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    setPendingPhoto(null);
    setPhotoError(null);
    setSourceSheetOpen(false);
    pendingSourceRef.current = null;
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, [issue.id]);

  const photoItems = (issue.evidence ?? []).filter(
    ev => ev.kind === 'PHOTO' && isIssuePhotoPath(ev.uri),
  );
  const canAttachPhoto =
    canUpload
    && issue.status !== 'CLOSED'
    && issue.status !== 'RESOLVED'
    && photoItems.length < MAX_ISSUE_PHOTOS;

  if (!photoItems.length && !canAttachPhoto && !pendingPhoto && !photoError) {
    return null;
  }

  const uploadPhotoCandidate = async (candidate: PendingIssuePhoto, targetIssueId = issue.id) => {
    if (photoBusy) return;
    setPhotoBusy(true);
    setPhotoError(null);
    try {
      const updated = await uploadIssuePhoto(
        targetIssueId,
        candidate.photoId,
        issue.version,
        candidate.bytes,
        candidate.mimeType,
      );
      if (!mountedRef.current || issueIdRef.current !== targetIssueId) return;
      triggerHaptic('success');
      setPendingPhoto(null);
      await onUploaded?.(updated);
    } catch (failure) {
      if (!mountedRef.current || issueIdRef.current !== targetIssueId) return;
      setPhotoError(
        getUserErrorMessage(
          failure,
          'Photo upload failed; your ticket was kept so you can retry safely.',
        ),
      );
      void onRefreshIssue?.();
    } finally {
      if (mountedRef.current && issueIdRef.current === targetIssueId) {
        setPhotoBusy(false);
      }
    }
  };

  const handlePickPhoto = async (source: 'camera' | 'library') => {
    if (!canAttachPhoto || photoBusy || pickingRef.current) return;
    const targetIssueId = issue.id;
    pickingRef.current = true;
    triggerHaptic('tap');
    setPhotoError(null);
    setPermissionBlocked(false);
    try {
      if (source === 'camera') {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!mountedRef.current || issueIdRef.current !== targetIssueId) return;
        if (!perm.granted) {
          setPermissionBlocked(!perm.canAskAgain && Platform.OS !== 'web');
          setPhotoError(t('Camera permission is required to take an evidence photo.'));
          return;
        }
      } else {
        const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (!mountedRef.current || issueIdRef.current !== targetIssueId) return;
        if (!perm.granted) {
          setPermissionBlocked(!perm.canAskAgain && Platform.OS !== 'web');
          setPhotoError(t('Photo library permission is required to select an evidence photo.'));
          return;
        }
      }
      const result =
        source === 'camera'
          ? await withReturnPoint(() => ImagePicker.launchCameraAsync({ mediaTypes: ['images'], base64: true, quality: 0.45 }))
          : await withReturnPoint(() => ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], base64: true, quality: 0.45 }));
      if (!mountedRef.current || issueIdRef.current !== targetIssueId) return;
      if (result.canceled || !result.assets?.[0]) return;

      const asset = result.assets[0];
      if (typeof asset.fileSize === 'number' && asset.fileSize > MAX_ISSUE_PHOTO_BYTES) {
        setPhotoError(t('Use a JPEG or PNG photo up to 2 MiB.'));
        return;
      }
      let bytes: Uint8Array;
      if (asset.base64) {
        bytes = decodeBase64ToBytes(asset.base64);
      } else if (asset.uri) {
        const fetched = await fetch(asset.uri);
        if (!mountedRef.current || issueIdRef.current !== targetIssueId) return;
        bytes = new Uint8Array(await fetched.arrayBuffer());
      } else {
        setPhotoError(t('Select a JPEG or PNG image up to 2 MiB.'));
        return;
      }
      if (!mountedRef.current || issueIdRef.current !== targetIssueId) return;

      const validation = validatePhotoUploadBytes(bytes);
      if (!validation.ok) {
        setPhotoError(t(validation.message));
        return;
      }

      const candidate: PendingIssuePhoto = {
        photoId: createIssuePhotoId(),
        bytes,
        mimeType: validation.mimeType,
      };
      setPendingPhoto(candidate);
      await uploadPhotoCandidate(candidate, targetIssueId);
    } catch (failure) {
      if (!mountedRef.current || issueIdRef.current !== targetIssueId) return;
      setPhotoError(
        getUserErrorMessage(
          failure,
          'Photo upload failed; your ticket was kept so you can retry safely.',
        ),
      );
    } finally {
      pickingRef.current = false;
    }
  };

  const flushPendingPick = () => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    const source = pendingSourceRef.current;
    if (!source) return;
    pendingSourceRef.current = null;
    void handlePickPhoto(source);
  };

  const requestPickSource = (source: 'camera' | 'library') => {
    if (photoBusy || pickingRef.current) return;
    pendingSourceRef.current = source;
    setSourceSheetOpen(false);
    if (Platform.OS !== 'ios') {
      if (fallbackTimerRef.current) clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = setTimeout(() => {
        fallbackTimerRef.current = null;
        flushPendingPick();
      }, 220);
    }
  };

  const hasExistingContent = photoItems.length > 0 || Boolean(pendingPhoto) || Boolean(photoError) || photoBusy;

  const renderCompactTrigger = () => (
    <Pressable
      onPress={() => {
        triggerHaptic('tap');
        setSourceSheetOpen(true);
      }}
      disabled={photoBusy}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={t('Add Photo')}
      style={({ pressed }) => [styles.compactTriggerPill, pressed && { opacity: 0.72 }]}
    >
      <SharpPlus size={14} color={colors.textSecondary} strokeWidth={2.2} />
      <Text variant="caption" fontWeight="600" color="textSecondary">
        Add Photo
      </Text>
    </Pressable>
  );

  const renderSourceSheet = () => (
      <BottomSheet
        visible={sourceSheetOpen}
        autoHeight
        dismissible={!photoBusy}
        onClose={() => {
          if (!photoBusy) setSourceSheetOpen(false);
        }}
        onDismiss={flushPendingPick}
        accessibilityLabel="Add photo"
      >
        <View style={styles.sheetBody}>
          <View style={styles.sheetHeader}>
            <Text variant="headline" style={{ flex: 1 }}>
              Add Photo
            </Text>
            <Pressable
              onPress={() => setSourceSheetOpen(false)}
              disabled={photoBusy}
              accessibilityRole="button"
              accessibilityLabel="Close"
              style={({ pressed }) => [styles.sheetCloseBtn, pressed && { opacity: 0.7 }]}
            >
              <X size={18} color={colors.foregroundStrong} />
            </Pressable>
          </View>

          <View style={styles.sourceGroup}>
            <Pressable
              onPress={() => requestPickSource('camera')}
              disabled={photoBusy}
              accessibilityRole="button"
              style={({ pressed }) => [styles.sourceRow, pressed && styles.sourceRowPressed]}
            >
              <Camera size={18} color={colors.textPrimary} />
              <Text variant="bodyMedium" fontWeight="500" color="textPrimary">
                Take Photo
              </Text>
            </Pressable>
            <Pressable
              onPress={() => requestPickSource('library')}
              disabled={photoBusy}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.sourceRow,
                styles.sourceRowBorder,
                pressed && styles.sourceRowPressed,
              ]}
            >
              <ImageIcon size={18} color={colors.textPrimary} />
              <Text variant="bodyMedium" fontWeight="500" color="textPrimary">
                Choose from Library
              </Text>
            </Pressable>
          </View>
        </View>
      </BottomSheet>
  );

  if (compact && !hasExistingContent && canAttachPhoto) {
    return (
      <>
        {renderCompactTrigger()}
        {renderSourceSheet()}
      </>
    );
  }

  return (
    <View style={[styles.section, compact && styles.sectionCompact]}>
      {!compact || hasExistingContent ? (
        <Text variant="caption" fontWeight="600" color="textSecondary">
          {t('Photo Evidence ({count}/{max})', {
            count: photoItems.length,
            max: MAX_ISSUE_PHOTOS,
          })}
        </Text>
      ) : null}

      {photoItems.map((ev, index) => (
        <AuthorizedEvidencePhoto
          key={ev.uri || `photo-${index}`}
          uri={ev.uri!}
          index={index + 1}
          total={photoItems.length}
        />
      ))}

      {photoBusy ? (
        <Text variant="caption" color="textSecondary">Uploading photo…</Text>
      ) : null}

      {photoError ? (
        <View style={styles.dangerBanner}>
          <Text variant="caption" color="dangerText">{photoError}</Text>
          {permissionBlocked ? (
            <Button
              title="Open Settings"
              variant="outline"
              size="sm"
              onPress={() => {
                void Linking.openSettings().catch(() => {});
              }}
              style={{ alignSelf: 'flex-start', marginTop: 6 }}
            />
          ) : null}
        </View>
      ) : null}

      {pendingPhoto ? (
        <View style={styles.actionRow}>
          <Button
            title="Retry Photo Upload"
            variant="primary"
            size="sm"
            loading={photoBusy}
            disabled={photoBusy}
            onPress={() => {
              void uploadPhotoCandidate(pendingPhoto);
            }}
            style={styles.flexBtn}
          />
          <Button
            title="Discard Photo"
            variant="secondary"
            size="sm"
            disabled={photoBusy}
            onPress={() => {
              setPendingPhoto(null);
              setPhotoError(null);
            }}
            style={styles.flexBtn}
          />
        </View>
      ) : canAttachPhoto && !compact ? (
        <View style={styles.actionRow}>
          <Button
            title="Take Photo"
            icon={Camera}
            variant="secondary"
            size="sm"
            disabled={photoBusy}
            onPress={() => {
              void handlePickPhoto('camera');
            }}
            style={styles.flexBtn}
          />
          <Button
            title="Choose Photo"
            icon={ImageIcon}
            variant="secondary"
            size="sm"
            disabled={photoBusy}
            onPress={() => {
              void handlePickPhoto('library');
            }}
            style={styles.flexBtn}
          />
        </View>
      ) : canAttachPhoto ? (
        renderCompactTrigger()
      ) : null}

      {renderSourceSheet()}
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    section: {
      gap: 10,
      paddingTop: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    sectionCompact: {
      paddingTop: 6,
      borderTopWidth: 0,
    },
    compactTriggerPill: {
      alignSelf: 'flex-start',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: 12,
      minHeight: 36,
      borderRadius: radii.pill,
      backgroundColor: colors.surfaceSubtle,
    },
    sheetBody: {
      paddingHorizontal: 20,
      paddingTop: 12,
      gap: 14,
    },
    sheetHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
    sheetCloseBtn: {
      width: 44,
      height: 44,
      borderRadius: radii.pill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceSubtle,
    },
    sourceGroup: {
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      overflow: 'hidden',
    },
    sourceRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      minHeight: 52,
      paddingHorizontal: 16,
    },
    sourceRowBorder: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.rowSeparator,
    },
    sourceRowPressed: {
      backgroundColor: colors.surfaceSubtle,
    },
    dangerBanner: {
      padding: 12,
      borderRadius: radii.md,
      borderWidth: 1,
      borderColor: colors.dangerBorder,
      backgroundColor: colors.dangerBg,
    },
    actionRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    flexBtn: {
      flexGrow: 1,
      minWidth: 120,
    },
  });
