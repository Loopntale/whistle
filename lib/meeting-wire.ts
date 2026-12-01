import { LOCAL_SIZE, MEETING_SIZE } from "./meeting.ts";
import { SURFACES, type Tile } from "./terrain.ts";

const PREFIX = "whistle-media:";
const MEDIA_KEYS = new Set(["image", "originalImage", "data"]);
const CONTROL_MESSAGES = new Set(["position", "presence", "whistle", "leave", "import-result"]);
const MAX_MEDIA_BYTES = 128 * 1024 * 1024;
export const MEETING_TILE_FORMAT = "rle1";
const surfaces = new Set<string>(SURFACES.map(surface => surface.id));

function repeatableTile(value: unknown): value is Tile {
  const tile = value as Tile | null;
  return !!tile && Number.isSafeInteger(tile.height) && surfaces.has(tile.surface) &&
    (tile.hole === undefined || typeof tile.hole === "boolean") &&
    (tile.void === undefined || typeof tile.void === "boolean") &&
    Object.keys(tile).length === 2 + Number(tile.hole !== undefined) + Number(tile.void !== undefined);
}

// A positive integer repeats the preceding tile. The file format always keeps full tiles.
function packTiles(tiles: unknown[], size: number) {
  if ((size !== LOCAL_SIZE && size !== MEETING_SIZE) || tiles.length !== size * size) return tiles;
  const packed: (Tile | number)[] = [];
  let previous: Tile | undefined, repeats = 0;
  for (const tile of tiles) {
    if (!repeatableTile(tile)) return tiles;
    if (previous && tile.height === previous.height && tile.surface === previous.surface &&
        tile.hole === previous.hole && tile.void === previous.void) {
      repeats++;
    } else {
      if (repeats) packed.push(repeats);
      packed.push(tile);
      previous = tile;
      repeats = 0;
    }
  }
  if (repeats) packed.push(repeats);
  return packed;
}

function unpackTiles(tiles: unknown[], size: number) {
  if (!tiles.some(tile => typeof tile === "number")) return tiles;
  if (size !== LOCAL_SIZE && size !== MEETING_SIZE) throw Error("지형 데이터가 올바르지 않습니다.");
  const count = size * size, expanded: Tile[] = [];
  for (const entry of tiles) {
    if (typeof entry === "number") {
      const previous = expanded.at(-1);
      if (!previous || !Number.isSafeInteger(entry) || entry < 1 || entry > count - expanded.length) throw Error("지형 데이터가 올바르지 않습니다.");
      for (let i = 0; i < entry; i++) expanded.push({...previous});
    } else {
      if (expanded.length >= count || !repeatableTile(entry)) throw Error("지형 데이터가 올바르지 않습니다.");
      expanded.push(entry);
    }
  }
  if (expanded.length !== count) throw Error("지형 데이터가 올바르지 않습니다.");
  return expanded;
}

type WireWorld = {size: number; terrain?: {tiles?: unknown[]}};
function mapWorldTiles(message: unknown, transform: (tiles: unknown[], size: number) => unknown[]) {
  const packet = message as {type?:string; world?:WireWorld; view?:{world?:WireWorld; ownWorld?:WireWorld}};
  const map = (world?: WireWorld) => {
    if (!Array.isArray(world?.terrain?.tiles)) return world;
    const tiles = transform(world.terrain.tiles, world.size);
    return tiles === world.terrain.tiles ? world : {...world, terrain:{...world.terrain, tiles}};
  };
  if (packet?.type === "state" && packet.view) {
    const world = map(packet.view.world), ownWorld = map(packet.view.ownWorld);
    if (world === packet.view.world && ownWorld === packet.view.ownWorld) return message;
    return {...packet, view:{...packet.view, world, ownWorld}};
  }
  if (packet?.world && (packet.type === "publish" || packet.type === "import" || packet.type === "error")) return {...packet, world:map(packet.world)};
  return message;
}

