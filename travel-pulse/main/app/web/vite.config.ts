import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 開発時は /api をローカルの api（docker compose の 3000 番）へ中継する
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, host: '127.0.0.1', proxy: { '/api': 'http://127.0.0.1:3000' } },
});
