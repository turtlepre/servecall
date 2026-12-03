// Stroke mode accuracy: simulated groundstrokes rendered for several camera
// spots and frame rates, found by the real detector, and judged on the far
// singles court (--lines doubles: the far doubles court). Reports how many
// balls were judged, announced as not judged ("놓쳤어요") or passed in
// silence, false calls, in/out correctness, and the landing-point and depth
// errors.
//
//   node test/stroke-accuracy.js                 all spots, 30 and 60 fps
//   node test/stroke-accuracy.js --quick         a short check (used by npm test)
//   node test/stroke-accuracy.js --only FENCE30 --fps 60 --n 200 --click 1.5 --snap --jitter 1 --drop 0.05
//   node test/stroke-accuracy.js --lines doubles --only FENCE30,FENCE25   judged on the doubles lines,
//                                                with the doubles mix (DOUBLES_KINDS: alleys and beyond)
//
// Night and dusk options as in accuracy.js (--streak, --flicker m, --hz,
// --readout ms, --noise s, --tint warm|cool, --lighting night, --night
// off|auto|on, --report-exposure, fractional --fps); all off by default.
//
// Corners are tapped in the stroke order with a finger's error (--click px
// per axis) and, with --snap, corrected by snapBackCourt as the app does.
// Each ball is seen from the racket to about a second after its first bounce
// (a ball every 3.5-5 s); the next ball comes after a pause.

import { Pipeline } from '../src/pipeline.js';
import { getMode } from '../src/modes.js';
import { STROKE_CORNERS, resolveStrokeCorners } from '../src/stroke.js';
import { snapBackCourt } from '../src/snap.js';
import {
  makeCamera, renderBackground, FrameRenderer, aimStroke, flyStroke, exposurePositions, exposurePath, cutAtNet,
  strokeToWorld, strokeTruth, rng, setCourt, setLighting, setDragScale, NET_Y, BALL_R,
} from './sim.js';
import { nightOptions, nightLine } from './accuracy.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};

// Camera spots on the hitter's right (+u); --mirror puts the camera on the
// left. FENCE: the recommended back-fence corner, about 6 m behind the far
// baseline and 3.5 m outside the doubles line, aimed diagonally at the
// opposite singles sideline 1 m behind the service line, about 14 degrees
// down. end: the camera end the player gives (stroke.js; 'back' unless said).
export const CONFIGS = {
  FENCE30: { name: '뒤 펜스 코너, 높이 3.0m', pos: [9.0, 29.8, 3.0], target: [-3.5, 19, -1] },
  FENCE25: { name: '뒤 펜스 코너, 높이 2.5m', pos: [9.0, 29.8, 2.5], target: [-3.5, 19, -1] },
  FENCE16: { name: '뒤 펜스 코너, 높이 1.6m (삼각대)', pos: [9.0, 29.8, 1.6], target: [-3.5, 19, -1] },
  SIDEBASE30: { name: '옆 펜스, 베이스라인 연장선 3.5m 뒤, 높이 3.0m', pos: [9.0, 27.3, 3.0], target: [-2.0, 19.5, -1] },
  A25: { name: '서브 위치 A (베이스라인 뒤 1.5m), 높이 2.5m', pos: [6.5, 25.3, 2.5], target: [1.5, 21.25, -0.5] },
  NETSIDE30: { name: '옆 펜스, 네트 지나 1.5m, 높이 3.0m', pos: [9.0, 13.4, 3.0], target: [-1.0, 21.0, -1], end: 'net' },
  // the net-side spot the app recommends, 3 m past the net (from 2.5 m on no
  // correct taps are refused at 3 px of error), aimed diagonally at the far
  // baseline 36 degrees off straight across, 16 degrees down: the whole view
  // zone is in the frame with the aim 3 degrees off either way. (Short balls
  // near the net are then out of the picture until they land; nearer the
  // net fewer are, but taps are refused more often.)
  NETSIDE3M: { name: '옆 펜스, 네트 지나 3m, 높이 3.0m', pos: [9.0, 14.885, 3.0], target: [0.91, 20.76, 0.13], end: 'net' },
  // the back-fence corner turned about 4 degrees towards the near side, for
  // the doubles lines (aimed at the far half's point 2 m from the centre
  // line, 0.7 m behind the service line, instead of 3.5 m): the near alley
  // and a metre beyond it are in the picture (stroke-unit.js). Only run when
  // named (--only).
  FENCE30D: { name: '뒤 펜스 코너, 높이 3.0m, 복식 방향', pos: [9.0, 29.8, 3.0], target: [-2.0, 19, -1], named: true },
  FENCE25D: { name: '뒤 펜스 코너, 높이 2.5m, 복식 방향', pos: [9.0, 29.8, 2.5], target: [-2.0, 19, -1], named: true },
};

const SINGLES = 4.115, BASE = 11.885;

// Ball kinds: where a ball is aimed and how it is hit (stroke coordinates;
// speed in m/s at the racket, 60-130 km/h; spin as in sim.js, negative =
// slice). Lobs are launched at a chosen angle (the speed is found).
export const KINDS = {
  drive: (r) => ({ speed: r.range(25, 36), spin: r.range(0, 10), u: r.range(-3.9, 3.9), v: r.range(7, 11.7), maxNetZ: 3.0 }),
  topspin: (r) => ({ speed: r.range(20, 30), spin: r.range(15, 35), u: r.range(-3.9, 3.9), v: r.range(6.5, 11.6) }),
  slice: (r) => ({ speed: r.range(19, 28), spin: -r.range(3, 10), u: r.range(-3.9, 3.9), v: r.range(6, 11.5), maxNetZ: 3.2 }),
  short: (r) => ({ speed: r.range(16, 24), spin: r.range(5, 30), u: r.range(-3.9, 3.9), v: r.range(2.0, 6.3) }),
  long: (r) => ({ speed: r.range(24, 36), spin: r.range(0, 15), u: r.range(-4.4, 4.4), v: r.range(11.95, 14.9) }),
  wide: (r) => ({ speed: r.range(20, 32), spin: r.range(0, 25), u: (r() < 0.5 ? -1 : 1) * r.range(4.17, 5.6), v: r.range(4.5, 11.8) }),
  // close to a line: the baseline, a sideline, or near a corner
  line: (r) => {
    const k = r(), sp = r.range(20, 34), spin = r.range(0, 30);
    if (k < 0.45) return { speed: sp, spin, u: r.range(-3.8, 3.8), v: BASE + r.range(-0.35, 0.35) };
    if (k < 0.85) return { speed: sp, spin, u: (r() < 0.5 ? -1 : 1) * (SINGLES + r.range(-0.35, 0.35)), v: r.range(5, 11.5) };
    return { speed: sp, spin, u: (r() < 0.5 ? -1 : 1) * (SINGLES + r.range(-0.3, 0.3)), v: BASE + r.range(-0.3, 0.3) };
  },
  lob: (r) => ({ elevation: r.range(28, 48), spin: r.range(0, 12), u: r.range(-3.6, 3.6), v: r.range(7, 12.8) }),
  mishit: null, // random, see makeStroke
};
// A practice mix.
export const MIX = { drive: 24, topspin: 18, slice: 9, short: 8, long: 10, wide: 10, line: 12, lob: 6, mishit: 3 };

