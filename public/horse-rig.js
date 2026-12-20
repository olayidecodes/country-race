// Racehorse + jockey: loads the two static meshes, skins the horse to a skeleton
// at load time and drives it with a hand-keyed transverse gallop.
//
// Space: metres, y up, horse faces +z. Joint positions below are measured on the
// rest pose, in which the left and right legs stand at different angles, so the
// gait is keyed in absolute leg angles and converted to bone rotations.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const D = Math.PI / 180;


// ── Skeleton (z, y in the side view; x only for the legs) ─────────────
const J = {
  pelvis: [-0.38, 1.34], spine: [0.02, 1.32], chest: [0.42, 1.34],
  neck1: [0.58, 1.42], neck2: [0.90, 1.70], head: [1.20, 1.97], nose: [1.50, 1.64],
  tail1: [-0.80, 1.48], tail2: [-0.84, 1.12], tail3: [-0.92, 0.75], tailEnd: [-0.95, 0.35],
};
// hip/shoulder, stifle/elbow, hock/knee, fetlock, toe
const LEGS = {
  HR: { x: -0.17, hind: true,  p: [[-0.60, 1.26], [-0.56, 0.98], [-0.78, 0.65], [-0.81, 0.18], [-0.75, 0.02]] },
  HL: { x:  0.17, hind: true,  p: [[-0.52, 1.26], [-0.46, 0.98], [-0.56, 0.67], [-0.51, 0.18], [-0.41, 0.04]] },
  FR: { x: -0.15, hind: false, p: [[ 0.56, 1.24], [ 0.57, 0.96], [ 0.59, 0.58], [ 0.59, 0.18], [ 0.68, 0.02]] },
  FL: { x:  0.15, hind: false, p: [[ 0.48, 1.24], [ 0.48, 0.94], [ 0.38, 0.58], [ 0.33, 0.18], [ 0.37, 0.04]] },
};
// Influence radius of each bone (how far its flesh reaches from the bone line).
const R = { pelvis: 0.33, spine: 0.34, chest: 0.33, neck1: 0.22, neck2: 0.16, head: 0.15, tail: 0.09,
            thigh: 0.20, gaskin: 0.10, hcannon: 0.06, upperarm: 0.17, forearm: 0.09, fcannon: 0.06, pastern: 0.07 };

// ── Gait keys: [phase, angle°] from straight down, + = forward ───────
// Phase 0 is that leg's touchdown; it carries weight until about 0.26.
const GAIT = {
  fore: [
    [[0, 12], [0.12, 2], [0.26, -12], [0.45, -6], [0.65, 14], [0.85, 22]],
    [[0, 36], [0.12, 2], [0.26, -36], [0.40, -18], [0.60, 34], [0.80, 62], [0.92, 50]],
    [[0, 33], [0.12, 0], [0.26, -42], [0.40, -108], [0.60, -70], [0.80, 12], [0.92, 42]],
    [[0, 46], [0.12, 52], [0.26, -24], [0.40, -140], [0.60, -110], [0.80, -10], [0.92, 44]],
  ],
  hind: [
    [[0, 48], [0.12, 24], [0.26, -6], [0.40, 0], [0.60, 34], [0.80, 58], [0.92, 58]],
    [[0, -4], [0.12, -28], [0.26, -52], [0.40, -76], [0.60, -64], [0.80, -30], [0.92, -8]],
    [[0, 34], [0.12, 2], [0.26, -38], [0.40, -70], [0.60, -38], [0.80, 16], [0.92, 38]],
    [[0, 46], [0.12, 48], [0.26, -28], [0.40, -112], [0.60, -86], [0.80, 2], [0.92, 46]],
  ],
};
// Transverse gallop footfall: hind, hind, fore, lead fore, then suspension.
const TOUCH = { HL: 0, HR: 0.12, FL: 0.34, FR: 0.47 };