// Each WebSocket owns a fresh cache; reconnects send their media again.
export function createMeetingCodec(compactTerrain = false) {
  const outgoing = new Map<string, string>(), incoming = new Map<string, string>();
  let sequence = 0, incomingBytes = 0, outgoingBytes = 0;
  const encode = (message: unknown): string[] => {
    const type = (message as {type?:string}).type ?? "";
    if (CONTROL_MESSAGES.has(type)) return [JSON.stringify(message)];
    const media: string[] = [];
    const pending = new Map<string, string>();
    let addedBytes = 0;
    const snapshot = ["state", "publish", "import"].includes(type);
    const used = new Set<string>();
    const payload = JSON.stringify(compactTerrain ? mapWorldTiles(message, packTiles) : message, (key, value) => {
      if (!MEDIA_KEYS.has(key) || typeof value !== "string" || !/^data:(image|audio)\//.test(value)) return value;
      used.add(value);
      let id = outgoing.get(value) ?? pending.get(value);
      if (!id) {
        addedBytes += value.length;

        id = `${PREFIX}${++sequence}`;
        pending.set(value, id);
        media.push(JSON.stringify({ type: "media", id, data: value }));
      }
      return id;
    });
    const dropped: string[] = [];
    const removed = snapshot ? [...outgoing].filter(([data]) => !used.has(data)) : [];
    const retainedBytes = outgoingBytes - removed.reduce((sum,[data]) => sum + data.length, 0);
    if (retainedBytes + addedBytes > MAX_MEDIA_BYTES) throw Error("현재 재료 용량이 너무 큽니다. 사용하지 않는 재료를 삭제해 주세요.");
    for (const [data,id] of removed) { outgoing.delete(data); dropped.push(id); }
    outgoingBytes = retainedBytes;
    for (const [data,id] of pending) outgoing.set(data,id);
    outgoingBytes += addedBytes;
    return [...(dropped.length ? [JSON.stringify({type:"media-drop",ids:dropped})] : []), ...media,payload];
  };
  const decode = <T>(raw: string): T | null => {
    const message = JSON.parse(raw);
    if (CONTROL_MESSAGES.has(message?.type)) return message as T;
    if (message?.type === "media-drop") {
      if (!Array.isArray(message.ids) || message.ids.length > 10000 || message.ids.some((id: unknown) => typeof id !== "string")) throw Error("잘못된 캐시 갱신입니다.");
      for (const id of message.ids) { const data = incoming.get(id); if (data !== undefined) { incomingBytes -= data.length; incoming.delete(id); } }
      return null;
    }
    if (message?.type === "media") {
      if (typeof message.id !== "string" || !/^whistle-media:\d{1,8}$/.test(message.id) ||
        typeof message.data !== "string" || !/^data:(image|audio)\//.test(message.data)) throw Error("재료 데이터를 읽을 수 없습니다.");
      const previous = incoming.get(message.id);
      if (previous !== undefined) {
        if (previous !== message.data) throw Error("재료 데이터가 일치하지 않습니다.");
        return null;
      }
      if (incomingBytes + message.data.length > MAX_MEDIA_BYTES) throw Error("재료 용량이 너무 큽니다.");
      incomingBytes += message.data.length;
      incoming.set(message.id,message.data);
      return null;
    }
    const resolve = (value: unknown, key = ""): unknown => {
      if (MEDIA_KEYS.has(key) && typeof value === "string" && value.startsWith(PREFIX)) {
        const media = incoming.get(value);
        if (media === undefined) throw Error("재료를 받지 못했습니다. 다시 접속해 주세요.");
        return media;
      }
      if (Array.isArray(value)) return value.map(item => resolve(item));
      if (value && typeof value === "object") for (const [name,child] of Object.entries(value))
        (value as Record<string,unknown>)[name] = resolve(child,name);
      return value;
    };
    return mapWorldTiles(resolve(message), (tiles, size) => {
      const expanded = unpackTiles(tiles, size);
      if (message?.type === "state" && expanded !== tiles) compactTerrain = true;
      return expanded;
    }) as T;
  };
  return { encode, decode };
}
