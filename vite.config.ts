import { defineConfig } from 'vitest/config';
import solid from 'vite-plugin-solid';

export default defineConfig({
  plugins: [solid()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, host: process.env.TAURI_DEV_HOST || '127.0.0.1' },
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  build: {
    target: ['es2022', 'safari17'],
    sourcemap: true,
    // Keep language-specific parsers in their lazy chunks, including on iPhone.
    rollupOptions: { output: { manualChunks(id) {
      if (/node_modules\/(?:@codemirror\/(?:state|view|commands|language|autocomplete|lang-markdown)|@lezer\/(?:common|highlight|lr|markdown))\//.test(id)) return 'editor';
    } } },
  },
  test: { include: ['tests/**/*.test.ts'], environment: 'node' },
});
