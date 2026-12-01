import type { World } from "./world";

function download(file: Blob, name: string) {
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadWorld(file: Blob, title: string) {
  download(file, (title || "Whistle") + ".whistle.json");
}

let runtime: Promise<string> | undefined;
export function loadPlayRuntime(): Promise<string> {
  const embedded = document.getElementById("whistle-player")?.getAttribute("src");
  if (embedded) return Promise.resolve(embedded);
  return runtime ??= (async () => {
    const response = await fetch(import.meta.env.BASE_URL + "play-runtime.js", { cache: "no-cache" });
    if (!response.ok || !response.headers.get("Content-Type")?.includes("javascript")) throw new Error("Missing player");
    const script = new Blob([await response.blob()], { type: "text/javascript" });
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(script);
    });
  })().catch(error => { runtime = undefined; throw error; });
}

export function downloadPlayableWorld(world: World, runtimeUrl: string, language: string) {
  if (!runtimeUrl.startsWith("data:text/javascript;base64,")) throw new Error("Missing player");
  const html = new Blob([
    '<!doctype html><html lang="', language === "en" ? "en" : "ko",
    '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Whistle</title></head>',
    '<body><div id="root"></div><script type="application/json" id="whistle-world">',
    JSON.stringify(world).replace(/</g, "\\u003c"),
    '</script><script type="module" id="whistle-player" src="', runtimeUrl, '"></script></body></html>',
  ], { type: "text/html;charset=utf-8" });
  download(html, (world.title || "Whistle") + ".html");
}
