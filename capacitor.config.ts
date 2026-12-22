import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'cl.planocorte.app',
  appName: 'PlanoCorte 3D',
  webDir: 'dist',
  android: {
    allowMixedContent: true,
  },
};

export default config;
