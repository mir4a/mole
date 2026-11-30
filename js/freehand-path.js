// Freehand mode, the part without a browser: turns the phone's orientation
// and motion samples into a pipe that grows through the room.
//
// World frame: three.js style, y up, the start's horizontal heading arbitrary
// (iOS reports alpha relative to where the page started). The camera looks
// along -z of the phone, out of its back.
//
// The phone can't measure how far a hand moves (double-integrating the
// accelerometer drifts by metres within seconds), only how it turns. So:
//  - the viewer walks forward along the phone's horizontal heading at a speed
//    taken from how much the phone shakes (walking bounce), not at all when it
//    is held still;
//  - the pipe's head stays REACH metres in front of the camera and DROP below
//    eye level, so turning the phone bends the pipe and walking stretches it
//    out under and ahead of you.
// Everything drawn stays where it was put: turn around and the pipe is behind.
//
// Samples are compact arrays (also the recording format):
//   ['o', tMs, alpha, beta, gamma, screenAngle]   deviceorientation, degrees
//   ['m', tMs, ax, ay, az]                        devicemotion.acceleration, m/s²

const DEG = Math.PI / 180;
const REACH = 1.2;       // m from the camera to the pipe's head
const DROP = 0.3;        // m below eye level: walking over the pipe never puts the camera inside it
const STEP = 0.04;       // m between pipe points
const HEAD_TAU = 0.12;   // s, smoothing of the head (hand tremor)
const SHAKE_WIN = 1000;  // ms of motion for the shake level
const SHAKE_FLOOR = 0.35; // m/s² RMS of a phone held in a hand: no walking
const SHAKE_GAIN = 0.8;  // (m/s) per (m/s²) of RMS above the floor
const V_MAX = 2;         // m/s, a brisk walk
const V_TAU = 0.6;       // s, how fast the speed follows the shake
const BEND = 35 * DEG;   // a turn sharper than this over ~2 STEPs starts a new pipe

// ---------- quaternions [x, y, z, w] ----------

export function quatFromEulerYXZ(x, y, z) {
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 - s1 * s2 * c3,
    c1 * c2 * c3 + s1 * s2 * s3,
  ];
}

