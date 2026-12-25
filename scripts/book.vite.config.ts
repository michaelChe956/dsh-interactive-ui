import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const repo = fileURLToPath(new URL('..', import.meta.url));

export default defineConfig({
  root: repo,
  plugins: [react()],
  resolve: {
    alias: [
      { find: /^@iui\/protocol$/, replacement: fileURLToPath(new URL('../packages/protocol/src/index.ts', import.meta.url)) },
      { find: /^@iui\/core$/, replacement: fileURLToPath(new URL('../packages/core/src/index.ts', import.meta.url)) },
      { find: /^@iui\/react$/, replacement: fileURLToPath(new URL('../packages/react/src/index.ts', import.meta.url)) },
      { find: /^@iui\/react\/theme\.css$/, replacement: fileURLToPath(new URL('../packages/react/src/theme.css', import.meta.url)) },
    ],
    dedupe: ['react', 'react-dom'],
  },
  build: {
    outDir: 'book-dist',
    emptyOutDir: false,
    rollupOptions: {
      input: fileURLToPath(new URL('./book-client.tsx', import.meta.url)),
      output: {
        entryFileNames: 'assets/book.js',
        chunkFileNames: 'assets/[name].js',
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
});
