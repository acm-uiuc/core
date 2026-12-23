import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import "dotenv/config";
import path from "path";
import { existsSync, readFileSync } from "node:fs";

const votingEngine = new URL(
  "../fundingVote/build/browser/voting-engine.wasm.gz",
  import.meta.url,
);

function fundingVoteEngine() {
  const id = "virtual:funding-vote-engine";
  const resolvedId = `\0${id}`;
  return {
    name: "funding-vote-engine",
    resolveId(source) {
      if (source === id) {
        return resolvedId;
      }
    },
    load(source) {
      if (source !== resolvedId) {
        return;
      }
      const compressed = existsSync(votingEngine)
        ? readFileSync(votingEngine).toString("base64")
        : null;
      return `export default ${JSON.stringify(compressed)}`;
    },
  };
}

export default defineConfig({
  define: {
    "process.env": { AWS_REGION: process.env.AWS_REGION },
  },
  plugins: [react(), fundingVoteEngine()],
  worker: { plugins: () => [fundingVoteEngine()] },
  resolve: {
    tsconfigPaths: true,
    preserveSymlinks: true,
    alias: {
      "@ui": path.resolve(__dirname, "./"),
      "@common": path.resolve(__dirname, "../common/"),
      "@tabler/icons-react": "@tabler/icons-react/dist/esm/icons/index.mjs",
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: "./vitest.setup.mjs",
    env: {
      VITE_RUN_ENVIRONMENT: "dev",
    },
  },
  server: {
    historyApiFallback: true,
    host: "127.0.0.1",
    port: 5173,
  },
  build: {
    outDir: "../../dist_ui",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const HugeLibraries = [
            "@mantine",
            "@azure",
            "@tabler",
            "axios",
            "react-router",
          ]; // modify as required based on libraries in use
          if (
            HugeLibraries.some((libName) =>
              id.includes(`node_modules/${libName}`),
            )
          ) {
            return `vendor/${id
              .toString()
              .split("node_modules/")[1]
              .split("/")[0]
              .toString()}`;
          }
          if (id.includes("node_modules")) {
            return `vendor/main`;
          }
          if (id.includes("src/common")) {
            return "common";
          }
        },
      },
    },
  },
});
