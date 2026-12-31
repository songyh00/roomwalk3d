import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./", // GitHub Pages처럼 하위 경로에 올려도 동작하게
  plugins: [react()],
  resolve: { alias: { "@shared": fileURLToPath(new URL("../shared", import.meta.url)) } },
  server: { fs: { allow: [".."] }, proxy: { "/api": "http://localhost:8000" } },
  worker: { format: "es" },
  build: { chunkSizeWarningLimit: 1500 },
});
