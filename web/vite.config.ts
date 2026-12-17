import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      registerType: "autoUpdate",
      includeAssets: ["favicon.svg", "favicon-32.png", "apple-touch-icon.png", "badge-monochrome.png"],
      manifest: {
        id: "/",
        name: "Herdr PWA",
        short_name: "Herdr",
        description: "Control your herdr-core terminals and coding agents from your phone.",
        categories: ["developer", "utilities", "productivity"],
        theme_color: "#ffffff",
        background_color: "#ffffff",
        display: "standalone",
        display_override: ["standalone"],
        orientation: "any",
        start_url: "/",
        scope: "/",
        launch_handler: {
          client_mode: ["focus-existing", "auto"],
        },
        shortcuts: [
          {
            name: "Needs you",
            short_name: "Blocked",
            description: "Show terminals waiting for input or approval",
            url: "/?filter=blocked",
            icons: [{ src: "/pwa-192x192.png", sizes: "192x192", type: "image/png" }],
          },
          {
            name: "Live terminals",
            short_name: "Live",
            description: "Show active terminals only",
            url: "/?filter=live",
            icons: [{ src: "/pwa-192x192.png", sizes: "192x192", type: "image/png" }],
          },
        ],
        icons: [
          { src: "/pwa-192x192.png", sizes: "192x192", type: "image/png" },
          { src: "/pwa-512x512.png", sizes: "512x512", type: "image/png" },
          { src: "/pwa-512x512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
          { src: "/badge-monochrome.png", sizes: "96x96", type: "image/png", purpose: "monochrome" },
        ],
      },
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,svg,png,ico,webmanifest}"],
      },
    }),
  ],
  server: {
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        ws: true,
        changeOrigin: true,
      },
    },
  },
});
