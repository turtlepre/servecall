// The toss simulator (phase C, [토스] mode): one phone on a tripod beside a
// server, in portrait, looking along the baseline.
//
// World coordinates as sim.js: X across the court (+ = the server's right), Y
// along it (0 = the outer edge of the server's baseline, + into the court), Z
// up. The phone stands on the baseline's extension, D metres from the front
// foot, on the server's chest side (+X for a right-hander, -X for a
// left-hander), turned a few degrees toward the court.
//
// What is here:
//   tossCamera(opts | preset)  the camera (pose, intrinsics, rolling shutter)
//   sensorFromCamera(cam)      what the phone's motion sensor reports for it
//   makeServer / makeTrial     a stylised server and one toss (dribbles, the
//                              hand's jerk-limited release, the free flight,
//                              then a hit, a drop or a catch)
//   flyWithContact             flyOn's flight with sim.js's contact phase
//                              spliced in at the bounces (the drop calibration
//                              must see the real 1.5 cm vertex dip)
//   TossRenderer               FrameRenderer plus the body
//   makeTossSession            one continuous timeline with the truth
//   groundShares / paintGround a rendered court in other colours, its paint
//                              worn, in sun and shade
//   tossClip                   the e2e clip for make-video
//
// Front/back truth is relative to the baseline's centre: sim.js paints the
// baseline from Y = 0 to Y = 0.10, so truth Y = Y_world - 0.05.

import { rng, BALL_R, COURTS, renderBackground, FrameRenderer, aimServe, flyOn, ballAt as trajAt, setLighting, contactPhase } from './sim.js';

const G = 9.81;
const DEG = Math.PI / 180;
// The drag constant of sim.js (its DRAG_K at SIM_DRAG_SCALE 1), for the free
// flights this file integrates itself.
const DRAG_K = 0.5 * 1.21 * 0.55 * Math.PI * BALL_R * BALL_R / 0.0577 * Number(process.env.SIM_DRAG_SCALE ?? 1);
export const BASELINE_MID = 0.05; // the baseline's centre line (Y)
const BALL_RGB = [214, 228, 72];

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scl = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const crs = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const nrm = (a) => scl(a, 1 / Math.hypot(a[0], a[1], a[2]));
const lerp = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
const smooth = (k) => (k <= 0 ? 0 : k >= 1 ? 1 : k * k * (3 - 2 * k));
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

// ---- camera -------------------------------------------------------------------------

// Presets (geometry §7.2). Angles here are in this file's camera convention
// (as geometry/lib.mjs): pitch > 0 looks up, roll turns the camera's right
// axis toward its down axis. The sensor convention (the app's level.js) has
// the same pitch and the OPPOSITE roll: see sensorFromCamera.
export const PRESETS = Object.freeze({
  REC: { D: 4.5, Hc: 1.5, pitch: 0 },
  TILT: { D: 4, Hc: 1.2, pitch: 'auto' },
  LOW: { D: 4, Hc: 0.6, pitch: 'auto' },
  FAR: { D: 5.5, Hc: 1.5, pitch: 0 },
  LEFTY: { D: 4.5, Hc: 1.5, pitch: 0, side: -1 },
  ROLL: { D: 4.5, Hc: 1.5, pitch: 0, roll: 2 },
  OFFSET: { D: 4.5, Hc: 1.5, pitch: 0, Yc: -0.7 },
  LAND: { D: 5.5, Hc: 1.5, pitch: 'auto', W: 1280, H: 720 },
});

// The pitch that balances the top and bottom margins of the toss region
// (Z 0..3.6 at depths D-0.6..D+0.6 around the foot, Y -0.5..1.2).
function autoPitch(o) {
  let best = 0, bv = -Infinity;
  for (let p = -5; p <= 40; p += 0.5) {
    const cam = tossCamera({ ...o, pitch: p });
    let top = Infinity, bot = Infinity;
    for (const dd of [-0.6, 0.6]) for (const Y of [-0.5, 1.2]) for (const Z of [0, 3.6]) {
      const q = cam.project([o.footX - o.side * dd, Y, Z]);
      if (!q) { top = -Infinity; continue; }
      top = Math.min(top, q[1]); bot = Math.min(bot, cam.H - q[1]);
    }
    const v = Math.min(top, bot);
    if (v > bv) { bv = v; best = p; }
  }
  return best;
}

// tossCamera(opts) or tossCamera('REC'): { side = +1 (the phone at +X of the
// foot: the picture's right is into the court), D, Yc, Hc, pitch (deg or
// 'auto'), yawIn (deg toward the court), roll, W, H, fovLong (deg across the
// long side), ppx, ppy, footX (the tapped spot's X), readout (s, rolling
// shutter along the sensor rows: portrait x, landscape y) }.
// Returns what renderBackground and FrameRenderer use (C, W, H, f, project,
// ray) plus the pose. atSize(w, h) gives the same camera at another picture
// size (f and the principal point scale with it).
export function tossCamera(opts = {}) {
  const pre = typeof opts === 'string' ? { preset: opts } : opts;
  const name = pre.preset ?? null;
  const o = { side: 1, D: 4.5, Yc: 0, Hc: 1.5, pitch: 0, yawIn: 5, roll: 0, W: 720, H: 1280, fovLong: 66, ppx: 0, ppy: 0, footX: 0.5, readout: 0, ...(name ? PRESETS[name] : {}), ...pre };
  if (o.pitch === 'auto') o.pitch = autoPitch({ ...o, pitch: 0 });
  const C = [o.footX + o.side * o.D, o.Yc, o.Hc];
  const yaw = o.side > 0 ? 180 - o.yawIn : o.yawIn;
  const long = Math.max(o.W, o.H);
  const f = (long / 2) / Math.tan(o.fovLong * DEG / 2);
  const ps = o.pitch * DEG, ys = yaw * DEG, rs = o.roll * DEG;
  const fwd = [Math.cos(ps) * Math.cos(ys), Math.cos(ps) * Math.sin(ys), Math.sin(ps)];
  const right0 = nrm(crs(fwd, [0, 0, 1]));
  const down0 = crs(fwd, right0);
  const right = add(scl(right0, Math.cos(rs)), scl(down0, Math.sin(rs)));
  const down = add(scl(right0, -Math.sin(rs)), scl(down0, Math.cos(rs)));
  const W = o.W, H = o.H, cx = W / 2 + o.ppx, cy = H / 2 + o.ppy;
  const portrait = H > W;
  const cam = {
    preset: name, opts: o, C, f, W, H, cx, cy, fwd, right, down, portrait,
    side: o.side, courtSide: o.side, D: o.D, Hc: o.Hc, Yc: o.Yc, footX: o.footX,
    pitch: o.pitch, roll: o.roll, yaw, fovLong: o.fovLong, readout: o.readout,
    project(P) {
      const d = sub(P, C);
      const z = dot(fwd, d);
      if (z <= 1e-6) return null;
      return [cx + f * dot(right, d) / z, cy + f * dot(down, d) / z, z];
    },
    ray(px, py) {
      const x = (px - cx) / f, y = (py - cy) / f;
      return nrm(add(add(scl(right, x), scl(down, y)), fwd));
    },
    // the share of the readout at which a picture point is read
    rowFrac(x, y) { return portrait ? x / W : y / H; },
    atSize(w, h) {
      const k = Math.max(w, h) / long;
      return tossCamera({ ...o, preset: undefined, W: w, H: h, ppx: o.ppx * k, ppy: o.ppy * k });
    },
    // the same camera after a bump: { droll, dpitch, dyaw (deg), push (m toward the net) }
    moved({ droll = 0, dpitch = 0, dyaw = 0, push = 0 } = {}) {
      return tossCamera({ ...o, preset: undefined, roll: o.roll + droll, pitch: o.pitch + dpitch, yawIn: o.yawIn + dyaw, Yc: o.Yc + push });
    },
  };
  return cam;
}

