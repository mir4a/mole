// Freehand mode, the part without a browser: turns the phone's orientation
// and motion samples into a pipe drawn like a pencil line in the room.
//
// World frame: three.js style, y up, the start's horizontal heading arbitrary
// (iOS reports alpha relative to where the page started). The camera looks
// along -z of the phone, out of its back; the camera's axes are the phone's
// own (x right, y to the top edge, z out of the screen).
//
// The pencil's tip is REACH in front of the camera. It moves only when the
// phone does:
//  - turning the phone swings the tip (orientation is measured well);
//  - moving the phone moves the tip with it. A hand's movement is measured
//    stroke by stroke: the gravity-free acceleration, turned into the room's
//    frame, is integrated twice from the moment the phone starts moving, and
//    when it is still again its velocity must be zero, so the velocity error
//    found then is taken off the whole stroke as a constant bias (the same
//    zero-velocity trick the metro tracker uses at stations).
// Held still, nothing changes: tremor moves the tip by less than a STEP.
//
// Samples are compact arrays (also the recording format):
//   ['o', tMs, alpha, beta, gamma, screenAngle]          deviceorientation, degrees
//   ['m', tMs, ax, ay, az, gx, gy, gz]                   devicemotion: acceleration
//                                                        and accelerationIncludingGravity, m/s²
// (Clips from the first version have no g*: their sign is taken from the platform.)

const DEG = Math.PI / 180;
const REACH = 0.3;        // m from the camera to the pencil's tip
const STEP = 0.012;       // m between pipe points: not much under the pipe's radius, or jitter folds the tube
// The tip is smoothed by a One Euro filter: heavily when it moves slowly (hand
// tremor, sensor noise), hardly at all in a fast stroke (no lag).
const TIP_MIN_CUTOFF = 1.5; // Hz at rest
const TIP_BETA = 4;         // Hz more per m/s of tip speed
const TIP_D_CUTOFF = 1;     // Hz, for the speed estimate
const STILL_WIN = 250;    // ms of motion for the stillness test
const START_ACC = 0.45;   // m/s² RMS: the phone is being moved
const STILL_ACC = 0.18;   // m/s² RMS: ... and is held still again
const STILL_SEC = 0.15;   // s below STILL_ACC that end a stroke
const MAX_STROKE = 6;     // s: past this, end the stroke anyway (drift grows with t²)
// A sharp jerk of the hand (a flick: 15-40 m/s², where drawing strokes stay
// under ~5) inflates the pipe into a ball at that spot.
const JERK_ACC = 12;      // m/s² of gravity-free acceleration
const JERK_GAP = 400;     // ms between two balls
const BALL_MIN = 3;       // ball radius in pipe radii, at JERK_ACC...
const BALL_MAX = 5;       // ... and for the hardest flicks (30 m/s² and up)
const LEAK_AFTER = 1.5;   // s: a hand gesture is shorter; past this (a moving train, a walk)...
const LEAK_TAU = 0.5;     // s ... the velocity fades, so drift can't build up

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
 * Feed samples in time order with push(); read points ({ p, t }) and the
 * pose. Corrections at the end of a stroke move points already drawn:
 * `dirtyFrom` is the first point index that changed since the caller last
 * reset it.
 */
export class PipeBuilder {
  constructor({ accSign = null } = {}) {
    this.points = [];      // { p: [x, y, z], t }
    this.poses = [];       // { t, q, pos } at every orientation sample (for replays)
    this.q = null;
    this.pos = [0, 0, 0];  // the phone (camera), metres
    this.vel = [0, 0, 0];
    this.tip = null;
    this.accSign = accSign; // +1 as the spec says, -1 on iPhone (found from gravity)
    this.win = [];         // [t, |a|²] for the stillness test
    this.winSum = 0;
    this.stroke = null;    // { t0, iPoint, iPose }
    this.stillFor = 0;
    this.length = 0;
    this.lastT = null;
    this.lastMotionT = null;
    this.dirtyFrom = Infinity;
    this.balls = [];       // { t, i, size }: inflate at point i from time t, to size pipe radii
    this.jerk = null;
    this.lastBallT = -Infinity;
  }

  push(s) {
    if (s[0] === 'm') return this.pushMotion(s[1], [s[2], s[3], s[4]], s[5] == null ? null : [s[5], s[6], s[7]]);
    if (s[0] === 'o') return this.pushOrientation(s[1], s[2], s[3], s[4], s[5]);
  }

  get moving() { return !!this.stroke; }

  /** RMS of the gravity-free acceleration over the last STILL_WIN ms. */
  get rms() { return this.win.length ? Math.sqrt(Math.max(this.winSum, 0) / this.win.length) : 0; }

