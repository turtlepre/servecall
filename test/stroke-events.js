// What gets announced in stroke mode, with ideal detections:
//   node test/stroke-events.js           all checks
//   node test/stroke-events.js --quick   fewer balls and spots (used by npm test)
//
// The detector is replaced by each ball's projected position plus a little
// pixel noise (inside the frame and the processed region), so thousands of
// groundstrokes run in a minute. This checks the event logic: one call per
// ball at its first bounce, "놓쳤어요" instead of silence, nothing for a net
// ball, a ball-machine feed, a ball on the next court or one rolling back from
// the fence, at a practice pace where the next ball is already in flight when
// the last one is reported. (How well the ball is found in a picture is for
// stroke-accuracy.js.)

import { Pipeline } from '../src/pipeline.js';
import { MODES } from '../src/modes.js';
import { rng, ballAt, cutAtNet, strokeTruth, NET_Y, BALL_R } from './sim.js';
import { CONFIGS, makeStrokes, strokeCamera, strokeTaps, machineRally, nextCourtBall, looseBall, intoNet } from './stroke-accuracy.js';

const quick = process.argv.includes('--quick');
const verbose = process.argv.includes('--verbose');
const W = 1280, H = 720;
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failed++;
};

// balls: [{ traj, t0, role, hide?(tl) }] with role 'stroke' (judged at its
// first bounce), 'net' (stopped by the net), 'machine' (a feed from the
// camera's side), 'next' (on the court next door), 'roll' (rolling or hopping
// about, no stroke). Detections: the projected centre plus gaussian noise
// (sigma px), missing at random (pmiss), only inside the frame and the region
// the pipeline processes. Returns the events, each with `at` (the frame time
// it was given out at).
export function scene({ cfg = 'FENCE30', fps = 30, sigma = 0.5, pmiss = 0, seed = 5, balls, tEnd, mirror = false, settings = {}, mode = 'stroke', onFrame = null, make = (o) => new Pipeline(o) }) {
  const cam = strokeCamera(CONFIGS[cfg]);
  const pipe = make({ mode, ...settings });
  pipe.setCalibration(strokeTaps(cam, mirror), W, H, { cameraEnd: CONFIGS[cfg].end || 'back' });
  let cur = [];
  pipe.detector.process = () => cur;
  const rm = rng(seed + 1), rn = rng(seed + 2);
  const dt = 1 / fps;
  const ev = [];
  for (let k = 0; k * dt < tEnd; k++) {
    const tg = k * dt;
    const roi = pipe.calib.roi, sx = roi.w / roi.outW, sy = roi.h / roi.outH;
    cur = [];
    for (const [bi, b] of balls.entries()) {
      const tl = tg - b.t0, T = b.traj.T;
      if (tl < T[0] || tl > T[T.length - 1]) continue;
      if (b.hide && b.hide(tl)) continue;
      if (pmiss && rm() < pmiss) continue;
      const P = ballAt(b.traj, tl);
      const q = cam.project(mirror ? [-P[0], P[1], P[2]] : P);
      if (!q) continue;
      const x = mirror ? W - q[0] : q[0], y = q[1];
      if (x < 0 || x >= W || y < 0 || y >= H || x < roi.x || x >= roi.x + roi.w || y < roi.y || y >= roi.y + roi.h) continue;
      const d = Math.max(1.5, cam.f * 2 * BALL_R / q[2]) / sx; // processed px
      cur.push({ x: (x + rn.gauss() * sigma - roi.x) / sx, y: (y + rn.gauss() * sigma - roi.y) / sy, area: Math.max(2, Math.round(0.8 * d * d)), w: Math.ceil(d), h: Math.ceil(d), weight: 100 * d * d, ball: bi });
    }
    for (const e of pipe.process(tg, null, roi.outW, roi.outH, { trusted: true }).events) ev.push({ ...e, at: tg });
    if (onFrame) onFrame(pipe, tg, cur);
  }
  return ev;
}

// Where a ball's first bounce over the net is, in scene time, and whether it
// is in the frame (the camera may be mirrored).
// (In view: in the frame, and inside the region the app judges, not a wild
// ball 2 m beyond the doubles line or one hitting the back fence.)
function landing(b, cam, mirror) {
  const c = b.traj.contact, PL = MODES.stroke.plausible;
  const q = cam.project([mirror ? -c.X : c.X, c.Y, BALL_R]);
  const inView = !!q && q[0] >= 4 && q[0] <= W - 4 && q[1] >= 4 && q[1] <= H - 4 && c.X >= PL.uMin && c.X <= PL.uMax && c.Y - NET_Y <= PL.vMax;
  return { t: b.t0 + c.t, u: c.X, v: c.Y - NET_Y, inView };
}