// The reading of the app's motion sensor (src/level.js tiltOf: pitch > 0 when
// the optical axis points above the horizon; roll the angle from the
// picture's up to the world's up, + toward the picture's right) for a camera
// of this file. SIGN TRAP: this file's roll (as geometry/lib.mjs) is the
// opposite of the sensor's: a camera rolled +2 deg here reads roll -2 deg;
// the pitch has the same sign.
export function sensorFromCamera(cam) {
  return { pitch: cam.pitch, roll: -cam.roll };
}

// The accelerationIncludingGravity (m/s^2, device axes: x right, y top, z out
// of the screen) a phone in this camera's pose reads at rest, for a screen
// angle of 0 (portrait) or 90/270 (landscape). For cross-checking level.js.
export function gravityFromCamera(cam, angle = 0) {
  const u = [0, 0, 1];
  const a = dot(cam.right, u), b = -dot(cam.down, u), c = -dot(cam.fwd, u);
  const th = angle * DEG;
  return { x: G * (a * Math.cos(th) + b * Math.sin(th)), y: G * (-a * Math.sin(th) + b * Math.cos(th)), z: G * c };
}

// ---- flights ------------------------------------------------------------------------

function accDrag(v) {
  const s = Math.hypot(v[0], v[1], v[2]);
  return [-DRAG_K * s * v[0], -DRAG_K * s * v[1], -G - DRAG_K * s * v[2]];
}

// A flight with air drag (midpoint rule, 1 ms, as sim.js flyOn) whose ground
// bounces are sim.js's contact phase (the ball compresses for tauC; its centre
// dips below BALL_R) instead of flyOn's instantaneous bounce. After `bounces`
// bounces (or once the ball hops less than 0.35 m/s) it rolls to a stop.
// Returns { T, P, bounces: [{ t, P, vIn, vOut, tVertex, zVertex }] } with
// zVertex where the extended incoming and outgoing paths meet (bounce.js).
export function flyWithContact(start, vel, { e = 0.75, mu = 0.65, tauC = 0.0045, bounces = 3, tMax = 4, roll = 0.6 } = {}) {
  const dt = 0.001;
  let p = [...start], v = [...vel], t = 0, rolling = false;
  const T = [0], P = [[...p]], B = [];
  while (t < tMax) {
    if (rolling) {
      const sp = Math.hypot(v[0], v[1]);
      if (sp < 0.05) break;
      const k = Math.max(0, sp - roll * dt) / sp;
      v = [v[0] * k, v[1] * k, 0];
      p = [p[0] + v[0] * dt, p[1] + v[1] * dt, BALL_R];
      t += dt; T.push(t); P.push([...p]);
      continue;
    }
    const a1 = accDrag(v);
    const vm = add(v, scl(a1, dt / 2));
    const a2 = accDrag(vm);
    const pn = add(p, scl(vm, dt));
    const vn = add(v, scl(a2, dt));
    if (v[2] < 0 && pn[2] <= BALL_R) {
      const k = (p[2] - BALL_R) / (p[2] - pn[2]);
      const tc = t + dt * k;
      const pc = add(p, scl(sub(pn, p), k));
      const vc = add(v, scl(sub(vn, v), k));
      if (B.length >= bounces) { rolling = true; p = [pc[0], pc[1], BALL_R]; v = [vc[0] * mu, vc[1] * mu, 0]; t = tc; T.push(t); P.push([...p]); continue; }
      const c = contactPhase(pc, vc, e, mu, tauC);
      for (let i = 1; i < c.T.length; i++) { T.push(tc + c.T[i]); P.push(c.P[i]); }
      B.push({ t: tc, P: pc, vIn: vc, vOut: c.vOut, tVertex: tc + c.tau1, zVertex: BALL_R + vc[2] * c.tau1, dip: c.delta });
      p = c.end; v = c.vOut; t = tc + tauC;
      if (v[2] < 0.35) { rolling = true; v = [v[0], v[1], 0]; }
      continue;
    }
    p = pn; v = vn; t += dt;
    T.push(t); P.push([...p]);
  }
  return { T, P, bounces: B };
}

// Velocity of a sampled flight at time t (central difference over 2 ms).
function velOf(traj, t) {
  return scl(sub(trajAt(traj, t + 0.001), trajAt(traj, t - 0.001)), 1 / 0.002);
}

// A free flight from R reaching `rise` above R with drift (dX, dY) by the apex
// (drag included). Returns { traj (flyWithContact), v, apex: { t, P } }.
function aimToss(R, rise, dX, dY, o = {}) {
  let vz = Math.sqrt(2 * G * rise) * (1 + 0.5 * DRAG_K * rise), tUp = vz / G, vx = dX / tUp, vy = dY / tUp;
  let traj = null, apex = null;
  for (let it = 0; it < 12; it++) {
    traj = flyWithContact(R, [vx, vy, vz], { tMax: 0.1 + 2.5 * vz / G, bounces: 0 });
    apex = apexOfTraj(traj);
    const got = apex.P[2] - R[2];
    if (Math.abs(got - rise) < 2e-5 && Math.abs(apex.P[0] - R[0] - dX) < 2e-5 && Math.abs(apex.P[1] - R[1] - dY) < 2e-5) break;
    vz *= Math.sqrt(rise / got);
    vx += (dX - (apex.P[0] - R[0])) / apex.t;
    vy += (dY - (apex.P[1] - R[1])) / apex.t;
  }
  traj = flyWithContact(R, [vx, vy, vz], { tMax: o.tMax ?? 4.5, bounces: o.bounces ?? 3 });
  return { traj, v: [vx, vy, vz], apex: apexOfTraj(traj) };
}

// The apex of a sampled flight: where its vertical velocity crosses zero.
function apexOfTraj(traj) {
  const { T, P } = traj;
  let k = 1;
  while (k < P.length - 1 && P[k + 1][2] > P[k][2]) k++;
  // vertical velocity on the segments around sample k; the zero lies between their midpoints
  const v0 = (P[k][2] - P[k - 1][2]) / (T[k] - T[k - 1]);
  const v1 = (P[k + 1][2] - P[k][2]) / (T[k + 1] - T[k]);
  const m0 = (T[k] + T[k - 1]) / 2, m1 = (T[k + 1] + T[k]) / 2;
  const t = m0 + (m1 - m0) * v0 / (v0 - v1);
  return { t, P: trajAt(traj, t) };
}

// First time after t0 the flight comes down to height z.
function timeDownTo(traj, z, t0) {
  const { T, P } = traj;
  for (let i = 1; i < T.length; i++) {
    if (T[i] > t0 && P[i][2] <= z && P[i - 1][2] > z) {
      const k = (P[i - 1][2] - z) / (P[i - 1][2] - P[i][2]);
      return T[i - 1] + k * (T[i] - T[i - 1]);
    }
  }
  return null;
}

// Cubic Hermite between p0 (velocity v0) at t0 and p1 (v1) at t1.
function hermite(p0, v0, p1, v1, t0, t1, t) {
  const T = t1 - t0, s = clamp((t - t0) / T, 0, 1);
  const h00 = 2 * s ** 3 - 3 * s ** 2 + 1, h10 = s ** 3 - 2 * s ** 2 + s, h01 = -2 * s ** 3 + 3 * s ** 2, h11 = s ** 3 - s ** 2;
  return [0, 1, 2].map((i) => h00 * p0[i] + h10 * T * v0[i] + h01 * p1[i] + h11 * T * v1[i]);
}

// ---- the server and one toss --------------------------------------------------------

