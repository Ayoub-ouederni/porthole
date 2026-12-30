import { defineConfig } from "vite";

/** One file with everything in it, so that the connector starts without an installation. */
export default defineConfig({
  build: {
    ssr: "src/server.ts",
    target: "node22",
    minify: true,
    license: { fileName: "licenses.md" },
    rolldownOptions: { output: { entryFileNames: "server.js", codeSplitting: false } },
  },
  ssr: { noExternal: true },
});
