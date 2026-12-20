import * as ImagePicker from 'expo-image-picker';
import { Alert, Linking, Platform } from 'react-native';
import { t } from '../../shared/i18n';
import { withReturnPoint } from '../../shared/utils/returnPoint';
import type { PickedPhoto } from '../../shared/api/inspectionApi';
import { createIssuePhotoId, decodeBase64ToBytes, validatePhotoUploadBytes } from './issuePhotoData';

/** One photo from the camera or the library, ready to send; null when the person closed the picker. Throws what to tell. */
export async function pickPhoto(source: 'camera' | 'library'): Promise<PickedPhoto | null> {
  const permission = source === 'camera'
    ? await ImagePicker.requestCameraPermissionsAsync()
    : await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!permission.granted) {
    const reason = source === 'camera'
      ? t('Camera permission is required to take an evidence photo.')
      : t('Photo library permission is required to select an evidence photo.');
    // The phone does not ask again after a refusal: only its settings can allow it.
    if (!permission.canAskAgain && Platform.OS !== 'web') {
      Alert.alert(reason, undefined, [
        { text: t('Cancel'), style: 'cancel' },
        { text: t('Open Settings'), onPress: () => { void Linking.openSettings().catch(() => {}); } },
      ]);
    }
    throw new Error(reason);
  }
  const options: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], base64: true, quality: 0.35 };
  const result = source === 'camera'
    ? await withReturnPoint(() => ImagePicker.launchCameraAsync(options))
    : await withReturnPoint(() => ImagePicker.launchImageLibraryAsync(options));
  const asset = result.canceled ? undefined : result.assets?.[0];
  if (!asset) return null;
  const bytes = asset.base64
    ? decodeBase64ToBytes(asset.base64)
    : new Uint8Array(await (await fetch(asset.uri)).arrayBuffer());
  const checked = validatePhotoUploadBytes(bytes);
  if (!checked.ok) throw new Error(t(checked.message));
  return { photoId: createIssuePhotoId(), bytes, mimeType: checked.mimeType, uri: asset.uri };
}
