import type { CapacitorConfig } from '@capacitor/cli';

// The mobile app wraps the static export from `npm run mobile:build`
// (see docs/mobile.md). Change appId to your own reverse-domain id
// before publishing: stores tie it to the app for good.
const config: CapacitorConfig = {
  appId: 'app.peter2.mobile',
  appName: 'Peter2',
  webDir: '.mobile-build/out',
};

export default config;
