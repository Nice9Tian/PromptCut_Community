import { defineConfig, type Plugin, type Rollup, type UserConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { localePlugin } from "./server/vite-plugins/vite-plugin-locale";
import { hostedGatePlugin } from "./server/vite-plugins/vite-plugin-hosted-gate";
import { cloudSeamsPlugin } from "./server/vite-plugins/vite-plugin-cloud-seams";
import { onlinePrunePlugin } from "./server/vite-plugins/vite-plugin-online-prune";
import { cardOverridesLoader } from "./server/vite-plugins/vite-plugin-cards";
import { editorRoutesBridgePlugin } from "./server/vite-plugins/vite-plugin-routes-bridge";
import { rawEolPlugin } from "./server/lib/raw-eol.mjs";
import { onlineCatalogPlugin } from "./server/lib/online-catalog.mjs";
import { watchIgnored, DEP_SCAN_ENTRIES } from "./server/lib/vite-scan-ignore.mjs";
import { stageEntryHtml, STAGE_ENTRY_FILE } from "./server/lib/stage-entry.mjs";
import { parseEmbedOrigins } from "./src/editor/embedOrigin";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** Project root: directory containing this file. Watch ignores are relative to it (`server/lib/vite-scan-ignore.mjs`). */
const ROOT = path.dirname(fileURLToPath(import.meta.url));

const lanHost = process.env.PROMPTCUT_LAN_HOST === "1";
const lanHostPlugin = (): Plugin => ({
  name: "promptcut-lan-host",
  config: () => (lanHost ? { server: { host: "0.0.0.0" } } : undefined),
});

const fsDeny = [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/out/cookies/**", "**/out/docservice/**", "**/out/collaboration/**"];

const REACT_REFRESH_EXCLUDE = [/\/node_modules\//, /\/src\/cards\//, /\/src\/parts\//];

const allowedHostsEnv = (process.env.PROMPTCUT_ALLOWED_HOSTS || "").trim();
const allowedHostsOption =
  allowedHostsEnv === "1" || allowedHostsEnv === "true"
    ? true
    : allowedHostsEnv
      ? allowedHostsEnv.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined;

const embedOrigins = parseEmbedOrigins(process.env.PROMPTCUT_EMBED_ORIGINS);

const cardRuntimeDeps = () => {
  const require = createRequire(import.meta.url);
  const versionOf = (name: string) => {
    let dir = path.dirname(require.resolve(name));
    for (let i = 0; i < 6; i++) {
      const file = path.join(dir, "package.json");
      if (fs.existsSync(file)) { const pkg = JSON.parse(fs.readFileSync(file, "utf8")); if (pkg.name === name) return String(pkg.version); }
      dir = path.dirname(dir);
    }
    throw new Error(`Cannot get the version of ${name}`);
  };
  return { sucrase: versionOf("sucrase"), tailwindcss: versionOf("tailwindcss") };
};

const desktopConfig: UserConfig = {
  ...(process.env.PROMPTCUT_BASE ? { base: process.env.PROMPTCUT_BASE } : {}),
  ...(process.env.PROMPTCUT_VITE_CACHE_DIR ? { cacheDir: `${process.env.PROMPTCUT_VITE_CACHE_DIR}/editor` } : {}),
  define: {
    __PC_EMBED_ORIGINS__: JSON.stringify(embedOrigins),
    __PC_CARD_RUNTIME_DEPS__: JSON.stringify(cardRuntimeDeps()),
  },
  // Gates must come **before** all API routes: `hostedGatePlugin` precedes `editorRoutesBridgePlugin`,
  // which mounts frame-ancestors -> api-guard -> stage-ports -> all editor HTTP/WS routes in exact order.
  plugins: [
    localePlugin(),
    cloudSeamsPlugin(),
    hostedGatePlugin(),
    lanHostPlugin(),
    cardOverridesLoader(),
    editorRoutesBridgePlugin({ includeLocale: false, embedOrigins }),
    rawEolPlugin(),
    react({ exclude: REACT_REFRESH_EXCLUDE }),
    tailwindcss(),
  ],
  build: {
    rollupOptions: {
      preserveEntrySignatures: "exports-only",
      input: {
        main: path.resolve(ROOT, "index.html"),
        cardAudioHost: path.resolve(ROOT, "src/audio/cardAudioHost.ts"),
      },
      output: {
        entryFileNames: (chunkInfo) =>
          chunkInfo.name === "cardAudioHost" ? "assets/cardAudioHost.js" : "assets/[name]-[hash].js",
      },
    },
  },
  optimizeDeps: { entries: DEP_SCAN_ENTRIES },
  server: {
    ...(allowedHostsOption !== undefined ? { allowedHosts: allowedHostsOption } : {}),
    fs: { deny: fsDeny },
    watch: {
      ignored: [watchIgnored(ROOT)],
    },
  },
};

const stageEntryPlugin = (): Plugin => ({
  name: "promptcut-stage-entry",
  apply: "build",
  enforce: "post",
  generateBundle: {
    order: "post",
    handler(_options, bundle) {
      const index = bundle["index.html"];
      if (!index || index.type !== "asset") throw new Error("No index.html in the online build, cannot generate the stage entry stage.html");
      const html = typeof index.source === "string" ? index.source : Buffer.from(index.source).toString("utf8");
      this.emitFile({ type: "asset", fileName: STAGE_ENTRY_FILE, source: stageEntryHtml(html) });
    },
  },
});

const versionJsonPlugin = (codeVersion: string): Plugin => ({
  name: "promptcut-version-json",
  apply: "build",
  generateBundle(_options, bundle) {
    const entries = Object.values(bundle ?? {}).filter((c): c is Rollup.OutputChunk => !!c && c.type === "chunk" && c.isEntry);
    const page = entries.find((c) => /[\\/]index\.html$/.test(c.facadeModuleId ?? "")) ?? entries.sort((a, b) => a.fileName.localeCompare(b.fileName))[0];
    this.emitFile({ type: "asset", fileName: "version.json", source: JSON.stringify(page ? { codeVersion, entry: page.fileName } : { codeVersion }) });
  },
});

const onlineConfig = async (): Promise<UserConfig> => {
  const { frameCode, captureCode } = await import("./server/lib/frame-code.mjs");
  const codeVersion = frameCode(process.cwd());
  const streamCodes = { capture: captureCode(process.cwd()) };
  return {
    base: "/editor/",
    plugins: [cloudSeamsPlugin(), onlinePrunePlugin(), rawEolPlugin(), react({ exclude: REACT_REFRESH_EXCLUDE }), tailwindcss({ optimize: false }), onlineCatalogPlugin(process.cwd()), stageEntryPlugin(), versionJsonPlugin(codeVersion)],
    define: {
      "import.meta.env.VITE_PC_ONLINE": JSON.stringify("1"),
      __PC_CODE_VERSION__: JSON.stringify(codeVersion),
      __PC_STREAM_CODES__: JSON.stringify(streamCodes),
      __PC_EMBED_ORIGINS__: JSON.stringify([]),
      __PC_CARD_RUNTIME_DEPS__: JSON.stringify(cardRuntimeDeps()),
    },
    build: { outDir: "dist-online", emptyOutDir: true, cssMinify: false },
    optimizeDeps: { entries: DEP_SCAN_ENTRIES },
    server: { watch: { ignored: [watchIgnored(ROOT)] } },
  };
};

export default defineConfig(async ({ mode }) => (mode === "online" ? onlineConfig() : desktopConfig));