const SHIRTS = { white: [228, 228, 226], navy: [34, 44, 74], yellow: [196, 222, 74] };

// A stylised server: { hand: 'R' | 'L' (racket hand), height (m), footX,
// footY (the front foot), shirt }. side: +1 when the phone is at +X.
export function makeServer({ hand = 'R', height = 1.8, footX = 0.5, footY = -0.12, shirt = 'white', side = hand === 'R' ? 1 : -1 } = {}) {
  return { hand, height, footX, footY, shirt, side, k: height / 1.75 };
}

// One trial: a server at the spot, optional dribbles, then a toss that ends in
// a hit, a drop or a catch. Times are absolute (t0 = when the trial begins,
// the ball at rest in the hand). Options (geometry §7.4 defaults drawn from r):
//   kind 'hit' | 'drop' | 'catch'; dribbles (count); Zr release height;
//   rise (release to apex); apexY (world Y of the apex); xOff (the ball's X
//   offset from the foot, + toward the phone); vx; dtc (contact - apex, s);
//   j (the hand's jerk at release, m/s^3); speed (serve, m/s); catchZ;
//   secondBall, pocket (balls held by the body); aim (false: the hit ball
//   launched toward the box without the aimed serve's search)
export function makeTrial(r, server, o = {}) {
  const s = server, side = s.side, k = s.k;
  const t0 = o.t0 ?? 0;
  const kind = o.kind ?? 'hit';
  const Zr = o.Zr ?? r.range(1.6, 2.1) * clamp(k, 0.92, 1.08);
  const rise = o.rise ?? r.range(0.8, 1.8);
  const apexY = o.apexY ?? r.range(-0.3, 0.8);
  const Yr = o.Yr ?? Math.min(apexY, r.range(0.0, 0.4));
  const xOff = o.xOff ?? r.range(-0.6, 0.6);
  const vx = o.vx ?? r.range(-0.3, 0.3);
  const dtc = o.dtc ?? r.range(-0.05, 0.30);
  const j = o.j ?? r.range(100, 400);
  const speed = o.speed ?? r.range(30, 55);
  const catchZ = o.catchZ ?? r.range(1.5, 1.9);
  const nDribble = o.dribbles ?? 0;
  const Xs = s.footX, Ys = Math.min(s.footY, Yr - 0.42);
  const R = [Xs + side * xOff, Yr, Zr]; // xOff + toward the phone
  // the free flight (with up to 3 ground bounces for a drop)
  const flight = aimToss(R, rise, side * vx * Math.sqrt(2 * rise / G), apexY - Yr, { bounces: kind === 'drop' ? 3 : 0, tMax: 5 });
  const vR = flight.v;
  // the hand phase: the free flight's backward extension plus j tau^3 / 6
  // upward (a tenth of it forward), saturating at +25 m/s^2 (geometry §7.3,
  // p4 trackWithHand), back to where the hand was at rest
  const tauSat = (25 + G) / j;
  const dz = (tau) => (tau <= tauSat ? j * tau ** 3 / 6 : j * tauSat ** 3 / 6 + (j * tauSat ** 2 / 2) * (tau - tauSat) + (j * tauSat / 2) * (tau - tauSat) ** 2);
  const dzv = (tau) => (tau <= tauSat ? j * tau ** 2 / 2 : j * tauSat ** 2 / 2 + j * tauSat * (tau - tauSat));
  // the carry starts where the hand was at rest (upward speed 0), or at the
  // hip (a gentle jerk would otherwise start it near the ground)
  let tauMax = 0.6;
  const hip = 0.85 * k;
  for (let tau = 0.05; tau <= 0.6; tau += 0.001) {
    const vzc = vR[2] + G * tau - dzv(tau); // upward speed at tau before the release
    const zc = R[2] - vR[2] * tau - 0.5 * G * tau * tau + dz(tau);
    if (vzc <= 0 || zc <= hip) { tauMax = tau; break; }
  }
  const carryAt = (tau) => {
    const tt = Math.min(tau, tauMax);
    const d = dz(tt);
    return [R[0] - vR[0] * tt, R[1] - vR[1] * tt + 0.1 * d, R[2] - vR[2] * tt - 0.5 * G * tt * tt + d];
  };
  const rest = carryAt(tauMax); // the ball at rest in the hand
  // dribbles: pushed down at 2.5-3.5 m/s from the hand, caught at the hand's height on the way up
  const dribbles = [];
  let t = t0 + (o.lead ?? 0.3);
  for (let i = 0; i < nDribble; i++) {
    const push = r.range(2.5, 3.5);
    const tr = flyWithContact(rest, [0, 0, -push], { tMax: 1.5, bounces: 1 });
    const b = tr.bounces[0];
    let tEnd = tr.T[tr.T.length - 1];
    for (let q = 1; q < tr.T.length; q++) {
      if (tr.T[q] > b.t + 0.01 && (tr.P[q][2] >= rest[2] || tr.P[q][2] < tr.P[q - 1][2])) { tEnd = tr.T[q]; break; }
    }
    dribbles.push({ t0: t, t1: t + tEnd, traj: tr, bounce: { t: t + b.t, tVertex: t + b.tVertex, P: b.P, zVertex: b.zVertex } });
    t += tEnd + 0.35;
  }
  const tStart = t + 0.15; // the toss motion begins
  const tR = tStart + tauMax;
  const tA = tR + flight.apex.t;
  const apexP = flight.apex.P;
  let tE = null, PE = null, hitTraj = null, bounce = null, aim = null;
  if (kind === 'hit') {
    tE = tA + dtc;
    PE = trajAt(flight.traj, tE - tR);
    // toward the deuce or ad box across (the far side of the centre line)
    const tx = -Math.sign(Xs || 1) * r.range(0.6, 3.6), ty = r.range(14.2, 17.8);
    if (o.aim === false) {
      // launched toward the same spot without aiming (the unit checks: the
      // aimed serve's 42 flights cost them more than a second, and the toss
      // is the same): the straight line to it, raised by the fall on the way
      const d = [tx - PE[0], ty - PE[1]], dist = Math.hypot(d[0], d[1]);
      const el = -Math.atan2(PE[2], dist) + 0.5 * G * (dist / speed) ** 2 / dist;
      hitTraj = flyOn(PE, [speed * Math.cos(el) * d[0] / dist, speed * Math.cos(el) * d[1] / dist, speed * Math.sin(el)], { tMax: 1.2 });
    } else {
      aim = aimServe({ start: PE, X: tx, Y: ty, speed });
      if (!aim) aim = aimServe({ start: PE, X: tx, Y: ty, speed: 30 });
      hitTraj = aim ? { T: aim.T, P: aim.P } : flyOn(PE, [0.6, speed, -3.0], { tMax: 1.2 });
    }
  } else if (kind === 'catch') {
    const tc = timeDownTo(flight.traj, catchZ, flight.apex.t);
    tE = tR + (tc ?? flight.apex.t + 0.4);
    PE = trajAt(flight.traj, tE - tR);
  } else {
    const b = flight.traj.bounces[0];
    bounce = b ? { t: tR + b.t, tVertex: tR + b.tVertex, P: b.P, zVertex: b.zVertex, vIn: b.vIn, vOut: b.vOut } : null;
    tE = bounce ? bounce.t : tA + 1;
    PE = bounce ? bounce.P : trajAt(flight.traj, tE - tR);
  }
  const vE = velOf(flight.traj, tE - tR);
  const tEnd = kind === 'drop' ? tR + Math.min(flight.traj.T[flight.traj.T.length - 1], flight.apex.t + 3.5) : tE + 1.2;

  // the ball: { P, phase, held } at time tt (null once it is gone)
  const ballAt = (tt) => {
    for (const d of dribbles) if (tt >= d.t0 && tt < d.t1) return { P: trajAt(d.traj, tt - d.t0), phase: 'dribble', held: false };
    if (tt < tStart) return { P: rest, phase: 'held', held: true };
    if (tt < tR) return { P: carryAt(tR - tt), phase: 'carry', held: true };
    if (kind === 'hit' && tt >= tE) {
      if (tt - tE > hitTraj.T[hitTraj.T.length - 1]) return null;
      return { P: trajAt(hitTraj, tt - tE), phase: 'hit', held: false };
    }
    if (kind === 'catch' && tt >= tE) {
      // slows with the hand, then goes down to the hip
      const stop = add(PE, [0, 0, -0.07]);
      if (tt < tE + 0.12) return { P: hermite(PE, vE, stop, [0, 0, 0], tE, tE + 0.12, tt), phase: 'caught', held: true };
      return { P: hermite(stop, [0, 0, 0], rest, [0, 0, 0], tE + 0.12, tE + 0.7, tt), phase: 'caught', held: true };
    }
    const tf = tt - tR;
    if (tf > flight.traj.T[flight.traj.T.length - 1]) return { P: flight.traj.P[flight.traj.P.length - 1], phase: 'still', held: false };
    return { P: trajAt(flight.traj, tf), phase: tt < tA ? 'rise' : (kind === 'drop' && bounce && tt >= bounce.t ? 'ground' : 'fall'), held: false };
  };

  // the tossing hand (front, +Y) and the body
  const handOff = [0, 0, -0.055]; // hand centre below the ball it holds
  const handTop = add(R, [0, 0.05, 0.12]);
  const handAt = (tt) => {
    const b = ballAt(tt);
    for (const d of dribbles) {
      if (tt >= d.t0 - 0.1 && tt < d.t1 + 0.1) {
        const w = Math.sin(Math.PI * clamp((tt - d.t0 + 0.1) / (d.t1 - d.t0 + 0.2), 0, 1));
        return add(add(rest, handOff), [0, 0, -0.06 * w]);
      }
    }
    if (b && b.held && (tt < tR || kind !== 'catch' || tt >= tE)) return add(b.P, handOff);
    if (tt < tR + 0.16) return hermite(add(R, handOff), vR, handTop, [0, 0, 0], tR, tR + 0.16, tt);
    if (kind === 'catch') {
      const meet = add(PE, handOff), hold = Math.max(tR + 0.16, tE - 0.3);
      if (tt < hold) return handTop;
      return hermite(handTop, [0, 0, 0], meet, [0, 0, -1.5], hold, tE, tt);
    }
    const down = kind === 'hit' ? tE - 0.1 : tA + 0.25;
    if (tt < down) return handTop;
    return hermite(handTop, [0, 0, 0], [Xs + side * 0.1, Ys + 0.25, 1.0 * k], [0, 0, 0], down, down + 0.45, tt);
  };
  const tHit = kind === 'hit' ? tE : tA + 0.1;
  const bodyAt = (tt) => {
    const up = 0.10 * k * (smooth((tt - (tHit - 0.35)) / 0.3) - smooth((tt - (tHit + 0.25)) / 0.4));
    const fwd = kind === 'hit' ? 0.35 * smooth((tt - tHit) / 0.5) : 0;
    const lean = -0.06 * smooth((tt - (tR - 0.1)) / 0.3) * (1 - smooth((tt - tHit) / 0.3));
    return { up, fwd, lean };
  };
  // the racket: head centre on a circle about the hitting shoulder, in the
  // plane of the ball, through the contact point at tE
  const racketAt = (tt, body) => {
    const S = [Xs - side * 0.02, Ys - 0.20 + body.fwd + body.lean, 1.45 * k + body.up];
    if (kind !== 'hit') {
      const ang = -2.4 + 0.6 * smooth((tt - tStart) / 0.6);
      return { S, ang, L: 0.95, X: Xs - side * 0.12 };
    }
    const dy = PE[1] - S[1], dzz = PE[2] - S[2];
    const L = Math.hypot(dy, dzz);
    const angC = Math.atan2(dy, dzz);
    const w = 26 / L;
    let ang;
    if (tt < tE - 0.45) ang = -2.0 + 0.5 * smooth((tt - tStart) / 0.5);
    else if (tt < tE - 0.18) ang = -1.5 - 1.6 * smooth((tt - (tE - 0.45)) / 0.27);
    else if (tt < tE) ang = hermite([-3.1, 0, 0], [0, 0, 0], [angC, 0, 0], [w, 0, 0], 0, 0.18, tt - (tE - 0.18))[0];
    else ang = Math.min(angC + 3.0, angC + w * (tt - tE) * (1 - Math.min(0.7, (tt - tE) * 3)));
    const X = Xs - side * 0.12 + (PE[0] - (Xs - side * 0.12)) * smooth((tt - (tE - 0.3)) / 0.28);
    return { S, ang, L, X };
  };
  const shirtCol = SHIRTS[s.shirt] ?? SHIRTS.white;
  const skin = [206, 160, 128], hair = [42, 32, 26], dark = [30, 30, 34], shorts = [40, 42, 58], strings = [222, 222, 218];
  // the body's primitives at time tt (the ball is not among them)
  const primsAt = (tt) => {
    const body = bodyAt(tt);
    const P = (x, y, z) => [x, y + body.fwd, z + body.up];
    const out = [];
    const hip = P(Xs, Ys - 0.02, 0.92 * k), neck = P(Xs, Ys - 0.04 + body.lean, 1.47 * k);
    out.push({ kind: 'capsule', a: [Xs + side * 0.05, Ys + body.fwd * 0.6, 0.06], b: P(Xs + side * 0.05, Ys - 0.02, 0.88 * k), r: 0.065 * k, col: skin });
    out.push({ kind: 'capsule', a: [Xs - side * 0.08, Ys - 0.55 + body.fwd, 0.06], b: P(Xs - side * 0.06, Ys - 0.05, 0.88 * k), r: 0.065 * k, col: skin });
    out.push({ kind: 'capsule', a: P(Xs, Ys - 0.02, 0.78 * k), b: hip, r: 0.17 * k, col: shorts });
    out.push({ kind: 'capsule', a: hip, b: neck, r: 0.16 * k, col: shirtCol });
    const head = P(Xs, Ys - 0.03 + body.lean * 1.4, 1.63 * k);
    out.push({ kind: 'sphere', a: head, r: 0.105 * k, col: skin });
    out.push({ kind: 'sphere', a: add(head, [-side * 0.01, -0.03, 0.03]), r: 0.1 * k, col: hair });
    const SL = P(Xs + side * 0.02, Ys + 0.12 + body.lean, 1.43 * k);
    const hand = handAt(tt);
    out.push({ kind: 'capsule', a: SL, b: hand, r: 0.042 * k, col: skin });
    const rk = racketAt(tt, body);
    const u = [0, Math.sin(rk.ang), Math.cos(rk.ang)];
    const S = [rk.X, rk.S[1], rk.S[2]];
    const grip = add(S, scl(u, 0.55));
    out.push({ kind: 'capsule', a: P(Xs - side * 0.02, Ys - 0.20 + body.lean, 1.43 * k), b: grip, r: 0.045 * k, col: skin });
    out.push({ kind: 'capsule', a: grip, b: add(S, scl(u, rk.L - 0.16)), r: 0.016, col: dark });
    // the head seen edge-on: the strings and the frame in front of them
    out.push({ kind: 'capsule', a: add(S, scl(u, rk.L - 0.16)), b: add(S, scl(u, rk.L + 0.16)), r: 0.03, col: strings });
    out.push({ kind: 'capsule', a: add(S, scl(u, rk.L - 0.17)), b: add(S, scl(u, rk.L + 0.17)), r: 0.012, col: dark, front: 0.005 });
    // the fingers over a held ball (about 40 % of it)
    const b = ballAt(tt);
    out.push({ kind: 'sphere', a: add(hand, [side * 0.025, 0, 0.01]), r: 0.045 * k, col: skin, front: b && b.held ? 0.06 : 0 });
    if (o.secondBall) out.push({ kind: 'sphere', a: add(hand, [0, -0.05, 0.035]), r: BALL_R, col: BALL_RGB, extraBall: true });
    if (o.pocket) out.push({ kind: 'sphere', a: P(Xs + side * 0.15, Ys - 0.1, 0.84 * k), r: BALL_R, col: BALL_RGB, front: 0.02, extraBall: true });
    return out;
  };

  const Yt = (P) => P[1] - BASELINE_MID;
  const truth = {
    kind,
    release: { t: tR, Z: R[2], Y: Yt(R), P: R, v: vR },
    apex: { t: tA, Z: apexP[2], Y: Yt(apexP), P: apexP },
    contact: kind === 'hit' ? { t: tE, Z: PE[2], Y: Yt(PE), P: PE } : null,
    dt: kind === 'hit' ? tE - tA : null,
    fall: kind === 'hit' ? apexP[2] - PE[2] : null,
    toss: apexP[2] - R[2],
    end: { t: tE, P: PE },
    bounce,
    dribbles: dribbles.map((d) => d.bounce),
    exitDir: kind === 'hit' ? side : 0,
    j, server: { footX: Xs, footY: Ys, height: s.height },
  };
  return { kind, t0, tStart, tR, tA, tE, tEnd, ballAt, handAt, primsAt, truth, flight, hitTraj };
}

