import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const standalone = (mode: string) => ['timetable', 'payroll'].includes(mode);

export default defineConfig(({ mode }) => ({
  base: standalone(mode) ? `/${mode}/` : '/',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:4173',
      '/auth': 'http://127.0.0.1:4173',
      '/_AMapService': 'http://127.0.0.1:4173',
    },
  },
  build: {
    outDir: standalone(mode) ? `dist-${mode}` : 'dist',
    rollupOptions: { input: standalone(mode) ? `${mode}.html` : 'index.html' },
    emptyOutDir: true,
    sourcemap: false,
  },
}));
