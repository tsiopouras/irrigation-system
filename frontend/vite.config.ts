import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

// The backend (FastAPI) runs on :8000. In development Vite proxies /api (REST + WebSocket) to it.
// `vite build --mode live` makes the self-contained copy (the backend runs in the browser, see
// src/lib/engine.ts) into dist-live/; scripts/build_live.sh adds the engine files.
const previewMeta: Plugin = {
  name: 'preview-meta',
  transformIndexHtml: (html) =>
    html.replace(
      '</title>',
      '</title>\n    <meta name="claude:search" content="A live smart irrigation and farm monitoring app that runs entirely in the browser, in Greek or English with light and dark themes. Open and close valves, start irrigation, trigger equipment faults and watch alerts appear, edit the farm map, schedules and reports on a simulated demo farm. Like a farm management dashboard or SCADA panel for irrigation." />',
    ),
}

export default defineConfig(({ mode }) => ({
  base: mode === 'live' ? './' : '/',
  plugins: [react(), tailwindcss(), ...(mode === 'live' ? [previewMeta] : [])],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8000', ws: true, changeOrigin: true },
    },
  },
  worker: { format: 'es' },
  build: {
    chunkSizeWarningLimit: 1500,
    outDir: mode === 'live' ? 'dist-live' : 'dist',
  },
}))
