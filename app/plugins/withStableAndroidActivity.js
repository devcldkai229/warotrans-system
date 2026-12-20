const { withAndroidManifest, AndroidConfig } = require('expo/config-plugins');

/**
 * Two reasons Android ends the app, not a bug in a screen:
 * - a full-size phone photo needs more memory than the default heap while it is compressed (`largeHeap`);
 * - a change of font size, display size or language restarts the activity, which puts the person back on Home.
 */
const HANDLED = ['density', 'fontScale', 'layoutDirection', 'locale', 'navigation', 'screenLayout'];

module.exports = function withStableAndroidActivity(config) {
  return withAndroidManifest(config, (next) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(next.modResults);
    application.$['android:largeHeap'] = 'true';
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(next.modResults);
    const current = (activity.$['android:configChanges'] ?? '').split('|').filter(Boolean);
    activity.$['android:configChanges'] = [...new Set([...current, ...HANDLED])].join('|');
    return next;
  });
};
