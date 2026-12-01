// Freehand mode (freehand.html): the camera picture with glossy pipes drawn
// over it from the phone's orientation and motion (js/freehand-path.js).
// Recording keeps the camera video and the sensor samples in IndexedDB; a
// replay plays the video and rebuilds the pipes in time with it.

import * as THREE from '../vendor/three.module.min.js';
import { PipeBuilder, buildRecording } from './freehand-path.js';
import * as store from './store.js';
import { keepAwake } from './sensors.js';

const $ = (id) => document.getElementById(id);
const DEG = Math.PI / 180;
const FOV_LONG = 65;      // degrees across the long side of a phone's main camera (typical)
const RADIUS = 0.018;     // m: a pencil line you can see as a pipe from 30 cm
const CHUNK = 48;         // points per tube mesh (finished chunks are never rebuilt)
const GLASS = 0xcfeeff;   // a faint cold tint

// ---------------- 3D ----------------
const canvas = $('gl');
// preserveDrawingBuffer: Safari can hand captureStream() (video export) blank frames without it
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setClearColor(0x000000, 0);
renderer.outputColorSpace = THREE.SRGBColorSpace;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 1, 0.01, 100); // the pencil's tip is 30 cm away: nothing near may be cut off
scene.add(new THREE.HemisphereLight(0xffffff, 0x404040, 1.1));
const sun = new THREE.DirectionalLight(0xffffff, 1.6);
sun.position.set(2, 5, 3);
scene.add(sun);
scene.environment = studioEnvironment(); // reflections make the pipes glossy

/**
 * The camera picture as a WebGL background, cropped like the <video> on
 * screen (cover). Drawn only while exporting: then the canvas alone has to
 * hold the whole picture. Black for clips without video.
 */
const bgScene = new THREE.Scene();
const bgCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
function addBackground() {
  bgScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    uniforms: { uVideo: glassU.uVideo, uCover: glassU.uCover, uHasVideo: glassU.uHasVideo },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `uniform sampler2D uVideo; uniform vec2 uCover; uniform float uHasVideo; varying vec2 vUv;
      void main() { gl_FragColor = uHasVideo > 0.5 ? vec4(texture2D(uVideo, (vUv - 0.5) * uCover + 0.5).rgb, 1.0) : vec4(0.0, 0.0, 0.0, 1.0); }`,
    depthTest: false, depthWrite: false,
  })));
}

/** A small generated studio (bright panels in a grey room) for reflections. */
function studioEnvironment() {
  const s = new THREE.Scene();
  s.add(new THREE.Mesh(new THREE.BoxGeometry(10, 6, 10), new THREE.MeshBasicMaterial({ color: 0x3a3f45, side: THREE.BackSide })));
  // [width, height, position, rotation, colour]: ceiling, two walls, the far end
  for (const [w, h, pos, rot, c] of [
    [6, 3, [0, 2.95, 0], [Math.PI / 2, 0, 0], 0xffffff],
    [3, 3, [-4.95, 1, 0], [0, Math.PI / 2, 0], 0xffe2b0],
    [2, 2, [4.95, 0.5, 1], [0, -Math.PI / 2, 0], 0xb0d8ff],
    [3, 1.5, [0, 1, -4.95], [0, 0, 0], 0xffffff],
  ]) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide }));
    m.position.set(...pos);
    m.rotation.set(...rot);
    s.add(m);
  }
  const pm = new THREE.PMREMGenerator(renderer);
  const tex = pm.fromScene(s, 0.02).texture;
  pm.dispose();
  return tex;
}

/**
 * Glass over the camera picture. The camera video is fed into WebGL as a
 * texture, and the glass shows it bent along the tube's surface normal
 * (screen-space refraction, as games do it): a little across the middle, more
 * towards the edges, where light crosses more glass. On top come the studio
 * reflections and their highlights. The texture is mapped exactly as the
 * <video> under the canvas is cropped (object-fit: cover), so unbent parts
 * line up with the picture. Without a camera picture the glass is plain
 * transparency instead: almost clear facing the camera, denser at the edges.
 */
const glassU = {
  uVideo: { value: new THREE.VideoTexture(document.getElementById('video')) },
  uHasVideo: { value: 0 },
  uRes: { value: new THREE.Vector2(1, 1) },   // drawing buffer, px
  uCover: { value: new THREE.Vector2(1, 1) }, // screen uv -> video uv scale (cover crop)
  uRefract: { value: 0.035 },                 // bend, in screen fractions
};
glassU.uVideo.value.colorSpace = THREE.NoColorSpace; // sampled as stored (sRGB), like gl_FragColor at that point
addBackground();

