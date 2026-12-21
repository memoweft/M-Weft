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
      entry: resolve(import.meta.dirname, 'src/capsule/main.tsx'),
      name: 'MWeftCapsuleApp',
      formats: ['iife'],
      fileName: () => 'capsule-app.js',
    },
    rollupOptions: {
      output: {
        assetFileNames: 'capsule-app.[ext]',
      },
    },
  },
});