// What was announced for each ball. Calls are matched to the stroke whose
// first bounce they name (within 0.12 s and 0.5 m); every other call is false.
// A "놓쳤어요" belongs to the uncalled stroke whose flight it falls in.
export function tally(balls, ev, { cfg = 'FENCE30', mirror = false } = {}) {
  const cam = strokeCamera(CONFIGS[cfg]);
  const strokes = balls.filter((b) => b.role === 'stroke').map((b) => ({ b, land: landing(b, cam, mirror), calls: [], unsure: [] }));
  const o = {
    n: strokes.length, view: 0, ok: 0, unsure: 0, silent: 0, falseCalls: 0, many: 0, both: 0, stray: 0, far: 0,
    wrongClear: 0, outView: 0, outViewCalled: 0, whyFalse: [], whyStray: [], err: [], lateUnsure: 0,
  };
  for (const e of ev.filter((x) => x.type === 'bounce')) {
    let best = null;
    for (const s of strokes) {
      const dt = Math.abs(e.t - s.land.t);
      if (dt < 0.12 && Math.hypot(e.court.u - s.land.u, e.court.v - s.land.v) < 0.5 && (!best || dt < best.dt)) best = { s, dt };
    }
    if (best && !best.s.calls.length) best.s.calls.push(e);
    else {
      o.falseCalls++;
      o.whyFalse.push(`t ${e.t.toFixed(2)} (${e.court.u.toFixed(2)}, ${e.court.v.toFixed(2)})${best ? ' second call for a ball' : ''}`);
    }
  }
  const netBalls = balls.filter((b) => b.role === 'net' && b.traj.netZ).map((b) => ({ b, unsure: 0 }));
  o.nets = netBalls.length;
  o.netUnsure = 0;
  for (const e of ev.filter((x) => x.type === 'unsure')) {
    let best = null;
    for (const s of strokes) {
      // (a ball whose bounce was missed can be followed on and lost up to a
      // second and a half later)
      const t0 = s.b.t0 + (s.b.traj.netZ ? s.b.traj.netZ.t : 0) - 0.4, t1 = s.land.t + 1.6;
      if (e.t < t0 || e.t > t1) continue;
      const score = (s.calls.length ? 10 : 0) + Math.abs(e.t - s.land.t);
      if (!best || score < best.score) best = { s, score };
    }
    const net = netBalls.find((x) => e.t > x.b.t0 + x.b.traj.netZ.t - 0.6 && e.t < x.b.t0 + x.b.traj.netZ.t + 1.0);
    if (best && !(net && best.s.calls.length)) best.s.unsure.push(e);
    else if (net) { net.unsure++; o.netUnsure++; }
    else { o.stray++; o.whyStray.push(`t ${e.t.toFixed(2)} ${e.why}`); }
  }
  for (const s of strokes) {
    const { land, calls, unsure } = s;
    if (calls.length + unsure.length > 1) o.many++;
    if (calls.length && unsure.length) o.both++;
    if (!land.inView) {
      o.outView++;
      if (calls.length) o.outViewCalled++;
      continue;
    }
    o.view++;
    if (calls.length) {
      o.ok++;
      const c = calls[0];
      o.err.push(Math.hypot(c.court.u - land.u, c.court.v - land.v));
      const truth = strokeTruth(s.b.traj.contact);
      if (Math.abs(truth.gap) > 0.15 && c.call.in !== truth.in) o.wrongClear++;
    } else if (unsure.length) {
      o.unsure++;
      o.lateUnsure = Math.max(o.lateUnsure, unsure[0].at - land.t);
    } else o.silent++;
  }
  o.err.sort((a, b) => a - b);
  o.errMed = o.err.length ? o.err[o.err.length >> 1] : NaN;
  o.err90 = o.err.length ? o.err[Math.floor(0.9 * (o.err.length - 1))] : NaN;
  return o;
}

