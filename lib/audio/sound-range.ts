export const MIN_SOUND_RADIUS = 1;
export const MAX_SOUND_RADIUS = 6;

export function soundRadius(radius = MIN_SOUND_RADIUS) {
  return Math.min(MAX_SOUND_RADIUS, Math.max(MIN_SOUND_RADIUS, Math.round(radius)));
}
