// 3D horse race renderer (Three.js, WebGL).
// index.html owns the game state (scores, disp, boost, WebSocket). This module
// only draws it: an oval dirt track at sunset with a chase camera that follows
// the leader and cuts to whichever horse just received a gift.
import * as THREE from 'three';
import { SUN_DIR, loadTex, makeSky, makeEnvironment, billboards, makePost } from './race3d-look.js';
import { loadHorse, Horse } from './horse-rig.js';

// ── Track geometry ────────────────────────────────────────────────────
// Oval = two straights joined by two half circles. s is distance along the
// inner rail; `off` is the distance outward from it.
const STRAIGHT = 120, RADIUS = 42;
const LOOP = 2 * STRAIGHT + 2 * Math.PI * RADIUS;
const START = 16;                                           // back straight
const FINISH = STRAIGHT + Math.PI * RADIUS + STRAIGHT - 24; // home straight, in front of the stand
// The field gallops laps the whole time; score only sets the gaps between horses.
const CRUISE = 17;     // m/s
const SPREAD = 60;     // metres between 0 points and the goal
const FINAL_V = 24;    // m/s on the run to the line
const WIN_RUN = 1.3;   // seconds of slow-mo run to the line before the photo finish
const TRACK_W = 20, RAIL_PAD = 1.4;

function pathAt(s, off, out = {}) {
  s = ((s % LOOP) + LOOP) % LOOP;
  let x, z, dx, dz, nx, nz;
  const T1 = STRAIGHT, T2 = STRAIGHT + Math.PI * RADIUS, T3 = 2 * STRAIGHT + Math.PI * RADIUS;
  if (s < T1) {
    x = STRAIGHT / 2 - s; z = -RADIUS; dx = -1; dz = 0; nx = 0; nz = -1;
  } else if (s < T2) {
    const p = -Math.PI / 2 - (s - T1) / RADIUS;
    nx = Math.cos(p); nz = Math.sin(p);
    x = -STRAIGHT / 2 + RADIUS * nx; z = RADIUS * nz; dx = Math.sin(p); dz = -Math.cos(p);
  } else if (s < T3) {
    x = -STRAIGHT / 2 + (s - T2); z = RADIUS; dx = 1; dz = 0; nx = 0; nz = 1;
  } else {
    const p = Math.PI / 2 - (s - T3) / RADIUS;
    nx = Math.cos(p); nz = Math.sin(p);
    x = STRAIGHT / 2 + RADIUS * nx; z = RADIUS * nz; dx = Math.sin(p); dz = -Math.cos(p);
  }
  out.x = x + nx * off; out.z = z + nz * off;
  out.dx = dx; out.dz = dz; out.nx = nx; out.nz = nz;
  return out;
}
const v3 = (p, y = 0) => new THREE.Vector3(p.x, y, p.z);

// ── Small helpers ─────────────────────────────────────────────────────
const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const damp = (k, dt) => 1 - Math.exp(-k * dt);
function hashStr(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); }
const EMOJI_FONT = '"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';

function canvasTex(w, h, draw) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}
function glowTex() {
  return canvasTex(128, 128, (g, w) => {
    const r = g.createRadialGradient(w / 2, w / 2, 0, w / 2, w / 2, w / 2);
    r.addColorStop(0, 'rgba(255,255,255,1)');
    r.addColorStop(0.15, 'rgba(255,245,220,.85)');
    r.addColorStop(0.45, 'rgba(160,190,255,.18)');
    r.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = r; g.fillRect(0, 0, w, w);
  });
}

// ── Particles (one draw call per system, per-particle size/alpha/colour) ─
class Particles {
  constructor(max, blending, uScale) {
    this.max = max; this.n = 0;
    this.pos = new Float32Array(max * 3); this.vel = new Float32Array(max * 3);
    this.col = new Float32Array(max * 3); this.size = new Float32Array(max); this.alpha = new Float32Array(max);
    this.life = new Float32Array(max); this.maxLife = new Float32Array(max);
    this.grav = new Float32Array(max); this.s0 = new Float32Array(max); this.grow = new Float32Array(max);
    this.a0 = new Float32Array(max); this.drag = new Float32Array(max);
    const g = new THREE.BufferGeometry();
    const mk = (arr, n) => new THREE.BufferAttribute(arr, n).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', mk(this.pos, 3));
    g.setAttribute('color', mk(this.col, 3));
    g.setAttribute('size', mk(this.size, 1));
    g.setAttribute('alpha', mk(this.alpha, 1));
    g.setDrawRange(0, 0);
    this.geo = g;
    const mat = new THREE.ShaderMaterial({
      uniforms: { uScale },
      vertexShader: `
        attribute float size; attribute float alpha; attribute vec3 color;
        uniform float uScale; varying float vA; varying vec3 vC;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp(size * uScale / -mv.z, 0.0, 256.0);
          gl_Position = projectionMatrix * mv; vA = alpha; vC = color;
        }`,
      fragmentShader: `
        varying float vA; varying vec3 vC;
        void main() {
          float d = length(gl_PointCoord - 0.5);
          float a = smoothstep(0.5, 0.05, d) * vA;
          if (a < 0.01) discard;
          gl_FragColor = vec4(vC, a);
        }`,
      transparent: true, depthWrite: false, blending,
    });
    this.points = new THREE.Points(g, mat);
    this.points.frustumCulled = false;
  }
  spawn(x, y, z, vx, vy, vz, c, size, life, { grav = 0, grow = 0, alpha = 1, drag = 0 } = {}) {
    let i = this.n;
    if (i >= this.max) i = (Math.random() * this.max) | 0; else this.n++;
    const i3 = i * 3;
    this.pos[i3] = x; this.pos[i3 + 1] = y; this.pos[i3 + 2] = z;
    this.vel[i3] = vx; this.vel[i3 + 1] = vy; this.vel[i3 + 2] = vz;
    this.col[i3] = c.r; this.col[i3 + 1] = c.g; this.col[i3 + 2] = c.b;
    this.s0[i] = size; this.size[i] = size; this.life[i] = 0; this.maxLife[i] = life;
    this.grav[i] = grav; this.grow[i] = grow; this.a0[i] = alpha; this.alpha[i] = alpha; this.drag[i] = drag;
  }
  copy(from, to) {
    for (let k = 0; k < 3; k++) {
      this.pos[to * 3 + k] = this.pos[from * 3 + k];
      this.vel[to * 3 + k] = this.vel[from * 3 + k];
      this.col[to * 3 + k] = this.col[from * 3 + k];
    }
    for (const a of [this.size, this.alpha, this.life, this.maxLife, this.grav, this.s0, this.grow, this.a0, this.drag]) a[to] = a[from];
  }
  update(dt) {
    for (let i = 0; i < this.n; i++) {
      this.life[i] += dt;
      if (this.life[i] >= this.maxLife[i]) { this.n--; this.copy(this.n, i); i--; continue; }
      const i3 = i * 3, dr = Math.exp(-this.drag[i] * dt);
      this.vel[i3 + 1] -= this.grav[i] * dt;
      this.vel[i3] *= dr; this.vel[i3 + 1] *= dr; this.vel[i3 + 2] *= dr;
      this.pos[i3] += this.vel[i3] * dt; this.pos[i3 + 1] += this.vel[i3 + 1] * dt; this.pos[i3 + 2] += this.vel[i3 + 2] * dt;
      if (this.pos[i3 + 1] < 0.02) { this.pos[i3 + 1] = 0.02; this.vel[i3 + 1] *= -0.2; }
      const k = this.life[i] / this.maxLife[i];
      this.alpha[i] = this.a0[i] * (1 - k) * Math.min(1, k * 8);
      this.size[i] = this.s0[i] * (1 + this.grow[i] * k);
    }
    const a = this.geo.attributes;
    a.position.needsUpdate = a.color.needsUpdate = a.size.needsUpdate = a.alpha.needsUpdate = true;
    this.geo.setDrawRange(0, this.n);
  }
}

