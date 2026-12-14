import React, { Component, type ErrorInfo, type ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AlertTriangle, RotateCcw } from 'lucide-react-native';
import { t } from '../shared/i18n';
import { type ThemeColors } from '../shared/theme/colors';
import { useTheme } from '../shared/theme/ThemeContext';
import { typography } from '../shared/theme/typography';

interface ErrorBoundaryInnerProps {
  children: ReactNode;
  colors: ThemeColors;
  topInset: number;
  bottomInset: number;
  resetKey?: string | number;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

class ErrorBoundaryInner extends Component<ErrorBoundaryInnerProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidUpdate(prevProps: ErrorBoundaryInnerProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[AppErrorBoundary] Unhandled render error:', {
      name: error?.name,
      message: error?.message,
      componentStack: info?.componentStack,
    });
  }

  private handleReset = () => {
    this.setState({ error: null });
    this.props.onReset?.();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const { colors, topInset, bottomInset } = this.props;
    return (
      <View
        style={[
          styles.container,
          {
            backgroundColor: colors.background,
            paddingTop: Math.max(topInset, 16) + 16,
            paddingBottom: Math.max(bottomInset, 16) + 16,
          },
        ]}
        accessibilityRole="alert"
      >
        <View
          style={[
            styles.card,
            { backgroundColor: colors.surface, borderColor: colors.border },
          ]}
        >
          <View style={[styles.iconWell, { backgroundColor: colors.dangerBg }]}>
            <AlertTriangle size={26} color={colors.dangerText} />
          </View>
          <Text style={[styles.title, { color: colors.textPrimary }]}>
            {t('Something went wrong')}
          </Text>
          <Text style={[styles.message, { color: colors.textSecondary }]}>
            {t('An unexpected display error occurred. Try reloading the screen.')}
          </Text>
          <Pressable
            onPress={this.handleReset}
            accessibilityRole="button"
            accessibilityLabel={t('Try Again')}
            style={({ pressed }) => [
              styles.button,
              { backgroundColor: colors.darkAction },
              pressed && styles.buttonPressed,
            ]}
          >
            <RotateCcw size={16} color={colors.darkActionText} />
            <Text style={[styles.buttonText, { color: colors.darkActionText }]}>
              {t('Try Again')}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }
}

export function AppErrorBoundary({
  children,
  resetKey,
  onReset,
}: {
  children: ReactNode;
  resetKey?: string | number;
  onReset?: () => void;
}) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <ErrorBoundaryInner
      colors={colors}
      topInset={insets.top}
      bottomInset={insets.bottom}
      resetKey={resetKey}
      onReset={onReset}
    >
      {children}
    </ErrorBoundaryInner>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  card: {
    width: '100%',
    maxWidth: 360,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 24,
    alignItems: 'center',
    gap: 12,
  },
  iconWell: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  title: {
    fontSize: 18,
    ...typography.displayBold,
    textAlign: 'center',
  },
  message: {
    fontSize: 14,
    lineHeight: 20,
    ...typography.sansRegular,
    textAlign: 'center',
  },
  button: {
    marginTop: 8,
    minHeight: 46,
    paddingHorizontal: 20,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    width: '100%',
  },
  buttonPressed: {
    opacity: 0.82,
  },
  buttonText: {
    fontSize: 15,
    ...typography.sansSemiBold,
  },
});