const ang = (a, b) => Math.atan2(b[0] - a[0], a[1] - b[1]);      // angle of a→b from straight down
function periodic(keys) {                                          // Catmull-Rom through cyclic keys → table
  const n = keys.length, N = 64, out = new Float32Array(N + 1);
  for (let k = 0; k <= N; k++) {
    const p = (k / N) % 1;
    let i = n - 1; for (let j = 0; j < n; j++) if (keys[j][0] <= p) i = j;
    const at = j => { const w = Math.floor(j / n), q = keys[((j % n) + n) % n]; return [q[0] + w, q[1]]; };
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    const h = c[0] - b[0], t = (p - b[0]) / h;
    const m1 = ((c[1] - a[1]) / (c[0] - a[0])) * h, m2 = ((d[1] - b[1]) / (d[0] - b[0])) * h;
    const t2 = t * t, t3 = t2 * t;
    out[k] = ((2 * t3 - 3 * t2 + 1) * b[1] + (t3 - 2 * t2 + t) * m1 + (-2 * t3 + 3 * t2) * c[1] + (t3 - t2) * m2) * D;
  }
  return ph => { const x = (((ph % 1) + 1) % 1) * N, i = x | 0; return out[i] + (out[Math.min(i + 1, N)] - out[i]) * (x - i); };
}
const CURVES = { fore: GAIT.fore.map(periodic), hind: GAIT.hind.map(periodic) };

// ── Bones ─────────────────────────────────────────────────────────────
// Every bone: name, parent, bind position, end point, influence radius, side.
function boneTable() {
  const T = [];
  const add = (name, parent, a, b, r, x = 0) => T.push({ name, parent, x, a, b, r });
  add('pelvis', null, J.pelvis, J.tail1, R.pelvis);
  add('spine', 'pelvis', J.spine, J.pelvis, R.spine);
  add('chest', 'spine', J.chest, J.spine, R.chest);
  add('neck1', 'chest', J.neck1, J.neck2, R.neck1);
  add('neck2', 'neck1', J.neck2, J.head, R.neck2);
  add('head', 'neck2', J.head, J.nose, R.head);
  add('tail1', 'pelvis', J.tail1, J.tail2, R.tail);
  add('tail2', 'tail1', J.tail2, J.tail3, R.tail);
  add('tail3', 'tail2', J.tail3, J.tailEnd, R.tail);
  for (const [k, L] of Object.entries(LEGS)) {
    const rr = L.hind ? [R.thigh, R.gaskin, R.hcannon, R.pastern] : [R.upperarm, R.forearm, R.fcannon, R.pastern];
    for (let i = 0; i < 4; i++) add(k + i, i ? k + (i - 1) : (L.hind ? 'pelvis' : 'chest'), L.p[i], L.p[i + 1], rr[i], L.x);
  }
  return T;
}
const BONES = boneTable();
const INDEX = new Map(BONES.map((b, i) => [b.name, i]));

function skinGeometry(g) {
  const P = g.attributes.position, n = P.count;
  const si = new Uint16Array(n * 4), sw = new Float32Array(n * 4);
  const d = new Float32Array(BONES.length), col = new Float32Array(n * 3).fill(1);
  for (let v = 0; v < n; v++) {
    const x = P.getX(v), y = P.getY(v), z = P.getZ(v);
    BONES.forEach((b, i) => {
      const dz = b.b[0] - b.a[0], dy = b.b[1] - b.a[1];
      const t = Math.min(1, Math.max(0, ((z - b.a[0]) * dz + (y - b.a[1]) * dy) / (dz * dz + dy * dy)));
      const ez = z - b.a[0] - dz * t, ey = y - b.a[1] - dy * t, ex = x - b.x;
      let q = Math.sqrt(ex * ex + ey * ey + ez * ez) / b.r;
      if (b.x && x * b.x < 0) q += 1.5 + Math.abs(x) * 12;       // never pull on the opposite leg
      if (b.name.startsWith('tail') && z > -0.62) q += (z + 0.62) * 25;
      if (!b.x && !b.name.startsWith('tail') && y < 0.85) q += (0.85 - y) * 12;   // trunk stays out of the legs
      d[i] = 1 / (Math.pow(q, 5) + 0.02);
    });
    const top = [...d.keys()].sort((a, b) => d[b] - d[a]).slice(0, 4);
    const s = top.reduce((a, i) => a + d[i], 0);
    const tail = top.reduce((a, i) => a + (BONES[i].name.startsWith('tail') ? d[i] / s : 0), 0);
    col.fill(1 - 0.86 * tail, v * 3, v * 3 + 3);                 // baked-in highlights on the tail read as white
    top.forEach((i, k) => { si[v * 4 + k] = i; sw[v * 4 + k] = d[i] / s; });
  }
  g.setAttribute('skinIndex', new THREE.BufferAttribute(si, 4));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('skinWeight', new THREE.BufferAttribute(sw, 4));
}