function glassMaterial() {
  const m = new THREE.MeshPhysicalMaterial({
    color: GLASS, metalness: 0, roughness: 0.04, clearcoat: 1, clearcoatRoughness: 0.03,
    envMapIntensity: 1.6, transparent: true,
  });
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, glassU);
    sh.fragmentShader = 'uniform sampler2D uVideo;\nuniform float uHasVideo;\nuniform vec2 uRes;\nuniform vec2 uCover;\nuniform float uRefract;\n' +
      sh.fragmentShader.replace('#include <dithering_fragment>', `#include <dithering_fragment>
      vec3 nv = normalize(vNormal);
      float facing = abs(dot(nv, normalize(vViewPosition)));
      float rim = pow(1.0 - facing, 2.5);
      float shine = clamp((max(max(gl_FragColor.r, gl_FragColor.g), gl_FragColor.b) - 0.75) * 3.0, 0.0, 1.0);
      if (uHasVideo > 0.5) {
        vec2 suv = gl_FragCoord.xy / uRes - nv.xy * uRefract * (0.35 + 1.5 * rim);
        vec3 bg = texture2D(uVideo, clamp((suv - 0.5) * uCover + 0.5, 0.0, 1.0)).rgb;
        vec3 col = bg * vec3(0.9, 0.96, 1.0);
        col = mix(col, gl_FragColor.rgb, 0.55 * rim);
        gl_FragColor = vec4(col + shine * 0.5, 1.0);
      } else {
        gl_FragColor.a = max(mix(0.1, 0.8, rim), shine);
      }`);
  };
  return m;
}

/**
 * Draws the first `count` points as one continuous pipe. The tube is built
 * here rather than with TubeGeometry: its cross-section is carried from point
 * to point by parallel transport over the whole pipe, so it never twists or
 * jumps where one mesh chunk meets the next. One-sided material: where a
 * tight bend folds the tube, the inside doesn't show as dark patches.
 */
const SIDES = 16;
const UP = new THREE.Vector3(0, 1, 0);
class PipeView {
  constructor() {
    this.group = new THREE.Group();
    scene.add(this.group);
    this.meshes = new Map(); // key -> { mesh, end }
    this.mat = glassMaterial();
    // a half sphere closing each end, turned outwards (a whole one would show through the glass)
    this.capGeo = new THREE.SphereGeometry(RADIUS, SIDES, 8, 0, Math.PI * 2, 0, Math.PI / 2);
    this.frames = [];        // per point: { t: tangent, n: normal }
    this.framesFor = null;   // the points array they belong to
  }

  clear() {
    for (const { mesh } of this.meshes.values()) this.drop(mesh);
    this.meshes.clear();
    this.frames = [];
    this.framesFor = null;
  }

  drop(mesh) {
    this.group.remove(mesh);
    if (mesh.geometry !== this.capGeo) mesh.geometry.dispose();
  }

  put(key, end, make) {
    const old = this.meshes.get(key);
    if (old && old.end === end) return old.mesh;
    if (old) this.drop(old.mesh);
    const mesh = make();
    this.group.add(mesh);
    this.meshes.set(key, { mesh, end });
    return mesh;
  }

  /** Points from index `from` on were moved (a stroke's correction): rebuild what shows them. */
  invalidate(from) {
    for (const [key, v] of this.meshes) if (parseInt(v.end, 10) >= from - 1) { this.drop(v.mesh); this.meshes.delete(key); }
    this.frames.length = Math.min(this.frames.length, Math.max(from - 1, 0));
  }

  /** Tangent and parallel-transported normal at every point (the last one is redone as points arrive). */
  updateFrames(points) {
    if (this.framesFor !== points) { this.frames = []; this.framesFor = points; }
    const F = this.frames, n = points.length;
    F.length = Math.min(F.length, Math.max(n - 2, 0)); // the old last frame had no point after it
    for (let i = F.length; i < n; i++) {
      const p = (k) => points[Math.min(Math.max(k, 0), n - 1)].p;
      let t = sub3(p(i + 1), p(i - 1));
      if (len3(t) < 1e-9) t = F[i - 1]?.t ?? [1, 0, 0];
      t = norm3(t);
      let nn;
      if (i === 0 || !F[i - 1]) nn = perp3(t);
      else {
        const prev = F[i - 1].n, d = dot3(prev, t);
        nn = [prev[0] - d * t[0], prev[1] - d * t[1], prev[2] - d * t[2]];
        nn = len3(nn) < 1e-6 ? perp3(t) : norm3(nn);
      }
      F.push({ t, n: nn, s: i === 0 ? 0 : F[i - 1].s + len3(sub3(p(i), p(i - 1))) }); // s: length along the pipe
    }
  }

  /** Pipe radius at length s along it, with the balls inflated as at time T. */
  radiusAt(s, live) {
    let r = RADIUS;
    for (const b of live) {
      const ds = s - b.s;
      if (Math.abs(ds) >= b.r) continue;
      const sph = Math.sqrt(b.r * b.r - ds * ds);
      r = Math.pow(r ** 4 + sph ** 4, 0.25); // a smooth union: the ball flows into the pipe
    }
    return r;
  }

