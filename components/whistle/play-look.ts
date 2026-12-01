type LookControls = {
  enabled: () => boolean;
  rotate: (dx: number, dy: number) => void;
  tap: (x: number, y: number, bounds: DOMRect) => void;
  onUnlock: () => void;
};

export function attachPlayLook(canvas: HTMLCanvasElement, controls: LookControls) {
  let press: { id: number; x: number; y: number; lastX: number; lastY: number; time: number; moved: boolean } | null = null;
  let hover: { x: number; y: number } | null = null;
  let usingCursor = false;
  let wasLocked = false;
  const locked = () => document.pointerLockElement === canvas;
  const reset = () => { press = null; hover = null; };

  function down(e: PointerEvent) {
    if (e.button !== 0 || press || locked() || !controls.enabled()) return;
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, lastX: e.clientX, lastY: e.clientY, time: performance.now(), moved: false };
    canvas.setPointerCapture(e.pointerId);
  }
  function move(e: PointerEvent) {
    if (locked() || !controls.enabled()) return;
    const gesture = press?.id === e.pointerId ? press : null;
    if (gesture && Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) > 8) gesture.moved = true;
    if (e.pointerType === "mouse") {
      if (hover && !usingCursor) controls.rotate(e.clientX - hover.x, e.clientY - hover.y);
      hover = { x: e.clientX, y: e.clientY };
    } else if (gesture?.moved) {
      controls.rotate(e.clientX - gesture.lastX, e.clientY - gesture.lastY);
      gesture.lastX = e.clientX;
      gesture.lastY = e.clientY;
    }
  }
  function leave(e: PointerEvent) {
    if (e.pointerType === "mouse") hover = null;
  }
  async function up(e: PointerEvent) {
    if (press?.id !== e.pointerId) return;
    const tapped = e.type === "pointerup" && !press.moved &&
      Math.hypot(e.clientX - press.x, e.clientY - press.y) <= 8 && performance.now() - press.time < 450;
    press = null;
    if (!tapped || !controls.enabled() || locked()) return;
    if (e.pointerType !== "mouse" || !usingCursor) controls.tap(e.clientX, e.clientY, canvas.getBoundingClientRect());
    if (e.pointerType === "mouse") {
      usingCursor = false;
      try {
        await canvas.requestPointerLock?.();
      } catch {
        // Keep mouse look within the canvas if the browser denies capture.
      }
    }
  }
  function lockedMove(e: MouseEvent) {
    if (locked() && controls.enabled()) controls.rotate(e.movementX, e.movementY);
  }
  function lockedDown(e: MouseEvent) {
    if (!locked() || !controls.enabled() || e.button !== 0) return;
    const bounds = canvas.getBoundingClientRect();
    controls.tap(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2, bounds);
  }
  function lockChanged() {
    const active = locked();
    if (wasLocked && !active) {
      usingCursor = true;
      controls.onUnlock();
    }
    wasLocked = active;
    reset();
  }
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  canvas.addEventListener("pointerdown", down, options);
  canvas.addEventListener("pointermove", move, options);
  canvas.addEventListener("pointerleave", leave, options);
  canvas.addEventListener("pointerup", up, options);
  canvas.addEventListener("pointercancel", up, options);
  canvas.addEventListener("lostpointercapture", up, options);
  canvas.addEventListener("mousedown", lockedDown, options);
  document.addEventListener("mousemove", lockedMove, options);
  document.addEventListener("pointerlockchange", lockChanged, options);
  return {
    reset,
    dispose() {
      listeners.abort();
      if (locked()) document.exitPointerLock();
    },
  };
}
