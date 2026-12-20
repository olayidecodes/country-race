// Look-dev pieces for the 3D race: sunset sky, photographic billboards (crowd,
// trees) and the post-processing chain. race3d.js places and drives them.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

// Direction the sunlight comes from: low, over the infield side of both straights.
export const SUN_DIR = new THREE.Vector3(0.42, 0.46, -0.78).normalize();

export async function loadTex(url, { srgb = true, repeat = false, aniso = 8 } = {}) {
  const t = await new THREE.TextureLoader().loadAsync(url);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = aniso;
  return t;
}

// ── Sky ───────────────────────────────────────────────────────────────
// The painting covers 180° and is mirrored across the z axis, so it never shows
// a seam and the sun sits ahead of the field on both straights.
export function makeSky(tex) {
  return new THREE.Mesh(new THREE.SphereGeometry(1200, 48, 24), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: { map: { value: tex }, gain: { value: 1 } },
    vertexShader: `varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `uniform sampler2D map; uniform float gain; varying vec3 vP;
      void main(){
        vec3 d = normalize(vP);
        float u = abs(atan(d.x, -d.z)) / 3.14159265;
        float el = asin(clamp(d.y, -1., 1.)) / 1.5707963;
        float v = el >= 0. ? 0.222 + pow(el, 0.82) * 0.77 : 0.222 + el * 0.5;
        // textureGrad: atan's branch cut would otherwise pick a tiny mip along the mirror line
        vec2 uv = vec2(clamp(u, .001, .999), clamp(v, .002, .998));
        vec3 c = textureLod(map, uv, 0.).rgb;
        c = mix(vec3(dot(c, vec3(.3,.59,.11))), c, .68) * vec3(.94, 1.02, 1.1);
        // recover some highlight energy so clouds near the sun glow
        float l = dot(c, vec3(.3,.59,.11));
        gl_FragColor = vec4(c * (0.62 + l * l * 2.6) * gain, 1.);
      }`,
  }));
}
export function makeEnvironment(renderer, skyTex) {
  const s = new THREE.Scene(), sky = makeSky(skyTex);
  sky.scale.setScalar(0.05); sky.material.uniforms.gain.value = 1.5;
  s.add(sky);
  const bounce = new THREE.Mesh(new THREE.CircleGeometry(50, 24), new THREE.MeshBasicMaterial({ color: 0x3a2619 }));
  bounce.rotation.x = -Math.PI / 2; bounce.position.y = -3; s.add(bounce);
  // soft overhead panel: stands in for the floodlights in reflections
  const lamp = new THREE.Mesh(new THREE.PlaneGeometry(26, 14), new THREE.MeshBasicMaterial({ color: new THREE.Color(3.2, 3.0, 2.8), side: THREE.DoubleSide }));
  lamp.rotation.x = Math.PI / 2; lamp.position.set(0, 26, 8); s.add(lamp);
  const pm = new THREE.PMREMGenerator(renderer);
  const rt = pm.fromScene(s, 0.02, 0.1, 200);
  pm.dispose();
  return rt.texture;
}

// ── Billboards: camera-facing cut-outs, one draw call per set ─────────
// items: [{ x, y, z, h, cell, flip, tint, hop }]
export function billboards(tex, cols, rows, cellAspect, items, { uTime, uExcite, fog, light = 1 }) {
  const n = items.length;
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-.5, 0, 0, .5, 0, 0, .5, 1, 0, -.5, 1, 0], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  const at = new Float32Array(n * 4), cell = new Float32Array(n * 4), tint = new Float32Array(n * 3);
  items.forEach((o, i) => {
    at.set([o.x, o.y, o.z, o.h], i * 4);
    cell.set([o.cell % cols, rows - 1 - Math.floor(o.cell / cols), o.flip ? -1 : 1, o.hop || 0], i * 4);
    tint.set(o.tint || [1, 1, 1], i * 3);
  });
  g.setAttribute('aAt', new THREE.InstancedBufferAttribute(at, 4));
  g.setAttribute('aCell', new THREE.InstancedBufferAttribute(cell, 4));
  g.setAttribute('aTint', new THREE.InstancedBufferAttribute(tint, 3));
  g.instanceCount = n;
  const m = new THREE.Mesh(g, new THREE.ShaderMaterial({
    uniforms: { map: { value: tex }, uTime, uExcite, uLight: { value: light }, fogColor: { value: fog.color }, fogDensity: { value: fog.density } },
    side: THREE.DoubleSide,
    vertexShader: `
      attribute vec4 aAt; attribute vec4 aCell; attribute vec3 aTint;
      uniform float uTime; uniform float uExcite;
      varying vec2 vUv; varying vec3 vTint; varying float vD; varying float vY;
      void main(){
        vec3 c = aAt.xyz;
        vec2 to = normalize(cameraPosition.xz - c.xz);
        vec3 right = vec3(to.y, 0., -to.x);
        float ph = c.x * 1.7 + c.z * .9 + c.y * 3.1;
        float hop = max(0., sin(uTime * (5. + aCell.w * 3.) + ph)) * (.03 + .26 * uExcite) * aCell.w;
        float lean = sin(uTime * 2.3 + ph) * .05 * aCell.w;
        vec3 p = c + right * ((position.x + position.y * lean) * aAt.w * ${cellAspect.toFixed(4)}) + vec3(0., position.y * aAt.w + hop, 0.);
        vec2 q = vec2(aCell.z > 0. ? uv.x : 1. - uv.x, uv.y);
        vUv = (aCell.xy + clamp(q, .006, .994)) / vec2(${cols.toFixed(1)}, ${rows.toFixed(1)});
        vTint = aTint; vY = position.y;
        vec4 mv = viewMatrix * vec4(p, 1.); vD = -mv.z;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      uniform sampler2D map; uniform vec3 fogColor; uniform float fogDensity; uniform float uLight;
      varying vec2 vUv; varying vec3 vTint; varying float vD; varying float vY;
      void main(){
        vec4 t = texture2D(map, vUv);
        if (t.a < .42) discard;
        vec3 c = t.rgb * vTint * uLight * mix(.45, 1., smoothstep(0., .5, vY));
        float f = 1. - exp(-fogDensity * fogDensity * vD * vD);
        gl_FragColor = vec4(mix(c, fogColor, f), 1.);
      }`,
  }));
  m.frustumCulled = false;
  return m;
}

// ── Post: MSAA scene → bloom → grade (tone map, speed blur, vignette) ─
export function makePost(renderer, scene, camera) {
  const rt = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 2 });
  const composer = new EffectComposer(renderer, rt);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(4, 4), 0.34, 0.6, 1.0);
  const setSize = bloom.setSize.bind(bloom);
  bloom.setSize = (w, h) => setSize(w / 2, h / 2);   // half-res bloom looks the same, costs a quarter
  composer.addPass(bloom);
  const grade = new ShaderPass(new THREE.ShaderMaterial({
    uniforms: { tDiffuse: { value: null }, uSpeed: { value: 0 }, uTime: { value: 0 }, uExposure: { value: 1.22 } },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
    fragmentShader: `
      uniform sampler2D tDiffuse; uniform float uSpeed; uniform float uTime; uniform float uExposure; varying vec2 vUv;
      vec3 aces(vec3 x){ return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14), 0., 1.); }
      void main(){
        vec2 c = vUv - vec2(.5, .56);
        float edge = smoothstep(.16, .62, length(c * vec2(.8, 1.)));
        vec3 col = vec3(0.);
        for (int i = 0; i < 5; i++) col += texture2D(tDiffuse, vUv - c * (float(i) / 4.) * edge * uSpeed * .11).rgb;
        col /= 5.;
        col = aces(col * uExposure);
        // grade: cool shadows, warm highlights, a little extra saturation
        float l = dot(col, vec3(.2126, .7152, .0722));
        col = mix(vec3(l), col, 1.04);
        col += mix(vec3(-.004, .002, .018), vec3(.02, .006, -.014), smoothstep(.1, .75, l));
        col *= 1. - .32 * smoothstep(.42, .85, length(vUv - .5));
        col = pow(max(col, 0.), vec3(1. / 2.2));
        col += (fract(sin(dot(gl_FragCoord.xy + uTime, vec2(12.9898, 78.233))) * 43758.5453) - .5) * .022;
        gl_FragColor = vec4(col, 1.);
      }`,
  }));
  composer.addPass(grade);
  return { composer, bloom, grade };
}