  /** Balls showing at time T: centre (length along the pipe), current radius, and a key for rebuilding. */
  liveBalls(balls, count, T) {
    const out = [];
    for (const b of balls || []) {
      if (b.i >= count || b.t > T || !this.frames[b.i]) continue;
      const k = inflate((T - b.t) / 1000);
      if (k <= 0) continue;
      out.push({ s: this.frames[b.i].s, r: b.size * RADIUS * k, key: `${b.i}:${Math.round(k * 60)}` });
    }
    return out;
  }

  /**
   * A tube through points a..b (inclusive) on the shared frames. Where a ball
   * swells it, each step is split into finer rings, and the normals lean
   * with the changing radius so the ball is shaded round.
   */
  tube(points, a, b, live) {
    const F = this.frames, rings = [];
    const lerp = (x, y, u) => [x[0] + (y[0] - x[0]) * u, x[1] + (y[1] - x[1]) * u, x[2] + (y[2] - x[2]) * u];
    for (let i = a; i <= b; i++) {
      const f = F[i], next = i < b ? F[i + 1] : null;
      const swollen = live.length && (this.radiusAt(f.s, live) > RADIUS * 1.02 || (next && this.radiusAt(next.s, live) > RADIUS * 1.02));
      const sub = next ? (swollen ? 6 : 1) : 1;
      for (let k = 0; k < sub; k++) {
        const u = k / sub;
        if (!next || u === 0) { rings.push({ c: points[i].p, t: f.t, n: f.n, s: f.s }); continue; }
        const t = norm3(lerp(f.t, next.t, u));
        let n = lerp(f.n, next.n, u);
        const d = dot3(n, t);
        n = norm3([n[0] - d * t[0], n[1] - d * t[1], n[2] - d * t[2]]);
        rings.push({ c: lerp(points[i].p, points[i + 1].p, u), t, n, s: f.s + (next.s - f.s) * u });
      }
    }
    for (const g of rings) g.r = live.length ? this.radiusAt(g.s, live) : RADIUS;
    const N = rings.length, pos = new Float32Array(N * SIDES * 3), nor = new Float32Array(N * SIDES * 3);
    rings.forEach((g, r) => {
      const p0 = rings[Math.max(r - 1, 0)], p1 = rings[Math.min(r + 1, N - 1)];
      const drds = p1.s > p0.s ? (p1.r - p0.r) / (p1.s - p0.s) : 0;
      const bn = cross3(g.t, g.n);
      for (let k = 0; k < SIDES; k++) {
        const th = (k / SIDES) * Math.PI * 2, cs = Math.cos(th), sn = Math.sin(th);
        const dir = [0, 1, 2].map((d) => cs * g.n[d] + sn * bn[d]);
        const nn = norm3([0, 1, 2].map((d) => dir[d] - g.t[d] * drds));
        const o = (r * SIDES + k) * 3;
        for (let d = 0; d < 3; d++) { nor[o + d] = nn[d]; pos[o + d] = g.c[d] + dir[d] * g.r; }
      }
    });
    const idx = [];
    for (let r = 0; r < N - 1; r++) {
      for (let k = 0; k < SIDES; k++) {
        const a0 = r * SIDES + k, a1 = r * SIDES + ((k + 1) % SIDES), b0 = a0 + SIDES, b1 = a1 + SIDES;
        idx.push(a0, a1, b0, a1, b1, b0); // counter-clockwise seen from outside
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setIndex(idx);
    return new THREE.Mesh(g, this.mat);
  }

  /** Draws the first `count` points, with the balls as they are at time T (ms, the samples' clock). */
  sync(points, count, balls = [], T = Infinity) {
    const want = new Set();
    this.updateFrames(points);
    const live = this.liveBalls(balls, count, T);
    for (const [key, idx] of [['cap0', 0], ['cap1', count - 1]]) {
      if (count < 1) break;
      want.add(key);
      const m = this.put(key, key === 'cap0' ? 0 : idx, () => new THREE.Mesh(this.capGeo, this.mat));
      m.position.set(...points[idx].p);
      const t = this.frames[idx]?.t ?? [0, 0, -1], out = key === 'cap0' ? t.map((x) => -x) : t;
      m.quaternion.setFromUnitVectors(UP, new THREE.Vector3(...out));
      m.scale.setScalar(live.length && this.frames[idx] ? this.radiusAt(this.frames[idx].s, live) / RADIUS : 1);
    }
    for (let c = 0; c * CHUNK < count - 1; c++) {
      const a = c * CHUNK, b = Math.min((c + 1) * CHUNK, count - 1);
      const key = `t${c}`;
      want.add(key);
      // balls that reach into this chunk, and how inflated they are
      const sa = this.frames[a].s, sb = this.frames[b].s;
      const here = live.filter((x) => x.s + x.r > sa && x.s - x.r < sb);
      // a ring's tangent depends on the next point: rebuilt once that arrives (and as its balls inflate)
      this.put(key, `${b}:${Math.min(b + 1, points.length - 1)}|${here.map((x) => x.key).join(',')}`, () => this.tube(points, a, b, here));
    }
    for (const [key, { mesh }] of this.meshes) if (!want.has(key)) { this.drop(mesh); this.meshes.delete(key); }
  }
}

/** A ball's size over time (s since the jerk): swells in ~0.4 s, a little past full and back. */
function inflate(age) {
  if (age <= 0) return 0;
  const x = Math.min(age / 0.4, 1) - 1, c = 1.7;
  return 1 + (c + 1) * x ** 3 + c * x ** 2;
}

const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len3 = (a) => Math.hypot(a[0], a[1], a[2]);
const norm3 = (a) => { const l = len3(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
/** Any unit vector square to t. */
const perp3 = (t) => norm3(Math.abs(t[1]) < 0.9 ? cross3(t, [0, 1, 0]) : cross3(t, [1, 0, 0]));

const pipes = new PipeView();
// for poking at it from the console: moleFreehand.freeCamera = true, then move moleFreehand.camera
const debug = { freeCamera: false, camera, get orbitCam() { return orbitCam; }, get builder() { return builder; } };
window.moleFreehand = debug;

/** Field of view of the camera picture as shown (object-fit: cover crops it). */
function fitCamera(W = canvas.clientWidth || window.innerWidth, H = canvas.clientHeight || window.innerHeight) {
  renderer.setSize(W, H, false);
  const vw = video.videoWidth || (W < H ? 9 : 16), vh = video.videoHeight || (W < H ? 16 : 9);
  const tl = Math.tan((FOV_LONG * DEG) / 2);
  const th = vh >= vw ? tl : (tl * vh) / vw; // half-height tangent of the full frame
  const sc = Math.max(W / vw, H / vh);
  camera.fov = (2 * Math.atan(th * (H / (vh * sc)))) / DEG;
  glassU.uCover.value.set(W / (vw * sc), H / (vh * sc));
  renderer.getDrawingBufferSize(glassU.uRes.value);
  camera.aspect = W / H;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', () => { if (!exporting) fitCamera(); });

// ---------------- orbit view ----------------
// A drag on the picture detaches the view from the phone, starting from
// exactly the frame on screen (no jump, the horizon's tilt kept): one finger
// turns the view about the drawing in the middle of the frame (or the
// pencil's tip if there is none), a pinch zooms, two fingers move. The
// drawing keeps growing from the sensors (live, while recording and in
// playback); a small pyramid shows where the phone is. "AR view" puts the
// view back behind the phone's camera.
const orbitCam = new THREE.PerspectiveCamera(60, 1, 0.01, 100);
const pivot = new THREE.Vector3();
const touches = new Map(); // pointerId -> { x, y }
let orbit = false;
const TURN = 0.008;        // rad per px of drag

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!orbit) {
    orbitCam.position.copy(camera.position);
    orbitCam.quaternion.copy(camera.quaternion);
    orbitCam.fov = camera.fov;
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    pivot.copy(camera.position).addScaledVector(fwd, pivotDepth(fwd));
    setOrbit(true);
  }
});
for (const ev of ['pointerup', 'pointercancel']) canvas.addEventListener(ev, (e) => touches.delete(e.pointerId));
canvas.addEventListener('pointermove', (e) => {
  const t = touches.get(e.pointerId);
  if (!t || !orbit) return;
  const before = [...touches.values()].map((p) => ({ ...p }));
  t.x = e.clientX; t.y = e.clientY;
  const after = [...touches.values()];
  if (after.length === 1) turnView(t.x - before[0].x, t.y - before[0].y);
  else if (after.length >= 2) {
    const mid = (l) => ({ x: (l[0].x + l[1].x) / 2, y: (l[0].y + l[1].y) / 2 }), span = (l) => Math.hypot(l[0].x - l[1].x, l[0].y - l[1].y);
    const m0 = mid(before), m1 = mid(after);
    zoomView(span(before) / Math.max(span(after), 1));
    panView(m1.x - m0.x, m1.y - m0.y);
  }
});
canvas.addEventListener('wheel', (e) => { if (orbit) { e.preventDefault(); zoomView(Math.exp(e.deltaY * 0.001)); } }, { passive: false });

/** Turns the view about the pivot, about the view's own up and right axes. */
function turnView(dx, dy) {
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(orbitCam.quaternion);
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(orbitCam.quaternion);
  const q = new THREE.Quaternion().setFromAxisAngle(up, -dx * TURN)
    .multiply(new THREE.Quaternion().setFromAxisAngle(right, -dy * TURN));
  orbitCam.position.sub(pivot).applyQuaternion(q).add(pivot);
  orbitCam.quaternion.premultiply(q);
}

/** Moves the view towards (k < 1) or away from (k > 1) the pivot. */
function zoomView(k) {
  const off = orbitCam.position.clone().sub(pivot);
  const d = Math.min(Math.max(off.length() * k, 0.05), 30);
  orbitCam.position.copy(pivot).add(off.setLength(d));
}

/** Slides the view and its pivot with two fingers. */
function panView(dx, dy) {
  const d = orbitCam.position.distanceTo(pivot);
  const perPx = (2 * d * Math.tan((orbitCam.fov * DEG) / 2)) / (canvas.clientHeight || 1);
  const shift = new THREE.Vector3(-dx * perPx, dy * perPx, 0).applyQuaternion(orbitCam.quaternion);
  orbitCam.position.add(shift);
  pivot.add(shift);
}

/** Distance along the line of sight to the drawing in the middle of the frame, or to the pencil's tip. */
function pivotDepth(fwd) {
  let best = null;
  for (const x of builder?.points || []) {
    const v = new THREE.Vector3(...x.p).sub(camera.position), d = v.dot(fwd);
    if (d < 0.05) continue;
    if (v.addScaledVector(fwd, -d).length() < d * 0.27 && (best == null || d < best)) best = d; // within ~15° of the centre
  }
  return best ?? 0.3;
}

function setOrbit(on) {
  orbit = on;
  phoneMark.visible = on;
  $('btn-ar').hidden = !on;
}
$('btn-ar').addEventListener('click', () => setOrbit(false));

/** The phone in orbit view: a small camera pyramid looking where the phone looks. */
const phoneMark = (() => {
  const w = 0.028, h = 0.05, d = 0.06, c = [[-w, -h], [w, -h], [w, h], [-w, h]].map(([x, y]) => [x, y, -d]);
  const v = [];
  for (const k of c) v.push(0, 0, 0, ...k);
  for (let i = 0; i < 4; i++) v.push(...c[i], ...c[(i + 1) % 4]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  const m = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xffb238 }));
  m.visible = false;
  scene.add(m);
  return m;
})();

