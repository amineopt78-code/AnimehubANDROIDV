import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';

const packageJson = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig({
  define: {
    __AZ_SHIELD_APP_VERSION__: JSON.stringify(packageJson.version),
    __AZ_SHIELD_RELEASE_ID__: JSON.stringify(process.env.AZ_SHIELD_RELEASE_ID || 'AZ-LOCAL-DEV'),
    __AZ_SHIELD_BUILD_ID__: JSON.stringify(process.env.AZ_SHIELD_BUILD_ID || 'local-build-0001')
  }
});