// The same kinds for practice on the doubles lines (lines 'doubles'): aimed
// over the doubles court, alleys included; wide balls land in the alleys
// (in) or up to 1.9 m beyond the doubles sidelines (out), where wide doubles
// outs land, and line balls by the doubles sidelines.
const DOUBLES = 5.485;
export const DOUBLES_KINDS = {
  drive: (r) => ({ speed: r.range(25, 36), spin: r.range(0, 10), u: r.range(-5.3, 5.3), v: r.range(7, 11.7), maxNetZ: 3.0 }),
  topspin: (r) => ({ speed: r.range(20, 30), spin: r.range(15, 35), u: r.range(-5.3, 5.3), v: r.range(6.5, 11.6) }),
  slice: (r) => ({ speed: r.range(19, 28), spin: -r.range(3, 10), u: r.range(-5.3, 5.3), v: r.range(6, 11.5), maxNetZ: 3.2 }),
  short: (r) => ({ speed: r.range(16, 24), spin: r.range(5, 30), u: r.range(-5.3, 5.3), v: r.range(2.0, 6.3) }),
  long: (r) => ({ speed: r.range(24, 36), spin: r.range(0, 15), u: r.range(-5.8, 5.8), v: r.range(11.95, 14.9) }),
  wide: (r) => ({ speed: r.range(20, 32), spin: r.range(0, 25), u: (r() < 0.5 ? -1 : 1) * r.range(4.17, 7.4), v: r.range(4.5, 11.8) }),
  line: (r) => {
    const k = r(), sp = r.range(20, 34), spin = r.range(0, 30);
    if (k < 0.45) return { speed: sp, spin, u: r.range(-5.2, 5.2), v: BASE + r.range(-0.35, 0.35) };
    if (k < 0.85) return { speed: sp, spin, u: (r() < 0.5 ? -1 : 1) * (DOUBLES + r.range(-0.35, 0.35)), v: r.range(5, 11.5) };
    return { speed: sp, spin, u: (r() < 0.5 ? -1 : 1) * (DOUBLES + r.range(-0.3, 0.3)), v: BASE + r.range(-0.3, 0.3) };
  },
  lob: (r) => ({ elevation: r.range(28, 48), spin: r.range(0, 12), u: r.range(-5.0, 5.0), v: r.range(7, 12.8) }),
  mishit: null,
};

// One stroke of the given kind from the hitter's baseline (racket contact
// 0.6-1.15 m high), flown on through later bounces, the fences and rolling
// (sim.js flyStroke). Returns null when that ball cannot be made (it would
// not clear the net, or nothing lands on the far side). start: the racket
// contact (world), else drawn at random. lines: the court it is aimed at and
// judged on ('doubles': DOUBLES_KINDS, truth on the doubles court).
export function makeStroke(kind, r, { tauC = [0.0035, 0.0055], tMax = 4.5, start = null, lines = 'singles' } = {}) {
  start = start || [r.range(-3.2, 3.2), r.range(-1.3, 0.3), r.range(0.6, 1.15)];
  const e = r.range(0.7, 0.86), mu = r.range(0.55, 0.75), tc = r.range(tauC[0], tauC[1]);
  let traj, speed, spin;
  if (kind === 'mishit') {
    // off the frame: any direction across the far court, any height
    const az = Math.atan2(NET_Y + 6 - start[1], -start[0]) + r.range(-0.7, 0.7);
    const el = r.range(-2, 60) * Math.PI / 180;
    speed = r.range(7, 26); spin = r.range(-10, 25);
    const vel = [speed * Math.cos(el) * Math.cos(az), speed * Math.cos(el) * Math.sin(az), speed * Math.sin(el)];
    traj = flyStroke(start, vel, { spin, e, mu, tauC: tc, tMax });
    if (traj.hitNet || traj.netClear === null || traj.netClear < 0.02) return null;
  } else {
    const q = (lines === 'doubles' ? DOUBLES_KINDS : KINDS)[kind](r);
    speed = q.speed; spin = q.spin;
    traj = aimStroke({ start, X: q.u, Y: NET_Y + q.v, speed: q.speed, spin: q.spin, elevation: q.elevation ?? null, e, mu, tauC: tc, tMax });
    if (traj && q.maxNetZ && traj.netZ.z > q.maxNetZ) return null; // (a drive or slice that floats is another kind of ball)
    if (traj) speed = traj.speed;
  }
  if (!traj || !traj.contact || traj.contact.Y < NET_Y + 0.2) return null;
  return { kind, traj, ...strokeTruth(traj.contact, lines), speed, spin, tb: traj.contact.t, tNet: traj.netZ.t };
}

export function makeStrokes(n, seed, { mix = MIX, ...opts } = {}) {
  const r = rng(seed);
  const kinds = Object.keys(mix).filter((k) => mix[k] > 0);
  const total = kinds.reduce((s, k) => s + mix[k], 0);
  const out = [];
  for (let guard = 0; out.length < n && guard < 100 * n; guard++) {
    let x = r() * total, kind = kinds[kinds.length - 1];
    for (const k of kinds) if ((x -= mix[k]) < 0) { kind = k; break; }
    const s = makeStroke(kind, r, opts);
    if (s) out.push(s);
  }
  return out;
}

// --- balls that are not strokes to judge

