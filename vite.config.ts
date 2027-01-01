/// <reference types="vitest/config" />
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build, defineConfig, type Plugin } from "vite";
import preact from "@preact/preset-vite";
import { APP_NAME, APP_SHORT_NAME } from "./src/brand";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/**
 * Builds the service worker (src/sw/sw.ts) into dist/sw.js once the app's own files are written, and hands it the list
 * of files it may keep (the app page, its script and style, the plain style, the icon and the studio wordmark) with their combined hash as
 * its cache's name. Everything comes from the files' contents, never the time or the commit, so the build stays
 * reproducible and `npm run verify` compares sw.js like any other file. Any change to a kept file changes sw.js, which
 * is what makes a browser install the new worker.
 */
function serviceWorker(): Plugin {
  return {
    name: "service-worker",
    apply: "build",
    async closeBundle() {
      const dist = resolve("dist");
      const files = [...readdirSync(join(dist, "assets")).map((f) => `/assets/${f}`), "/plain.css", "/icon.svg", "/cedarwood.svg"].sort();
      const shell = sha256(readFileSync(join(dist, "index.html")));
      const version = sha256([`/ ${shell}`, ...files.map((f) => `${f} ${sha256(readFileSync(join(dist, f)))}`)].join("\n")).slice(0, 16);
      await build({
        configFile: false,
        logLevel: "warn",
        publicDir: false,
        define: { __NJT_BUILD__: JSON.stringify({ version, shell, files }) },
        build: {
          outDir: dist,
          emptyOutDir: false,
          copyPublicDir: false,
          sourcemap: false,
          lib: { entry: resolve("src/sw/sw.ts"), formats: ["iife"], name: "njtServiceWorker", fileName: () => "sw.js" },
        },
      });
    },
  };
}

// The Worker serves the built files from the site's root.
export default defineConfig({
  base: "/",
  plugins: [
    preact(),
    // The page's title and home-screen label come from src/brand.ts.
    { name: "brand", transformIndexHtml: (html) => html.replaceAll("%APP_SHORT_NAME%", APP_SHORT_NAME).replaceAll("%APP_NAME%", APP_NAME) },
    serviceWorker(),
  ],
  // One chunk and no modulepreload links, so Vite's modulepreload polyfill is dead weight (about 400 bytes compressed).
  build: { sourcemap: false, outDir: "dist", emptyOutDir: true, modulePreload: { polyfill: false } },
  test: { environment: "node", include: ["src/**/*.test.ts", "scripts/**/*.test.ts"], globalSetup: ["./vitest.global-setup.ts"] },
});