// ═════════════════════════════════════════════════════════════════════
export async function init({ host, teamsRef }) {
  const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.NoToneMapping;   // the grade pass tone maps
  const cv = renderer.domElement;
  cv.id = 'scene3d';
  cv.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;transition:filter .15s';
  host.appendChild(cv);

  // HUD layers: speed lines canvas, vignette, flash, photo-finish label, leaderboard, focus card
  const hud = document.createElement('canvas');
  hud.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
  host.appendChild(hud);
  const hctx = hud.getContext('2d');
  const overlay = document.createElement('div');
  overlay.innerHTML = `
    <div class="r3d-vignette"></div>
    <div class="r3d-flash"></div>
    <div class="r3d-photo">PHOTO FINISH</div>
    <div class="r3d-board"></div>
    <div class="r3d-focus"></div>`;
  overlay.style.cssText = 'position:absolute;inset:0;pointer-events:none';
  host.appendChild(overlay);
  const flashEl = overlay.querySelector('.r3d-flash');
  const photoEl = overlay.querySelector('.r3d-photo');
  const boardEl = overlay.querySelector('.r3d-board');
  const focusEl = overlay.querySelector('.r3d-focus');

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x54404a, 0.0036);
  const camera = new THREE.PerspectiveCamera(56, 9 / 16, 0.1, 2000);
  camera.position.set(0, 4, 0);

  const uScale = { value: 400 };
  const uTime = { value: 0 };
  const uExcite = { value: 0.3 };

  const [skyTex, dirtTex, dirtN, turfTex, turfN, crowdTex, treeTex, horseKit] = await Promise.all([
    loadTex('assets/sky.jpg', { aniso: 1 }),
    loadTex('assets/dirt.jpg', { repeat: true }), loadTex('assets/dirt_n.jpg', { srgb: false, repeat: true }),
    loadTex('assets/turf.jpg', { repeat: true }), loadTex('assets/turf_n.jpg', { srgb: false, repeat: true }),
    loadTex('assets/crowd.webp'), loadTex('assets/trees.webp'),
    loadHorse(),
  ]);

  // ── Lights: low sun over the infield, sky light from the panorama ────
  scene.environment = makeEnvironment(renderer, skyTex);
  scene.environmentIntensity = 0.75;
  const key = new THREE.DirectionalLight(0xffd3a6, 3.6);
  key.castShadow = true;
  key.shadow.mapSize.set(1536, 1536);
  Object.assign(key.shadow.camera, { left: -24, right: 24, top: 24, bottom: -24, near: 1, far: 120 });
  key.shadow.bias = -0.0005; key.shadow.normalBias = 0.04;
  scene.add(key, key.target);
  // cool floodlight fill from the grandstand side, so shaded flanks keep detail
  const fill = new THREE.DirectionalLight(0xa9c4ff, 0.9);
  fill.position.set(-30, 50, 80);
  scene.add(fill);

  scene.add(makeSky(skyTex));

  // ── Ground, infield, track ───────────────────────────────────────────
  // World-space tiling with large-scale tone variation, so the repeat never reads.
  function groundMaterial(map, normalMap, { tile, color = 0xffffff, stripes = 0, normal = 1, rough = 1 }) {
    const m = new THREE.MeshStandardMaterial({ map, normalMap, color, roughness: rough, envMapIntensity: 0.5 });
    m.normalScale.setScalar(normal);
    m.onBeforeCompile = sh => {
      sh.vertexShader = 'varying vec2 vW;\n' + sh.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvW = (modelMatrix * vec4(position, 1.)).xz;');
      sh.fragmentShader = `varying vec2 vW;
        float h2(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float vn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f);
          return mix(mix(h2(i), h2(i+vec2(1,0)), f.x), mix(h2(i+vec2(0,1)), h2(i+vec2(1,1)), f.x), f.y); }
        ` + sh.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
        diffuseColor.rgb *= .72 + .36 * vn(vW * .11) + .2 * vn(vW * .43);
        ${stripes ? `diffuseColor.rgb *= mix(.78, 1.16, smoothstep(.46, .54, abs(fract(vW.x / ${stripes.toFixed(1)}) - .5) * 2.));` : ''}`);
    };
    m.userData.tile = tile;
    return m;
  }
  const worldUV = (g, tile) => {
    const p = g.attributes.position, uv = new Float32Array(p.count * 2);
    for (let i = 0; i < p.count; i++) { uv[i * 2] = p.getX(i) / tile; uv[i * 2 + 1] = -p.getZ(i) / tile; }
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  };
  {
    const g = new THREE.PlaneGeometry(1400, 1400); g.rotateX(-Math.PI / 2); worldUV(g, 5);
    const ground = new THREE.Mesh(g, groundMaterial(turfTex, turfN, { tile: 5, color: 0x6f7a55 }));
    ground.position.y = -0.04; ground.receiveShadow = true;
    scene.add(ground);
  }
  {
    const shape = new THREE.Shape();
    const N = 240, p = {};
    for (let i = 0; i < N; i++) {
      pathAt((i / N) * LOOP, -0.4, p);
      i ? shape.lineTo(p.x, -p.z) : shape.moveTo(p.x, -p.z);
    }
    const g = new THREE.ShapeGeometry(shape, 4);
    g.rotateX(-Math.PI / 2); worldUV(g, 4);
    const m = new THREE.Mesh(g, groundMaterial(turfTex, turfN, { tile: 4, color: 0xb9c79a, stripes: 14 }));
    m.receiveShadow = true;
    scene.add(m);
  }
  {
    const N = Math.ceil(LOOP / 1.5), pos = [], uv = [], idx = [], p = {};
    const offs = [-0.4, TRACK_W + 0.4], rep = 96;   // whole number of tiles round the loop
    for (let i = 0; i <= N; i++) {
      const s = (i / N) * LOOP;
      for (let j = 0; j < 2; j++) {
        pathAt(s, offs[j], p);
        pos.push(p.x, 0, p.z);
        uv.push(j * 4, (i / N) * rep);
      }
      if (i < N) { const a = i * 2; idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx); g.computeVertexNormals();
    if (g.attributes.normal.getY(0) < 0) { g.index.array.reverse(); g.computeVertexNormals(); }
    const m = new THREE.Mesh(g, groundMaterial(dirtTex, dirtN, { tile: 5, color: 0xaab0a8, normal: 1.4, rough: 0.95 }));
    m.receiveShadow = true;
    scene.add(m);
  }

  // rails + posts
  const railMat = new THREE.MeshStandardMaterial({ color: 0xf4f4f4, roughness: 0.35, metalness: 0.1 });
  for (const off of [-0.2, TRACK_W + 0.2]) {
    const pts = [], p = {};
    for (let i = 0; i < 160; i++) { pathAt((i / 160) * LOOP, off, p); pts.push(new THREE.Vector3(p.x, 1.05, p.z)); }
    const rail = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts, true), 480, 0.07, 6, true), railMat);
    rail.castShadow = true;
    scene.add(rail);
    const n = Math.floor(LOOP / 3);
    const posts = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.045, 0.05, 1.05, 5), railMat, n);
    const mx = new THREE.Matrix4();
    for (let i = 0; i < n; i++) { pathAt(i * 3, off, p); mx.makeTranslation(p.x, 0.52, p.z); posts.setMatrixAt(i, mx); }
    scene.add(posts);
  }
  // distance poles (red/white) every 50 m along the inner rail
  {
    const poleTex = canvasTex(8, 64, (g, w, h) => { for (let i = 0; i < 8; i++) { g.fillStyle = i % 2 ? '#d22' : '#fff'; g.fillRect(0, (i * h) / 8, w, h / 8); } });
    const pm = new THREE.MeshStandardMaterial({ map: poleTex, roughness: 0.5 });
    const pg = new THREE.CylinderGeometry(0.08, 0.08, 3, 8);
    const p = {};
    for (let s = START + 50; s < FINISH - 10; s += 50) {
      pathAt(s, -0.6, p);
      const m = new THREE.Mesh(pg, pm); m.position.set(p.x, 1.5, p.z); m.castShadow = true; scene.add(m);
    }
  }

  // ── Grandstands with an animated crowd ───────────────────────────────
  const concrete = new THREE.MeshStandardMaterial({ color: 0x3c4150, roughness: 0.9 });
  function buildStand(cx, z0, dir, length, tiers) {
    const g = new THREE.Group();
    const depth = 1.15;
    for (let k = 0; k < tiers; k++) {
      const h = 1.4 + k * 0.62;
      const b = new THREE.Mesh(new THREE.BoxGeometry(length, h, depth), concrete);
      b.position.set(cx, h / 2, z0 + dir * (k * depth + depth / 2));
      b.receiveShadow = true;
      g.add(b);
    }
    const topH = 1.4 + tiers * 0.62;
    // roof on columns, lit strips underneath
    const roofD = tiers * depth + 4;
    const roof = new THREE.Mesh(new THREE.BoxGeometry(length + 4, 0.5, roofD), new THREE.MeshStandardMaterial({ color: 0x222632, roughness: 0.6, metalness: 0.4 }));
    roof.position.set(cx, topH + 6, z0 + dir * (roofD / 2 - 3));
    roof.rotation.x = dir * 0.06;
    g.add(roof);
    const stripMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(3.2, 2.8, 2.2) });
    for (let i = 0; i < 3; i++) {
      const st = new THREE.Mesh(new THREE.BoxGeometry(length, 0.12, 0.3), stripMat);
      st.position.set(cx, topH + 5.65, z0 + dir * (2 + i * roofD / 3));
      g.add(st);
    }
    const colG = new THREE.CylinderGeometry(0.35, 0.35, topH + 6, 8);
    for (let x = -length / 2; x <= length / 2 + 0.1; x += length / 6) {
      const c = new THREE.Mesh(colG, concrete); c.position.set(cx + x, (topH + 6) / 2, z0 + dir * (tiers * depth + 0.4)); g.add(c);
    }
    // seats taken by fans
    const spots = [];
    for (let k = 0; k < tiers; k++)
      for (let x = -length / 2 + 0.5; x < length / 2 - 0.5; x += 0.7)
        if (Math.random() < 0.94) spots.push([cx + x + rand(-0.12, 0.12), 1.4 + k * 0.62, z0 + dir * (k * depth + depth * 0.55)]);
    g.add(billboards(crowdTex, 4, 2, 224 / 300, spots.map(([x, y, z]) => {
      const b = rand(0.75, 1.1);
      return { x, y: y - 0.12, z, h: rand(1.25, 1.5), cell: (Math.random() * 8) | 0, flip: Math.random() < 0.5, hop: rand(0.4, 1),
               tint: [b * rand(0.85, 1.1), b * rand(0.85, 1.05), b * rand(0.85, 1.1)] };
    }), { uTime, uExcite, fog: scene.fog, light: 0.62 }));
    // front wall with an LED advertising strip that scrolls
    const led = canvasTex(1024, 64, (c, w, h) => {
      c.fillStyle = '#05060c'; c.fillRect(0, 0, w, h);
      const msgs = [['SEND A GIFT', '#ffd84d'], ['🏇 COUNTRY RACE', '#ffffff'], ['BOOST YOUR NATION', '#ff2d55'], ['LIVE', '#2dc653']];
      c.font = `900 40px system-ui, ${EMOJI_FONT}`; c.textBaseline = 'middle';
      let x = 20;
      for (let r = 0; r < 2; r++) for (const [m, cl] of msgs) { c.fillStyle = cl; c.fillText(m, x, h / 2 + 2); x += c.measureText(m).width + 60; }
    });
    led.wrapS = THREE.RepeatWrapping; led.repeat.set(length / 40, 1);
    const ledM = new THREE.Mesh(new THREE.PlaneGeometry(length, 1.1), new THREE.MeshBasicMaterial({ map: led, color: 0xffffff }));
    ledM.material.color.setScalar(1.5);
    ledM.position.set(cx, 0.75, z0 - dir * 0.05);
    if (dir < 0) ledM.rotation.y = 0; else ledM.rotation.y = Math.PI;
    ledM.userData.led = led;
    g.add(ledM);
    scene.add(g);
    return ledM;
  }
  const leds = [
    buildStand(0, RADIUS + TRACK_W + 4.5, 1, STRAIGHT + 16, 14),
    buildStand(0, -(RADIUS + TRACK_W + 4.5), -1, STRAIGHT - 20, 8),
  ];

  // ── Floodlight towers with volumetric beams ──────────────────────────
  const gTex = glowTex();
  const beamMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
    vertexShader: `varying vec2 vUv; varying vec3 vN; varying vec3 vV;
      void main(){ vUv = uv; vN = normalize(normalMatrix*normal); vec4 mv = modelViewMatrix*vec4(position,1.); vV = normalize(-mv.xyz); gl_Position = projectionMatrix*mv; }`,
    fragmentShader: `varying vec2 vUv; varying vec3 vN; varying vec3 vV;
      void main(){ float e = pow(abs(dot(vN, vV)), 1.6); float a = pow(vUv.y, 2.2) * e * 0.085;
        gl_FragColor = vec4(vec3(1.0, 0.95, 0.85) * a, a); }`,
  });
  {
    const towers = [];
    const zOut = RADIUS + TRACK_W + 26;
    for (const sx of [-1, 0, 1]) for (const sz of [-1, 1]) towers.push([sx * (STRAIGHT / 2 + 14) * (sx ? 1 : 0), sz * zOut * (sx ? 1 : 1.12)]);
    const poleG = new THREE.CylinderGeometry(0.5, 0.9, 40, 8);
    const poleM = new THREE.MeshStandardMaterial({ color: 0x5a6070, metalness: 0.6, roughness: 0.4 });
    const panelM = new THREE.MeshBasicMaterial({ color: new THREE.Color(5, 4.7, 4.2) });
    for (const [x, z] of towers) {
      const pole = new THREE.Mesh(poleG, poleM); pole.position.set(x, 20, z); scene.add(pole);
      const head = new THREE.Group(); head.position.set(x, 41, z);
      const panel = new THREE.Mesh(new THREE.BoxGeometry(9, 4.5, 0.6), panelM); head.add(panel);
      head.lookAt(x * 0.3, 0, z * 0.3);
      scene.add(head);
      const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: gTex, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, color: 0xfff2dd }));
      glow.scale.set(30, 30, 1); glow.position.copy(head.position); scene.add(glow);
      const target = new THREE.Vector3(x * 0.25, 0, z * 0.45);
      const len = head.position.distanceTo(target);
      const beam = new THREE.Mesh(new THREE.ConeGeometry(14, len, 28, 1, true), beamMat);
      beam.position.copy(head.position).add(target).multiplyScalar(0.5);
      beam.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), head.position.clone().sub(target).normalize());
      scene.add(beam);
    }
  }

  // ── Trees: a belt round the outside of the turns, a few in the infield ─
  {
    const items = [], p = {};
    const add = (x, z, h) => items.push({ x, y: -0.1, z, h, cell: (Math.random() * 4) | 0, flip: Math.random() < 0.5,
      tint: [rand(0.8, 1.15), rand(0.75, 1), rand(0.7, 0.95)] });
    for (let s = 0; s < LOOP; s += 3.2) {
      pathAt(s, 0, p);
      const onTurn = Math.abs(p.dz) > 0.02;
      for (const row of onTurn ? [9, 17, 27] : [44, 54]) {
        pathAt(s + rand(-1.5, 1.5), TRACK_W + row + rand(-2.5, 2.5), p);
        add(p.x, p.z, rand(9, 15));
      }
    }
    for (let i = 0; i < 16; i++) add(rand(-48, 48), rand(-14, 14), rand(6, 10));
    scene.add(billboards(treeTex, 4, 1, 448 / 620, items, { uTime, uExcite: { value: 0 }, fog: scene.fog, light: 0.5 }));
  }

  // ── Finish gantry + checkered line, start banner ─────────────────────
  const checkerTex = canvasTex(1024, 64, (g, w, h) => {
    const c = 32; for (let y = 0; y < h; y += c) for (let x = 0; x < w; x += c) { g.fillStyle = ((x + y) / c) % 2 ? '#111' : '#f4f4f4'; g.fillRect(x, y, c, c); }
  });
  function bannerTex(text, bg) {
    return canvasTex(1024, 128, (g, w, h) => {
      g.fillStyle = bg; g.fillRect(0, 0, w, h);
      const c = 32;
      for (let y = 0; y < h; y += c) for (let x = 0; x < w; x += c)
        if ((x < 160 || x > w - 160) && ((x + y) / c) % 2) { g.fillStyle = '#111'; g.fillRect(x, y, c, c); }
      g.fillStyle = '#fff'; g.font = '900 92px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(text, w / 2, h / 2 + 4);
    });
  }
  function gantry(s, text, bg) {
    const p = pathAt(s, 0), q = pathAt(s, TRACK_W);
    const heading = Math.atan2(p.dx, p.dz);
    const grp = new THREE.Group();
    const postG = new THREE.CylinderGeometry(0.22, 0.22, 7, 10);
    const postM = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 });
    for (const o of [-1.4, TRACK_W + 1.4]) {
      const a = pathAt(s, o); const m = new THREE.Mesh(postG, postM); m.position.set(a.x, 3.5, a.z); m.castShadow = true; grp.add(m);
    }
    const mid = v3({ x: (p.x + q.x) / 2, z: (p.z + q.z) / 2 }, 6.6);
    const beam = new THREE.Mesh(new THREE.BoxGeometry(TRACK_W + 3, 1.6, 0.3), new THREE.MeshBasicMaterial({ map: bannerTex(text, bg) }));
    beam.position.copy(mid);
    beam.rotation.y = Math.atan2(-p.nz, p.nx);   // long (local x) axis runs across the track
    grp.add(beam);
    scene.add(grp);
    return grp;
  }
  gantry(FINISH, 'FINISH', '#c8102e');
  gantry(START - 3, 'START', '#1a7f37');
  {
    const p = pathAt(FINISH, TRACK_W / 2);
    const lg = new THREE.PlaneGeometry(TRACK_W + 0.8, 1.3); lg.rotateX(-Math.PI / 2);
    const line = new THREE.Mesh(lg, new THREE.MeshStandardMaterial({ map: checkerTex, roughness: 0.8, polygonOffset: true, polygonOffsetFactor: -2 }));
    line.position.set(p.x, 0.015, p.z);
    line.rotation.y = Math.atan2(-p.nz, p.nx);
    line.receiveShadow = true;
    scene.add(line);
  }

  // ── Particles ────────────────────────────────────────────────────────
  const dirt = new Particles(1400, THREE.NormalBlending, uScale);
  const glow = new Particles(1600, THREE.AdditiveBlending, uScale);
  scene.add(dirt.points, glow.points);
  const DIRT_COL = new THREE.Color(0x7a5c40), DIRT_COL2 = new THREE.Color(0xa58463);

  // ── Horse model ──────────────────────────────────────────────────────
  // mix: how far the bay photo texture is pushed toward the coat colour
  const COATS = [
    { color: 0x7a3f1d, mix: 0.35 }, { color: 0x4a2412, mix: 1 }, { color: 0x1c1512, mix: 1 }, { color: 0x8d8a86, mix: 1 },
    { color: 0xa8672a, mix: 1 }, { color: 0x6a2f12, mix: 1 }, { color: 0x8a3d14, mix: 1 }, { color: 0x3a1d10, mix: 1 },
  ].map(c => ({ color: new THREE.Color(c.color), mix: c.mix }));

  // ── Teams (horse rigs) ───────────────────────────────────────────────
  const rigs = new Map();
  const tmp = {}, tmpV = new THREE.Vector3();
  let gate = null;

  // Only the rear part of the cloth shows behind the jockey's boot, so the number
  // sits there and the flag fills the front.
  function saddleClothTex(t, num) {
    return canvasTex(256, 256, (g, w, h) => {
      g.fillStyle = t.color; g.fillRect(0, 0, w, h);
      g.strokeStyle = '#fff'; g.lineWidth = 14; g.strokeRect(7, -20, w - 14, h + 13);
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.font = '900 104px system-ui, sans-serif'; g.lineWidth = 10; g.strokeStyle = 'rgba(0,0,0,.5)';
      g.fillStyle = '#fff';
      for (const x of [0.27]) { g.strokeText(String(num), w * x, h * 0.72); g.fillText(String(num), w * x, h * 0.72); }
      g.font = `76px ${EMOJI_FONT}`; g.fillText(t.flag || '🏳️', w * 0.76, h * 0.72);
    });
  }
  function tagTex(t, crown) {
    return canvasTex(256, 300, (g, w) => {
      const cx = w / 2, cy = 150, r = 86;
      if (crown) { g.font = `86px ${EMOJI_FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('👑', cx, 46); }
      g.beginPath(); g.arc(cx, cy, r, 0, 7); g.fillStyle = 'rgba(8,14,28,.82)'; g.fill();
      g.lineWidth = 12; g.strokeStyle = t.color; g.stroke();
      g.font = `104px ${EMOJI_FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(t.flag || '🏳️', cx, cy + 6);
      const name = (t.name || '').slice(0, 11);
      g.font = '900 40px system-ui, sans-serif';
      const tw = g.measureText(name).width + 28;
      g.fillStyle = t.color; g.beginPath(); g.roundRect(cx - tw / 2, 238, tw, 50, 14); g.fill();
      g.fillStyle = '#fff'; g.lineWidth = 6; g.strokeStyle = 'rgba(0,0,0,.45)';
      g.strokeText(name, cx, 265); g.fillText(name, cx, 265);
    });
  }

  function makeRig(t, i) {
    const root = new THREE.Group();
    const coat = COATS[(hashStr(t.id + 'coat') + i) % COATS.length];
    const horse = new Horse(horseKit, { coat, silks: t.color, clothTex: saddleClothTex(t, i + 1) });
    root.add(horse.group);

    // floating name tag (flag badge + name) and leader crown variant
    const tagMat = new THREE.SpriteMaterial({ map: tagTex(t, false), depthTest: false, transparent: true });
    const tag = new THREE.Sprite(tagMat);
    tag.scale.set(1.15, 1.35, 1); tag.position.set(0, 3.1, 0); tag.renderOrder = 10;
    root.add(tag);
    const crownMap = tagTex(t, true);

    // team-coloured boost aura under the horse
    const aura = new THREE.Mesh(new THREE.CircleGeometry(1.2, 32), new THREE.MeshBasicMaterial({
      map: gTex, color: t.color, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
    aura.rotation.x = -Math.PI / 2; aura.position.y = 0.03; aura.scale.set(1, 1.8, 1);
    root.add(aura);

    scene.add(root);
    return { t, root, horse, tag, tagMat, plainMap: tagMat.map, crownMap, aura,
             lane: i, s: START, speed: 0, coast: 0, coastV: 0, color: new THREE.Color(t.color), dirtAcc: 0, glowAcc: 0, isLeader: false };
  }

  function disposeRig(r) {
    scene.remove(r.root);
    r.horse.clothMat.map.dispose(); r.horse.dispose();
    r.aura.geometry.dispose(); r.aura.material.dispose(); r.tagMat.dispose();
    r.plainMap.dispose(); r.crownMap.dispose();
  }

  function buildGate(n) {
    if (gate) { scene.remove(gate); gate.traverse(o => o.geometry?.dispose()); }
    gate = new THREE.Group();
    const lw = laneW(n), p = {};
    const m = new THREE.MeshStandardMaterial({ color: 0x2e8b57, roughness: 0.5, metalness: 0.3 });
    for (let k = 0; k <= n; k++) {
      pathAt(START + 0.6, RAIL_PAD + k * lw, p);
      const d = new THREE.Mesh(new THREE.BoxGeometry(0.08, 2.2, 3.0), m);
      d.position.set(p.x, 1.1, p.z); d.rotation.y = Math.atan2(p.dx, p.dz); d.castShadow = true;
      gate.add(d);
    }
    scene.add(gate);
  }
  const laneW = n => Math.min(1.75, (TRACK_W - RAIL_PAD * 2) / Math.max(n, 1));
  const laneOff = (i, n) => RAIL_PAD + (i + 0.5) * laneW(n);

  // ── Camera director ──────────────────────────────────────────────────
  const cam = { mode: 'idle', focus: null, focusUntil: 0, lockUntil: 0, camS: START, camOff: TRACK_W / 2,
                pos: new THREE.Vector3(), look: new THREE.Vector3(), lookCur: new THREE.Vector3(), k: 2, snap: true, lastCut: 0, fov: 56, shake: 0, orbit: 0, nextFront: 12, frontUntil: 0, back: 9, lift: 0 };
  cam.pos.copy(camera.position);
  let clock = 0, travel = 0, cruise = 0;
  const win = { active: false, rig: null, t0: 0, phase: 'none' };
  const api = { timeScale: 1, easeRate: 2.3 };

  function setTeams(list) {
    const keep = new Set(list.map(t => t.id));
    for (const [id, r] of rigs) if (!keep.has(id)) { disposeRig(r); rigs.delete(id); }
    list.forEach((t, i) => {
      let r = rigs.get(t.id);
      if (r && (r.t.color !== t.color || r.t.flag !== t.flag || r.t.name !== t.name || r.lane !== i)) { disposeRig(r); r = null; }
      if (!r) { r = makeRig(t, i); rigs.set(t.id, r); }
      r.t = t; r.lane = i;
    });
    buildGate(list.length);
    buildBoard(list);
  }

  // ── Leaderboard overlay ──────────────────────────────────────────────
  const rowEls = new Map();
  function buildBoard(list) {
    boardEl.innerHTML = ''; rowEls.clear();
    list.forEach(t => {
      const el = document.createElement('div');
      el.className = 'r3d-row';
      el.innerHTML = `<span class="r3d-rank"></span><span class="r3d-flag"></span><span class="r3d-name"></span><span class="r3d-pts"></span><i class="r3d-bar"></i>`;
      el.querySelector('.r3d-flag').textContent = t.flag;
      el.querySelector('.r3d-name').textContent = t.name;
      el.style.setProperty('--c', t.color);
      boardEl.appendChild(el);
      rowEls.set(t.id, el);
    });
    boardEl.style.height = `${list.length * 19}px`;
  }
  let boardAcc = 1;
  function updateBoard(order, goal) {
    order.forEach((t, i) => {
      const el = rowEls.get(t.id); if (!el) return;
      el.style.transform = `translateY(${i * 19}px)`;
      el.querySelector('.r3d-rank').textContent = i + 1;
      el.querySelector('.r3d-pts').textContent = Math.round(t.score || 0);
      el.querySelector('.r3d-bar').style.width = `${clamp((t.score || 0) / goal, 0, 1) * 100}%`;
      el.classList.toggle('lead', i === 0 && (t.score || 0) > 0);
    });
  }

  let focusCardTimer = 0;
  function showFocusCard(t, pts, emoji) {
    focusEl.innerHTML = '';
    const a = document.createElement('div');
    a.className = 'r3d-card';
    a.style.setProperty('--c', t.color);
    a.textContent = `${t.flag} ${t.name}  ${emoji || '🎁'} +${Math.round(pts)}`;
    focusEl.appendChild(a);
    clearTimeout(focusCardTimer);
    focusCardTimer = setTimeout(() => a.classList.add('out'), 2200);
  }

  // ── Gift popups (3D text sprites) ────────────────────────────────────
  const popups = [];
  function popup(r, text) {
    if (popups.length > 14) { const o = popups.shift(); scene.remove(o.sp); o.sp.material.map.dispose(); o.sp.material.dispose(); }
    const map = canvasTex(320, 110, (g, w, h) => {
      g.font = `900 72px system-ui, ${EMOJI_FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.lineWidth = 12; g.strokeStyle = 'rgba(0,0,0,.75)'; g.strokeText(text, w / 2, h / 2);
      g.fillStyle = '#fff'; g.fillText(text, w / 2, h / 2);
    });
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map, depthTest: false, transparent: true }));
    sp.renderOrder = 12;
    sp.scale.set(2.6, 0.9, 1);
    sp.position.copy(r.root.position).add(new THREE.Vector3(0, 3.9, 0));
    scene.add(sp);
    // stack above any popup this horse is still showing
    const busy = popups.filter(o => o.rig === r && o.life < 0.9).length;
    popups.push({ sp, life: 0, rig: r, up: (busy % 4) * 0.75 });
  }

  function burst(r, big) {
    const p = r.root.position, c = r.color, gold = new THREE.Color(0xffe27a);
    const n = big ? 60 : 30;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2, up = rand(2, 7), sp = rand(2, 6);
      glow.spawn(p.x, 1.3, p.z, Math.cos(a) * sp, up, Math.sin(a) * sp, Math.random() < 0.55 ? c : gold, rand(0.25, 0.5), rand(0.6, 1.1), { grav: 9, drag: 1.2 });
    }
    // expanding ring on the ground
    for (let i = 0; i < 36; i++) {
      const a = (i / 36) * Math.PI * 2;
      glow.spawn(p.x, 0.15, p.z, Math.cos(a) * 9, 0.3, Math.sin(a) * 9, c, 0.7, 0.45, { drag: 3.5, grow: 0.5 });
    }
  }

  function gift(t, pts, emoji) {
    const r = rigs.get(t.id); if (!r) return;
    uExcite.value = Math.min(1, uExcite.value + 0.12 + pts / 200);
    if (emoji) popup(r, `${emoji} +${Math.round(pts)}`);
    burst(r, pts >= 20);
    if (emoji) showFocusCard(t, pts, emoji);
    if (win.active) return;
    // director: cut to the gifted horse for real gifts (likes and 1-coin spam just pop),
    // and hold each shot long enough to read
    if (cam.focus === r && cam.mode === 'gift') { cam.focusUntil = Math.max(cam.focusUntil, clock + 2.5); return; }
    const big = pts >= 5 || clock - cam.lastCut > 6;
    if (emoji && big && clock > cam.lockUntil) {
      // far-away horse: hard TV cut; nearby: quick swing over
      if (!cam.focus || Math.abs(cam.focus.s - r.s) > 12) cam.snap = true; else cam.k = 2.2;
      cam.lastCut = clock;
      cam.focus = r; cam.focusUntil = clock + 3.4; cam.lockUntil = clock + 3.0; cam.mode = 'gift';
    }
  }

  // ── Winner sequence: slow-mo → photo-finish freeze → orbit ──────────
  function startWin(t) {
    const r = rigs.get(t.id); if (!r) return;
    win.active = true; win.rig = r; win.t0 = clock; win.phase = 'approach';
    // TV cut to the home straight, keeping everyone's current gap to the winner
    api.timeScale = 0.45;
    const s0 = r.s;
    for (const o of rigs.values()) { o.gap = o === r ? 0 : Math.max(0.9, s0 - o.s); o.coast = 0; o.cut = true; }
    win.s = FINISH - FINAL_V * WIN_RUN * api.timeScale;
    cam.snap = true;
    cam.focus = r; cam.mode = 'gift'; cam.k = 3;
  }
  function photoFinish() {
    win.phase = 'freeze'; win.t1 = clock; win.s = FINISH;
    api.timeScale = 0;
    cv.style.filter = 'grayscale(1) contrast(1.25) brightness(1.1)';
    flashEl.style.transition = 'none'; flashEl.style.opacity = '1';
    requestAnimationFrame(() => { flashEl.style.transition = 'opacity .6s'; flashEl.style.opacity = '0'; });
    photoEl.classList.add('show'); focusEl.innerHTML = '';
    cam.mode = 'photo'; cam.snap = true;
  }
  function startOrbit() {
    win.phase = 'orbit'; win.t2 = clock;
    api.timeScale = 0.6;
    cv.style.filter = '';
    photoEl.classList.remove('show');
    for (const r of rigs.values()) { r.coastV = r === win.rig ? 10 : 3.5; }   // rivals pull up, the winner gallops clear
    cam.mode = 'win'; cam.k = 4;
    cam.orbit = Math.atan2(camera.position.x - win.rig.root.position.x, camera.position.z - win.rig.root.position.z);
    uExcite.value = 1;
  }
  function reset() {
    win.active = false; win.phase = 'none'; win.rig = null; travel = 0; cruise = 0;
    api.timeScale = 1;
    cv.style.filter = ''; photoEl.classList.remove('show');
    for (const r of rigs.values()) { r.coast = 0; r.coastV = 0; r.speed = 0; r.cut = true; }
    cam.mode = 'idle'; cam.nextFront = clock + 12; cam.focus = null; cam.k = 2; cam.snap = true; cam.camS = START;
  }
  function fireworks() {
    const cols = [0xffd84d, 0xff2d55, 0x4af0ff, 0x7dff7a, 0xffffff, 0xff8a00].map(c => new THREE.Color(c));
    const p = win.rig ? win.rig.root.position : new THREE.Vector3();
    const cx = p.x + rand(-30, 30), cy = rand(22, 40), cz = p.z * 0.5 + rand(-25, 25);
    const c = cols[(Math.random() * cols.length) | 0], c2 = cols[(Math.random() * cols.length) | 0];
    for (let i = 0; i < 90; i++) {
      const u = Math.random() * 2 - 1, th = Math.random() * Math.PI * 2, rr = Math.sqrt(1 - u * u), sp = rand(9, 14);
      glow.spawn(cx, cy, cz, Math.cos(th) * rr * sp, u * sp, Math.sin(th) * rr * sp, i % 3 ? c : c2, 1.1, rand(1.2, 1.8), { grav: 4, drag: 1.1 });
    }
  }

  // ── Resize ───────────────────────────────────────────────────────────
  function resize() {
    const w = host.clientWidth || 1, h = host.clientHeight || 1;
    renderer.setSize(w, h, false);
    post.composer.setPixelRatio(renderer.getPixelRatio());
    post.composer.setSize(w, h);
    const d = Math.min(window.devicePixelRatio || 1, 2);
    hud.width = Math.round(w * d); hud.height = Math.round(h * d);
    hctx.setTransform(d, 0, 0, d, 0, 0);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  // Adaptive resolution: step the 3D buffer down until frames hold ~30+ fps, and
  // back up when there is clear headroom. The HTML overlay always stays sharp.
  const Q = [1.5, 1.25, 1, 0.82, 0.68, 0.56];
  const qual = { i: Q.findIndex(q => q <= Math.max(1, window.devicePixelRatio || 1)), t: 0, n: 0, hold: 0, ups: 0 };
  renderer.setPixelRatio(Q[qual.i]);
  function adapt(dtReal) {
    if (document.hidden || dtReal <= 0) return;
    qual.t += dtReal; qual.n++;
    if (qual.n < 40) return;
    const ms = (qual.t / qual.n) * 1000; qual.t = qual.n = 0;
    if (qual.hold > 0) { qual.hold--; return; }        // let shader warm-up and resizes settle
    let i = qual.i;
    if (ms > 31 && i < Q.length - 1) i += ms > 44 && i < Q.length - 2 ? 2 : 1;
    else if (ms < 17.5 && i > 0 && qual.ups < 2 && Q[i - 1] <= (window.devicePixelRatio || 1)) { i--; qual.ups++; }
    if (i === qual.i) return;
    qual.i = i; qual.hold = 1;
    renderer.setPixelRatio(Q[i]); resize();
  }
  const post = makePost(renderer, scene, camera);
  new ResizeObserver(resize).observe(host);
  resize();

  // ── Speed lines HUD ──────────────────────────────────────────────────
  const streaks = Array.from({ length: 46 }, () => ({ a: Math.random() * Math.PI * 2, r: Math.random(), v: rand(0.8, 1.6), w: rand(0.6, 1.8) }));
  function drawHud(dt, intensity) {
    const w = host.clientWidth, h = host.clientHeight;
    hctx.clearRect(0, 0, w, h);
    if (intensity < 0.05) return;
    const cx = w / 2, cy = h * 0.46, R = Math.hypot(w, h) * 0.55;
    hctx.lineCap = 'round';
    for (const s of streaks) {
      s.r += dt * s.v * (1.2 + intensity * 2.5);
      if (s.r > 1) { s.r = 0.25; s.a = Math.random() * Math.PI * 2; }
      const r0 = R * (0.28 + s.r * 0.72), r1 = r0 + R * (0.06 + intensity * 0.16);
      hctx.strokeStyle = `rgba(255,255,255,${(0.08 + intensity * 0.28) * s.r})`;
      hctx.lineWidth = s.w;
      hctx.beginPath();
      hctx.moveTo(cx + Math.cos(s.a) * r0, cy + Math.sin(s.a) * r0);
      hctx.lineTo(cx + Math.cos(s.a) * r1, cy + Math.sin(s.a) * r1);
      hctx.stroke();
    }
  }

  // ── Per-frame render (called by index.html after it advanced the state) ─
  const fwdV = new THREE.Vector3(), sideV = new THREE.Vector3();
  function render(dtReal, order, goal) {
    clock += dtReal;
    adapt(dtReal);
    const dt = dtReal * api.timeScale;
    uTime.value += dtReal;
    uExcite.value += (0.25 - uExcite.value) * damp(0.35, dtReal);
    for (const l of leds) l.userData.led.offset.x += dtReal * 0.05;

    const anyMoving = order.some(t => (t.score || 0) > 0);
    if (win.phase === 'approach') win.s += FINAL_V * dt;
    else if (!win.active && anyMoving) { cruise += (CRUISE - cruise) * damp(0.9, dt); travel += cruise * dt; }
    const n = order.length;
    const leader = order[0] ? rigs.get(order[0].id) : null;
    let leadRig = null, nearest = 99;

    for (const r of rigs.values()) {
      const t = r.t;
      const prevS = r.s;
      if (win.phase === 'orbit') { r.coast += r.coastV * dt; r.coastV *= Math.exp(-dt * 0.45); }
      r.s = win.active ? win.s - r.gap + r.coast : START + travel + clamp(t.disp || 0, 0, 1) * SPREAD;
      if (r.cut) { r.cut = false; if (win.active) r.speed = FINAL_V; }
      else if (dt > 1e-4) r.speed += (clamp((r.s - prevS) / dt, 0, 45) - r.speed) * damp(6, dt);
      if (!leadRig || r.s > leadRig.s) leadRig = r;

      const off = laneOff(r.lane, n);
      pathAt(r.s, off, tmp);
      r.root.position.set(tmp.x, 0, tmp.z);
      r.root.rotation.y = Math.atan2(tmp.dx, tmp.dz);
      // gallop rate follows ground speed; idle horses jog on the spot slowly
      const boost = t.boost || 0;
      // victory lap: nobody stands between the camera and the winner
      r.root.visible = !(win.phase === 'orbit' && r !== win.rig && (Math.abs(win.s + win.rig.coast - r.s) < 9));
      r.horse.update(dt, r.speed, Math.min(boost, 2) / 2, clock);

      // boost aura + glowing trail
      const inten = clamp(boost / 2, 0, 1);
      r.aura.material.opacity = inten * 0.5;
      r.aura.scale.set(1 + inten * 0.4, 1.8 + inten, 1);
      fwdV.set(tmp.dx, 0, tmp.dz); sideV.set(tmp.nx, 0, tmp.nz);
      const p = r.root.position;
      if (dt > 0) {
        r.glowAcc += dt * inten * 70;
        while (r.glowAcc > 1) {
          r.glowAcc--;
          const so = rand(-0.4, 0.4);
          glow.spawn(p.x - fwdV.x * 1.2 + sideV.x * so, rand(0.6, 1.8), p.z - fwdV.z * 1.2 + sideV.z * so,
                     -fwdV.x * 2, rand(0, 0.8), -fwdV.z * 2, r.color, rand(0.4, 0.75), rand(0.35, 0.7), { drag: 1.5 });
        }
        // dirt kicked from the hooves
        r.dirtAcc += dt * (r.speed * 2.2 + (r.speed > 1 ? 6 : 0));
        while (r.dirtAcc > 1) {
          r.dirtAcc--;
          const so = rand(-0.35, 0.35), k = Math.min(1, r.speed / 20);
          dirt.spawn(p.x - fwdV.x * 1.0 + sideV.x * so, 0.15, p.z - fwdV.z * 1.0 + sideV.z * so,
                     -fwdV.x * (2 + k * 7) + rand(-0.8, 0.8), rand(1.5, 3.5 + k * 2), -fwdV.z * (2 + k * 7) + rand(-0.8, 0.8),
                     Math.random() < 0.5 ? DIRT_COL : DIRT_COL2, rand(0.2, 0.45), rand(0.5, 0.9), { grav: 9, grow: 2.2, alpha: 0.75, drag: 0.8 });
        }
      }
      // tag: crown for the leader
      const isLeader = leader === r && (t.score || 0) > 0;
      if (isLeader !== r.isLeader) { r.isLeader = isLeader; r.tagMat.map = isLeader ? r.crownMap : r.plainMap; r.tagMat.needsUpdate = true; }
      r.tag.position.y = 3.1 + (isLeader ? Math.sin(clock * 4) * 0.06 : 0);
      const near = clamp(camera.position.distanceTo(p) / 13, 0.4, 1.5) * 0.85;
      r.tag.scale.set(1.15 * near, 1.35 * near, 1);
      const cd = Math.hypot(camera.position.x - p.x, camera.position.z - p.z);
      nearest = Math.min(nearest, cd);
      r.tagMat.opacity = win.phase === 'freeze' ? 0 : clamp((cd - 3.4) / 1.2, 0, 1);     // no tags in the lens
    }
    dirt.update(dt);
    glow.update(dtReal * (api.timeScale === 0 ? 0.0 : Math.max(api.timeScale, 0.5)));

    for (let i = popups.length - 1; i >= 0; i--) {
      const o = popups[i];
      o.life += dtReal;
      const k = o.life / 1.4;
      if (k >= 1) { scene.remove(o.sp); o.sp.material.map.dispose(); o.sp.material.dispose(); popups.splice(i, 1); continue; }
      o.sp.position.set(o.rig.root.position.x, 3.9 + o.up + k * 1.2, o.rig.root.position.z);
      const pd = camera.position.distanceTo(o.sp.position);
      o.sp.material.opacity = pd < 3.5 ? 0 : k < 0.7 ? 1 : 1 - (k - 0.7) / 0.3;
      const sc = 1 + Math.min(k * 6, 1) * 0.15;
      const ps = sc * clamp(pd / 13, 0.35, 1.2);
      o.sp.scale.set(2.6 * ps, 0.9 * ps, 1);
      if (win.active) o.sp.material.opacity = 0;       // the card already says it
    }

    // winner state machine
    if (win.active) {
      if (win.phase === 'approach' && clock - win.t0 >= WIN_RUN) photoFinish();
      else if (win.phase === 'freeze' && clock - win.t1 > 0.9) startOrbit();
      if (win.phase === 'orbit' && Math.random() < dtReal * 2.2) fireworks();
    }

    // ── camera ─────────────────────────────────────────────────────────
    if (gate) gate.visible = !anyMoving;   // stalls are wheeled away once the race is on
    if (cam.mode === 'gift' && clock > cam.focusUntil && !win.active) { cam.mode = 'follow'; cam.k = 2.2; }
    if (cam.mode === 'idle' && anyMoving) { cam.mode = 'follow'; cam.snap = true; }   // hard cut off the gate shot
    if (cam.mode === 'follow') {
      if (!anyMoving) cam.mode = 'idle';
      else if (leadRig && cam.focus !== leadRig && (!cam.focus || leadRig.s > cam.focus.s + 4)) { cam.focus = leadRig; cam.k = Math.min(cam.k, 2.5); }
    }
    // now and then, a head-on tracking shot of the leader with the pack behind
    if (cam.mode === 'follow' && clock > cam.nextFront && cruise > 12) { cam.mode = 'front'; cam.frontUntil = clock + 3.6; cam.snap = true; cam.focus = leadRig; }
    if (cam.mode === 'front' && (clock > cam.frontUntil || !anyMoving)) { cam.mode = anyMoving ? 'follow' : 'idle'; cam.snap = true; }
    if (cam.mode !== 'follow' && cam.mode !== 'gift') cam.nextFront = clock + 13;
    cam.k = Math.min(cam.k + dtReal * 2.5, 9);

    const desired = new THREE.Vector3(), look = new THREE.Vector3();
    let fovTarget = 56, shakeTarget = 0, speedFx = 0;
    const f = cam.focus;
    if (cam.mode === 'idle' || !f) {
      // lined up in the gate: slow drifting shot from in front
      const sway = Math.sin(clock * 0.25);
      pathAt(START + 15, TRACK_W * (0.5 + sway * 0.35), tmp); desired.set(tmp.x, 2.6 + Math.sin(clock * 0.4) * 0.4, tmp.z);
      pathAt(START, TRACK_W / 2, tmp); look.set(tmp.x, 1.4, tmp.z);
      cam.camS = START - 6;
      fovTarget = 50;
    } else if (cam.mode === 'photo') {
      // side-on from the infield, just past the post, like a finish-line camera
      const po = laneOff(f.lane, n);
      pathAt(FINISH + 2.4, po - 8.5, tmp); desired.set(tmp.x, 2.1, tmp.z);
      pathAt(FINISH + 0.3, po, tmp); look.set(tmp.x, 0.9, tmp.z);
      fovTarget = 46;
    } else if (cam.mode === 'win') {
      cam.orbit += dtReal * 0.45;
      const p = f.root.position, rad = 7;
      desired.set(p.x + Math.sin(cam.orbit) * rad, 2.4 + Math.sin(clock * 0.5) * 0.3, p.z + Math.cos(cam.orbit) * rad);
      look.set(p.x, 0.4, p.z);   // horse sits in the upper half, above the winner banner
      fovTarget = 48;
    } else if (cam.mode === 'front') {
      const fOff = laneOff(f.lane, n), k = (cam.frontUntil - clock) / 3.6;
      pathAt(f.s + 6.5 - k * 1.5, fOff + (fOff > TRACK_W / 2 ? -2.6 : 2.6), tmp); desired.set(tmp.x, 1.35, tmp.z);
      pathAt(f.s - 3, fOff, tmp); look.set(tmp.x, 1.35, tmp.z);
      fovTarget = 50; shakeTarget = 0.03; cam.k = 30;
    } else {
      // chase cam: low behind the focus horse, looking down the track ahead of it
      const gifted = cam.mode === 'gift';
      // wide shot hangs behind the fourth horse so the battle for the lead fills the frame
      let wide = 9;
      if (!gifted) { const ss = [...rigs.values()].map(r => r.s).sort((a, b) => b - a); wide = clamp(f.s - ss[Math.min(3, ss.length - 1)] + 6.5, 8, 20); }
      cam.back = cam.snap ? wide : cam.back + (wide - cam.back) * damp(1.2, dtReal);
      const back = gifted ? 5.6 : cam.back, height = gifted ? 2.7 : 2.6 + cam.back * 0.11;
      const want = f.s - back;
      const fOff = laneOff(f.lane, n);
      const wantOff = gifted ? fOff + (fOff > TRACK_W / 2 ? -1.2 : 1.2) : fOff * 0.55 + TRACK_W * 0.5 * 0.45;
      if (cam.snap) { cam.camS = want; cam.camOff = wantOff; }
      cam.camS += (f.speed * dt);
      cam.camS += (want - cam.camS) * damp(gifted ? 3.2 : 2.6, dtReal);
      cam.camS = clamp(cam.camS, want - 9, want + 2);
      cam.camOff += (wantOff - cam.camOff) * damp(2.5, dtReal);
      pathAt(cam.camS, cam.camOff, tmp); // rise over any horse that drifts under the camera
      cam.lift += (clamp(4.2 - nearest, 0, 3) * 0.55 - cam.lift) * damp(4, dtReal);
      desired.set(tmp.x, height + cam.lift, tmp.z);
      pathAt(f.s + 10, fOff * 0.8 + TRACK_W * 0.1, tmp); look.set(tmp.x, 1.1, tmp.z);
      speedFx = clamp(0.12 + (f.speed - CRUISE) / 22 + (f.t.boost || 0) * 0.18, 0, 1);
      fovTarget = 54 + speedFx * 20;
      shakeTarget = speedFx * 0.12;
    }
    if (cam.snap) { cam.prevF = null; cam.pos.copy(desired); cam.lookCur.copy(look); cam.fov = fovTarget; cam.snap = false; }
    if (cam.prevF === f && f && api.timeScale > 0) { tmpV.copy(f.root.position).sub(cam.prevP); if (tmpV.length() < 4) { cam.pos.add(tmpV); cam.lookCur.add(tmpV); } }
    cam.prevF = f; if (f) (cam.prevP ||= new THREE.Vector3()).copy(f.root.position);
    cam.pos.lerp(desired, damp(cam.k, dtReal));
    cam.lookCur.lerp(look, damp(Math.max(cam.k, 5), dtReal));
    cam.shake += (shakeTarget - cam.shake) * damp(4, dtReal);
    cam.fov += (fovTarget - cam.fov) * damp(3, dtReal);
    camera.position.copy(cam.pos);
    if (cam.shake > 0.002 && api.timeScale > 0) {
      camera.position.x += (Math.sin(clock * 37) + Math.sin(clock * 53)) * cam.shake * 0.5;
      camera.position.y += (Math.sin(clock * 41) + Math.sin(clock * 29)) * cam.shake * 0.4;
    }
    camera.lookAt(cam.lookCur);
    if (Math.abs(camera.fov - cam.fov) > 0.01) { camera.fov = cam.fov; camera.updateProjectionMatrix(); }
    uScale.value = renderer.domElement.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));

    // shadow-casting light follows the action
    const fp = f ? f.root.position : tmpV.set(pathAt(START, TRACK_W / 2, tmp).x, 0, tmp.z);
    key.position.copy(fp).addScaledVector(SUN_DIR, 60);
    key.target.position.copy(fp);

    drawHud(dtReal, speedFx);
    boardAcc += dtReal;
    if (boardAcc > 0.15) { boardAcc = 0; updateBoard(order, goal); }

    post.grade.uniforms.uSpeed.value += ((api.timeScale === 0 ? 0 : speedFx) - post.grade.uniforms.uSpeed.value) * damp(5, dtReal);
    post.grade.uniforms.uTime.value = clock % 10;
    post.composer.render();
  }

  setTeams(teamsRef());
  // _debug is only read by automated screenshot scripts
  Object.assign(api, { setTeams, render, gift, win: startWin, reset, _debug: { camera, scene, rigs, cam, renderer, win, qual, get clock() { return clock; } } });
  return api;
}
