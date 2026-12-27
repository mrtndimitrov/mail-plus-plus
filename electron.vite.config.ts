import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

// Message HTML is shown in an iframe that inherits this policy, so img-src has to
// allow remote images here; each message narrows it again (see MessageBody.tsx).
const csp = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: https: http:",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ')

export default defineConfig({
  main: {},
  // Sandboxed preload scripts must be CommonJS.
  preload: { build: { rollupOptions: { output: { format: 'cjs' } } } },
  renderer: {
    build: { assetsInlineLimit: 0 },
    plugins: [
      react(),
      {
        // Production only: the dev server needs inline scripts and a websocket.
        name: 'csp',
        apply: 'build',
        transformIndexHtml: () => [
          { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: csp }, injectTo: 'head-prepend' }
        ]
      }
    ]
  }
})
