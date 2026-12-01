import { uid, type Asset, type World } from "./world.ts";
import { contentKind, MAX_LIBRARY_SIZE, MAX_CONTENT_COUNT, type ContentKind } from "./content-limits.ts";
import { isGap } from "./tile.ts";

export const WORKSHOP_MATERIAL_LIMIT = 6;
export const TURN_HINT = "배치는 내 차례에 할 수 있어요. 편집은 언제든 할 수 있어요.";
const kinds: ContentKind[] = ["text", "image", "sound"];
const names = { text: "텍스트", image: "이미지", sound: "사운드" };
const PREFERRED_SYMBOL_DISTANCE = 3;
const MIN_SYMBOL_DISTANCE = 2;

export function emptySymbol(asset?: Asset) {
  return !!asset?.prompt && !contentKind(asset);
}

function limitEmptySymbols(world: World) {
  const state = world.workshop;
  if (!state) return false;
  const empty = world.assets.filter(a => emptySymbol(a) && !a.prompt?.reward);
  const keep = empty.find(a => a.prompt?.title) ?? empty.find(a => world.objects.some(o => o.asset === a.id)) ?? empty[0];
  if (keep) {
    const removed = new Set(empty.filter(a => a.id !== keep.id).map(a => a.id));
    if (removed.size) {
      world.assets = world.assets.filter(a => !removed.has(a.id));
      world.objects = world.objects.filter(o => !removed.has(o.asset));
      world.rules = world.rules.filter(r => ![r.subject, r.source, r.replacement].some(id => removed.has(id)));
    }
    state.next = (kinds.indexOf(keep.prompt!.kind) + 1) % kinds.length;
    if (!world.objects.some(o => o.asset === keep.id)) {
      state.pending = [{ ...keep.prompt!, x: Math.max(0, world.start.x - 1), z: Math.max(0, world.start.z - 1) }];
      return false;
    }
    state.pending = [];
    return true;
  }
  state.pending.splice(1);
  return false;
}

type PromptSite = NonNullable<World["workshop"]>["pending"][number] & {reward?:true};

function placePrompt(world: World, pending: PromptSite, waiting?: Asset) {
  const state = world.workshop!;
  const authored = world.assets.filter(a => !a.received && (contentKind(a) || emptySymbol(a))).length;
  if ((!waiting && (authored >= WORKSHOP_MATERIAL_LIMIT || world.assets.length >= MAX_LIBRARY_SIZE)) || world.objects.length >= 250) return false;
  const distanceSquared = (a: { x: number; z: number }, b: { x: number; z: number }) => (a.x - b.x) ** 2 + (a.z - b.z) ** 2;
  const floors = Array.from({ length: world.size ** 2 }, (_, i) => ({ x: i % world.size, z: Math.floor(i / world.size) }))
    .filter(p => world.terrain?.tiles[p.z * world.size + p.x] && !isGap(world.terrain.tiles[p.z * world.size + p.x]) &&
      !(p.x === world.start.x && p.z === world.start.z))
    .sort((a, b) => distanceSquared(a, pending) - distanceSquared(b, pending) || a.z - b.z || a.x - b.x);
  const findFloor = (distance: number) => floors.find(p => world.objects.every(o => distanceSquared(p, o) >= distance ** 2));
  const nearest = findFloor(PREFERRED_SYMBOL_DISTANCE) ?? findFloor(MIN_SYMBOL_DISTANCE);
  if (!nearest) return false;
  let id = waiting?.id;
  if (!id) {
    do { id = `workshop-${state.id}-${++state.serial}`; } while (world.assets.some(a => a.id === id) || world.objects.some(o => o.id === `${id}-site`));
    world.assets.push({ id, name: pending.title ? "장면 제목" : names[pending.kind], shape: pending.kind === "text" ? "cone" : "sphere",
      color: "#777777", solid: false, prompt: { kind: pending.kind, ...(pending.title ? { title: true } : {}), ...(pending.reward ? {reward:true} : {}) } });
  }
  const { x, z } = nearest;
  const siteId = world.objects.some(o => o.id === `${id}-site`) ? uid() : `${id}-site`;
  world.objects.push({ id: siteId, asset: id, x, z, rotation: 0, scale: 1 });
  return true;
}