// ---------------- state ----------------
const video = $('video');
let mode = 'home';        // home | live | play
let stream = null;        // camera
let builder = null;       // the pipe on screen
let wake = null;
let recorder = null, recChunks = [], recStart = 0, recSamples = null, recMime = '';
let clip = null, clipUrl = null, playT = 0, playing = false, lastFrame = performance.now();
let sawOrientation = false;

const screenAngle = () => screen.orientation?.angle ?? window.orientation ?? 0;
const r2 = (x) => (x == null ? null : Math.round(x * 100) / 100);

function onOrientation(e) {
  if (e.alpha == null) return;
  sawOrientation = true;
  feed(['o', performance.now(), r2(e.alpha), r2(e.beta), r2(e.gamma), screenAngle()]);
}
function onMotion(e) {
  const a = e.acceleration, g = e.accelerationIncludingGravity;
  if (!a || a.x == null) return;
  feed(['m', performance.now(), r2(a.x), r2(a.y), r2(a.z), r2(g?.x), r2(g?.y), r2(g?.z)]);
}
function feed(s) {
  if (mode !== 'live' || !builder) return;
  if (recSamples) {
    s[1] = Math.round((s[1] - recStart) * 10) / 10; // ms since the recording started (= video time)
    recSamples.push(s);
  }
  builder.push(s);
}

