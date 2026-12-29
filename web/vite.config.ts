import { defineConfig } from "vite";

export default defineConfig({
  // Relative, so that the page works at any address.
  base: "./",
  oxc: { jsx: { importSource: "preact" } },
  build: { target: "es2023", assetsInlineLimit: 0, chunkSizeWarningLimit: 1500 },
  server: { port: 4104, strictPort: true, fs: { allow: [".."] } },
});
