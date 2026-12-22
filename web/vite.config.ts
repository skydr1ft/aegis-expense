import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// One .env file lives at the repository root. Vite only exposes VITE_* values
// to the browser bundle; the deployer private key is never exposed.
export default defineConfig({
  plugins: [react()],
  envDir: '..',
  server: {
    port: 5173,
    strictPort: true,
  },
  preview: {
    port: 4173,
    strictPort: true,
  },
});