// ---------------- home ----------------
$('btn-start').addEventListener('click', async () => {
  const st = $('start-status');
  // iOS asks for motion and orientation from this tap; ask both at once
  const asks = [];
  if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') asks.push(DeviceMotionEvent.requestPermission().catch(() => 'denied'));
  if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') asks.push(DeviceOrientationEvent.requestPermission().catch(() => 'denied'));
  const res = await Promise.all(asks);
  if (res.includes('denied')) { setStatus(st, 'Motion access was refused. Allow it in the browser settings and reload.', 'bad'); return; }
  const cam = { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } };
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: cam, audio: true });
  } catch {
    // no microphone (refused or missing): the camera alone, recorded silent
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: cam, audio: false });
      toast('No microphone: clips are recorded without sound.', 5000);
    } catch {
      stream = null;
      toast('No camera (refused or missing): pipes are drawn on black, and only the movements are recorded.', 6000);
    }
  }
  enterLive();
});

async function refreshClips() {
  const list = await store.listClips();
  $('clips-card').hidden = !list.length;
  $('clips').innerHTML = '';
  for (const c of list) {
    const li = document.createElement('li');
    const meta = buildRecording(c.samples, { userAgent: c.ua });
    li.innerHTML = `<span class="num">${new Date(c.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · ${fmtTime(c.durationMs / 1000)} · ${meta.length.toFixed(2)} m${c.video ? '' : ' · no video'}</span><div><button data-play>Play</button><button data-del aria-label="Delete clip">Delete</button></div>`;
    li.querySelector('[data-play]').addEventListener('click', () => enterPlay(c));
    li.querySelector('[data-del]').addEventListener('click', async () => { await store.deleteClip(c.id); refreshClips(); });
    $('clips').appendChild(li);
  }
}

