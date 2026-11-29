const { withAndroidManifest } = require('@expo/config-plugins');

function withLockScreenComms(config) {
  return withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    const app = manifest.application && manifest.application[0];
    if (app) {
      app.service = app.service || [];
      const hasNotifeeService = app.service.some(
        (s) => s.$ && s.$['android:name'] === 'app.notifee.core.ForegroundService'
      );
      if (!hasNotifeeService) {
        app.service.push({
          $: {
            'android:name': 'app.notifee.core.ForegroundService',
            'android:foregroundServiceType': 'microphone|mediaPlayback',
            'android:exported': 'false',
          },
        });
      }
    }
    return mod;
  });
}

module.exports = withLockScreenComms;