export function refillSymbols(world: World) {
  const state = world.workshop;
  if (!state) return;
  if (!limitEmptySymbols(world) && state.pending.length) {
    const pending = state.pending[0];
    if (placePrompt(world,pending,world.assets.find(a => emptySymbol(a) && !a.prompt?.reward))) {
      state.pending = [];
      state.next = (kinds.indexOf(pending.kind) + 1) % kinds.length;
    }
  }
  const rewards = state.growth?.pending;
  while (rewards?.length) {
    const cell = rewards[0];
    if (!placePrompt(world, {kind:kinds[state.serial % kinds.length], x:cell % world.size, z:Math.floor(cell / world.size), reward:true})) break;
    rewards.shift();
  }
}

function connectedFloor(size: number, floors: Set<number>, start: number) {
  const visited = new Set<number>();
  if (!floors.has(start)) return visited;
  const queue = [start];
  visited.add(start);
  for (let i=0; i<queue.length; i++) {
    const cell = queue[i], x = cell % size;
    for (const next of [x > 0 ? cell-1 : -1, x+1 < size ? cell+1 : -1, cell-size, cell+size]) {
      if (!floors.has(next) || visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return visited;
}

function initialGrowth(world: World) {
  const start = world.start.z * world.size + world.start.x;
  const floors = new Set(world.terrain?.tiles.flatMap((tile,i) => isGap(tile) ? [] : [i]) ?? []);
  const seen = [...floors];
  for (const cell of connectedFloor(world.size,floors,start)) floors.delete(cell);
  const islands: number[][] = [];
  while (floors.size) {
    const island = connectedFloor(world.size,floors,floors.values().next().value!);
    islands.push([...island]);
    for (const cell of island) floors.delete(cell);
  }
  return {seen,islands,remainder:0,pending:[] as number[]};
}

export function awardFloorSymbols(before: World, world: World) {
  const state = world.workshop, tiles = world.terrain?.tiles, previous = before.terrain?.tiles;
  if (!state || !tiles || !previous) return;
  const added = tiles.flatMap((tile,i) => !isGap(tile) && isGap(previous[i]) ? [i] : []);
  if (!added.length) return;
  const start = world.start.z * world.size + world.start.x;
  const growth = state.growth ??= initialGrowth(before);
  const seen = new Set(growth.seen);
  for (const cell of added) {
    if (seen.has(cell)) continue;
    growth.seen.push(cell);
    growth.remainder++;
    if (growth.remainder === 3) {
      growth.remainder = 0;
      growth.pending.push(cell);
    }
  }
  const floors = new Set(tiles.flatMap((tile,i) => isGap(tile) ? [] : [i]));
  const reachable = connectedFloor(world.size,floors,start);
  growth.islands = growth.islands.filter(island => {
    const reached = island.find(cell => reachable.has(cell));
    if (reached === undefined) return true;
    growth.pending.push(reached);
    return false;
  });
}

export function gateSymbol(world: World, gate: string, x: number, z: number, awarded?: Asset): World {
  const state = world.workshop;
  if (!state || state.lastGate === gate) return world;
  const next = {...world, workshop: {...state, lastGate: gate}};
  const tile = world.terrain?.tiles[z * world.size + x];
  const siteId = `${gate}-bonus`;
  if (!tile || isGap(tile) || world.objects.length >= 250 || world.objects.some(o => o.id === siteId || (o.x === x && o.z === z))) return next;

  const authored = world.assets.filter(a => !a.received && (emptySymbol(a) || contentKind(a)));
  const kind = kinds[state.serial % kinds.length];
  const id = awarded?.id ?? `bonus-${gate}`;
  let asset = world.assets.find(a => a.id === id);
  if (!asset && authored.length < WORKSHOP_MATERIAL_LIMIT && world.assets.length < MAX_LIBRARY_SIZE) {
    asset = awarded ?? {id, name:names[kind], shape:kind === "text" ? "cone" : "sphere",
      color:"#777777", solid:false, prompt:{kind, reward:true}};
    next.assets = [...world.assets,asset];
  }
  if (!asset) {
    const kindsById = new Map(world.assets.map(a => [a.id,contentKind(a)]));
    asset = authored.find(a => emptySymbol(a) && !a.prompt?.title) ?? authored.find(a => {
      const type = contentKind(a);
      return type && !a.prompt?.title && world.objects.filter(o => kindsById.get(o.asset) === type).length < MAX_CONTENT_COUNT;
    });
  }
  if (asset) next.objects = [...world.objects,{id:siteId, asset:asset.id, x, z, rotation:0, scale:1}];
  return next;
}

export function syncGateSymbol(world: World, source: World): World {
  const gate = source.workshop?.lastGate;
  if (!gate || !world.workshop || world.workshop.id !== source.workshop?.id || world.workshop.lastGate === gate) return world;
  const placed = source.objects.find(o => o.id === `${gate}-bonus`);
  if (placed) return gateSymbol(world,gate,placed.x,placed.z,source.assets.find(a => a.id === placed.asset));
  return {...world,workshop:{...world.workshop,lastGate:gate}};
}

export function initializeWorkshop(world: World) {
  if (!world.workshop) {
    world.workshop = { id: uid(), serial: 0, next: 0, pending: [{ kind: "text", title: true,
      x: Math.max(0, world.start.x - 1), z: Math.max(0, world.start.z - 1) }] };
  }
  world.workshop.growth ??= initialGrowth(world);
  refillSymbols(world);
  return world;
}

export function completeSymbol(world: World, previous: Asset, objectId?: string) {
  const current = world.assets.find(a => a.id === previous.id);
  if (previous.prompt?.title && current?.text?.trim()) world.title = current.text.trim().slice(0, 60);
  if (!world.workshop || !emptySymbol(previous) || previous.prompt?.reward || !contentKind(current)) return;
  const place = world.objects.find(o => o.id === objectId && o.asset === previous.id) ?? world.objects.find(o => o.asset === previous.id);
  const point = place ?? world.start;
  const kind = kinds[(kinds.indexOf(previous.prompt!.kind) + 1) % kinds.length];
  world.workshop.pending = [{ kind, x: point.x, z: point.z }];
  refillSymbols(world);
}

function sameTerrain(a: World["terrain"], b: World["terrain"]) {
  if (!a || !b) return a === b;
  return a.seed === b.seed && a.generatorVersion === b.generatorVersion && !!a.floating === !!b.floating &&
    a.patterns.stairs === b.patterns.stairs && a.patterns.bridge === b.patterns.bridge && a.patterns.canopy === b.patterns.canopy &&
    a.tiles.length === b.tiles.length && a.tiles.every((tile,i) => {
      const other = b.tiles[i];
      return tile.height === other.height && tile.surface === other.surface && !!tile.void === !!other.void && !!tile.hole === !!other.hole;
    });
}

// Rebuild permitted automatic additions rather than trusting positions supplied off-turn.
export function isContentEdit(before: World, after: World) {
  if (before.size !== after.size || before.start.x !== after.start.x || before.start.z !== after.start.z ||
      !sameTerrain(before.terrain,after.terrain)) return false;
  const expected: World = { ...before, assets: [...before.assets], objects: [...before.objects],
    ...(before.workshop ? { workshop: structuredClone(before.workshop) } : {}) };
  if (expected.workshop && !expected.workshop.growth && after.workshop?.growth) expected.workshop.growth = initialGrowth(before);
  limitEmptySymbols(expected);
  const originalAssets = expected.assets;
  expected.assets = after.assets.filter(a => originalAssets.some(b => b.id === a.id) || a.received).map(a => ({ ...a }));
  if (originalAssets.some(a => !expected.assets.some(b => b.id === a.id))) return false;
  for (let i = 0; i < expected.assets.length; i++) {
    const asset = originalAssets.find(a => a.id === expected.assets[i].id) ?? expected.assets[i];
    const next = after.assets.find(a => a.id === asset.id);
    if (!next) return false;
    if (JSON.stringify(asset.prompt) !== JSON.stringify(next.prompt) || !!asset.received !== !!next.received) return false;
    if (emptySymbol(asset) && contentKind(next) && contentKind(next) !== asset.prompt!.kind) return false;
    expected.assets[i] = { ...next };
    completeSymbol(expected, asset);
  }
  refillSymbols(expected);
  const layout = (w: World) => w.objects.map(o => [o.id, o.asset, o.x, o.z, o.rotation]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  if (JSON.stringify(layout(expected)) !== JSON.stringify(layout(after)) || JSON.stringify(expected.rules) !== JSON.stringify(after.rules) ||
      JSON.stringify(expected.workshop) !== JSON.stringify(after.workshop)) return false;
  return after.assets.every(a => expected.assets.some(e => e.id === a.id &&
    (before.assets.some(b => b.id === a.id) || a.received || JSON.stringify(a) === JSON.stringify(e))));
}