const pc = (a, b) => (b ? `${(100 * a / b).toFixed(1)}%` : '-');
export const show = (o) => `judged ${o.ok}/${o.view} ${pc(o.ok, o.view)}, "놓쳤어요" ${o.unsure} ${pc(o.unsure, o.view)}, silent ${o.silent} ${pc(o.silent, o.view)}, false calls ${o.falseCalls}, ` +
  `call and "놓쳤어요" ${o.both}, stray "놓쳤어요" ${o.stray}, clear in/out wrong ${o.wrongClear}, out of frame ${o.outView} (called ${o.outViewCalled})` +
  `${o.nets ? `, net balls ${o.nets} ("놓쳤어요" ${o.netUnsure})` : ''}` +
  `${o.err.length ? `, spot error median ${(o.errMed * 100).toFixed(1)} cm, 90% ${(o.err90 * 100).toFixed(1)} cm` : ''}`;
const detail = (o) => (verbose || o.falseCalls ? `\n      false: ${o.whyFalse.slice(0, 6).join('; ')}${o.stray ? `\n      stray: ${o.whyStray.slice(0, 6).join('; ')}` : ''}` : '');

// A ball every `gap` seconds (from the racket contact), each flown on
// through its later bounces, the fences and rolling out.
export const spaced = (list, gap, t0 = 0.5) => list.map((s, i) => ({ ...s, role: s.role || 'stroke', t0: t0 + i * gap }));
export const lastT = (balls) => Math.max(...balls.map((b) => b.t0 + b.traj.T[b.traj.T.length - 1])) + 1;