// ---- rendering ----------------------------------------------------------------------

// 4:2:0 chroma subsampling of a patch (as sim.js does for the ball).
function chroma420(buf, W, H, x0, y0, x1, y1) {
  x0 = Math.max(0, x0 & ~1); y0 = Math.max(0, y0 & ~1);
  x1 = Math.min(W - 1, x1 | 1); y1 = Math.min(H - 1, y1 | 1);
  const idx = [0, 0, 0, 0], lum = [0, 0, 0, 0];
  for (let by = y0; by < y1; by += 2) {
    for (let bx = x0; bx < x1; bx += 2) {
      let su = 0, sv = 0;
      for (let q = 0; q < 4; q++) {
        const i = ((by + (q >> 1)) * W + bx + (q & 1)) * 3;
        const Y = 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2];
        su += buf[i + 2] - Y; sv += buf[i] - Y;
        idx[q] = i; lum[q] = Y;
      }
      su /= 4; sv /= 4;
      for (let q = 0; q < 4; q++) {
        const i = idx[q], Y = lum[q], rr = Y + sv, bb = Y + su;
        buf[i] = rr; buf[i + 1] = (Y - 0.299 * rr - 0.114 * bb) / 0.587; buf[i + 2] = bb;
      }
    }
  }
}

// Projected stadium of a primitive (a sphere is a capsule of length 0).
function projectPrim(cam, p) {
  const qa = cam.project(p.a);
  if (!qa) return null;
  const ra = cam.f * p.r / qa[2];
  if (!p.b) return { ax: qa[0], ay: qa[1], bx: qa[0], by: qa[1], ra, rb: ra, za: qa[2] };
  const qb = cam.project(p.b);
  if (!qb) return null;
  return { ax: qa[0], ay: qa[1], bx: qb[0], by: qb[1], ra, rb: cam.f * p.r / qb[2], za: (qa[2] + qb[2]) / 2 };
}