function makeBones() {
  const bones = BONES.map(b => { const o = new THREE.Bone(); o.name = b.name; return o; });
  BONES.forEach((b, i) => {
    const o = bones[i];
    if (b.parent) {
      const p = BONES[INDEX.get(b.parent)];
      o.position.set(b.x - p.x, b.a[1] - p.a[1], b.a[0] - p.a[0]);
      bones[INDEX.get(b.parent)].add(o);
    } else o.position.set(b.x, b.a[1], b.a[0]);
  });
  return bones;
}

// ── Pose ──────────────────────────────────────────────────────────────
// A bone angle change of +a swings its lower end forward, i.e. rotation.x = -a.
const bodyPitch = (ph, amp) => (-4.5 * Math.cos((ph - 0.12) * 2 * Math.PI)) * D * amp;
export function poseLegs(ph, amp, out) {
  for (const [k, L] of Object.entries(LEGS)) {
    const C = L.hind ? CURVES.hind : CURVES.fore;
    for (let i = 0; i < 4; i++) {
      const rest = ang(L.p[i], L.p[i + 1]);
      out[k + i] = rest + (C[i](ph - TOUCH[k]) - rest) * amp;
    }
  }
  return out;
}
// Height to lift the body so the lowest hoof just meets the ground.
function lowestHoof(ph, amp, tmp) {
  poseLegs(ph, amp, tmp);
  const pitch = bodyPitch(ph, amp);
  let lo = Infinity;
  for (const [k, L] of Object.entries(LEGS)) {
    const dz = L.p[0][0] - J.pelvis[0], dy = L.p[0][1] - J.pelvis[1];
    let y = J.pelvis[1] + dy * Math.cos(pitch) - dz * Math.sin(pitch);
    for (let i = 0; i < 4; i++) y -= Math.hypot(L.p[i + 1][0] - L.p[i][0], L.p[i + 1][1] - L.p[i][1]) * Math.cos(tmp[k + i]);
    lo = Math.min(lo, y);
  }
  return lo;
}
const LIFT = (() => {                                            // [amp step][phase step]
  const A = 8, N = 48, tab = [], tmp = {};
  for (let a = 0; a <= A; a++) {
    const raw = Array.from({ length: N }, (_, i) => -lowestHoof(i / N, a / A, tmp) + 0.02);
    const sm = raw.map((_, i) => { let s = 0, w = 0; for (let k = -3; k <= 3; k++) { const q = 4 - Math.abs(k); s += raw[(i + k + N) % N] * q; w += q; } return s / w; });
    tab.push(sm);
  }
  return (ph, amp) => {
    const x = (((ph % 1) + 1) % 1) * N, i = x | 0, f = x - i, a = Math.min(amp, 1) * A, j = Math.min(a | 0, A - 1), g = a - j;
    const row = r => tab[r][i % N] * (1 - f) + tab[r][(i + 1) % N] * f;
    return row(j) * (1 - g) + row(j + 1) * g;
  };
})();