function main() {
  // --- the ball mix at a practice pace
  const N = quick ? 60 : 240;
  const mix = makeStrokes(N, 101, { tMax: 4.5 });

  // The targets (the recommended spots, FENCE30 and FENCE25, a ball every
  // 2.5 s or slower): no false calls, at most 1 % silent, at least 95 % of
  // the balls landing in view judged, clear in/out always right. Faster, or
  // from the other spots: no false calls and clear in/out right (the rest is
  // reported).
  const TARGET = ['FENCE30', 'FENCE25'];
  const pass = (o, gap, cfg = 'FENCE30') => o.falseCalls === 0 && o.wrongClear === 0 && (gap < 2.5 || !TARGET.includes(cfg) || (o.silent <= Math.max(1, 0.01 * o.view) && o.ok >= 0.95 * o.view));

  function runMix(label, list, { gap, cfg = 'FENCE30', fps = 30, mirror = false, sigma = 0.5, pmiss = 0, seed = 5, settings } = {}) {
    const balls = spaced(list, gap);
    const ev = scene({ cfg, fps, sigma, pmiss, seed, balls, tEnd: lastT(balls), mirror, settings });
    return tally(balls, ev, { cfg, mirror });
  }

  const cadences = quick ? [2, 3] : [1.5, 2, 2.5, 3, 4, 6];
  const spots = quick ? [['FENCE30', 30]] : [['FENCE30', 30], ['FENCE30', 60], ['FENCE25', 30], ['FENCE25', 60], ['FENCE16', 30], ['SIDEBASE30', 30], ['NETSIDE30', 60]];
  for (const [cfg, fps] of spots) {
    for (const gap of cadences) {
      const o = runMix('mix', mix, { gap, cfg, fps });
      check(`ball mix, ${cfg} ${fps} fps, one every ${gap} s`, pass(o, gap, cfg), show(o) + detail(o));
    }
  }
  // the camera on the hitter's left (the picture mirrored)
  for (const [gap, fps] of quick ? [] : [[2, 30], [3, 60]]) {
    const o = runMix('mix', mix, { gap, cfg: 'FENCE30', fps, mirror: true });
    check(`ball mix, FENCE30 on the left, ${fps} fps, one every ${gap} s`, pass(o, gap), show(o) + detail(o));
  }

  const scenes = quick ? [['FENCE30', 30]] : [['FENCE30', 30], ['FENCE30', 60], ['FENCE25', 60], ['FENCE16', 30]];
  const runBalls = (balls, { cfg, fps, ...more }) => tally(balls, scene({ cfg, fps, balls, tEnd: lastT(balls), ...more }), { cfg });

  // --- every third ball stopped by the net (dead, or dropping down it): nothing for those
  {
    const list = makeStrokes(quick ? 30 : 120, 202, { tMax: 4.5 }), rn = rng(203);
    const balls = list.map((s, i) => (i % 3 === 1 && intoNet(s, rn)) || s);
    for (const [cfg, fps] of scenes) {
      const o = runBalls(spaced(balls, 2.5), { cfg, fps });
      check(`net balls in between, ${cfg} ${fps} fps, one every 2.5 s`, pass(o, 2.5, cfg) && o.netUnsure === 0 && o.stray === 0 && o.both === 0, show(o) + detail(o));
    }
  }

  // --- lobs and high topspin, a ball every 2-2.5 s: the next ball is hit
  // while the lob is still in the air, and a lob's high second hop leaves
  // the frame and comes back
  {
    const list = makeStrokes(quick ? 30 : 120, 303, { mix: { lob: 3, topspin: 1 }, tMax: 5 });
    for (const [cfg, fps] of scenes) {
      for (const gap of quick ? [2] : [2, 2.5]) {
        const o = runBalls(spaced(list, gap), { cfg, fps });
        check(`lobs, ${cfg} ${fps} fps, one every ${gap} s`, o.falseCalls === 0 && o.wrongClear === 0 && o.both === 0 && o.silent <= Math.max(1, 0.02 * o.view) && o.ok >= 0.9 * o.view, show(o) + detail(o));
      }
    }
  }

  // --- mishits on their own (off the frame: any direction, up to 60 degrees
  // high, 25-95 km/h), a ball every 3 s. One drops just behind the net with
  // its first bounce unseen and hops 4.5 m on: that hop must not be called
  // as its first bounce (it was, at FENCE25 60 fps, before stroke mode's
  // stricter first-bounce proof, modes.js unsure.arcFrom). (A mishit's
  // flight here ends after 4.5 s, in the air if need be, and its "놓쳤어요"
  // can then be counted against the next ball: "call and 놓쳤어요" is not
  // checked.)
  {
    const list = makeStrokes(60, 908, { mix: { mishit: 1 }, tMax: 4.5 });
    for (const [cfg, fps] of quick ? [['FENCE25', 60]] : [['FENCE30', 30], ['FENCE30', 60], ['FENCE25', 30], ['FENCE25', 60], ['FENCE16', 30]]) {
      const o = runBalls(spaced(list, 3), { cfg, fps });
      check(`mishits, ${cfg} ${fps} fps, one every 3 s`, o.falseCalls === 0 && o.wrongClear === 0 && o.silent <= Math.max(1, 0.05 * o.view) && o.ok >= 0.85 * o.view, show(o) + detail(o));
    }
  }

  // --- a ball every 2 s, and frames lost just after some balls' first bounce
  // (one or none after it survives): the bounce cannot be placed and the
  // track follows its ball on to the second bounce, less than
  // unsure.hopping after the previous ball's report. That ball must be
  // announced as not judged, not taken for the reported ball hopping on.
  {
    const list = makeStrokes(60, 101, { tMax: 4.5 });
    for (const [cfg, fps, from, to] of quick ? [['FENCE30', 30, 0.034, 0.135]] : [['FENCE30', 30, 0.034, 0.135], ['FENCE30', 30, 0.034, 0.1], ['FENCE30', 30, 0.002, 0.07], ['FENCE25', 60, 0.02, 0.12]]) {
      const balls = spaced(list, 2).map((b, i) => (i % 3 === 1 ? { ...b, hide: (tl) => tl > b.tb + from && tl < b.tb + to } : b));
      const o = runBalls(balls, { cfg, fps });
      check(`frames lost ${Math.round(from * 1000)}-${Math.round(to * 1000)} ms after every third first bounce, ${cfg} ${fps} fps, one every 2 s`, o.falseCalls === 0 && o.wrongClear === 0 && o.silent === 0, show(o) + detail(o));
    }
  }

  // --- a ball machine behind the far baseline, on the camera's side: its
  // feeds are never called, the strokes that answer them are judged
  {
    const r = rng(404), rallies = [];
    for (let guard = 0; rallies.length < (quick ? 24 : 96) && guard < 5000; guard++) {
      const m = machineRally(r, { corner: rallies.length % 2 === 1 });
      if (m) rallies.push(m);
    }
    for (const [cfg, fps] of scenes) {
      for (const gap of quick ? [3] : [2.5, 3.5]) {
        const balls = [];
        rallies.forEach(([f, st], i) => {
          const t0 = 0.5 + i * gap;
          balls.push({ ...f, t0 });
          balls.push({ ...st, t0: t0 + st.dt });
        });
        const o = runBalls(balls, { cfg, fps });
        check(`ball machine feeds, ${cfg} ${fps} fps, a feed every ${gap} s`, o.falseCalls === 0 && o.wrongClear === 0 && o.both === 0 && o.stray <= 1 && o.silent <= Math.max(1, 0.01 * o.view) && o.ok >= 0.95 * o.view, show(o) + detail(o));
      }
    }
  }

  // --- the court next door: its balls are never called, alone or between ours
  {
    const r = rng(505), next = [];
    for (let guard = 0; next.length < (quick ? 30 : 120) && guard < 5000; guard++) {
      const b = nextCourtBall(r);
      if (b) next.push(b);
    }
    const ours = makeStrokes(next.length, 506, { tMax: 4.5 });
    for (const [cfg, fps] of scenes) {
      const alone = runBalls(spaced(next, 2), { cfg, fps });
      check(`balls on the next court only, ${cfg} ${fps} fps`, alone.falseCalls === 0 && alone.stray <= Math.max(1, 0.02 * next.length), `calls ${alone.falseCalls}, "놓쳤어요" ${alone.stray} of ${next.length}` + detail(alone));
      const both = runBalls([...spaced(ours, 3), ...spaced(next, 3, 1.7)], { cfg, fps });
      check(`next-court balls between ours, ${cfg} ${fps} fps`, both.falseCalls === 0 && both.wrongClear === 0 && both.stray <= Math.max(1, 0.02 * next.length) && both.silent <= Math.max(1, 0.01 * both.view) && both.ok >= 0.95 * both.view, show(both) + detail(both));
    }
  }

  // --- balls rolling back from the fence, across the court, or hopping in
  // from the next court, while the strokes land
  {
    const r = rng(606), loose = [];
    while (loose.length < (quick ? 40 : 160)) loose.push(looseBall(r));
    const ours = makeStrokes(loose.length / 2, 607, { tMax: 4.5 });
    for (const [cfg, fps] of scenes) {
      const o = runBalls([...spaced(ours, 3), ...spaced(loose, 1.5, 0.9)], { cfg, fps });
      check(`loose balls rolling about, ${cfg} ${fps} fps`, o.falseCalls === 0 && o.wrongClear === 0 && o.stray <= 1 && o.silent <= Math.max(1, 0.01 * o.view) && o.ok >= 0.95 * o.view, show(o) + detail(o));
    }
  }

  // --- the bounce out of sight for three frames: "놓쳤어요", soon, never a call
  {
    const list = makeStrokes(quick ? 24 : 80, 707, { tMax: 4.5 });
    for (const [cfg, fps] of scenes) {
      const balls = spaced(list, 3).map((b) => ({ ...b, hide: (tl) => Math.abs(tl - b.tb) < 1.5 / 30 }));
      const o = runBalls(balls, { cfg, fps });
      check(`bounce out of sight, ${cfg} ${fps} fps`, o.ok === 0 && o.falseCalls === 0 && o.silent <= Math.max(1, 0.02 * o.view) && o.lateUnsure < 1.3, `${show(o)}, latest "놓쳤어요" ${o.lateUnsure.toFixed(2)} s after the bounce` + detail(o));
    }
  }

  // --- detections missing at random (15 %), and noisy detections at 60 fps
  {
    for (const [cfg, fps, pmiss, sigma] of quick ? [['FENCE30', 30, 0.15, 0.5]] : [['FENCE30', 30, 0.15, 0.5], ['FENCE30', 60, 0.15, 0.5], ['FENCE25', 60, 0.15, 0.5], ['FENCE30', 60, 0, 1.5], ['FENCE25', 60, 0, 1.5]]) {
      const o = runMix('mix', mix.slice(0, quick ? 60 : 160), { gap: 3, cfg, fps, pmiss, sigma });
      // (at 30 fps two frames in a row missing at the bounce leave it too
      // loosely pinned to call: about one ball in six)
      check(`${pmiss ? `${pmiss * 100} % of detections missing` : `${sigma} px noise`}, ${cfg} ${fps} fps`, o.falseCalls === 0 && o.wrongClear === 0 && o.silent <= Math.max(1, 0.02 * o.view) && o.ok >= (pmiss && fps === 30 ? 0.8 : 0.9) * o.view, show(o) + detail(o));
    }
  }

  console.log(failed ? `\n${failed} stroke event check(s) FAILED` : '\nall stroke event checks passed');
  process.exit(failed ? 1 : 0);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
