import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/main/index.ts"),
          "recitation-worker": resolve("src/main/recitation-worker.ts"),
          "face-worker": resolve("src/main/face-worker.ts"),
          "captions-worker": resolve("src/main/captions-worker.ts"),
        },
      },
    },
  },
  preload: { plugins: [externalizeDepsPlugin()] },
  renderer: {
    resolve: { alias: { "@core": resolve("src/core"), "@shared": resolve("src/shared") } },
    plugins: [react(), tailwindcss()],
  },
});
