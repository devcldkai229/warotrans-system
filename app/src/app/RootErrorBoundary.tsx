import React, { Component, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { t } from '../shared/i18n';

/** Last net around the whole app, theme and language included: it needs no provider, so it can always be drawn. */
export class RootErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.error('[RootErrorBoundary]', error?.name, error?.message);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <View style={styles.root} accessibilityRole="alert">
        <Text style={styles.title}>{t('Something went wrong')}</Text>
        <Pressable accessibilityRole="button" onPress={() => this.setState({ failed: false })} style={styles.button}>
          <Text style={styles.buttonText}>{t('Try Again')}</Text>
        </Pressable>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, padding: 24, backgroundColor: '#F4F8FB' },
  title: { fontSize: 18, fontWeight: '600', color: '#18191B', textAlign: 'center' },
  button: { minHeight: 46, paddingHorizontal: 24, borderRadius: 12, backgroundColor: '#18191B', justifyContent: 'center' },
  buttonText: { fontSize: 15, fontWeight: '600', color: '#FFFFFF' },
});
