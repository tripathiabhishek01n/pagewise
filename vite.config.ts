// Copyright (c) 2026 Abhishek Tripathi. MIT License.
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: '/pagewise/',
  plugins: [react()],
  worker: { format: 'es' },
  server: { port: 4120, strictPort: true },
  preview: { port: 4121, strictPort: true },
  test: { include: ['tests/**/*.test.ts'], testTimeout: 30_000 },
});