function inStadium(s, px, py) {
  const dx = s.bx - s.ax, dy = s.by - s.ay, L2 = dx * dx + dy * dy;
  let kk = L2 > 0 ? ((px - s.ax) * dx + (py - s.ay) * dy) / L2 : 0;
  kk = kk < 0 ? 0 : kk > 1 ? 1 : kk;
  const cx = s.ax + kk * dx, cy = s.ay + kk * dy, rr = s.ra + (s.rb - s.ra) * kk;
  return (px - cx) ** 2 + (py - cy) ** 2 <= rr * rr;
}

// The depth used to order a primitive against the ball (smaller: nearer).
function primDepth(cam, p) {
  const c = p.b ? lerp(p.a, p.b, 0.5) : p.a;
  const q = cam.project(c);
  return (q ? q[2] : 1e9) - (p.front || 0);
}

// The visible share of the ball at P behind the primitives nearer than it.
export function visibleShare(cam, P, prims) {
  const q = cam.project(P);
  if (!q) return 0;
  if (q[0] < 0 || q[0] >= cam.W || q[1] < 0 || q[1] >= cam.H) return 0;
  const rpx = cam.f * BALL_R / q[2];
  const near = [];
  for (const p of prims) {
    if (primDepth(cam, p) >= q[2]) continue;
    const s = projectPrim(cam, p);
    if (!s) continue;
    const m = Math.max(s.ra, s.rb) + rpx;
    if (Math.min(s.ax, s.bx) - m > q[0] || Math.max(s.ax, s.bx) + m < q[0] || Math.min(s.ay, s.by) - m > q[1] || Math.max(s.ay, s.by) + m < q[1]) continue;
    near.push(s);
  }
  if (!near.length) return 1;
  let tot = 0, seen = 0;
  for (let a = -1; a <= 1; a += 0.125) {
    for (let b = -1; b <= 1; b += 0.125) {
      if (a * a + b * b > 1) continue;
      tot++;
      const px = q[0] + a * rpx, py = q[1] + b * rpx;
      if (!near.some((s) => inStadium(s, px, py))) seen++;
    }
  }
  return seen / tot;
}

// FrameRenderer plus the server's body. COUPLING: this class reaches into
// FrameRenderer's members `work` (the frame being drawn, float RGB), `base`
// (the static scene, balls baked by bakeBalls included), `dirty` /
// `dirtyList` (patches render() restores) and `render()` (noise, flicker,
// tint and the copy out); sim.js keeps them as they are for the serve and
// stroke tests, and this is the one place that relies on them. renderScene
// restores its own patches, draws the body behind the ball, the ball, the
// body in front, subsamples their chroma (4:2:0, as sim.js does for the
// ball), then lets render() finish the frame.
export class TossRenderer extends FrameRenderer {
  constructor(cam, bg, opts = {}) {
    super(cam, bg, opts);
    this.ballScale = opts.ballScale ?? 1;
    this.patches = [];
  }

  // Goes on with another picture, of any size (a new renderer fills a table of
  // noise first, which takes 0.1 s).
  setScene(cam, bg) {
    this.cam = cam; this.bg = bg;
    this.work = Float32Array.from(bg);
    if (this.chroma) chroma420(this.work, cam.W, cam.H, 0, 0, cam.W - 1, cam.H - 1);
    this.base = Float32Array.from(this.work);
    this.patches = []; this.dirty = null; this.dirtyList = [];
  }

  _restore() {
    const W = this.cam.W, work = this.work;
    const all = [...this.patches];
    if (this.dirty) all.push(this.dirty);
    for (const d of this.dirtyList || []) all.push(d);
    for (const [x0, y0, x1, y1] of all) {
      for (let y = y0; y <= y1; y++) {
        const a = (y * W + x0) * 3, b = (y * W + x1 + 1) * 3;
        work.set(this.base.subarray(a, b), a);
      }
    }
    this.patches = []; this.dirty = null; this.dirtyList = [];
  }