// ---------------- live ----------------
function enterLive() {
  mode = 'live';
  video.muted = true; // the camera's own sound would echo
  if (audio) audio.speaker.gain.value = 0;
  setOrbit(false);
  $('home').hidden = true;
  $('stage').hidden = false;
  $('bar-live').hidden = false;
  $('bar-play').hidden = true;
  video.removeAttribute('src');
  video.srcObject = stream;
  video.play().catch(() => {});
  video.onloadedmetadata = () => { if (!exporting) fitCamera(); };
  fitCamera();
  builder = new PipeBuilder();
  pipes.clear();
  wake = keepAwake();
  window.addEventListener('deviceorientation', onOrientation);
  window.addEventListener('devicemotion', onMotion);
  sawOrientation = false;
  setTimeout(() => { if (mode === 'live' && !sawOrientation) toast('No orientation sensor here: open this page on a phone.', 6000); }, 1500);
  $('hud-state').textContent = 'Ready';
  $('hud-state').className = 'chip num';
}

function leaveLive() {
  if (recorder) stopRecording();
  window.removeEventListener('deviceorientation', onOrientation);
  window.removeEventListener('devicemotion', onMotion);
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  wake?.release(); wake = null;
  video.srcObject = null;
  goHome();
}

$('btn-back').addEventListener('click', leaveLive);
$('btn-clear').addEventListener('click', () => { if (!recorder) { builder = new PipeBuilder(); pipes.clear(); } });
$('btn-rec').addEventListener('click', () => (recorder ? stopRecording() : startRecording()));

function startRecording() {
  recChunks = [];
  recMime = pickMime();
  const begin = () => {
    recStart = performance.now();
    recSamples = [];
    builder = new PipeBuilder(); // the replay rebuilds from these samples, so start from scratch
    pipes.clear();
    $('btn-rec').textContent = 'Stop';
    $('btn-clear').disabled = $('btn-back').disabled = true;
    $('hud-state').className = 'chip num live';
  };
  if (stream && window.MediaRecorder) {
    try {
      recorder = new MediaRecorder(stream, recMime ? { mimeType: recMime, videoBitsPerSecond: 2_500_000 } : undefined);
    } catch { recorder = new MediaRecorder(stream); }
    recorder.ondataavailable = (e) => { if (e.data?.size) recChunks.push(e.data); };
    recorder.onstart = begin;
    recorder.start(1000);
  } else {
    recorder = { stop() { this.onstop?.(); }, state: 'recording', fake: true }; // movements only
    begin();
  }
}

function stopRecording() {
  const r = recorder, samples = recSamples, durationMs = performance.now() - recStart;
  recorder = null; recSamples = null;
  $('btn-rec').textContent = 'Record';
  $('btn-clear').disabled = $('btn-back').disabled = false;
  $('hud-state').className = 'chip num';
  r.onstop = async () => {
    const blob = r.fake ? null : new Blob(recChunks, { type: r.mimeType || recMime || 'video/mp4' });
    const c = { id: Date.now(), version: 2, at: new Date().toISOString(), ua: navigator.userAgent, mime: blob?.type || null, video: blob, samples: samples || [], durationMs, fovLong: FOV_LONG };
    try {
      await store.saveClip(c);
      toast(`Saved: ${fmtTime(durationMs / 1000)}${blob ? `, ${(blob.size / 1e6).toFixed(1)} MB` : ' (movements only)'}. Play it from the start screen.`, 4000);
    } catch {
      toast("Couldn't save the clip: the browser's storage is full or blocked.", 6000);
    }
    refreshClips();
  };
  if (r.state !== 'inactive') r.stop(); else r.onstop();
}

// ---------------- playback ----------------
function enterPlay(c) {
  mode = 'play';
  video.muted = false; // a clip plays with its sound
  if (audio) audio.speaker.gain.value = 1;
  exported = null;
  $('btn-save').hidden = true;
  setOrbit(false);
  clip = c;
  $('home').hidden = true;
  $('stage').hidden = false;
  $('bar-live').hidden = true;
  $('bar-play').hidden = false;
  builder = buildRecording(c.samples, { userAgent: c.ua });
  pipes.clear();
  playT = 0;
  video.srcObject = null;
  if (clipUrl) URL.revokeObjectURL(clipUrl);
  clipUrl = c.video ? URL.createObjectURL(c.video) : null;
  if (clipUrl) { video.src = clipUrl; video.onloadedmetadata = () => { if (!exporting) fitCamera(); }; } else video.removeAttribute('src');
  fitCamera();
  $('play-dur').textContent = fmtTime(c.durationMs / 1000);
  $('hud-state').textContent = 'Replay';
  $('hud-state').className = 'chip num';
  setPlaying(true);
}