export class Horse {
  constructor(kit, { coat, silks, clothTex = null }) {
    this.group = new THREE.Group();
    this.bones = makeBones();
    this.b = Object.fromEntries(this.bones.map(b => [b.name, b]));
    this.material = kit.horseMaterial(coat);
    const mesh = this.mesh = new THREE.SkinnedMesh(kit.horseGeo, this.material);
    mesh.add(this.bones[0]);
    mesh.updateMatrixWorld(true);
    mesh.bind(new THREE.Skeleton(this.bones));
    mesh.castShadow = true; mesh.receiveShadow = true; mesh.frustumCulled = false;
    this.group.add(mesh);
    // jockey and tack ride on the spine bone
    this.rider = new THREE.Group();
    this.rider.position.set(0, -J.spine[1], -J.spine[0]);
    this.b.spine.add(this.rider);
    this.jockeyMat = kit.jockeyMaterial(silks);
    this.jockey = new THREE.Mesh(kit.jockeyGeo, this.jockeyMat);
    this.jockey.castShadow = true; this.jockey.receiveShadow = true;
    this.jockey.position.set(0, 1.17, 0.08);                  // boots at stirrup height
    this.jockeyRoot = new THREE.Group(); this.jockeyRoot.add(this.jockey);
    this.rider.add(this.jockeyRoot);
    const tack = new THREE.MeshStandardMaterial({ color: 0x1c130e, roughness: 0.45 });
    const saddle = new THREE.Mesh(new THREE.SphereGeometry(1, 18, 10), tack);
    saddle.scale.set(0.17, 0.045, 0.26); saddle.position.set(0, 1.585, 0.02); saddle.castShadow = true;
    this.clothMat = new THREE.MeshStandardMaterial({ map: clothTex, color: clothTex ? 0xffffff : silks, roughness: 0.75, side: THREE.DoubleSide });
    this.rider.add(saddle, ...kit.clothGeos.map(g => { const m = new THREE.Mesh(g, this.clothMat); m.receiveShadow = true; return m; }));
    this.tackMat = tack;
    this.phase = Math.random(); this.amp = 0; this._a = {};
  }
  // speed in m/s of the world; boost 0..1 adds drive
  update(dt, speed, boost, time) {
    const want = Math.min(1, Math.max(0, (speed - 0.3) / 7));
    this.amp += (want - this.amp) * (1 - Math.exp(-5 * dt));
    this.phase += dt * (0.9 + Math.min(speed, 40) / 18 + boost * 0.35) * Math.min(1, this.amp * 4);
    this.pose(this.phase, this.amp, time);
  }
  pose(ph, amp, time = 0) {
    const b = this.b, a = this._a, TAU = Math.PI * 2, idle = 1 - amp;
    const wave = (off, k = 1) => Math.cos((ph * k - off) * TAU);
    const pitch = bodyPitch(ph, amp);
    b.pelvis.position.y = J.pelvis[1] + LIFT(ph, amp);
    b.pelvis.rotation.x = pitch + 7 * D * amp * -wave(0.0);                   // loins tuck as the hinds reach
    const spine = 5 * D * amp * wave(0.02), chest = 4 * D * amp * wave(0.05);
    b.spine.rotation.x = spine; b.chest.rotation.x = chest;
    const trunkRear = b.pelvis.rotation.x, trunkFore = trunkRear + spine + chest;
    poseLegs(ph, amp, a);
    for (const [k, L] of Object.entries(LEGS)) {
      let carried = L.hind ? trunkRear : trunkFore;
      for (let i = 0; i < 4; i++) {
        const turn = -(a[k + i] - ang(L.p[i], L.p[i + 1]));
        b[k + i].rotation.x = turn - carried; carried = turn;
      }
    }
    // neck stretches flat at speed and pumps with the stride; breathes when standing
    const pump = wave(0.42) * 8 * D * amp, breathe = Math.sin(time * 0.9 + this.phase * 9) * 2 * D * idle;
    b.neck1.rotation.x = 17 * D * amp + pump * 0.6 - trunkFore * 0.7 + breathe;
    b.neck2.rotation.x = 7 * D * amp + pump * 0.4;
    b.head.rotation.x = -13 * D * amp - pump * 0.7 - breathe * 0.6;
    b.head.rotation.y = Math.sin(time * 0.5 + this.phase * 20) * 7 * D * idle;
    // tail streams behind
    const sway = Math.sin(time * 3.1 + this.phase * 7) * 5 * D;
    b.tail1.rotation.x = 34 * D * amp + wave(0.2) * 8 * D * amp - trunkRear;
    b.tail2.rotation.x = 16 * D * amp + wave(0.35) * 10 * D * amp;
    b.tail3.rotation.x = 8 * D * amp + wave(0.5) * 14 * D * amp;
    b.tail1.rotation.z = sway * 0.5; b.tail2.rotation.z = sway; b.tail3.rotation.z = sway;
    // jockey floats above the motion: cancels most pitch, pushes with the neck
    this.jockeyRoot.rotation.x = -(trunkRear + spine) * 0.75 + pump * 0.25;
    this.jockeyRoot.position.set(0, 0.03 * amp - LIFT(ph, amp) * 0.35, wave(0.45) * 0.035 * amp);
  }
  dispose() { this.material.dispose(); this.clothMat.dispose(); this.tackMat.dispose(); this.jockeyMat.dispose(); this.mesh.skeleton.dispose(); }
}