  // Draws primitives with 2x2 supersampling; returns the box drawn or null.
  _drawPrims(prims) {
    const { cam, work } = this, W = cam.W, H = cam.H;
    let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity;
    for (const p of prims) {
      const s = projectPrim(cam, p);
      if (!s) continue;
      const x0 = Math.max(0, Math.floor(Math.min(s.ax - s.ra, s.bx - s.rb)) - 1), x1 = Math.min(W - 1, Math.ceil(Math.max(s.ax + s.ra, s.bx + s.rb)) + 1);
      const y0 = Math.max(0, Math.floor(Math.min(s.ay - s.ra, s.by - s.rb)) - 1), y1 = Math.min(H - 1, Math.ceil(Math.max(s.ay + s.ra, s.by + s.rb)) + 1);
      if (x1 < x0 || y1 < y0) continue;
      const col = p.extraBall && this.ballScale !== 1 ? p.col.map((c) => c * this.ballScale) : p.col;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          let cov = 0;
          if (inStadium(s, x + 0.25, y + 0.25)) cov++;
          if (inStadium(s, x + 0.75, y + 0.25)) cov++;
          if (inStadium(s, x + 0.25, y + 0.75)) cov++;
          if (inStadium(s, x + 0.75, y + 0.75)) cov++;
          if (!cov) continue;
          const c = cov / 4, i = (y * W + x) * 3;
          work[i] = work[i] * (1 - c) + col[0] * c;
          work[i + 1] = work[i + 1] * (1 - c) + col[1] * c;
          work[i + 2] = work[i + 2] * (1 - c) + col[2] * c;
        }
      }
      X0 = Math.min(X0, x0); Y0 = Math.min(Y0, y0); X1 = Math.max(X1, x1); Y1 = Math.max(Y1, y1);
    }
    return X1 >= X0 ? [X0, Y0, X1, Y1] : null;
  }

  // The ball over the exposure (sub-sample positions), shaded as sim.js
  // _drawBall shades it, in its own colour (ballScale: backlit, dark). Unlike
  // _drawBall it draws no shadow: the shadow of a ball 2-3 m up lies a metre
  // or two away on the court, so _drawBall's box (ball plus shadow, with four
  // rays per pixel) made each frame several times slower, and the shadow is
  // neither yellow nor near the ball. Returns the box drawn or null.
  _drawBallDisc(positions) {
    const { cam, work } = this, W = cam.W, H = cam.H;
    const col = this.ballScale === 1 ? BALL_RGB : BALL_RGB.map((c) => c * this.ballScale);
    const proj = [];
    for (const P of positions) { const q = cam.project(P); if (q) proj.push({ x: q[0], y: q[1], r: cam.f * BALL_R / q[2] }); }
    if (!proj.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of proj) { x0 = Math.min(x0, p.x - p.r); x1 = Math.max(x1, p.x + p.r); y0 = Math.min(y0, p.y - p.r); y1 = Math.max(y1, p.y + p.r); }
    x0 = Math.max(0, Math.floor(x0) - 1); y0 = Math.max(0, Math.floor(y0) - 1); x1 = Math.min(W - 1, Math.ceil(x1) + 1); y1 = Math.min(H - 1, Math.ceil(y1) + 1);
    if (x1 < x0 || y1 < y0) return null;
    const SS = 4, J = proj.length;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        let cov = 0, lum = 0;
        for (let sy = 0; sy < SS; sy++) {
          const py = y + (sy + 0.5) / SS;
          for (let sx = 0; sx < SS; sx++) {
            const px = x + (sx + 0.5) / SS;
            for (let q = 0; q < J; q++) {
              const p = proj[q];
              const dd = ((px - p.x) * (px - p.x) + (py - p.y) * (py - p.y)) / (p.r * p.r);
              if (dd <= 1) { cov++; lum += 0.82 + 0.18 * (1 - dd); }
            }
          }
        }
        if (!cov) continue;
        const c = cov / (SS * SS * J), l = lum / cov, i = (y * W + x) * 3;
        work[i] = work[i] * (1 - c) + col[0] * l * c;
        work[i + 1] = work[i + 1] * (1 - c) + col[1] * l * c;
        work[i + 2] = work[i + 2] * (1 - c) + col[2] * l * c;
      }
    }
    return [x0, y0, x1, y1];
  }

  // One frame: { ball: [positions over the exposure] | [[...], [...]] (several
  // balls), back: prims behind the ball, front: prims in front of it }.
  renderScene(roi, t, { ball = [], back = [], front = [] } = {}, shift = null) {
    this._restore();
    const W = this.cam.W, H = this.cam.H;
    const boxes = [];
    const bb = this._drawPrims(back);
    if (bb) boxes.push(bb);
    // one ball (a list of positions) or several (a list of such lists)
    const nested = ball.some((x) => Array.isArray(x) && x.length && Array.isArray(x[0]));
    const balls = nested ? ball : [ball];
    for (const pos of balls) {
      if (!pos || !pos.length) continue;
      const b = this._drawBallDisc(pos);
      if (b) boxes.push(b);
    }
    const fb = this._drawPrims(front);
    if (fb) boxes.push(fb);
    if (this.chroma) for (const b of boxes) chroma420(this.work, W, H, b[0], b[1], b[2], b[3]);
    this.patches = boxes.map(([x0, y0, x1, y1]) => [Math.max(0, x0 - 2), Math.max(0, y0 - 2), Math.min(W - 1, x1 + 2), Math.min(H - 1, y1 + 2)]);
    return this.render(roi, null, shift, t);
  }
}

// Ball positions over the exposure of a frame starting at t, as sim.js
// exposurePath does (sub-samples at most `step` diameters apart, so a night
// streak is one smear), for a position function pos(t) -> P | null. With a
// rolling-shutter readout each position is taken at its own row's time.
export function exposureSamples(pos, t, exposure, cam, { step = 0.25, readout = cam.readout || 0 } = {}) {
  const K = 8;
  const rs = (tt) => {
    let P = pos(tt);
    if (!P || !readout) return P;
    for (let it = 0; it < 3; it++) {
      const q = cam.project(P);
      if (!q) break;
      P = pos(tt + readout * (cam.rowFrac(q[0], q[1]) - 0.5)) || P;
    }
    return P;
  };
  let len = 0, prev = null, d = Infinity;
  for (let i = 0; i <= K; i++) {
    const P = rs(t + exposure * i / K);
    if (!P) continue;
    const q = cam.project(P);
    if (!q) continue;
    if (prev) len += Math.hypot(q[0] - prev[0], q[1] - prev[1]);
    d = Math.min(d, 2 * cam.f * BALL_R / q[2]);
    prev = q;
  }
  const N = Number.isFinite(d) && d > 0 ? Math.max(1, Math.min(160, Math.ceil(len / (step * d)) + 1)) : 5;
  const out = [];
  for (let i = 0; i < N; i++) { const P = rs(t + exposure * (i + 0.5) / N); if (P) out.push(P); }
  return out;
}

// ---- sessions -----------------------------------------------------------------------

function pickKind(r, w = { hit: 0.85, drop: 0.07, catch: 0.08 }) {
  const x = r();
  if (x < w.hit) return 'hit';
  if (x < w.hit + w.drop) return 'drop';
  return 'catch';
}
function pickDribbles(r) {
  const x = r();
  if (x < 0.3) return 0;
  if (x < 0.7) return 1 + Math.floor(r() * 2);
  return 3 + Math.floor(r() * 2);
}

