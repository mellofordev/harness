import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/rpc": {
        target: "http://127.0.0.1:4317",
        // Otherwise a live stream stays open after the server restarts, and the page never reconnects.
        configure: (proxy) =>
          proxy.on("proxyRes", (upstream, _request, response) => upstream.on("close", () => response.end())),
      },
    },
  },
});
