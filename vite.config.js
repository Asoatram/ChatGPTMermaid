import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    {
      name: "ascii-only-bundle",
      generateBundle(_, bundle) {
        for (const file of Object.values(bundle)) {
          if (file.type === "chunk" && file.fileName.endsWith(".js")) {
            file.code = file.code.replace(/[^\x00-\x7F]/g, (char) =>
              `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
            );
          }
        }
      }
    }
  ],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: "src/content.js",
      output: {
        entryFileNames: "content.js",
        format: "iife"
      }
    }
  }
});
