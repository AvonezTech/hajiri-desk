import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: './',
  resolve: {
    alias: {
      '@shared': path.resolve(rootDir, 'src/shared'),
      '@renderer': path.resolve(rootDir, 'src/renderer'),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/docs': {
        target: 'http://127.0.0.1:4377',
        changeOrigin: true,
      },
      '/api': {
        target: 'http://127.0.0.1:4377',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist-renderer',
    emptyOutDir: true,
    sourcemap: true,
  },
});
