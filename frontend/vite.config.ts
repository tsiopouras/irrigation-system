import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

// The backend (FastAPI) runs on :8000. In development Vite proxies /api (REST + WebSocket) to it.
// `vite build --mode preview` makes a static, read-only copy (see src/lib/preview.ts) into dist-preview/.
const previewMeta: Plugin = {
  name: 'preview-meta',
  transformIndexHtml: (html) =>
    html.replace(
      '</title>',
      '</title>\n    <meta name="claude:search" content="A working preview of a smart irrigation and farm monitoring dashboard for a fictional demo farm, in Greek or English with light and dark themes. Browse the farm overview, live sensor charts, irrigation zones, equipment health, an interactive schematic farm map, weather, alerts, schedules and reports. Read-only: it shows data captured from the running simulation." />',
    ),
}

export default defineConfig(({ mode }) => ({
  base: mode === 'preview' ? './' : '/',
  plugins: [react(), tailwindcss(), ...(mode === 'preview' ? [previewMeta] : [])],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8000', ws: true, changeOrigin: true },
    },
  },
  build: {
    chunkSizeWarningLimit: 1500,
    outDir: mode === 'preview' ? 'dist-preview' : 'dist',
  },
}))
