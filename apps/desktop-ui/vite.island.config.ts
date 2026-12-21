import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  build: {
    target: 'es2022',
    outDir: resolve(import.meta.dirname, '../../src/personal-access-ui/react'),
    emptyOutDir: false,
    sourcemap: false,
    minify: 'esbuild',
    cssCodeSplit: false,
    lib: {
      entry: resolve(import.meta.dirname, 'src/island/main.tsx'),
      name: 'MWeftDesktopIsland',
      formats: ['iife'],
      fileName: () => 'desktop-island.js',
    },
    rollupOptions: {
      output: {
        assetFileNames: 'desktop-island.[ext]',
      },
    },
  },
});