// Saddle cloth: a grid shrink-wrapped onto the horse's back, one panel per side,
// each with its own UVs so flag and number read the right way round.
function drapeCloth(horseGeo) {
  const probe = new THREE.Mesh(horseGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  const ray = new THREE.Raycaster(), NZ = 12, NA = 12, Z0 = -0.36, Z1 = 0.3, MAX = 98 * D, CY = 1.28;
  return [1, -1].map(side => {
    const pos = [], uv = [], idx = [];
    for (let a = 0; a <= NA; a++) for (let k = 0; k <= NZ; k++) {
      const z = Z0 + (Z1 - Z0) * k / NZ, t = (a / NA) * MAX;
      const dir = new THREE.Vector3(Math.sin(t) * side, Math.cos(t), 0);
      ray.set(new THREE.Vector3(0, CY, z).addScaledVector(dir, 1), dir.clone().negate());
      const hit = ray.intersectObject(probe)[0];
      const r = (hit ? 1 - hit.distance : 0.28) + 0.018;
      pos.push(dir.x * r, CY + dir.y * r, z);
      uv.push(side > 0 ? 1 - k / NZ : k / NZ, 1 - a / NA);
      if (a < NA && k < NZ) { const i = a * (NZ + 1) + k, j = i + NZ + 1; idx.push(i, j, i + 1, i + 1, j, j + 1); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(side > 0 ? idx : idx.reverse()); g.computeVertexNormals();
    return g;
  });
}

// ── Loading ───────────────────────────────────────────────────────────
function bake(gltf) {          // single mesh geometry in world space
  gltf.scene.updateMatrixWorld(true);
  let m = null; gltf.scene.traverse(o => { if (o.isMesh && (!m || o.geometry.attributes.position.count > m.geometry.attributes.position.count)) m = o; });
  const g = m.geometry.clone(); g.applyMatrix4(m.matrixWorld);
  return { g, mat: m.material };
}
export async function loadHorse() {
  const L = new GLTFLoader();
  const [h, j] = (await Promise.all([L.loadAsync('assets/models/racehorse.glb'), L.loadAsync('assets/models/jockey.glb')])).map(bake);
  skinGeometry(h.g);
  return {
    horseGeo: h.g, jockeyGeo: j.g, clothGeos: drapeCloth(h.g),
    // The photo-textured bay is re-tinted: keep its light/dark detail, swap the hue.
    horseMaterial(coat) {
      const m = h.mat.clone(); m.envMapIntensity = 1.1; m.metalness = 0; m.metalnessMap = null;
      m.roughness = 0.62; m.vertexColors = true;
      const c = new THREE.Color(coat.color);
      m.onBeforeCompile = sh => {
        sh.uniforms.uCoat = { value: c }; sh.uniforms.uMix = { value: coat.mix };
        sh.fragmentShader = 'uniform vec3 uCoat; uniform float uMix;\n' + sh.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
          { vec3 k = diffuseColor.rgb; float l = dot(k, vec3(.3, .59, .11));
            float sat = (max(k.r, max(k.g, k.b)) - min(k.r, min(k.g, k.b))) / (max(k.r, max(k.g, k.b)) + .001);
            float hide = smoothstep(.25, .55, sat) * uMix;          // brown hide only, not mane/legs
            diffuseColor.rgb = mix(k, uCoat * clamp(l / .11, .25, 2.6), hide); }`);
      };
      m.customProgramCacheKey = () => 'coat';
      return m;
    },
    // Jockey was made in pure green silks: green → team colour, folds preserved.
    jockeyMaterial(color) {
      const m = j.mat.clone(); m.metalness = 0; m.metalnessMap = null; m.roughness = 0.6;
      const c = new THREE.Color(color);
      m.onBeforeCompile = sh => {
        sh.uniforms.uSilk = { value: c };
        sh.fragmentShader = 'uniform vec3 uSilk;\n' + sh.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
          { vec3 k = diffuseColor.rgb; float g = smoothstep(.02, .12, k.g - max(k.r, k.b) * 1.15);
            diffuseColor.rgb = mix(k, uSilk * clamp(k.g / .42, .12, 1.7), g); }`);
      };
      m.customProgramCacheKey = () => 'silk';
      return m;
    },
  };
}