function setPlaying(on) {
  playing = on;
  $('btn-play').textContent = on ? 'Pause' : 'Play';
  if (!clipUrl) return;
  if (on) { if (clipT() >= clip.durationMs - 50) video.currentTime = 0; video.play().catch(() => setPlaying(false)); } else video.pause();
}

/** Clip time in ms: the video's clock when there is a video. */
function clipT() { return clipUrl ? video.currentTime * 1000 : playT; }

$('btn-play').addEventListener('click', () => setPlaying(!playing));
$('btn-close').addEventListener('click', () => { finishExport(false); setPlaying(false); exported = null; $('btn-save').hidden = true; video.removeAttribute('src'); video.load(); goHome(); });
$('scrub').addEventListener('input', () => {
  const t = ($('scrub').value / 1000) * clip.durationMs;
  if (clipUrl) video.currentTime = t / 1000; else playT = t;
});
video.addEventListener('ended', () => {
  if (mode !== 'play') return;
  setPlaying(false);
  if (exporting) finishExport(true);
});

// ---------------- sound ----------------
/** Video with sound, as the browser supports it: mp4 (H.264 + AAC) first, else webm (+ Opus). */
function pickMime() {
  return ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    .find((m) => window.MediaRecorder?.isTypeSupported?.(m)) || '';
}

// The <video>'s sound is routed through Web Audio once an export needs it
// (to the speakers, and to a stream the recorder can take). The route can't
// be undone, so the speaker branch is silenced while the camera is live.
let audio = null; // { ctx, speaker: GainNode, dest }
function clipAudio() {
  try {
    if (!audio) {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaElementSource(video), speaker = ctx.createGain(), dest = ctx.createMediaStreamDestination();
      src.connect(speaker).connect(ctx.destination);
      src.connect(dest);
      audio = { ctx, speaker, dest };
    }
    audio.ctx.resume?.();
    audio.speaker.gain.value = 1;
    return audio.dest.stream;
  } catch { return null; }
}

// ---------------- export to a video file ----------------
// Plays the clip from the start once and records the canvas (camera picture,
// pipe, balls; not the buttons) with MediaRecorder. The canvas renders at the
// export size meanwhile, shown on screen in the same proportions. The view can
// be turned while it runs; that goes into the video too.
let exporting = null;     // { recorder, chunks, mime }
let exported = null;      // { blob, name } ready to save
const exportSize = () => ((video.videoHeight || 16) >= (video.videoWidth || 9) ? [1080, 1920] : [1920, 1080]);

$('btn-export').addEventListener('click', () => (exporting ? finishExport(false) : startExport()));
$('btn-save').addEventListener('click', saveExport);

async function startExport() {
  if (!clip) return;
  const mime = pickMime();
  if (!canvas.captureStream || !window.MediaRecorder || !mime) { toast("This browser can't record the picture into a video.", 5000); return; }
  setPlaying(false);
  exported = null;
  $('btn-save').hidden = true;
  if (clipUrl) {
    video.currentTime = 0;
    await new Promise((res) => { video.addEventListener('seeked', res, { once: true }); setTimeout(res, 1500); });
  } else playT = 0;
  // the frame at export size, shown letterboxed in its own proportions
  const [EW, EH] = exportSize(), k = Math.min(window.innerWidth / EW, window.innerHeight / EH);
  renderer.setPixelRatio(1);
  Object.assign(canvas.style, { width: `${EW * k}px`, height: `${EH * k}px`, left: `${(window.innerWidth - EW * k) / 2}px`, top: `${(window.innerHeight - EH * k) / 2}px` });
  video.style.opacity = '0';
  const ex = exporting = { chunks: [], mime };
  fitCamera(EW, EH);
  const out = canvas.captureStream(30);
  const sound = clipUrl ? clipAudio() : null; // the clip's sound, through Web Audio (Safari can't capture a <video>'s own)
  for (const t of sound?.getAudioTracks() || []) out.addTrack(t);
  const rec = new MediaRecorder(out, { mimeType: mime, videoBitsPerSecond: 8_000_000, audioBitsPerSecond: 128_000 });
  rec.ondataavailable = (e) => { if (e.data?.size) ex.chunks.push(e.data); }; // the last piece arrives after stop()
  exporting.recorder = rec;
  rec.start(500);
  $('btn-export').textContent = 'Cancel export';
  $('btn-play').disabled = $('btn-close').disabled = $('scrub').disabled = true;
  setPlaying(true);
}

