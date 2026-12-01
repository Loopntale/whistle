import { build, type Plugin } from "vite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const filename = "play-runtime.js";

async function bundlePlayer(root: string) {
  const read = (file: string) => readFileSync(resolve(root, file), "utf8");
  const result = await build({
    root, configFile: false, mode: "standalone", base: "/", logLevel: "error",
    oxc: { jsx: { development: false } },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "import.meta.env.VITE_PLAY_ENCODER": JSON.stringify("data:text/javascript;base64," +
        readFileSync(resolve(root, "public/audio-encoder/lamejs.js")).toString("base64")),
    },
    resolve: { alias: [
      { find: "@/lib/audio/pd-runtime", replacement: resolve(root, "lib/audio/play-file-engine.ts") },
      { find: "@", replacement: root },
    ] },
    build: {
      write: false, copyPublicDir: false, target: "es2022", minify: true,
      lib: { entry: resolve(root, "app/play-file.tsx"), name: "WhistlePlayer", formats: ["es"] },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  if (!("output" in bundle)) throw new Error("Missing playable HTML bundle");
  const { output } = bundle;
  const script = output.find(entry => entry.type === "chunk" && entry.isEntry);
  const style = output.find(entry => entry.type === "asset" && entry.fileName.endsWith(".css"));
  if (script?.type !== "chunk" || style?.type !== "asset") throw new Error("Missing playable HTML bundle");
  const css = String(style.source).replace(/url\((["']?)(\/[^)'"]+)\1\)/g, (_, _quote, path: string) => {
    const mime = path.endsWith(".woff2") ? "font/woff2" : "image/svg+xml";
    return "url(data:" + mime + ";base64," + readFileSync(resolve(root, "public" + path)).toString("base64") + ")";
  });
  const notices = [
    "public/THIRD_PARTY_LICENSES.txt", "public/fonts/pretendard/LICENSE", "public/audio-encoder/LICENSE",
    ...["react", "react-dom", "scheduler", "three"].map(name => "node_modules/" + name + "/LICENSE"),
    "public/audio-encoder/SOURCE.txt", "node_modules/libpd-wasm/LICENSE.txt",
  ].map(read).join("\n").replaceAll("*/", "* /");
  let code = script.code;
  for (const asset of output) {
    if (asset.type === "asset" && asset.fileName.endsWith(".js")) {
      const data = Buffer.from(asset.source).toString("base64");
      code = code.replaceAll("/" + asset.fileName, "data:text/javascript;base64," + data);
    }
  }
  return "/*!\n" + notices + "\n*/\n{const style=document.createElement('style');style.textContent=" +
    JSON.stringify(css) + ";document.head.append(style)}\n" + code;
}

export function playExport(): Plugin {
  let root: string;
  return {
    name: "whistle-play-export",
    configResolved(config) { root = config.root; },
    async generateBundle() {
      this.emitFile({ type: "asset", fileName: filename, source: await bundlePlayer(root) });
    },
    configureServer(server) {
      let cached: Promise<string> | undefined;
      server.watcher.on("all", (_event, file) => {
        if (["/app/", "/components/", "/lib/", "/audio/patches/", "/public/"].some(dir => file.startsWith(root + dir))) cached = undefined;
      });
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] !== server.config.base + filename) return next();
        cached ??= bundlePlayer(root).catch(error => { cached = undefined; throw error; });
        cached.then(code => {
          res.setHeader("Content-Type", "text/javascript; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache");
          res.end(code);
        }, next);
      });
    },
  };
}
