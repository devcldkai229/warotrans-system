import { LayoutAnimation, Platform, type LayoutAnimationConfig } from 'react-native';

/**
 * Animates the next layout change (a card that opens or closes). On Android only moved and resized views animate:
 * animated removal keeps a view after React has reused its parent, which can end the app with "child already has a parent".
 */
export function layoutTransitionFor(os: string): LayoutAnimationConfig {
  if (os !== 'android') return LayoutAnimation.Presets.easeInEaseOut;
  return { duration: 220, update: { type: LayoutAnimation.Types.easeInEaseOut } };
}

export function animateNextLayout(): void {
  if (Platform.OS === 'web') return;
  LayoutAnimation.configureNext(layoutTransitionFor(Platform.OS));
}