// A ball machine on the camera's side of the net (behind the far baseline:
// centre, or near a corner) feeds a ball to the hitter, who hits it back
// after its bounce. Returns [feed, stroke] (feed: role 'machine', cut where
// it is struck; stroke: t0 relative to the feed) or null. lines: as for
// makeStroke, for the stroke.
export function machineRally(r, { corner = false, kind = null, lines = 'singles' } = {}) {
  const side = r() < 0.5 ? -1 : 1;
  const from = corner ? [side * r.range(2.5, 4.0), NET_Y + r.range(11.0, 12.3), r.range(0.8, 1.1)] : [r.range(-0.6, 0.6), NET_Y + r.range(11.0, 12.5), r.range(0.8, 1.1)];
  const feed = aimStroke({ start: from, X: r.range(-2.5, 2.5), Y: r.range(4.5, 8.0), speed: r.range(13, 22), spin: r.range(0, 20), e: r.range(0.72, 0.85), mu: r.range(0.6, 0.75), tauC: 0, tMax: 4 });
  if (!feed) return null;
  // struck after the bounce, where the ball comes back up to racket height
  const yHit = r.range(-1.0, 0.5);
  let k = feed.T.findIndex((t, i) => t > feed.contact.t && feed.P[i][1] <= yHit);
  if (k < 1) return null;
  const at = feed.P[k];
  if (at[2] < 0.35 || at[2] > 1.5) return null;
  const kinds = ['drive', 'drive', 'topspin', 'topspin', 'slice', 'short', 'long', 'wide', 'lob'];
  const stroke = makeStroke(kind || kinds[Math.floor(r() * kinds.length)], r, { start: [...at], lines });
  if (!stroke) return null;
  const cut = { T: feed.T.slice(0, k + 1), P: feed.P.slice(0, k + 1), contact: null, bounces: [], netZ: feed.netZ };
  return [{ traj: cut, role: 'machine', dt: 0 }, { ...stroke, role: 'stroke', dt: feed.T[k] }];
}

// The same swing as stroke s, launched lower until the ball meets the net
// below the tape (it drops back on the hitter's side). Returns a ball with
// role 'net', or null.
export function intoNet(s, r) {
  const L = s.traj.launch;
  if (!L) return null;
  const sp = Math.hypot(L[0], L[1], L[2]), az = Math.atan2(L[1], L[0]), el0 = Math.asin(L[2] / sp);
  for (let d = 1; d <= 12; d++) {
    const el = el0 - (d + r.range(0, 0.5)) * Math.PI / 180;
    const traj = flyStroke(s.traj.P[0], [sp * Math.cos(el) * Math.cos(az), sp * Math.cos(el) * Math.sin(az), sp * Math.sin(el)], { spin: s.spin, tMax: 3 });
    if (traj.hitNet) return { traj: { ...traj, contact: null }, role: 'net' };
    if (!traj.netZ) return null;
  }
  return null;
}

// Balls on the court next door (the next court's centre 14.6 m to the side:
// on the side the camera looks across, or behind it), hit either way.
// centre: metres from our centre to the next court's (14.63: the doubles
// lines 3.66 m apart; 13.97 for 3 m, 14.97 for 4 m); lines: how they play
// there ('doubles': their balls over their doubles court and their wide outs
// up to 1.9 m beyond their doubles lines, towards us too).
export function nextCourtBall(r, { centre = 14.63, lines = 'singles' } = {}) {
  const s = makeStroke(['drive', 'topspin', 'slice', 'lob', 'long', 'wide'][Math.floor(r() * 6)], r, { lines });
  if (!s) return null;
  const dx = r() < 0.75 ? -centre : centre, back = r() < 0.5;
  const P = s.traj.P.map(([x, y, z]) => [x + dx, back ? 2 * NET_Y - y : y, z]);
  return { traj: { ...s.traj, P, contact: null }, role: 'next' };
}

// Balls rolling or hopping about: rolling back from the back fence through
// the landing zone, rolling across the court, or hopping in from the next
// court.
export function looseBall(r) {
  const k = r();
  if (k < 0.4) {
    const sp = r.range(1.5, 5);
    return { traj: flyStroke([r.range(-4.5, 4.5), NET_Y + r.range(12.5, 17.5), BALL_R], [r.range(-0.8, 0.8), -sp, 0], { tMax: 6 }), role: 'roll' };
  }
  if (k < 0.7) {
    const a = r.range(0, 2 * Math.PI), sp = r.range(1.5, 6);
    return { traj: flyStroke([r.range(-5, 5), NET_Y + r.range(1, 15), BALL_R], [sp * Math.cos(a), sp * Math.sin(a), 0], { tMax: 5 }), role: 'roll' };
  }
  const side = r() < 0.5 ? -1 : 1, sp = r.range(4, 9);
  return { traj: flyStroke([side * r.range(8, 9), NET_Y + r.range(2, 15), r.range(0.3, 1.0)], [-side * sp, r.range(-1.5, 1.5), r.range(0, 2.5)], { tMax: 4 }), role: 'roll' };
}

export function strokeCamera(cfg, { W = 1280, H = 720, hfov = 66 } = {}) {
  return makeCamera({ pos: cfg.pos, target: cfg.target, W, H, hfov });
}

// The corners as a player taps them for a camera on the +u side (mirror:
// the camera on the -u side, which sees the mirror image).
export function strokeTaps(cam, mirror = false) {
  return STROKE_CORNERS.map((c) => {
    const q = cam.project([...strokeToWorld(c.uv[0], c.uv[1]), 0]);
    return [mirror ? cam.W - q[0] : q[0], q[1]];
  });
}