/** Stops the export; keep: the clip played to its end, offer the file. */
function finishExport(keep) {
  const ex = exporting;
  if (!ex) return;
  exporting = null;
  setPlaying(false);
  ex.recorder.onstop = () => {
    if (!keep) { toast('Export cancelled.'); return; }
    const type = ex.recorder.mimeType || ex.mime, ext = type.includes('mp4') ? 'mp4' : 'webm';
    const d = new Date(clip.at), pad = (x) => String(x).padStart(2, '0');
    exported = { blob: new Blob(ex.chunks, { type }), name: `mole-freehand-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.${ext}` };
    $('btn-save').hidden = false;
    toast(`Video ready: ${(exported.blob.size / 1e6).toFixed(1)} MB. Tap Save video.`, 5000);
  };
  if (ex.recorder.state !== 'inactive') ex.recorder.stop(); else ex.recorder.onstop();
  // back to the screen's own frame
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  Object.assign(canvas.style, { width: '', height: '', left: '', top: '' });
  video.style.opacity = '';
  fitCamera();
  $('btn-export').textContent = 'Export video';
  $('btn-play').disabled = $('btn-close').disabled = $('scrub').disabled = false;
  $('hud-state').textContent = 'Replay';
}

/** Share sheet where there is one (on iPhone: Save Video puts it in Photos), else a download. */
async function saveExport() {
  if (!exported) return;
  const file = new File([exported.blob], exported.name, { type: exported.blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return; } catch (e) { if (e?.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = exported.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function goHome() {
  mode = 'home';
  $('stage').hidden = true;
  $('home').hidden = false;
  pipes.clear();
  builder = null;
  refreshClips();
}

// ---------------- frame loop ----------------
function frame(now) {
  const dt = Math.min((now - lastFrame) / 1000, 0.25);
  lastFrame = now;
  if (mode !== 'home' && builder) {
    let pose, count;
    if (mode === 'live') {
      pose = builder.q ? { q: builder.q, pos: builder.pos } : null;
      count = builder.points.length;
      const recT = recSamples ? (now - recStart) / 1000 : null;
      $('hud-state').textContent = recT != null ? `REC ${fmtTime(recT)}` : 'Ready';
      $('hud-info').textContent = `${builder.length.toFixed(2)} m · ${builder.moving ? 'drawing' : 'still'}`;
    } else {
      if (playing && !clipUrl) { playT += dt * 1000; if (playT >= clip.durationMs) { playT = clip.durationMs; setPlaying(false); } }
      const t = Math.min(clipT(), clip.durationMs);
      pose = builder.poseAt(t);
      count = builder.countAt(t);
      $('play-time').textContent = fmtTime(t / 1000);
      if (document.activeElement !== $('scrub')) $('scrub').value = Math.round((t / Math.max(clip.durationMs, 1)) * 1000);
      const shown = count ? builder.points[count - 1] : null;
      $('hud-info').textContent = `${shown ? lengthUpTo(count).toFixed(2) : '0.00'} m`;
    }
    if (pose && !debug.freeCamera) {
      camera.quaternion.set(...pose.q);
      camera.position.set(...pose.pos);
      phoneMark.quaternion.copy(camera.quaternion);
      phoneMark.position.copy(camera.position);
    }
    glassU.uHasVideo.value = video.readyState >= 2 && video.videoWidth > 0 ? 1 : 0;
    if (builder.dirtyFrom !== Infinity) { pipes.invalidate(builder.dirtyFrom); builder.dirtyFrom = Infinity; }
    // the balls' clock: the samples' time (ms since recording started, or performance.now() before)
    const T = mode === 'live' ? (recSamples ? now - recStart : now) : Math.min(clipT(), clip.durationMs);
    pipes.sync(builder.points, count, builder.balls, T);
    if (orbit) {
      orbitCam.aspect = camera.aspect;
      orbitCam.updateProjectionMatrix();
      phoneMark.visible = orbitCam.position.distanceTo(camera.position) > 0.12; // not while it would sit on the lens
    }
    if (exporting) {
      renderer.autoClear = false;
      renderer.clear();
      renderer.render(bgScene, bgCam);
      renderer.render(scene, orbit ? orbitCam : camera);
      renderer.autoClear = true;
      $('hud-state').textContent = `Exporting ${fmtTime(clipT() / 1000)} / ${fmtTime(clip.durationMs / 1000)}`;
      if (!clipUrl && !playing) finishExport(true);
    } else {
      renderer.render(scene, orbit ? orbitCam : camera);
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

let lenCache = { pts: null, acc: [] };
/** Pipe length (m) of the first n points (joint duplicates add nothing). */
function lengthUpTo(n) {
  const pts = builder.points;
  if (lenCache.pts !== pts) lenCache = { pts, acc: [0] };
  const acc = lenCache.acc;
  for (let i = acc.length; i < pts.length; i++) {
    const a = pts[i - 1].p, b = pts[i].p;
    acc.push(acc[i - 1] + Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
  }
  return acc[Math.max(n - 1, 0)] ?? 0;
}

// ---------------- bits ----------------
function fmtTime(s) {
  s = Math.max(0, Math.round(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function setStatus(el, text, cls = '') { el.textContent = text; el.className = 'status ' + cls; }
let toastTimer = 0;
function toast(text, ms = 3000) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

refreshClips();