// One continuous timeline (geometry §7.4): idle, the calibration drop(s) at
// the tapped spot, then n trials at the serving spot with gaps. Options:
//   cam (preset name or camera; full-frame size), n, calibration 'drop' |
//   'twoDrops' | 'lens' | 'none', spot (m along the baseline away from the
//   phone, + farther), gap [lo, hi] (s from one trial's end to the next
//   toss), kinds { hit, drop, catch }, dribbles (count | 'random'), lead (s
//   idle at the start), height, shirt, secondBall, pocket, groundBalls (count),
//   lob (a ball flown on the next court every few seconds), trials (explicit
//   [{ kind, at, ... makeTrial options }]: `at` the toss start), aim (false:
//   hits not aimed, makeTrial).
// Returns { cam, sensor, server, trials, tEnd, tap, line, tapWorld, lineWorld,
// ballsAt(t), primsAt(t), groundBalls, frameSpec(t, exposure, cam?) }.
export function makeTossSession(r, o = {}) {
  const cam = typeof o.cam === 'string' || !o.cam ? tossCamera(o.cam ?? 'REC') : o.cam;
  const side = cam.side;
  const height = o.height ?? r.range(1.6, 1.95);
  const hand = side > 0 ? 'R' : 'L';
  const X0 = cam.footX, Xspot = X0 - side * (o.spot ?? 0);
  const gap = o.gap ?? [2, 3];
  const kinds = o.kinds ?? { hit: 0.85, drop: 0.07, catch: 0.08 };
  const trials = [];
  let t = o.lead ?? 2.0;
  const push = (spec, X) => {
    const server = makeServer({ hand, height, footX: X, shirt: o.shirt ?? 'white', side });
    const dribbles = spec.dribbles ?? (o.dribbles === undefined || o.dribbles === 'random' ? pickDribbles(r) : o.dribbles);
    const t0 = spec.at !== undefined ? spec.at - 0.45 - 0.9 * dribbles : t;
    const tr = makeTrial(r, server, { secondBall: o.secondBall, pocket: o.pocket, aim: o.aim, ...spec, dribbles, t0, lead: 0.3 });
    tr.calib = !!spec.calib;
    trials.push(tr);
    const endT = tr.kind === 'drop' ? (tr.truth.bounce ? tr.truth.bounce.t : tr.tE) : tr.tE;
    t = endT + r.range(gap[0], gap[1]);
    return tr;
  };
  if (o.trials) {
    for (const spec of o.trials) push({ ...spec }, spec.X ?? (spec.calib ? X0 : Xspot));
  } else {
    const cal = o.calibration ?? 'drop';
    if (cal === 'drop' || cal === 'twoDrops') push({ kind: 'drop', calib: true, dribbles: 0, rise: r.range(1.0, 1.4), apexY: r.range(0.1, 0.4), xOff: r.range(-0.2, 0.2), vx: 0 }, X0);
    if (cal === 'twoDrops') push({ kind: 'drop', calib: true, second: true, dribbles: 0, rise: r.range(1.0, 1.4), apexY: r.range(0.1, 0.4), xOff: r.range(-0.2, 0.2), vx: 0 }, X0 - side * 2.0);
    for (let i = 0; i < (o.n ?? 10); i++) push({ kind: pickKind(r, kinds) }, Xspot);
  }
  const last = trials[trials.length - 1];
  const tEnd = o.tEnd ?? (last ? last.tEnd + (o.tail ?? 1.5) : t);
  // balls lying around (part of the background), a lob on the next court
  const ground = [];
  for (let i = 0; i < (o.groundBalls ?? 3); i++) ground.push([X0 + r.range(-1.5, 1.5), r.range(-1.8, 2.5), BALL_R]);
  const lobs = [];
  if (o.lob) {
    for (let tl = 3 + r.range(0, 2); tl < tEnd; tl += r.range(4, 7)) {
      const P0 = [X0 - side * r.range(3.5, 6), r.range(4, 9), 1.0];
      lobs.push({ t0: tl, traj: flyOn(P0, [r.range(-1, 1), r.range(-3, 3), r.range(7, 9)], { tMax: 3 }) });
    }
  }
  // the trial that owns the body at time tt: the last one started
  const ownerAt = (tt) => {
    let cur = trials[0];
    for (const tr of trials) if (tr.t0 <= tt) cur = tr;
    return cur;
  };
  // every ball in flight or in a hand: [{ P, id, phase, held, trial }]
  const ballsAt = (tt) => {
    const out = [];
    for (let i = 0; i < trials.length; i++) {
      const tr = trials[i], next = trials[i + 1];
      // the first trial's ball is in the hand from the start
      if (tt < tr.t0 && i > 0) continue;
      // a trial's ball is taken away once the next trial begins, unless it is still flying
      const b = tr.ballAt(tt);
      if (!b) continue;
      if (next && tt >= next.t0 && (b.held || b.phase === 'still' || b.phase === 'ground' || b.phase === 'caught')) continue;
      out.push({ ...b, id: i, trial: tr });
    }
    for (const l of lobs) {
      if (tt < l.t0 || tt > l.t0 + l.traj.T[l.traj.T.length - 1]) continue;
      out.push({ P: trajAt(l.traj, tt - l.t0), id: 'lob', phase: 'lob', held: false });
    }
    return out;
  };
  const primsAt = (tt) => (trials.length ? ownerAt(tt).primsAt(tt) : []);
  // what to draw for a frame starting at tt: { ball: [[positions]...], back, front, truth: [...] }
  const frameSpec = (tt, exposure = 1 / 500, c = cam) => {
    const mid = tt + exposure / 2;
    const prims = primsAt(mid);
    const bs = ballsAt(mid);
    const balls = [], truth = [];
    let nearest = Infinity;
    for (const b of bs) {
      const q = c.project(b.P);
      if (q) nearest = Math.min(nearest, q[2]);
      const src = b.id === 'lob' ? null : trials[b.id];
      const pos = (u) => {
        if (b.id === 'lob') { const l = lobs.find((x) => u >= x.t0 && u <= x.t0 + x.traj.T[x.traj.T.length - 1]); return l ? trajAt(l.traj, u - l.t0) : null; }
        const v = src.ballAt(u);
        return v ? v.P : null;
      };
      const smp = exposureSamples(pos, tt, exposure, c);
      if (smp.length) balls.push(smp);
      truth.push({ id: b.id, phase: b.phase, held: b.held, P: b.P, q, vis: visibleShare(c, b.P, prims) });
    }
    // the body splits at the nearest ball's depth (painter's order around it)
    const back = [], front = [];
    for (const p of prims) (primDepth(c, p) < nearest ? front : back).push(p);
    back.sort((a, b) => primDepth(c, b) - primDepth(c, a));
    front.sort((a, b) => primDepth(c, b) - primDepth(c, a));
    return { ball: balls, back, front, truth };
  };
  const tapWorld = [X0, BASELINE_MID, 0];
  const lineWorld = [[X0, BASELINE_MID, 0], [X0 + side * 1.0, BASELINE_MID, 0]];
  const px = (P, c = cam) => { const q = c.project(P); return { x: q[0], y: q[1] }; };
  return {
    cam, sensor: sensorFromCamera(cam), trials, tEnd, groundBalls: ground, lobs,
    tapWorld, lineWorld, tap: px(tapWorld), line: lineWorld.map((P) => px(P)),
    tapAt: (c) => px(tapWorld, c), lineAt: (c) => lineWorld.map((P) => px(P, c)),
    ballsAt, primsAt, frameSpec, X0, Xspot,
    truths: () => trials.map((tr) => ({ ...tr.truth, calib: tr.calib })),
  };
}