function resample(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src;
  const out = new Uint8ClampedArray(dw * dh * 4);
  const kx = sw / dw, ky = sh / dh;
  for (let y = 0; y < dh; y++) {
    const fy = Math.min(sh - 1.001, Math.max(0, (y + 0.5) * ky - 0.5));
    const y0 = Math.floor(fy), wy = fy - y0;
    for (let x = 0; x < dw; x++) {
      const fx = Math.min(sw - 1.001, Math.max(0, (x + 0.5) * kx - 0.5));
      const x0 = Math.floor(fx), wx = fx - x0;
      const a0 = (y0 * sw + x0) * 4, d0 = a0 + sw * 4, o = (y * dw + x) * 4;
      for (let c = 0; c < 3; c++) {
        out[o + c] = (src[a0 + c] * (1 - wx) + src[a0 + 4 + c] * wx) * (1 - wy) + (src[d0 + c] * (1 - wx) + src[d0 + 4 + c] * wx) * wy;
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

// Mirrors a rendered region left to right, in place.
function flipRows(rgba, w, h) {
  for (let y = 0; y < h; y++) {
    for (let a = y * w * 4, b = (y * w + w - 1) * 4; a < b; a += 4, b -= 4) {
      for (let c = 0; c < 4; c++) { const t = rgba[a + c]; rgba[a + c] = rgba[b + c]; rgba[b + c] = t; }
    }
  }
  return rgba;
}

// Runs the strokes through the pipeline for one camera spot. Returns per-ball
// outcomes, the false events and the calibration.
//   mirror: the picture is flipped left to right, which is the view of the
//   mirrored strokes from the camera on the other side (truth u negated).
//   pre: seconds of video before the racket contact; tail: after the bounce.
//   A stroke may carry extras: [{ traj, dt }], other balls in the picture
//   during its slot (dt: their start, seconds after the racket contact; a
//   machine's feed starts before). staticBalls: balls lying about (court,
//   machine hopper); shake: camera tremble per frame (px, gaussian).
//   gap: instead of a slot per ball, one continuous stream with a ball hit
//   every `gap` seconds, each flown on to its end (bounces, fence, rolling),
//   so that several are in the picture at once (extras are not used).
//   lines: the lines judged on ('doubles'; else the mode's own, singles for
//   'stroke'); the strokes' truth must be for the same lines (makeStroke).
//   Night and dusk (as accuracy.js runConfig; all off by default): streak,
//   light, tint, lighting, night, reportExposure.
export function runConfig(cfg, {
  fps, strokes, seed = 11, clickSigma = 1.0, exposure = 1 / 1000, W = 1280, H = 720, hfov = 66, jitter = 0, drop = 0,
  snap = false, snapRadius = 14, pre = 0.1, tail = 1.0, idle = 1.6, court = 'blue', noise = 2.5, mirror = false,
  staticBalls = 0, shake = 0, gap = 0, settings = {}, mode = 'stroke', onFrame = null, make = (o) => new Pipeline(o), stopAfter = Infinity,
  lines = undefined, streak = false, light = null, tint = null, lighting = 'day', night = undefined, reportExposure = false,
} = {}) {
  const cam = strokeCamera(cfg, { W, H, hfov });
  setCourt(court);
  if (lighting !== 'day') setLighting(lighting);
  const bg = renderBackground(cam);
  if (lighting !== 'day') setLighting('day');
  setCourt('blue');
  const fr = (light || tint) ? new FrameRenderer(cam, bg, { seed: seed + 1, noise, light: light && { ...light, exposure }, tint }) : new FrameRenderer(cam, bg, { seed: seed + 1, noise });
  if (staticBalls) {
    // balls left lying around both halves of the court and a machine's hopper behind the far baseline
    const rb = rng(seed + 9), pts = [];
    for (let i = 0; i < staticBalls; i++) {
      const k = rb();
      const P = k < 0.6 ? [rb.range(-5.5, 5.5), NET_Y + rb.range(0.5, 17.5)] : k < 0.85 ? [rb.range(-5.5, 5.5), NET_Y - rb.range(1, 12)] : [rb.range(-0.6, 0.6), NET_Y + rb.range(12.3, 12.9)];
      pts.push([mirror ? -P[0] : P[0], P[1], BALL_R]);
    }
    fr.bakeBalls(pts);
  }
  const r = rng(seed + 2), rj = rng(seed + 5), rs = rng(seed + 7);
  // (tg: the frame time, for the lamp light)
  const view = (roi, balls, shift = null, tg = 0) => (mirror
    ? flipRows(fr.renderBalls({ ...roi, x: W - roi.x - roi.w }, balls, shift ? [-shift[0], shift[1]] : null, tg), roi.w, roi.h)
    : fr.renderBalls(roi, balls, shift, tg));
  const truePts = strokeTaps(cam, mirror);
  let clicks = truePts.map(([x, y]) => [x + r.gauss() * clickSigma, y + r.gauss() * clickSigma]);
  let snapInfo = null;
  if (snap) {
    const img = { data: view({ x: 0, y: 0, w: W, h: H }, [], null), width: W, height: H };
    snapInfo = snapBackCourt(img, clicks, { uv: resolveStrokeCorners(clicks).uv, radius: snapRadius });
    clicks = snapInfo.pts;
  }
  const pipe = make({ mode, ...(lines ? { lines } : {}), ...settings, ...(night === undefined ? {} : { night }) });
  let calib = null, refused = null;
  try { calib = pipe.setCalibration(clicks, W, H, { cameraEnd: cfg.end || 'back' }); } catch (err) { refused = err; }
  if (calib && reportExposure) pipe.setExposure(reportExposure === true ? exposure : reportExposure, { from: 'camera', at: 0 });
  const tapErr = clicks.map((p, i) => Math.hypot(p[0] - truePts[i][0], p[1] - truePts[i][1]));
  if (!calib) return { cam, calib, refused, tapErr, results: [], falseEvents: [], snapInfo };
  const ms = mirror ? -1 : 1;
  const dtf = 1 / fps, phase0 = r() * dtf;
  const stride = Math.max(1, Math.floor(0.45 / dtf));
  const results = [], falseEvents = [];
  const exposed = (traj, tl) => (tl >= traj.T[0] && tl <= traj.T[traj.T.length - 1] ? (streak ? exposurePath(traj, tl, exposure, cam) : exposurePositions(traj, tl, exposure)) : []);
  // in view: landing in the frame, and inside the region the app judges
  // (a wild ball 2 m beyond the doubles line, or one that hits the back
  // fence, is not judged by design)
  const PL = pipe.mode.plausible;
  const landsInView = (s) => {
    const q = cam.project([...strokeToWorld(s.u, s.v), BALL_R]);
    return !!q && q[0] >= 4 && q[0] <= W - 4 && q[1] >= 4 && q[1] <= H - 4 && s.u >= PL.uMin && s.u <= PL.uMax && s.v <= PL.vMax;
  };
  // Truth in the mirrored world when the camera is on the other side.
  const truthOf = (s) => ({ ...s, u: ms * s.u, side: s.side && mirror ? (s.side === 'left' ? 'right' : 'left') : s.side });
  if (gap) {
    const starts = strokes.map((s, i) => 0.5 + i * gap);
    const tEnd = 0.5 + strokes.length * gap + 4;
    const got = [];
    for (let k = 0, tg = phase0; tg < tEnd; tg = ++k * dtf + phase0) {
      if (drop && rj() < drop) continue;
      const roi = pipe.calib.roi;
      const balls = strokes.map((s, i) => exposed(s.traj, tg - starts[i]));
      const rgba = resample(view(roi, balls, shake ? [rs.gauss() * shake, rs.gauss() * shake] : null, tg), roi.w, roi.h, roi.outW, roi.outH);
      const { events, cands } = pipe.process(tg + (jitter ? rj.gauss() * jitter : 0), rgba, roi.outW, roi.outH);
      for (const e of events) got.push(e);
      if (onFrame) onFrame({ i: -1, tg, pipe, cam, cands, events });
    }
    // A call belongs to the ball whose first bounce it names (0.15 s, 0.5 m);
    // a "놓쳤어요" to the uncalled ball whose flight it falls in.
    const balls = strokes.map((s, i) => ({ s, i, tb: starts[i] + s.tb, t0: starts[i], match: null, unsure: 0 }));
    for (const e of got.filter((x) => x.type === 'bounce')) {
      let best = null;
      for (const b of balls) {
        const tr = truthOf(b.s), dt = Math.abs(e.t - b.tb);
        if (dt < 0.15 && Math.hypot(e.court.u - tr.u, e.court.v - tr.v) < 0.5 && (!best || dt < best.dt)) best = { b, dt };
      }
      if (best && !best.b.match) best.b.match = e;
      else falseEvents.push({ ball: best ? best.b.i : -1, e });
    }
    for (const e of got.filter((x) => x.type === 'unsure')) {
      let best = null;
      for (const b of balls) {
        if (e.t < b.t0 + b.s.tNet - 0.4 || e.t > b.tb + 1.6) continue;
        const score = (b.match ? 10 : 0) + Math.abs(e.t - b.tb);
        if (!best || score < best.score) best = { b, score };
      }
      if (best && !best.b.match) best.b.unsure++;
      else falseEvents.push({ ball: best ? best.b.i : -1, e: { type: 'unsure', both: !!best } });
    }
    for (const b of balls) results.push({ i: b.i, kind: b.s.kind, truth: truthOf(b.s), inView: landsInView(b.s), match: b.match, unsure: b.unsure, silent: !b.match && !b.unsure });
    return { cam, calib, refused, tapErr, results, falseEvents, snapInfo, pipe };
  }
  let k = 0, slotStart = 0.5;
  strokes.forEach((s, i) => {
    if (i > stopAfter) return;
    const extras = s.extras || [];
    const t0 = slotStart + pre - Math.min(0, ...extras.map((x) => x.dt)); // the racket contact (trajectory time 0)
    const tBounce = t0 + s.tb;
    const slotEnd = tBounce + tail + r() * 0.3;
    const idleEnd = slotEnd + idle * (0.6 + 0.8 * r());
    const got = [];
    let idleFrames = 0;
    for (let tg = k * dtf + phase0; tg < idleEnd; tg = ++k * dtf + phase0) {
      const tl = tg - t0;
      if (tg >= slotEnd) { if (idleFrames++ % stride) continue; } else if (drop && rj() < drop) continue;
      const roi = pipe.calib.roi;
      const pos = tg < slotEnd ? exposed(s.traj, tl) : [];
      const balls = [pos, ...(tg < slotEnd ? extras.map((x) => exposed(x.traj, tl - x.dt)) : [])];
      const rgba = resample(view(roi, balls, shake ? [rs.gauss() * shake, rs.gauss() * shake] : null, tg), roi.w, roi.h, roi.outW, roi.outH);
      const { events, cands } = pipe.process(tg + (jitter ? rj.gauss() * jitter : 0), rgba, roi.outW, roi.outH);
      for (const e of events) got.push(e);
      if (onFrame) onFrame({ i, tg, tl, pipe, cam, pos, cands, events, stroke: s });
    }
    let match = null, unsure = 0;
    for (const e of got) {
      if (e.type === 'unsure') unsure++;
      else if (Math.abs(e.t - tBounce) < 0.15 && !match) match = e;
      else falseEvents.push({ ball: i, e });
    }
    if (match && unsure) falseEvents.push({ ball: i, e: { type: 'unsure', both: true } });
    results.push({ i, kind: s.kind, truth: truthOf(s), inView: landsInView(s), match, unsure, silent: !match && !unsure });
    slotStart = idleEnd;
  });
  return { cam, calib, refused, tapErr, results, falseEvents, snapInfo, pipe };
}

export function pct(a, p) {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
}

// Bands of where the ball landed (stroke v, metres past the net).
export const BANDS = [
  ['짧음 (v<6.4)', (t) => t.v < 6.4 && Math.abs(t.u) <= SINGLES + 0.3],
  ['중간 (6.4~9.5)', (t) => t.v >= 6.4 && t.v < 9.5 && Math.abs(t.u) <= SINGLES + 0.3],
  ['깊게 (9.5~11.9)', (t) => t.v >= 9.5 && t.v <= BASE && Math.abs(t.u) <= SINGLES + 0.3],
  ['길게 아웃', (t) => t.v > BASE && Math.abs(t.u) <= SINGLES + 0.3],
  ['옆으로 (|u|>4.4)', (t) => Math.abs(t.u) > SINGLES + 0.3],
];
// ... on the doubles lines: the alleys are in the court.
export const DOUBLES_BANDS = [
  ['짧음 (v<6.4)', (t) => t.v < 6.4 && Math.abs(t.u) <= DOUBLES + 0.3],
  ['중간 (6.4~9.5)', (t) => t.v >= 6.4 && t.v < 9.5 && Math.abs(t.u) <= DOUBLES + 0.3],
  ['깊게 (9.5~11.9)', (t) => t.v >= 9.5 && t.v <= BASE && Math.abs(t.u) <= DOUBLES + 0.3],
  ['길게 아웃', (t) => t.v > BASE && Math.abs(t.u) <= DOUBLES + 0.3],
  ['옆으로 (|u|>5.8)', (t) => Math.abs(t.u) > DOUBLES + 0.3],
];

// lines 'doubles': the doubles bands, and how the balls landing in the alleys
// (in on these lines, out on the singles lines) and beyond the doubles
// sidelines (out) fared: alley / beyond { n, judged, clearN, clearWrong }.
export function summarize(res, { nearBand = 0.15, lines = 'singles' } = {}) {
  const R = res.results;
  const view = R.filter((x) => x.inView);
  const det = R.filter((x) => x.match);
  const err = det.map((x) => Math.hypot(x.match.court.u - x.truth.u, x.match.court.v - x.truth.v));
  const errU = det.map((x) => x.match.court.u - x.truth.u), errV = det.map((x) => x.match.court.v - x.truth.v);
  const gapErr = det.map((x) => Math.abs(x.match.call.gap - x.truth.gap));
  const gapBias = det.map((x) => x.match.call.gap - x.truth.gap);
  const depthPairs = det.filter((x) => x.match.call.in && x.truth.in);
  const depthErr = depthPairs.map((x) => Math.abs(x.match.call.depth - x.truth.depth));
  const correct = det.filter((x) => x.match.call.in === x.truth.in);
  const clear = det.filter((x) => Math.abs(x.truth.gap) > nearBand);
  const clearOk = clear.filter((x) => x.match.call.in === x.truth.in);
  const close = det.filter((x) => Math.abs(x.truth.gap) <= 0.10);
  const closeOk = close.filter((x) => x.match.call.in === x.truth.in);
  const sideBad = det.filter((x) => Math.abs(x.truth.gap) > nearBand && Math.abs(x.truth.u) > 0.3 && x.match.call.side !== x.truth.side).length;
  const shortBad = det.filter((x) => x.match.call.in && x.truth.in && Math.abs(x.truth.v - 6.4) > 0.3 && x.match.call.short !== x.truth.short).length;
  const bands = (lines === 'doubles' ? DOUBLES_BANDS : BANDS).map(([name, test]) => {
    const all = view.filter((x) => test(x.truth));
    const got = all.filter((x) => x.match);
    const e = got.map((x) => Math.hypot(x.match.court.u - x.truth.u, x.match.court.v - x.truth.v));
    return { name, n: all.length, judged: got.length, med: pct(e, 0.5), p90: pct(e, 0.9) };
  });
  const fared = (test) => {
    const all = view.filter((x) => test(x.truth)), got = all.filter((x) => x.match);
    const clr = got.filter((x) => Math.abs(x.truth.gap) > nearBand);
    return { n: all.length, judged: got.length, clearN: clr.length, clearWrong: clr.filter((x) => x.match.call.in !== x.truth.in).length };
  };
  const alley = lines === 'doubles' ? fared((t) => Math.abs(t.u) > SINGLES && Math.abs(t.u) <= DOUBLES && t.v <= BASE) : null;
  const beyond = lines === 'doubles' ? fared((t) => Math.abs(t.u) > DOUBLES) : null;
  const kinds = {};
  for (const x of view) {
    const k = kinds[x.kind] || (kinds[x.kind] = { n: 0, judged: 0, unsure: 0, silent: 0 });
    k.n++;
    if (x.match) k.judged++; else if (x.unsure) k.unsure++; else k.silent++;
  }
  return {
    n: R.length,
    nView: view.length,
    judged: view.filter((x) => x.match).length,
    unsure: view.filter((x) => !x.match && x.unsure).length,
    silent: view.filter((x) => x.silent).length,
    outView: R.length - view.length,
    outViewCalled: R.filter((x) => !x.inView && x.match).length,
    outViewUnsure: R.filter((x) => !x.inView && !x.match && x.unsure).length,
    falseCalls: res.falseEvents.filter((f) => f.e.type === 'bounce').length,
    bothUnsure: res.falseEvents.filter((f) => f.e.type === 'unsure').length,
    errMedian: pct(err, 0.5),
    err90: pct(err, 0.9),
    biasU: errU.reduce((a, b) => a + b, 0) / (errU.length || 1),
    biasV: errV.reduce((a, b) => a + b, 0) / (errV.length || 1),
    n3d: det.filter((x) => x.match.method === '3d').length,
    detected: det.length,
    gapMedian: pct(gapErr, 0.5),
    gap90: pct(gapErr, 0.9),
    gapBias: gapBias.reduce((a, b) => a + b, 0) / (gapBias.length || 1),
    depthMedian: pct(depthErr, 0.5),
    depth90: pct(depthErr, 0.9),
    callAcc: correct.length / (det.length || 1),
    clearAcc: clearOk.length / (clear.length || 1),
    clearN: clear.length,
    clearWrong: clear.length - clearOk.length,
    closeAcc: closeOk.length / (close.length || 1),
    closeN: close.length,
    sideBad,
    shortBad,
    bands,
    kinds,
    ...(alley ? { alley, beyond } : {}),
  };
}

const cm = (m) => (Number.isFinite(m) ? `${(m * 100).toFixed(1)}cm` : '-');
const p1 = (a, b) => (b ? `${(100 * a / b).toFixed(1)}%` : '-');

// The alley and beyond-the-doubles-line balls of a doubles summary.
const faredText = (s) => `복식: 앨리 공 판정 ${s.alley.judged}/${s.alley.n} (15cm 밖 인/아웃 ${s.alley.clearN - s.alley.clearWrong}/${s.alley.clearN}) · ` +
  `복식 라인 밖 공 판정 ${s.beyond.judged}/${s.beyond.n} (15cm 밖 인/아웃 ${s.beyond.clearN - s.beyond.clearWrong}/${s.beyond.clearN})`;

export function report(key, fps, s, res) {
  const c = res.calib;
  return `${key.padEnd(10)} ${String(fps).padStart(2)}fps | 판정 ${s.judged}/${s.nView} ${p1(s.judged, s.nView)} 놓쳤어요 ${s.unsure} 무반응 ${s.silent} | ` +
    `가짜 판정 ${s.falseCalls} (판정+놓쳤어요 ${s.bothUnsure}) | 화면 밖 ${s.outView} (판정 ${s.outViewCalled}, 놓쳤어요 ${s.outViewUnsure}) | ` +
    `위치 오차 중앙 ${cm(s.errMedian)} 90% ${cm(s.err90)} (3D ${s.n3d}/${s.detected}) 편향 u ${cm(s.biasU)} v ${cm(s.biasV)} | ` +
    `깊이 오차 ${cm(s.depthMedian)}/${cm(s.depth90)} | 라인 거리 오차 ${cm(s.gapMedian)}/${cm(s.gap90)} 편향 ${cm(s.gapBias)} | ` +
    `인/아웃 ${p1(s.callAcc * s.detected, s.detected)} (15cm 밖 ${s.clearN - s.clearWrong}/${s.clearN}, 10cm 안 ${Math.round(s.closeAcc * s.closeN)}/${s.closeN}) 좌우 틀림 ${s.sideBad} 짧음 틀림 ${s.shortBad} | ` +
    `높이 ${c.cam.height.toFixed(2)}m ROI ${c.roi.w}x${c.roi.h}@${c.roi.scale.toFixed(2)} 탭 오차 ${Math.max(...res.tapErr).toFixed(1)}px`;
}

async function main() {
  // --quick (npm test): the recommended spot, 14 balls at 30 fps and 8 at
  // 60 fps. --check (npm run test:stroke): both recommended spots, 30 balls
  // at each frame rate, against the targets, then three more runs (a 45 fps
  // camera, half the frames of a 60 fps one, a stream of balls from a 1.6 m
  // tripod; see below). Both tap with 1.5 px of error, snap the corners and
  // jitter and drop frames as a phone does.
  const quick = flag('--quick'), checkRun = flag('--check'), gated = quick || checkRun;
  const only = opt('--only', null);
  const fpsList = opt('--fps', null) ? opt('--fps').split(',').map(Number) : [30, 60];
  const nFor = (fps) => Number(opt('--n', quick ? (fps >= 60 ? 8 : 14) : checkRun ? 30 : 100));
  const n = Math.max(...fpsList.map(nFor));
  const keys = only ? only.split(',') : quick ? ['FENCE30'] : checkRun ? ['FENCE30', 'FENCE25'] : Object.keys(CONFIGS).filter((k) => !CONFIGS[k].named);
  const exposure = 1 / Number(opt('--shutter', 1000));
  const clickSigma = Number(opt('--click', gated ? 1.5 : 1.0));
  const jitter = Number(opt('--jitter', gated ? 1 : 0)) / 1000;
  const drop = Number(opt('--drop', gated ? 0.05 : 0));
  const snap = flag('--snap') || gated;
  const snapRadius = Number(opt('--radius', 14));
  const mirror = flag('--mirror');
  const court = opt('--court', 'blue');
  const seed = Number(opt('--seed', 11));
  const drag = Number(opt('--drag', 1));
  const kinds = opt('--kinds', null);
  const mix = kinds ? Object.fromEntries(kinds.split(',').map((k) => [k, 1])) : MIX;
  const dump = opt('--dump', null);
  // other balls in the picture: machine (every stroke answers a ball machine's
  // feed from behind the far baseline), roll (a ball rolling or hopping about
  // during each stroke), next (a ball on the court next door)
  const ex = new Set((opt('--extras', '') || '').split(',').filter(Boolean));
  const staticBalls = Number(opt('--balls', 0)); // balls lying about
  const shake = Number(opt('--shake', 0)); // camera tremble, px
  const gap = Number(opt('--gap', 0)); // a ball every `gap` s in one stream (several in the picture)
  // the lines judged on (the mix is aimed for them: DOUBLES_KINDS), and the
  // gap between our doubles line and the next court's (--extras next; that
  // court plays on the same lines)
  const lines = opt('--lines', 'singles');
  if (!['singles', 'doubles'].includes(lines)) throw new Error(`--lines singles|doubles, not ${lines}`);
  // night and dusk (accuracy.js nightOptions; nothing is printed for --night and --report-exposure)
  const night = nightOptions(args);
  const nextGap = opt('--next-gap', null);
  const nextCentre = nextGap === null ? 14.63 : 2 * DOUBLES + Number(nextGap);
  // tuning: a variant of the stroke profile (modes.js getMode)
  const base = getMode('stroke', { lines });
  const shakeRadius = opt('--shake-radius', null), nearBand = opt('--near', null);
  const variant = (shakeRadius !== null || nearBand !== null) ? {
    ...base,
    ...(nearBand !== null ? { nearBand: Number(nearBand) } : {}),
    ...(shakeRadius !== null ? { detector: { ...base.detector, shakeRadius: Number(shakeRadius) } } : {}),
  } : null;
  console.log(`공 ${n}개, 셔터 1/${Math.round(1 / exposure)}s, 터치 오차 ${clickSigma}px${snap ? ' + 라인 자동 맞춤' : ''}, 시각 흔들림 ${jitter * 1000}ms, 프레임 누락 ${drop * 100}%` +
    `${mirror ? ', 카메라 왼쪽(거울)' : ''}${court !== 'blue' ? `, ${court} 코트` : ''}${drag !== 1 ? `, 공기저항 x${drag}` : ''}${kinds ? `, 종류 ${kinds}` : ''}` +
    `${ex.size ? `, 다른 공 ${[...ex].join('+')}` : ''}${staticBalls ? `, 놓인 공 ${staticBalls}개` : ''}${shake ? `, 카메라 떨림 ${shake}px` : ''}${gap ? `, ${gap}초마다 한 공 (이어서)` : ''}` +
    `${lines === 'doubles' ? ', 복식 라인' : ''}${nextGap !== null ? `, 옆 코트 복식 라인까지 ${nextGap}m` : ''}${night.text}\n`);
  setDragScale(drag);
  let all = [];
  if (ex.has('machine')) {
    const rm = rng(seed + 4);
    for (let g = 0; all.length < n && g < 100 * n; g++) {
      const m = machineRally(rm, { corner: all.length % 2 === 1, lines });
      if (m) all.push({ ...m[1], extras: [{ traj: m[0].traj, dt: -m[1].dt }] });
    }
  } else all = makeStrokes(n, seed + 3, { mix, lines });
  if (ex.has('roll') || ex.has('next')) {
    const rx = rng(seed + 6);
    all = all.map((st) => {
      const extras = [...(st.extras || [])];
      if (ex.has('roll')) extras.push({ traj: looseBall(rx).traj, dt: st.tb - rx.range(0.3, 1.5) });
      for (let g = 0; ex.has('next') && g < 30; g++) {
        const b = nextCourtBall(rx, { centre: nextCentre, lines });
        if (b) { extras.push({ traj: b.traj, dt: rx.range(-0.8, st.tb) }); break; }
      }
      return { ...st, extras };
    });
  }
  setDragScale(1);
  const rows = [], dumps = [];
  for (const key of keys) {
    const cfg = CONFIGS[key];
    for (const fps of fpsList) {
      const t0 = Date.now();
      const strokes = (mirror ? all.map(mirrorStroke) : all).slice(0, nFor(fps));
      const res = runConfig(cfg, { fps, strokes, seed, exposure, clickSigma, jitter, drop, snap, snapRadius, mirror, court, staticBalls, shake, gap, lines, ...(variant ? { mode: variant } : {}), ...night.opts });
      if (!res.calib) {
        console.log(`${key.padEnd(10)} ${String(fps).padStart(2)}fps | 보정 거부: ${res.refused.code} ${res.refused.message}`);
        rows.push({ key, fps, refused: true });
        continue;
      }
      const s = summarize(res, { lines });
      rows.push({ key, fps, s });
      console.log(`${report(key, fps, s, res)} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      console.log(`           구간별: ${s.bands.map((b) => `${b.name} ${b.judged}/${b.n} ${cm(b.med)}/${cm(b.p90)}`).join(' · ')}`);
      console.log(`           종류별: ${Object.entries(s.kinds).map(([k, v]) => `${k} ${v.judged}/${v.n}${v.unsure ? ` 놓침${v.unsure}` : ''}${v.silent ? ` 무반응${v.silent}` : ''}`).join(' · ')}`);
      if (s.alley) console.log(`           ${faredText(s)}`);
      // (only once the night path has been used: a run on the day path prints as before)
      if (res.pipe.light.night || res.pipe.light.changedAt !== null) console.log(`           ${nightLine(res.pipe.light)}`);
      if (dump) {
        dumps.push({
          key, fps, mirror,
          balls: res.results.map((x) => ({
            i: x.i, kind: x.kind, inView: x.inView, unsure: x.unsure, truth: { u: x.truth.u, v: x.truth.v, gap: x.truth.gap, in: x.truth.in, depth: x.truth.depth, short: x.truth.short, side: x.truth.side },
            call: x.match ? { u: x.match.court.u, v: x.match.court.v, method: x.match.method, ...x.match.call } : null,
          })),
          falseEvents: res.falseEvents.map((f) => ({ ball: f.ball, type: f.e.type, t: f.e.t, why: f.e.why, u: f.e.court?.u, v: f.e.court?.v })),
        });
      }
    }
  }
  if (dump) {
    const fs = await import('node:fs');
    fs.writeFileSync(dump, JSON.stringify(dumps));
  }
  // --check also runs what the slots above do not: a 45 fps camera; a 60 fps
  // one of whose frames a slow phone processes only half, at random (the
  // detector's frame pacing must not lose the ball each time the measured
  // frame rate wavers: before, 13 of 40 were judged here, now as many as
  // without pacing); and, from a 1.6 m tripod, one continuous stream of
  // balls, each flying on to its end - its hops and rebounds from the back
  // fence pass the low camera - where no ball may be announced twice.
  // (judged: the least share of the balls in view; with half the frames
  // gone, two in a row are often missing at a bounce, "놓쳤어요".)
  if (checkRun && !only) {
    for (const x of [
      { key: 'FENCE30', fps: 45, n: 20, drop: 0.05, judged: 0.9 },
      { key: 'FENCE30', fps: 60, n: 20, drop: 0.5, judged: 0.45, label: '프레임 절반만 처리' },
      { key: 'FENCE16', fps: 30, n: 24, drop: 0.05, gap: 2, judged: 0.85, label: '2초마다 이어서' },
    ]) {
      const t0 = Date.now();
      const res = runConfig(CONFIGS[x.key], { fps: x.fps, strokes: all.slice(0, x.n), seed, exposure, clickSigma, jitter, drop: x.drop, snap, snapRadius, court, gap: x.gap || 0, lines, ...night.opts });
      if (!res.calib) { rows.push({ key: x.key, fps: x.fps, refused: true }); continue; }
      const s = summarize(res, { lines });
      rows.push({ key: x.key, fps: x.fps, s, judgedMin: x.judged, label: x.label });
      console.log(`${report(x.key, x.fps, s, res)} ${((Date.now() - t0) / 1000).toFixed(0)}s${x.label ? ` (${x.label})` : ''}`);
      if (s.alley) console.log(`           ${faredText(s)}`);
      if (res.pipe.light.night || res.pipe.light.changedAt !== null) console.log(`           ${nightLine(res.pipe.light)}`);
    }
  }
  if (gated) {
    // the targets, as far as these small runs can tell: no false calls,
    // clear in/out always right, no ball both called and announced as not
    // judged, at most one ball silent, landing error median 6 cm and 90 %
    // 12 cm; judged 95 % of the balls in view is for the long runs (one
    // frame dropped at a bounce costs a ball here: 85 % of 14, 90 % of 30)
    const bad = rows.filter((x) => x.refused || x.s.falseCalls > 0 || x.s.clearWrong > 0 || x.s.bothUnsure > 0 || x.s.judged < (x.judgedMin ?? (quick ? 0.85 : 0.9)) * x.s.nView || x.s.silent > 1
      || !(x.s.errMedian <= 0.06) || !(x.s.err90 <= 0.12));
    if (bad.length) {
      console.error(`\n${quick ? 'QUICK ' : ''}STROKE ACCURACY CHECK FAILED: ${bad.map((x) => `${x.key} ${x.fps}fps${x.label ? ` (${x.label})` : ''}`).join(', ')}`);
      process.exit(1);
    }
    console.log(`\n${quick ? 'quick ' : ''}stroke accuracy check passed`);
  }
}

// The same stroke hit to the other side (the court and the flight are symmetric).
export function mirrorStroke(s) {
  return {
    ...s,
    u: -s.u,
    side: s.side === 'left' ? 'right' : s.side === 'right' ? 'left' : null,
    traj: {
      ...s.traj,
      P: s.traj.P.map(([x, y, z]) => [-x, y, z]),
      contact: { ...s.traj.contact, X: -s.traj.contact.X, X0: -s.traj.contact.X0, X1: -s.traj.contact.X1, mark: s.traj.contact.mark.map((d) => ({ ...d, X: -d.X })) },
      bounces: s.traj.bounces.map((b) => ({ ...b, X: -b.X })),
    },
    extras: s.extras && s.extras.map((x) => ({ ...x, traj: { ...x.traj, P: x.traj.P.map(([X, Y, Z]) => [-X, Y, Z]) } })),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) main();
