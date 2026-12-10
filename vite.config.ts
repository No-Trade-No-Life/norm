import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { cloudflare } from '@cloudflare/vite-plugin';

import { normSeoPlugin } from './scripts/seo/plugin';

const repoRoot = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  publicDir: 'web/public',
  plugins: [cloudflare(), react(), tailwindcss(), normSeoPlugin(repoRoot)],
});
