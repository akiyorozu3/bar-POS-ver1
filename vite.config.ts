import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'path'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  build: {
    rollupOptions: {
      // POS（/）と、お客様用マイページ（/m/。LINEミニアプリのエンドポイント）の2画面をビルドする
      input: {
        main: resolve(__dirname, 'index.html'),
        customer: resolve(__dirname, 'm/index.html'),
      },
    },
  },
})