// Renders a session's frames: { fps, from, to, W, H (picture size to render;
// the camera is scaled to it), exposure, phase, jitter (s, timestamp sd),
// dropRate (share of frames not delivered), lighting 'day' | 'night', light
// (flicker, FrameRenderer's option), tint, noise, chroma, ballScale, seed,
// bump: { at, droll, dpitch, dyaw, push } (the camera moves at `at`) }.
// Calls fn({ k, t (delivered time), tTrue, rgba, w, h, spec, cam }).
export function renderSession(sess, o, fn) {
  const fps = o.fps ?? 60;
  const W = o.W ?? 360, H = o.H ?? 640;
  const exposure = o.exposure ?? 1 / 500;
  const r = rng(o.seed ?? 21);
  const mk = (c) => {
    const night = (o.lighting ?? 'day') === 'night';
    if (night) setLighting('night');
    const bg = renderBackground(c, o.bgSeed ?? 7);
    if (night) setLighting('day');
    const rd = new TossRenderer(c, bg, { noise: o.noise ?? 2.5, seed: o.noiseSeed ?? 3, chroma: o.chroma ?? true, light: o.light ?? null, tint: o.tint ?? null, ballScale: o.ballScale ?? 1 });
    if (sess.groundBalls.length) rd.bakeBalls(sess.groundBalls);
    return rd;
  };
  let cam = sess.cam.atSize(W, H);
  let rd = mk(cam);
  const roi = { x: 0, y: 0, w: W, h: H };
  const bump = o.bump ?? null;
  let bumped = false;
  const phase = o.phase ?? r() / fps;
  const from = o.from ?? 0, to = o.to ?? sess.tEnd;
  for (let k = Math.ceil((from - phase) * fps - 1e-9); (k / fps) + phase < to; k++) {
    const tTrue = k / fps + phase;
    if (bump && !bumped && tTrue >= bump.at) { cam = sess.cam.moved(bump).atSize(W, H); rd = mk(cam); bumped = true; }
    const drop = o.dropRate && r() < o.dropRate;
    const jit = o.jitter ? r.gauss() * o.jitter : 0;
    if (drop) continue;
    const spec = sess.frameSpec(tTrue, exposure, cam);
    if (rd.light) rd.light.exposure = exposure;
    const rgba = rd.renderScene(roi, tTrue, spec, o.shift ? o.shift(tTrue) : null);
    fn({ k, t: tTrue + jit, tTrue, rgba, w: W, h: H, spec, cam });
  }
}

// ---- courts of any colour, paint and light (toss-watch.js, toss-unit.js) ----------------

// What renderBackground drew of the ground, for another court: in each pixel
// the share of the surround, the share of line paint (the rest is court) and
// the grain. A pixel of the ground is a mix of the default court's three
// colours, and its grain is the same in red, green and blue, so its colour
// tells the shares. (The fence gets shares too, and other colours with them.)
const LINE_RGB = [236, 238, 240]; // the line paint of sim.js
export function groundShares(bg) {
  const { court, surround } = COURTS.blue, s = sub(surround, court), l = sub(LINE_RGB, court), one = [1, 1, 1];
  const det = dot(s, crs(l, one)), [S, L, G] = [crs(l, one), crs(one, s), crs(s, l)].map((v) => scl(v, 1 / det));
  const out = new Float32Array(bg.length);
  for (let i = 0; i < bg.length; i += 3) {
    const r = bg[i] - court[0], g = bg[i + 1] - court[1], b = bg[i + 2] - court[2];
    out[i] = S[0] * r + S[1] * g + S[2] * b; out[i + 1] = L[0] * r + L[1] * g + L[2] * b; out[i + 2] = G[0] * r + G[1] * g + G[2] * b;
  }
  return out;
}
// That ground in the colours { court, surround, line } (rgb), and per pixel,
// where given: worn, the share of the paint that is gone, and light, what falls
// on each of the three channels.
export function paintGround(shares, { court, surround = court, line = LINE_RGB, worn = null, light = null }) {
  const out = new Float32Array(shares.length), s = sub(surround, court), l = sub(line, court);
  for (let i = 0, k = 0; i < out.length; i += 3, k++) {
    const a = shares[i], b = worn ? shares[i + 1] * (1 - worn[k]) : shares[i + 1];
    for (let c = 0; c < 3; c++) out[i + c] = (court[c] + a * s[c] + b * l[c]) * (light ? light[i + c] : 1) + shares[i + 2];
  }
  return out;
}

// ---- the e2e clip -------------------------------------------------------------------

// The clip make-video writes as toss.y4m (app-report §7.1): 24 s at the REC
// pose (level, 4.5 m, lens 1.5 m, the court on the picture's right, a
// right-handed server of about 1.80 m), still for the first 3 s and the last
// 1.5 s; the calibrating drop at 3 s, then hit 8 s, hit 12 s, catch 16 s, hit
// 20 s (the toss motion starts at those times). 360x640 and no larger: the
// fake camera centre-crops a portrait Y4M taller than 720 rows. The fake
// camera shows the same frames in every run, so no toss may lie near a gate of
// the measurement: over 51 variants (exact, jittered, dropped and repeated
// frames) the residuals' longest run of one sign is at most 0.25 of the
// points here (a last toss 1.20 m high had 0.37-0.39 of a gate of 0.4).
export function tossClip({ W = 360, H = 640, fps = 30, script = 'e2e', seed = 7 } = {}) {
  if (script !== 'e2e') throw new Error(`unknown toss clip script ${script}`);
  const r = rng(seed);
  const full = tossCamera({ preset: 'REC', W, H });
  const sess = makeTossSession(r, {
    cam: full, height: 1.80, groundBalls: 2, dribbles: 0, tEnd: 24,
    trials: [
      { kind: 'drop', calib: true, at: 3.0, rise: 1.2, apexY: 0.25, xOff: 0.05, vx: 0, Zr: 1.85 },
      { kind: 'hit', at: 8.0, rise: 1.15, apexY: 0.30, xOff: 0.10, vx: 0.05, Zr: 1.95, dtc: 0.10, speed: 42 },
      { kind: 'hit', at: 12.0, rise: 1.30, apexY: 0.10, xOff: -0.10, vx: -0.05, Zr: 1.90, dtc: 0.05, speed: 45 },
      { kind: 'catch', at: 16.0, rise: 1.10, apexY: 0.40, xOff: 0.0, vx: 0, Zr: 1.90, catchZ: 1.7 },
      { kind: 'hit', at: 20.0, rise: 1.18, apexY: 0.20, xOff: 0.15, vx: 0.0, Zr: 1.92, dtc: 0.15, speed: 40 },
    ].map((s) => ({ ...s, dribbles: 0 })),
  });
  // `at` is the toss start: makeTrial's t0 is set so that the motion starts there
  const n = Math.round(24 * fps);
  const bg = renderBackground(full, 7);
  const rd = new TossRenderer(full, bg, { noise: 2.5, seed: seed + 1 });
  rd.bakeBalls(sess.groundBalls);
  const roi = { x: 0, y: 0, w: W, h: H };
  const truth = {
    W, H, fps, frames: n, loop: n / fps, hfov: full.fovLong,
    camera: { distance: full.D, lens: full.Hc, pitch: sensorFromCamera(full).pitch, roll: sensorFromCamera(full).roll },
    courtSide: full.courtSide, sensor: sensorFromCamera(full), tap: sess.tap, line: sess.line,
    tosses: sess.trials.map((tr) => {
      const tt = tr.truth, rd3 = (x) => Math.round(x * 1000) / 1000;
      const pt = (p) => (p ? { t: rd3(p.t), Z: rd3(p.Z), Y: rd3(p.Y) } : null);
      return { kind: tt.kind, calib: !!tr.calib, apex: pt(tt.apex), contact: pt(tt.contact), dt: tt.dt === null ? null : rd3(tt.dt), fall: tt.fall === null ? null : rd3(tt.fall), release: pt(tt.release) };
    }),
  };
  let next = 0;
  return {
    n, truth, session: sess,
    frame(k) {
      if (k !== next) throw new Error(`tossClip frames are made in order (asked ${k}, next ${next})`);
      next++;
      const t = k / fps;
      return rd.renderScene(roi, t, sess.frameSpec(t, 1 / 500, full));
    },
  };
}
