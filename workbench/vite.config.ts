import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { version } from './package.json';

export default defineConfig({ base: './', plugins: [react(), tailwindcss(), {
  name: 'studio-version',
  transformIndexHtml: html=>html.replace('__APP_VERSION__',version),
}] });