export function quatMul(a, b) {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [
    ax * bw + aw * bx + ay * bz - az * by,
    ay * bw + aw * by + az * bx - ax * bz,
    az * bw + aw * bz + ax * by - ay * bx,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatRotate(q, v) {
  const [x, y, z, w] = q;
  const ix = w * v[0] + y * v[2] - z * v[1];
  const iy = w * v[1] + z * v[0] - x * v[2];
  const iz = w * v[2] + x * v[1] - y * v[0];
  const iw = -x * v[0] - y * v[1] - z * v[2];
  return [
    ix * w + iw * -x + iy * -z - iz * -y,
    iy * w + iw * -y + iz * -x - ix * -z,
    iz * w + iw * -z + ix * -y - iy * -x,
  ];
}

const Q_CAM = [-Math.SQRT1_2, 0, 0, Math.SQRT1_2]; // looking out of the back, not down at the floor

/** Camera orientation for deviceorientation angles (degrees) and the screen's rotation. */
export function cameraQuat(alpha, beta, gamma, screenAngle = 0) {
  let q = quatFromEulerYXZ(beta * DEG, alpha * DEG, -gamma * DEG);
  q = quatMul(q, Q_CAM);
  const h = (-screenAngle * DEG) / 2;
  return quatMul(q, [0, 0, Math.sin(h), Math.cos(h)]);
}

/** Spherical blend of two quaternions (for replays between samples). */
export function quatSlerp(a, b, t) {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const bb = d < 0 ? b.map((x) => -x) : b;
  d = Math.abs(d);
  if (d > 0.9995) {
    const r = a.map((x, i) => x + (bb[i] - x) * t), n = Math.hypot(...r);
    return r.map((x) => x / n);
  }
  const th = Math.acos(d), s = Math.sin(th);
  const ka = Math.sin((1 - t) * th) / s, kb = Math.sin(t * th) / s;
  return a.map((x, i) => x * ka + bb[i] * kb);
}

// ---------- the pipe ----------

/**
 * Feed samples in time order with push(); read points ({ p, t, run }) and the
 * pose. Runs are pieces of pipe between sharp bends; each run gets its own
 * colour and a ball joint at each end.
 */
export class PipeBuilder {
  constructor() {
    this.points = [];      // { p: [x, y, z], t, run }
    this.poses = [];       // { t, q, pos } at every orientation sample (for replays)
    this.q = null;
    this.pos = [0, 0, 0];  // the viewer (camera), metres
    this.head = null;
    this.v = 0;
    this.shake = [];       // [t, |a|²]
    this.shakeSum = 0;
    this.run = 0;
    this.length = 0;
    this.lastT = null;
  }

  push(s) {
    if (s[0] === 'm') return this.pushMotion(s[1], s[2], s[3], s[4]);
    if (s[0] === 'o') return this.pushOrientation(s[1], s[2], s[3], s[4], s[5]);
  }

  pushMotion(t, x, y, z) {
    if (x == null) return;
    const e = x * x + y * y + z * z;
    this.shake.push([t, e]);
    this.shakeSum += e;
    while (this.shake.length && t - this.shake[0][0] > SHAKE_WIN) this.shakeSum -= this.shake.shift()[1];
  }

  /** Shake level: RMS of the gravity-free acceleration over the last second. */
  get rms() { return this.shake.length ? Math.sqrt(Math.max(this.shakeSum, 0) / this.shake.length) : 0; }

  pushOrientation(t, alpha, beta, gamma, screen) {
    if (alpha == null || beta == null || gamma == null) return;
    const dt = this.lastT == null ? 0 : Math.min(Math.max((t - this.lastT) / 1000, 0), 0.2);
    this.lastT = t;
    this.q = cameraQuat(alpha, beta, gamma, screen || 0);
    const fwd = quatRotate(this.q, [0, 0, -1]);

    // walk: along the horizontal heading, at a speed from the shake
    const target = Math.min(Math.max((this.rms - SHAKE_FLOOR) * SHAKE_GAIN, 0), V_MAX);
    this.v += (target - this.v) * (1 - Math.exp(-dt / V_TAU));
    const h = Math.hypot(fwd[0], fwd[2]);
    if (h > 0.2 && this.v > 0.01) {
      this.pos = [this.pos[0] + (fwd[0] / h) * this.v * dt, this.pos[1], this.pos[2] + (fwd[2] / h) * this.v * dt];
    }
    this.poses.push({ t, q: this.q, pos: this.pos.slice() });

    // head: REACH in front of the camera, smoothed
    const want = this.pos.map((x, i) => x + fwd[i] * REACH - (i === 1 ? DROP : 0));
    if (!this.head) this.head = want;
    else {
      const k = 1 - Math.exp(-dt / HEAD_TAU);
      this.head = this.head.map((x, i) => x + (want[i] - x) * k);
    }
    this.addPoint(t);
  }

  addPoint(t) {
    const pts = this.points, last = pts.at(-1);
    if (last && dist(last.p, this.head) < STEP) return;
    if (last) {
      this.length += dist(last.p, this.head);
      const prev = pts.at(-3);
      if (prev && prev.run === this.run && angle(sub(last.p, prev.p), sub(this.head, last.p)) > BEND) {
        this.run++;
        pts.push({ p: last.p.slice(), t, run: this.run }); // the new pipe starts at the joint
      }
    }
    pts.push({ p: this.head.slice(), t, run: this.run });
  }

  /** Camera pose at time t (ms), between recorded samples. */
  poseAt(t) {
    const P = this.poses;
    if (!P.length) return null;
    if (t <= P[0].t) return P[0];
    if (t >= P.at(-1).t) return P.at(-1);
    let lo = 0, hi = P.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (P[mid].t <= t) lo = mid; else hi = mid; }
    const a = P[lo], b = P[hi], k = (t - a.t) / Math.max(b.t - a.t, 1e-6);
    return { t, q: quatSlerp(a.q, b.q, k), pos: a.pos.map((x, i) => x + (b.pos[i] - x) * k) };
  }

  /** How many points were drawn by time t (ms). */
  countAt(t) {
    let lo = 0, hi = this.points.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.points[mid].t <= t) lo = mid + 1; else hi = mid; }
    return lo;
  }
}

/** Builds the whole pipe of a recording at once (for replays). */
export function buildRecording(samples) {
  const b = new PipeBuilder();
  for (const s of samples) b.push(s);
  return b;
}

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
function angle(a, b) {
  const la = Math.hypot(...a), lb = Math.hypot(...b);
  if (la < 1e-9 || lb < 1e-9) return 0;
  return Math.acos(Math.min(Math.max((a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb), -1), 1));
}
