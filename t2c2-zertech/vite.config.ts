import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';

function capacitorApiConfig(apiBaseUrl: string, androidBuild: boolean) {
  if (androidBuild) {
    if (!apiBaseUrl) throw new Error('Set RAKSHA_API_BASE_URL to the deployed HTTPS API origin before an Android build.');
    let apiUrl: URL;
    try {
      apiUrl = new URL(apiBaseUrl);
    } catch {
      throw new Error('RAKSHA_API_BASE_URL must be a valid HTTPS URL.');
    }
    if (apiUrl.protocol !== 'https:') throw new Error('RAKSHA_API_BASE_URL must use HTTPS for Android.');
  }

  return {
    name: 'raksha-api-base-url',
    transformIndexHtml(html: string) {
      const script = `<script>window.RAKSHA_API_BASE_URL = ${JSON.stringify(apiBaseUrl)};</script>`;
      return html.replace('</head>', `  ${script}\n</head>`);
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'RAKSHA_');
  const apiBaseUrl = (env.RAKSHA_API_BASE_URL || '').trim().replace(/\/+$/, '');
  return {
    plugins: [capacitorApiConfig(apiBaseUrl, mode === 'android'), react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