  pushMotion(t, a, g) {
    if (a[0] == null) return;
    const dt = this.lastMotionT == null ? 0 : Math.min(Math.max((t - this.lastMotionT) / 1000, 0), 0.1);
    this.lastMotionT = t;
    // which way the platform's acceleration points: gravity, turned into the
    // room, must point up (the spec) or down (iPhone)
    if (this.accSign == null && g && this.q && !this.stroke) {
      const gw = quatRotate(this.q, g), m = Math.hypot(...gw);
      if (m > 8 && m < 11.5 && Math.abs(gw[1]) > 0.9 * m) this.accSign = Math.sign(gw[1]);
    }
    const e = a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
    this.watchJerk(t, Math.sqrt(e));
    this.win.push([t, e]);
    this.winSum += e;
    while (this.win.length && t - this.win[0][0] > STILL_WIN) this.winSum -= this.win.shift()[1];
    if (!this.q || this.accSign == null) return;

    const rms = this.rms;
    if (!this.stroke) {
      if (rms < START_ACC) return;
      this.stroke = { t0: t, iPoint: this.points.length, iPose: this.poses.length };
      this.vel = [0, 0, 0];
      this.stillFor = 0;
    }
    const aw = quatRotate(this.q, a).map((x) => x * this.accSign);
    const leak = (t - this.stroke.t0) / 1000 > LEAK_AFTER ? Math.exp(-dt / LEAK_TAU) : 1;
    for (let i = 0; i < 3; i++) {
      this.vel[i] = (this.vel[i] + aw[i] * dt) * leak;
      this.pos[i] += this.vel[i] * dt;
    }
    this.stillFor = rms < STILL_ACC ? this.stillFor + dt : 0;
    if (this.stillFor >= STILL_SEC || (t - this.stroke.t0) / 1000 > MAX_STROKE) this.endStroke(t);
    this.moveTip(t);
  }

  /** Follows a jerk to its peak; a ball goes where the tip was at the peak, sized by it. */
  watchJerk(t, mag) {
    const j = this.jerk;
    if (j) {
      if (mag > j.peak) { j.peak = mag; j.t = t; j.i = this.points.length - 1; }
      if (mag < JERK_ACC / 2) {
        this.jerk = null;
        if (j.i >= 0) {
          const size = BALL_MIN + Math.min(Math.max((j.peak - JERK_ACC) / (30 - JERK_ACC), 0), 1) * (BALL_MAX - BALL_MIN);
          this.balls.push({ t: j.t, i: j.i, size });
          this.lastBallT = j.t;
        }
      }
    } else if (mag > JERK_ACC && t - this.lastBallT > JERK_GAP) {
      this.jerk = { peak: mag, t, i: this.points.length - 1 };
    }
  }

  /** Still again: the velocity must be zero, so its error is a bias over the stroke. */
  endStroke(t) {
    const st = this.stroke, T = (t - st.t0) / 1000;
    this.stroke = null;
    if (T <= 0) return;
    const b = this.vel.map((v) => v / T);
    const off = (tp) => { const s = Math.max(0, (tp - st.t0) / 1000); return b.map((x) => -0.5 * x * s * s); };
    for (let i = st.iPoint; i < this.points.length; i++) {
      const o = off(this.points[i].t);
      this.points[i].p = this.points[i].p.map((x, k) => x + o[k]);
    }
    for (let i = st.iPose; i < this.poses.length; i++) {
      const o = off(this.poses[i].t);
      this.poses[i].pos = this.poses[i].pos.map((x, k) => x + o[k]);
    }
    const o = off(t);
    this.pos = this.pos.map((x, k) => x + o[k]);
    if (this.tip) this.tip = this.tip.map((x, k) => x + o[k]);
    this.vel = [0, 0, 0];
    this.dirtyFrom = Math.min(this.dirtyFrom, Math.max(st.iPoint - 1, 0));
    this.length = 0;
    for (let i = 1; i < this.points.length; i++) this.length += dist(this.points[i - 1].p, this.points[i].p);
  }

  pushOrientation(t, alpha, beta, gamma, screen) {
    if (alpha == null || beta == null || gamma == null) return;
    const dt = this.lastT == null ? 0 : Math.min(Math.max((t - this.lastT) / 1000, 0), 0.2);
    this.lastT = t;
    this.q = cameraQuat(alpha, beta, gamma, screen || 0);
    this.poses.push({ t, q: this.q, pos: this.pos.slice() });
    this.moveTip(t);
  }

  moveTip(t) {
    if (!this.q) return;
    const fwd = quatRotate(this.q, [0, 0, -1]);
    const want = this.pos.map((x, i) => x + fwd[i] * REACH);
    const dt = this.tipT == null ? 0 : (t - this.tipT) / 1000;
    if (!this.tip) { this.tip = want; this.tipV = 0; this.tipT = t; }
    else if (dt > 0) {
      this.tipT = t;
      // One Euro filter: the cutoff rises with the tip's (smoothed) speed
      const al = (fc) => 1 / (1 + 1 / (2 * Math.PI * fc * Math.min(dt, 0.1)));
      const speed = dist(want, this.tip) / dt;
      this.tipV += (speed - this.tipV) * al(TIP_D_CUTOFF);
      const k = al(TIP_MIN_CUTOFF + TIP_BETA * this.tipV);
      this.tip = this.tip.map((x, i) => x + (want[i] - x) * k);
    }
    const last = this.points.at(-1);
    if (last && dist(last.p, this.tip) < STEP) return;
    if (last) this.length += dist(last.p, this.tip);
    this.points.push({ p: this.tip.slice(), t });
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

/**
 * Builds the whole pipe of a recording at once (for replays). Clips without
 * gravity samples take the acceleration's sign from the platform.
 */
export function buildRecording(samples, { userAgent = '' } = {}) {
  const hasG = samples.some((s) => s[0] === 'm' && s[5] != null);
  const b = new PipeBuilder({ accSign: hasG ? null : /iPhone|iPad|iPod/.test(userAgent) ? -1 : 1 });
  for (const s of samples) b.push(s);
  return b;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
