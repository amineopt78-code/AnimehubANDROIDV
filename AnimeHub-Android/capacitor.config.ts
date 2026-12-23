import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.animehub.mobile',
  appName: 'AnimeHub',
  webDir: 'dist',
  bundledWebRuntime: false,
  server: {
    cleartext: true
  },
  android: {
    allowMixedContent: true
  }
};

export default config;
