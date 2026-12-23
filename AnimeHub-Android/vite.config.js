import { defineConfig } from 'vite';

export default defineConfig({
  optimizeDeps: {
    exclude: ['@biliblitz/libass-wasm']
  }
});
