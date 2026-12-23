import React, { useEffect, useRef, useState } from 'react';
import { Keyboard, KeyboardAvoidingView, KeyboardAvoidingViewProps, Platform, View } from 'react-native';

/**
 * KeyboardAvoidingView that also works on Android.
 *
 * The app runs edge-to-edge (`edgeToEdgeEnabled=true`), so Android no longer shrinks the window for the
 * soft keyboard even with `adjustResize`, and `behavior={undefined}` left inputs hidden under the keyboard.
 * On Android the body is padded by how much of it the keyboard really covers, measured in window
 * coordinates: 0 when the window did shrink (no double padding) and no extra space under a tab bar.
 * On iOS the props pass straight through, so nothing changes there.
 */
export function KeyboardAvoidingBody({
  style,
  children,
  behavior,
  keyboardVerticalOffset,
  contentContainerStyle,
  enabled = true,
  ...rest
}: KeyboardAvoidingViewProps) {
  const viewRef = useRef<React.ComponentRef<typeof View>>(null);
  const [covered, setCovered] = useState(0);

  useEffect(() => {
    if (Platform.OS !== 'android' || !enabled) {
      setCovered(0);
      return;
    }
    const show = Keyboard.addListener('keyboardDidShow', (event) => {
      const keyboardTop = event.endCoordinates?.screenY;
      const view = viewRef.current;
      if (!view || typeof keyboardTop !== 'number') return;
      view.measureInWindow((_x: number, y: number, _width: number, height: number) => {
        setCovered(Math.max(0, Math.round(y + height - keyboardTop)));
      });
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => setCovered(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, [enabled]);

  if (Platform.OS === 'android') {
    return (
      <View
        {...rest}
        ref={viewRef}
        collapsable={false}
        style={[style, covered > 0 ? { paddingBottom: covered } : undefined]}
      >
        {children}
      </View>
    );
  }
  return (
    <KeyboardAvoidingView
      {...rest}
      style={style}
      behavior={behavior}
      keyboardVerticalOffset={keyboardVerticalOffset}
      contentContainerStyle={contentContainerStyle}
      enabled={enabled}
    >
      {children}
    </KeyboardAvoidingView>
  );
}
