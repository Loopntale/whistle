import * as THREE from "three";

export function makeSoundLights() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d")!;
  const glow = context.createRadialGradient(16, 16, 0, 16, 16, 16);
  glow.addColorStop(0, "#fffbd0");
  glow.addColorStop(.27, "#fff783");
  glow.addColorStop(.48, "#f6ed66");
  glow.addColorStop(.55, "rgba(90, 82, 29, .96)");
  glow.addColorStop(.68, "rgba(90, 82, 29, .9)");
  glow.addColorStop(.73, "rgba(250, 239, 100, .35)");
  glow.addColorStop(1, "rgba(250, 239, 100, 0)");
  context.fillStyle = glow;
  context.fillRect(0, 0, 32, 32);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const lights = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({
    map: texture, size: 12, sizeAttenuation: false, transparent: true,
    depthWrite: false, fog: false, toneMapped: false,
  }));
  lights.name = "placed-sound-lights";
  lights.frustumCulled = false;
  lights.renderOrder = 10;

  function sync(positions: THREE.Vector3[]) {
    lights.visible = positions.length > 0;
    if (!lights.visible) return;
    const buffer = lights.geometry.getAttribute("position");
    if (buffer && buffer.count < positions.length) {
      lights.geometry.dispose();
      lights.geometry = new THREE.BufferGeometry();
    }
    lights.geometry.setFromPoints(positions);
    lights.geometry.setDrawRange(0, positions.length);
  }
  return { lights, sync };
}
