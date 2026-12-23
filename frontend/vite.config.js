import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      '/health': 'http://127.0.0.1:4000',
      '/command': 'http://127.0.0.1:4000',
      '/chats': 'http://127.0.0.1:4000',
      '/stop': 'http://127.0.0.1:4000',
      '/approve': 'http://127.0.0.1:4000',
      '/reject': 'http://127.0.0.1:4000',
      '/logs': 'http://127.0.0.1:4000',
      '/whitelist': 'http://127.0.0.1:4000',
      '/gmail': 'http://127.0.0.1:4000',
      '/preferences': 'http://127.0.0.1:4000',
      '/memory': 'http://127.0.0.1:4000',
      '/screenshots': 'http://127.0.0.1:4000',
      '/upload': 'http://127.0.0.1:4000',
      '/uploads': 'http://127.0.0.1:4000',
      '/ws': {
        target: 'ws://127.0.0.1:4000',
        ws: true,
      },
    },
  },
})
