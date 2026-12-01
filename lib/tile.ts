import type { Tile, Surface } from "./terrain.ts";

export const MIN_HEIGHT = -5;
export const MAX_HEIGHT = 5;
export const LEGACY_MAX_HEIGHT = 6;
export type TerrainTool = "surface" | "raise" | "lower" | "hole" | "erase";

export function stepTileHeight(height: number, tool: "raise" | "lower") {
  if (tool === "raise") return height < MAX_HEIGHT ? height + 1 : height;
  return height > MIN_HEIGHT ? height - 1 : height;
}

export function groundTileHeight(tile?: Tile) {
  return tile?.surface === "slick" ? Math.min(0, tile.height) : tile?.height ?? 0;
}

export function isHole(tile?: { height: number; hole?: boolean }) {
  return !!tile && (tile.hole ?? tile.height === -1);
}

export function isVoid(tile?: { void?: boolean }) {
  return tile?.void === true;
}

export function isGap(tile?: Tile) {
  return isVoid(tile) || isHole(tile);
}

export function editTile(tile: Tile, tool: TerrainTool, surface: Surface): Tile {
  if (tool === "erase") return { height: 0, surface: "plain", void: true };
  if (isVoid(tile)) {
    if (tool !== "surface") return tile;
    return { height: 0, surface, hole: false };
  }
  const hole = isHole(tile);
  const height = hole && tile.hole === undefined ? 0 : tile.height;
  if (tool === "hole") return { ...tile, height, hole: !hole };
  if (tool === "surface") return { height, surface: !hole && tile.surface === surface ? "plain" : surface, hole: false };
  if (hole) return tile;
  const nextHeight = stepTileHeight(height, tool);
  return nextHeight === height ? tile : { ...tile, height: nextHeight, hole: false };
}
