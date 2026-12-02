// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/** Proxy /api → Express so opening http://localhost:3000/api/... in the browser still works */
const apiProxy = {
  target: 'http://127.0.0.1:3001',
  changeOrigin: true,
  configure: (proxy) => {
    proxy.on('error', (_err, _req, res) => {
      if (res && typeof res.writeHead === 'function' && !res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(
          'Backend not reachable on port 3001. Start it with: npm run server\n'
        )
      }
    })
  }
}

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    open: true,
    proxy: {
      '/api': apiProxy
    }
  },
  // `vite preview` does not use `server.proxy` unless duplicated here
  preview: {
    port: 3000,
    proxy: {
      '/api': apiProxy
    }
  }
})
