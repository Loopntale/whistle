// Local HTML files run vanilla Pd in one audio worklet without shared memory.
import processor from "libpd-wasm/assets/libpd-worklet.js?raw";
import { SLOTS, type PdEngine, type PdMessage } from "./pd-runtime";

const channels = 2 + 2 * SLOTS;
const patches = import.meta.glob<string>("../../audio/patches/**/*.pd", { eager: true, query: "?raw", import: "default" });
const files = Object.entries(patches).map(([path, content]) => ({ path: path.split("/patches/")[1], content }));
// The vanilla worklet forwards float notifications. Relay each voice's end bang as a float.
files.push({ path: "play-notify.pd", content: [
  "#N canvas 0 0 200 160 12;", "#X obj 10 10 r \\$1;", "#X obj 10 40 f 1;",
  "#X obj 10 70 s \\$2;", "#X connect 0 0 1 0;", "#X connect 1 0 2 0;",
].join("\n") });

let context: AudioContext | undefined;
let engine: Promise<PdEngine> | undefined;
export function unlockAudio() {
  if (context?.state === "suspended") void context.resume().catch(() => {});
}

async function createEngine(latencyHint?: AudioContextLatencyCategory): Promise<PdEngine> {
  const audio = new AudioContext({ latencyHint });
  context = audio;
  // Extend the pinned stereo worklet with the output channels and sample-file operations used by main.pd.
  const code = processor.replace("var OUT_CH = 2;", "var OUT_CH = " + channels + ";")
    .replace('case "close-patch":', `case "write-file":
      lib.FS.mkdirTree("/uploads"); lib.FS.writeFile(msg.path, msg.bytes); break;
      case "remove-file":
      if (lib.FS.analyzePath(msg.path).exists) lib.FS.unlink(msg.path); break;
      case "close-patch":`);
  try {
    await audio.audioWorklet.addModule("data:text/javascript;charset=utf-8," + encodeURIComponent(code));
    const node = new AudioWorkletNode(audio, "libpd", { numberOfInputs: 0, outputChannelCount: [channels] });
    const port = node.port;
    const listeners = new Map<string, () => void>();
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("Could not start local audio")), 30_000);
      node.onprocessorerror = () => { clearTimeout(timer); reject(new Error("Could not start local audio")); };
      port.onmessage = ({ data }) => {
        if (data.type === "ready") port.postMessage({ type: "load", openPath: "main.pd", files });
        if (data.type === "patch-opened" || data.type === "error") {
          clearTimeout(timer);
          if (data.ok) resolve(); else reject(new Error(data.message ?? "Could not open main.pd"));
        }
        if (data.type === "recv-float") listeners.get(data.receiver)?.();
      };
    });
    const splitter = audio.createChannelSplitter(channels);
    node.connect(splitter);
    const stereo = (first: number) => {
      const output = audio.createChannelMerger(2);
      splitter.connect(output, first, 0);
      splitter.connect(output, first + 1, 1);
      return output;
    };
    const send = (receiver: string, values: PdMessage) => {
      const [selector, ...args] = values;
      port.postMessage(typeof selector === "string" ?
        { type: "message", receiver, selector, values: args } : { type: "list", receiver, values });
    };
    let sequence = 0;
    const used = new Set<number>();
    return {
      context: audio, mixdown: stereo(0), files: files.map(f => f.path), slotsInUse: () => used.size,
      send, forget() {},
      writeFile(path, bytes) { port.postMessage({ type: "write-file", path: "/" + path, bytes }, [bytes.buffer as ArrayBuffer]); },
      removeFile(path) { port.postMessage({ type: "remove-file", path: "/" + path }); },
      async start(name) {
        let index = 0;
        while (used.has(index)) index++;
        if (index === SLOTS) throw new Error("All local audio slots are in use");
        used.add(index);
        const id = "v" + ++sequence;
        const first = 2 + 2 * index;
        const output = stereo(first);
        send("whistle-slot", ["on", index, name, id, first + 1, first + 2]);
        const subscriptions: string[] = [];
        let closed = false;
        return {
          id, name, node: output, send(bus, message) { send(id + "-" + bus, message); },
          onBang(bus, listener) {
            const from = id + "-" + bus, receiver = from + "-float";
            listeners.set(receiver, listener);
            subscriptions.push(receiver);
            port.postMessage({ type: "bind", receiver });
            send("pd-slot" + index, ["obj", 10, 110, "play-notify", from, receiver]);
          },
          destroy() {
            if (closed) return;
            closed = true;
            for (const receiver of subscriptions) {
              listeners.delete(receiver);
              port.postMessage({ type: "unbind", receiver });
            }
            send("whistle-slot", ["off", index]);
            used.delete(index);
            splitter.disconnect(output);
            output.disconnect();
          },
        };
      },
    };
  } catch (error) {
    context = undefined;
    await audio.close();
    throw error;
  }
}

export function openEngine(_base: string, options: { latencyHint?: AudioContextLatencyCategory } = {}) {
  return engine ??= createEngine(options.latencyHint).catch(error => { engine = undefined; throw error; });
}
