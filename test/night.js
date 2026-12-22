// Night and dusk (src/night.js) in the simulator.
//
//   node test/night.js             quick checks (npm test, about 4 minutes)
//   node test/night.js --full      the night matrix against the targets, the
//                                  auto margin table (with long sessions and
//                                  one the sun sets during), the event logic on
//                                  streaks (events.js and stroke-events.js
//                                  --streak), the replay of a night clip
//                                  (replay.js --selftest) and the cost bench
//                                  (npm run test:night; runs cases in parallel,
//                                  --jobs n, default: the cores less one)
//   node test/night.js --matrix | --margins | --others | --bench   one part of --full
//   node test/night.js --case '{"kind":"serve","cfg":"A25","fps":30,"shutter":60}'
//                                  one run, printed as one JSON line
//   --json file                    also write the results to a file
//
// A case renders balls with a continuous streak over the exposure (sim.js
// exposurePath; --streak in the harnesses), optionally under lamp flicker,
// a colour cast, the night palette and more noise, and runs the pipeline with
// night 'on' and the camera's reading (by default), or 'auto'. Day references
// are the same spot, seed and settings at 1/1000 s on the day path.
//
// Targets (balls in view, night on): judged >= 90 %, false calls 0, clear
// calls wrong 0, call and "놓쳤어요" 0, silent at most 1 in 30; at the
// recommended spots (serve A25, SIDE16, FENCE; stroke FENCE30, FENCE25) at 30
// and 60 fps also a landing error with median <= 1.5x and 90 % <= 2x the day
// reference. Named gaps (reported, not failed): FENCE16, NETSIDE3M, turf,
// shake with balls lying on the court, and 'auto' between 1/240 and 1/215 s.
// Cases on 'auto' that start on the day path in a light the day path loses
// balls in (nightBy) count their balls from the first one judged at night,
// which is at most the nightBy-th; the others count all their balls.
// Slower than NIGHT_MAX_EXPOSURE: reported, not failed. Known shortfalls
// (KNOWN, with the numbers they measured): pass while no worse. The full
// run exits 0 only when every other case meets its targets, no daytime
// configuration switches, and the event checks pass (with their own known
// shortfall, events.js).

import os from 'node:os';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Detector } from '../src/detector.js';
import { NightDetector, NightAuto, DAY_MAX_EXPOSURE, NIGHT_MAX_EXPOSURE, NIGHT_AUTO } from '../src/night.js';
import { Pipeline } from '../src/pipeline.js';
import * as serveAcc from './accuracy.js';
import * as strokeAcc from './stroke-accuracy.js';
import { rng, makeCamera, renderBackground, FrameRenderer, exposurePath, setCourt, boxToWorld, ballAt } from './sim.js';
import { CORNERS as SERVE_CORNERS } from '../src/court.js';
import { streakOf, streakCandidate, projector } from './night-ideal.js';

const args = process.argv.slice(2);
const flag = (k) => args.includes(k);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const SELF = fileURLToPath(import.meta.url);
const TINTS = { warm: [1.05, 1.0, 0.85], cool: [0.92, 1.0, 1.08] };

// ---- One case ------------------------------------------------------------------

// c: { kind: 'serve' | 'stroke', cfg, fps, shutter (1/s), n, seed = 11,
//   night = 'on' | 'auto' | 'off', report = true (the camera's reading),
//   reading (s: the camera reports this instead of the true shutter, as
//   one read when the camera started in other light),
//   streak = true, court, noise, flicker: { depth, hz, readout (s) }, tint,
//   lighting, balls (lying about), shake (px), extras: ['roll', 'next',
//   'machine'], gap (s), lines, mirror, settings (the pipeline's, e.g.
//   maxPixels), dayFirst (serves: the first dayFirst at 1/1000 s, the
//   others at the shutter: a session the sun sets during; its reading, when
//   reported, is the daylight one taken when the camera started, see
//   readingOf; not with lamp light, see dayFirstOk) }.
// Stroke cases tap, snap, jitter and drop as stroke-accuracy.js --check does,
// serve cases as accuracy.js --quick (1 px taps).
export function runCase(c) {
  const [r, balls] = measuring(() => runCaseOnce(c));
  if (r.refused) return r;
  // (the balls the observer measured: all of them, where it keeps the last
  // NIGHT_AUTO.keep)
  const { time, ...rest } = r;
  return { ...rest, balls: balls.map((b) => ({ t: +b.t.toFixed(2), e: +(b.e * 1000).toFixed(3), night: b.night, n: b.n })), time };
}

// Every ball the observer (NightAuto) completes while fn runs: [fn(), balls].
function measuring(fn) {
  const all = [], own = NightAuto.prototype._ball;
  NightAuto.prototype._ball = function (rec) {
    const last = this.balls[this.balls.length - 1];
    own.call(this, rec);
    const b = this.balls[this.balls.length - 1];
    if (b !== last) all.push(b);
  };
  try {
    return [fn(), all];
  } finally {
    NightAuto.prototype._ball = own;
  }
}

// The daylight shutter of a dayFirst session's first serves (1/s).
const DAY_SHUTTER = 1000;

// The camera's reading a case gives the pipeline when the camera starts (as
// the app reads it once then): false (none: night 'off', or report false),
// true (the case's shutter) or seconds: c.reading, one taken in other
// light; for a dayFirst session, the daylight shutter of its first serves.
export function readingOf(c) {
  if ((c.night ?? 'on') === 'off' || !(c.report ?? true)) return false;
  if (c.reading) return c.reading;
  return c.dayFirst ? 1 / DAY_SHUTTER : true;
}

// Can a dayFirst session be drawn as it says? The light changes only
// through the shutter, from serve to serve (accuracy.js runConfig's
// exposureOf): lamp flicker, a colour cast and the night palette would
// light its daylight serves as well (the flicker integrated over the dusk
// shutter), and strokes are drawn at one shutter throughout. null, or why
// not.
export function dayFirstOk(c) {
  if (!c.dayFirst) return null;
  const bad = [c.kind !== 'serve' && 'strokes', c.flicker && 'flicker', c.tint && 'tint', c.lighting && c.lighting !== 'day' && `lighting ${c.lighting}`].filter(Boolean);
  return bad.length ? `dayFirst changes only the serves' shutter, not with ${bad.join(', ')}` : null;
}

function runCaseOnce(c) {
  const t0 = Date.now();
  const exposure = 1 / c.shutter, seed = c.seed ?? 11, night = c.night ?? 'on';
  const notOk = dayFirstOk(c);
  if (notOk) throw new Error(`${notOk}: ${label(c)}`);
  const common = {
    fps: c.fps, seed, exposure, court: c.court || 'blue', noise: c.noise ?? 2.5, shake: c.shake || 0, staticBalls: c.balls || 0,
    streak: c.streak ?? true, light: c.flicker ? { ...c.flicker } : null, tint: c.tint ? TINTS[c.tint] : null, lighting: c.lighting || 'day',
    night, reportExposure: readingOf(c), settings: c.settings || {},
  };
  let out;
  if (c.kind === 'serve') {
    const serves = serveAcc.makeServes(c.n, seed + 3);
    const exposureOf = c.dayFirst ? (i) => (i < c.dayFirst ? 1 / DAY_SHUTTER : exposure) : null;
    const res = serveAcc.runConfig(serveAcc.CONFIGS[c.cfg], { ...common, n: c.n, serves, clickSigma: c.click ?? 1.0, mirror: !!c.mirror, exposureOf });
    const s = serveAcc.summarize(res);
    const det = res.results.filter((r) => r.match);
    out = {
      nView: s.n, judged: s.detected, unsure: s.unsureOk, silent: s.silent,
      falseCalls: res.falseEvents.filter((f) => f.e.type !== 'unsure').length, both: res.falseEvents.filter((f) => f.e.type === 'unsure').length,
      clearWrong: det.filter((r) => Math.abs(r.truth.gap) >= 0.10 && r.match.call.in !== r.truth.in).length, clearN: s.clearN,
      errMed: s.errMedian, err90: s.err90, n3d: s.n3d,
      nightCalls: det.filter((r) => r.match.night).length, pipe: res.pipe, results: res.results,
    };
  } else {
    const lines = c.lines || 'singles';
    const strokes = makeStrokeSet(c, lines, seed);
    const res = strokeAcc.runConfig(strokeAcc.CONFIGS[c.cfg], {
      ...common, strokes, lines, gap: c.gap || 0, mirror: !!c.mirror,
      clickSigma: c.click ?? 1.5, snap: c.snap ?? true, jitter: (c.jitter ?? 1) / 1000, drop: c.drop ?? 0.05,
    });
    if (!res.calib) return { case: c, refused: res.refused.message, time: (Date.now() - t0) / 1000 };
    const s = strokeAcc.summarize(res, { lines });
    out = {
      nView: s.nView, judged: s.judged, unsure: s.unsure, silent: s.silent, falseCalls: s.falseCalls, both: s.bothUnsure,
      clearWrong: s.clearWrong, clearN: s.clearN, errMed: s.errMedian, err90: s.err90, n3d: s.n3d,
      nightCalls: res.results.filter((x) => x.match && x.match.night).length, pipe: res.pipe, results: res.results,
    };
  }
  const { pipe, results, ...r } = out;
  const L = pipe.light;
  return {
    case: c, ...r,
    light: { night: L.night, why: L.why, changedAt: L.changedAt, exposure: L.exposure, exposureFrom: L.exposureFrom, estimate: L.estimate, noise: L.noise, flicker: L.flicker, stats: L.stats },
    // the first ball (index) judged on the night path, the balls in view from
    // it on and how many of them were judged (runCase adds the balls the
    // observer measured)
    firstNight: results.findIndex((x) => x.match && x.match.night),
    fromNight: fromNight(results, c.kind),
    time: (Date.now() - t0) / 1000,
  };
}

// The balls in view from the first one judged on the night path on, and
// how many of them were judged: { n, judged } (n 0 when none was).
function fromNight(results, kind) {
  const k = results.findIndex((x) => x.match && x.match.night);
  if (k < 0) return { n: 0, judged: 0 };
  const after = results.slice(k).filter((x) => kind === 'serve' || x.inView);
  return { n: after.length, judged: after.filter((x) => x.match).length };
}

// The strokes of a stroke case (with stroke-accuracy.js main's extras).
function makeStrokeSet(c, lines, seed) {
  const ex = new Set(c.extras || []);
  let all = [];
  if (ex.has('machine')) {
    const rm = rng(seed + 4);
    for (let g = 0; all.length < c.n && g < 100 * c.n; g++) {
      const m = strokeAcc.machineRally(rm, { corner: all.length % 2 === 1, lines });
      if (m) all.push({ ...m[1], extras: [{ traj: m[0].traj, dt: -m[1].dt }] });
    }
  } else all = strokeAcc.makeStrokes(c.n, seed + 3, { lines });
  if (ex.has('roll') || ex.has('next')) {
    const rx = rng(seed + 6);
    all = all.map((st) => {
      const extras = [...(st.extras || [])];
      if (ex.has('roll')) extras.push({ traj: strokeAcc.looseBall(rx).traj, dt: st.tb - rx.range(0.3, 1.5) });
      for (let g = 0; ex.has('next') && g < 30; g++) {
        const b = strokeAcc.nextCourtBall(rx, { lines });
        if (b) { extras.push({ traj: b.traj, dt: rx.range(-0.8, st.tb) }); break; }
      }
      return { ...st, extras };
    });
  }
  return c.mirror ? all.map(strokeAcc.mirrorStroke) : all;
}

// The day reference of a case: the same spot, court, seed and settings at
// 1/1000 s in sunlight, on the day path, the ball drawn as before (five
// sub-samples).
export function dayOf(c) {
  const { flicker, tint, lighting, noise, ...rest } = c;
  return { ...rest, shutter: 1000, night: 'off', streak: false, report: false, day: true };
}

// ---- Verdicts --------------------------------------------------------------------

const RECOMMENDED = { serve: ['A25', 'SIDE16', 'FENCE'], stroke: ['FENCE30', 'FENCE25'] };
// named gaps: measured and reported, not failed (c.named: another, such as
// 'band': 자동 between DAY_MAX_EXPOSURE and its frames' bar, where the day
// path may stay, night.js NIGHT_AUTO)
const gapOf = (c) => (c.cfg === 'FENCE16' ? 'FENCE16' : c.cfg === 'NETSIDE3M' ? 'NETSIDE3M' : c.court === 'turf' ? 'turf' : c.balls && c.shake ? 'shake with resting balls' : c.named || null);

// Is this a case on 'auto' that starts on the day path (no camera reading,
// or one taken in other light: c.reading, or daylight before a dayFirst
// session's dusk)?
const fromDay = (c) => (c.night ?? 'on') === 'auto' && readingOf(c) !== true;

// (A case on 'auto' starting on the day path may take up the night path
// from the frames; its landing errors (which include the day path's balls)
// are not compared. With c.nightBy - a light the day path loses balls in -
// the first ball judged at night is at most the nightBy-th, and once the
// night path is taken up the balls count from that one on. Without - a light
// the day path judges as well - all its balls count, whether it switches or
// not.)
export function verdict(r, day = null) {
  if (r.refused) return { ok: false, why: [`calibration refused: ${r.refused}`] };
  const why = [];
  const auto = fromDay(r.case), fromFrames = auto && !!r.case.nightBy && r.firstNight >= 0;
  if (auto) {
    day = null;
    if (r.case.nightBy && !(r.firstNight >= 0 && r.firstNight < r.case.nightBy)) why.push(`night from ball ${r.firstNight >= 0 ? r.firstNight + 1 : '-'}, not by ball ${r.case.nightBy}`);
  }
  if (fromFrames) {
    if (r.fromNight.judged < 0.9 * r.fromNight.n) why.push(`judged ${r.fromNight.judged}/${r.fromNight.n} from the first night ball on`);
  } else if (r.judged < 0.9 * r.nView) why.push(`judged ${r.judged}/${r.nView}`);
  if (r.falseCalls) why.push(`false calls ${r.falseCalls}`);
  if (r.clearWrong) why.push(`clear calls wrong ${r.clearWrong}`);
  if (r.both) why.push(`call and 놓쳤어요 ${r.both}`);
  if (!fromFrames && r.silent > Math.max(1, Math.floor(r.nView / 30))) why.push(`silent ${r.silent}`);
  if (day && !day.refused) {
    if (!(r.errMed <= 1.5 * day.errMed + 1e-9)) why.push(`median ${cm(r.errMed)} > 1.5x day ${cm(day.errMed)}`);
    if (!(r.err90 <= 2 * day.err90 + 1e-9)) why.push(`90% ${cm(r.err90)} > 2x day ${cm(day.err90)}`);
  }
  return { ok: !why.length, why };
}

// Known shortfalls (README "목표에 못 미친 것"): the cases outside the named
// gaps that miss a target, by label, with what they measured when recorded
// (judged, 놓쳤어요, silent; landing error median / 90 %, cm). The sim being
// deterministic, such a case gives the same numbers run after run; it passes
// the gate while it does no worse on any of them (and makes no false call,
// no clear call wrong, no call with 놓쳤어요), and fails as soon as it does.
// A case that meets its targets again is listed, so that its entry can go.
export const KNOWN = {
  'serve A25 30fps 1/250, n 20, night on+reading': { judged: 20, unsure: 0, silent: 0, err: [1.8, 5.1] },
  'stroke FENCE25 60fps 1/60, doubles, n 30, night on+reading': { judged: 29, unsure: 0, silent: 0, err: [1.5, 2.9] },
  'stroke FENCE30 30fps 1/60, green, n 20, night on+reading': { judged: 20, unsure: 0, silent: 0, err: [1.1, 2.3] },
  'stroke FENCE30 30fps 1/60, clay, n 20, night on+reading': { judged: 20, unsure: 0, silent: 0, err: [1.2, 4.2] },
  'stroke FENCE30 30fps 1/60, noise 5, n 20, night on+reading': { judged: 19, unsure: 0, silent: 1, err: [0.9, 3.2] },
  'stroke FENCE30 30fps 1/60, noise 4, warm tint, night palette, n 20, night on+reading': { judged: 20, unsure: 0, silent: 0, err: [1.3, 3.5] },
  'stroke FENCE25 30fps 1/60, noise 4, warm tint, night palette, n 20, night on+reading': { judged: 20, unsure: 0, silent: 0, err: [1.7, 4.7] },
  'stroke FENCE30 30fps 1/60, roll, n 20, night on+reading': { judged: 20, unsure: 0, silent: 0, err: [1.0, 2.8] },
  'stroke FENCE30 30fps 1/60, max 300k px, n 20, night on+reading': { judged: 20, unsure: 0, silent: 0, err: [1.0, 7.8] },
  'stroke FENCE30 30fps 1/60, n 20, night on': { judged: 20, unsure: 0, silent: 0, err: [1.0, 2.1] },
};

// A case that misses its targets: is it a known shortfall, no worse than
// recorded? (errors compared as printed, to 0.1 cm)
export function knownOk(r) {
  const k = KNOWN[label(r.case)];
  if (!k || r.refused) return false;
  const c1 = (m) => Math.round(m * 1000) / 10;
  return r.judged >= k.judged && r.unsure <= k.unsure && r.silent <= k.silent && !r.falseCalls && !r.clearWrong && !r.both
    && Number.isFinite(r.errMed) && c1(r.errMed) <= k.err[0] && c1(r.err90) <= k.err[1];
}

const cm = (m) => (Number.isFinite(m) ? `${(m * 100).toFixed(1)}cm` : '-');
const ms = (s) => (Number.isFinite(s) ? `${(s * 1000).toFixed(2)}ms` : '-');

export function label(c) {
  const parts = [`${c.kind} ${c.cfg} ${c.fps}fps 1/${c.shutter}`];
  if (c.lines === 'doubles') parts.push('doubles');
  if (c.court && c.court !== 'blue') parts.push(c.court);
  if (c.noise && c.noise !== 2.5) parts.push(`noise ${c.noise}`);
  if (c.flicker) parts.push(`flicker ${c.flicker.depth}@${c.flicker.hz}Hz ro ${c.flicker.readout * 1000}ms`);
  if (c.tint) parts.push(`${c.tint} tint`);
  if (c.lighting === 'night') parts.push('night palette');
  if (c.balls) parts.push(`${c.balls} balls lying`);
  if (c.shake) parts.push(`shake ${c.shake}px`);
  if (c.extras) parts.push(c.extras.join('+'));
  if (c.gap) parts.push(`a ball every ${c.gap}s`);
  if (c.mirror) parts.push('mirrored');
  if (c.settings && c.settings.maxPixels) parts.push(`max ${Math.round(c.settings.maxPixels / 1000)}k px`);
  if (c.streak === true) parts.push('streak');
  if (c.dayFirst) parts.push(`after ${c.dayFirst} at 1/${DAY_SHUTTER}`);
  if (c.n) parts.push(`n ${c.n}`);
  const night = c.night ?? 'on', reading = readingOf(c);
  parts.push(c.day ? 'DAY' : `night ${night}${reading === true ? '+reading' : reading ? `+reading 1/${Math.round(1 / reading)} (from before)` : ''}`);
  return parts.join(', ');
}

export function line(r) {
  if (r.refused) return `${label(r.case)}: refused (${r.refused})`;
  const L = r.light;
  return `${label(r.case)}: judged ${r.judged}/${r.nView} 놓쳤어요 ${r.unsure} silent ${r.silent} false ${r.falseCalls} both ${r.both} clear-wrong ${r.clearWrong}/${r.clearN} | ` +
    `error ${cm(r.errMed)}/${cm(r.err90)} (3D ${r.n3d}/${r.judged}) | night ${L.night ? 'on' : 'off'}${L.why ? ` (${L.why}${L.changedAt !== null ? ` at ${L.changedAt.toFixed(1)}s` : ''})` : ''}` +
    ` exposure ${ms(L.exposure)}${L.exposureFrom ? ` (${L.exposureFrom})` : ''} noise ${L.noise === null ? '-' : L.noise.toFixed(2)}${L.flicker ? ` flicker ${(100 * L.flicker.level).toFixed(1)}%` : ''}` +
    ` ink-rejected ${L.stats.rejectedInk} skipped ${L.stats.skipped} | ${r.time.toFixed(0)}s`;
}

// ---- Parallel runs ------------------------------------------------------------

// Runs cases in child processes, `jobs` at a time, the longest first (by
// balls, frames per second and kind); returns the results in order.
const costOf = (c) => (c.n || 10) * (c.kind === 'stroke' ? 2 : 1) * Math.max(1, (c.fps || 30) / 30) * (c.balls ? 1.3 : 1);
export function runParallel(cases, jobs, onDone = () => {}) {
  const order = cases.map((c, i) => i).sort((a, b) => costOf(cases[b]) - costOf(cases[a]) || a - b);
  return new Promise((resolve) => {
    const out = new Array(cases.length);
    let next = 0, running = 0, done = 0;
    const start = () => {
      while (running < jobs && next < cases.length) {
        const i = order[next++];
        running++;
        const p = spawn(process.execPath, [SELF, '--case', JSON.stringify(cases[i])], { stdio: ['ignore', 'pipe', 'inherit'] });
        let buf = '';
        p.stdout.on('data', (d) => { buf += d; });
        p.on('close', (code) => {
          running--;
          done++;
          try { out[i] = JSON.parse(buf.trim().split('\n').pop()); } catch { out[i] = { case: cases[i], refused: `child exited ${code}`, time: 0 }; }
          onDone(out[i], i, done);
          if (done === cases.length) resolve(out); else start();
        });
      }
    };
    if (!cases.length) resolve(out); else start();
  });
}

// ---- The contract (pipeline.js; what the app relies on) ----------------------------
//
// Serves from spot A with ideal detections in place of both detectors
// (events.js style: the day detector gets the ball's centre, the night
// detector the streak a 1/60 s exposure leaves), so that a few seconds of
// play run in a moment and every frame of each ball is known.
export function contract(check) {
  const W = 1280, H = 720;
  const cam = makeCamera({ pos: serveAcc.CONFIGS.A25.pos, target: [-2.05, 15.6, 0.3], W, H, hfov: 66 });
  const taps = SERVE_CORNERS.map((c) => cam.project([...boxToWorld(c.uv[0], c.uv[1]), 0]).slice(0, 2));
  const proj = projector(cam);
  const serves = serveAcc.makeServes(12, 31);
  const E = 1 / 60;
  // A pipeline whose detectors see the serves (one every 3.5 s from 0.5 s):
  // step(n) processes n frames at 30 fps and returns what came out (events
  // with the index of their serve, ball). dayE: the day detector's blobs
  // carry second moments (as with moments: true) for a stretch of dayE
  // seconds (null: none; or a function of the serve's index); hide(i):
  // serve i is not seen from just after its bounce on (lost there, on
  // either path); list: the serves (by default the 12 above).
  const make = (opts, { dayE = null, hide = () => false, list = serves } = {}) => {
    const pipe = new Pipeline(opts);
    const roi = pipe.setCalibration(taps, W, H).roi;
    const sx = roi.w / roi.outW, sy = roi.h / roi.outH, rn = rng(5);
    let k = 0, cur = [], curN = [];
    pipe.detector.process = () => cur;
    pipe.nightDetector.process = () => curN;
    const S = { pipe, events: [], lights: [], frames: 0 };
    S.step = (n) => {
      for (let j = 0; j < n; j++, k++) {
        const t = k / 30, i = Math.floor((t - 0.5) / 3.5);
        cur = []; curN = [];
        if (i >= 0 && i < list.length) {
          const s = list[i], tl = t - 0.5 - 3.5 * i + s.traj.contact.t - 0.6, dE = typeof dayE === 'function' ? dayE(i) : dayE;
          if (tl >= s.traj.T[0] && tl <= s.traj.T[s.traj.T.length - 1] && !(hide(i) && tl > s.traj.contact.t + 0.02)) {
            const q = cam.project(ballAt(s.traj, tl));
            if (q && q[0] > roi.x && q[0] < roi.x + roi.w && q[1] > roi.y && q[1] < roi.y + roi.h) {
              const c = { x: (q[0] - roi.x) / sx, y: (q[1] - roi.y) / sy, area: 12, w: 4, h: 4, weight: 600 };
              const q2 = dE ? cam.project(ballAt(s.traj, tl + 0.001)) : null;
              if (q2) {
                // (a blob stretched by dE along the image motion, 2 px wide)
                const dx = (q2[0] - q[0]) / sx, dy = (q2[1] - q[1]) / sy, v = Math.hypot(dx, dy) / 0.001, ux = dx / (v * 0.001), uy = dy / (v * 0.001);
                const along = (dE * v) ** 2 / 12 + 1, across = 1;
                c.mom = { xx: along * ux * ux + across * uy * uy, yy: along * uy * uy + across * ux * ux, xy: (along - across) * ux * uy };
              }
              cur = [c];
            }
            const st = streakOf(proj, s.traj, tl, E);
            if (st && st.x > roi.x && st.x < roi.x + roi.w && st.y > roi.y && st.y < roi.y + roi.h) curN = [streakCandidate(st, roi, sx, sy, rn)];
          }
        }
        const res = pipe.process(t, null, roi.outW, roi.outH, { trusted: true });
        for (const e of res.events) S.events.push({ ...e, at: t, ball: i });
        if (res.light) S.lights.push({ at: t, light: res.light, ball: i });
        S.frames++;
      }
      return S;
    };
    // (a second video file, or a seek back: the frame times start again
    // from 0, with the same serves)
    S.restart = () => { k = 0; };
    return S;
  };
  const types = (S) => S.events.every((e) => e.type === 'bounce' || e.type === 'unsure');
  const calls = (S) => S.events.filter((e) => e.type === 'bounce');
  const json = (L) => { try { return JSON.stringify(JSON.parse(JSON.stringify(L))) === JSON.stringify(L); } catch { return false; } };

  // 'off' (the engine's default): the day path only, nothing of the night path runs
  const a = make({});
  a.pipe.setExposure(1 / 120, { from: 'camera', at: 0 });
  a.step(30 * 8);
  const La = a.pipe.light;
  check('contract: off is the default, the night path never runs',
    La.setting === 'off' && !La.night && a.pipe._nt === null && !a.lights.length && calls(a).length === 2 && calls(a).every((e) => !e.night) && types(a),
    `calls ${calls(a).length}, night events ${a.events.filter((e) => e.night).length}`);
  check('contract: off still tells a slow camera reading', La.exposure === 1 / 120 && La.exposureFrom === 'camera' && La.slow && !La.tooSlow && json(La),
    `exposure ${La.exposure}, slow ${La.slow}, tooSlow ${La.tooSlow}`);

  // 'on' from the start: the first frame reports the change; calls carry night, exposure, streaks
  const b = make({ night: 'on' });
  b.pipe.setExposure(E, { from: 'camera', at: 0 });
  b.step(30 * 8);
  const cb = calls(b);
  check('contract: on from the start, light on the first frame', b.lights.length === 1 && b.lights[0].at === 0 && b.lights[0].light.night && b.lights[0].light.why === 'switch' && b.pipe.light.night,
    `lights ${b.lights.map((x) => `${x.at.toFixed(2)}s ${x.light.night}/${x.light.why}`).join(', ')}`);
  check('contract: night calls carry night, exposure and streaks; points carry s', cb.length === 2 && cb.every((e) => e.night === true && e.exposure === E && e.streaks >= 4 && e.pre.every((p) => p.s) && e.post.every((p) => p.s)) && types(b),
    cb.map((e) => `night ${e.night} exposure ${e.exposure} streaks ${e.streaks}`).join('; '));
  check('contract: night candidates carry their streak in frame px', b.pipe.lastCands.every((c) => !c.streak || [c.streak.x0, c.streak.y0, c.streak.x1, c.streak.y1].every(Number.isFinite)), '');

  // a change of setting takes effect at once, a change of path only between balls
  const c = make({});
  let busyAt = -1;
  for (let j = 0; j < 90 && busyAt < 0; j++) { c.step(1); if (c.pipe.tracker.busy()) busyAt = c.frames; }
  c.pipe.setNight('on');
  const settingAt = c.pipe.light.setting;
  let switchedAt = -1, busyAtSwitch = null;
  for (let j = 0; j < 150 && switchedAt < 0; j++) {
    c.step(1);
    if (c.pipe.light.night) { switchedAt = c.frames; busyAtSwitch = c.pipe.tracker.busy(); }
  }
  const firstCallAt = calls(c).length ? Math.round(calls(c)[0].at * 30) + 1 : -1;
  c.step(30 * 4);
  const cc = calls(c);
  check('contract: setNight applies the setting at once, the path between balls', busyAt > 0 && settingAt === 'on' && switchedAt >= busyAt + c.pipe.nightDetector.warmup && busyAtSwitch === false && c.lights.length === 1 && c.lights[0].light.why === 'switch' && cc.length === 2 && !cc[0].night && cc[1].night,
    `ball followed from frame ${busyAt}, setting 'on' at once (${settingAt}), first ball called on the day path at frame ${firstCallAt}, path changed at frame ${switchedAt} (warm-up ${c.pipe.nightDetector.warmup} frames, no ball in flight: ${busyAtSwitch === false}), second ball ${cc[1] ? (cc[1].night ? 'on the night path' : 'on the day path') : '-'}`);

  // 'auto': a slow camera reading turns night on, a fast one does not
  const d = make({ night: 'auto' });
  d.pipe.setExposure(1 / 120, { from: 'camera', at: 0 });
  d.step(5);
  const e = make({ night: 'auto' });
  e.pipe.setExposure(1 / 500, { from: 'camera', at: 0 });
  e.step(30 * 8);
  check('contract: auto, a reading of 1/120 s turns night on (why camera)', d.pipe.light.night && d.pipe.light.why === 'camera' && d.lights.length === 1, '');
  check('contract: auto, a reading of 1/500 s keeps the day path', !e.pipe.light.night && e.pipe.light.changedAt === null && calls(e).length === 2 && !e.lights.length, '');
  // resetLight: a new camera stream forgets the reading and the estimate, keeps the setting and the path
  d.pipe.resetLight();
  const Ld = d.pipe.light;
  check('contract: resetLight forgets the reading, keeps the setting', Ld.setting === 'auto' && Ld.night && Ld.exposure === null && Ld.exposureFrom === null && !Ld.slow && Ld.estimate.n === 0, '');
  // setMode, setCalibration, setMaxPixels and resetState keep the light state
  d.pipe.setExposure(1 / 120, { from: 'camera', at: 1 });
  d.pipe.setMaxPixels(300000);
  d.pipe.resetState();
  d.pipe.setCalibration(taps, W, H);
  d.pipe.setMode('serve');
  const Ld2 = d.pipe.light;
  check('contract: setMode, setCalibration, setMaxPixels, resetState keep the light state', Ld2.setting === 'auto' && Ld2.night && Ld2.exposure === 1 / 120 && json(Ld2), '');
  // setNight('off') on the night path: back to the day path, and nothing of the night path left
  b.pipe.setNight('off');
  b.step(30 * 4);
  check('contract: off again leaves the night path between balls', !b.pipe.light.night && b.pipe.light.setting === 'off' && b.pipe._nt === null && b.pipe.light.why === 'switch', '');

  // The frames' rule itself (night.js NightAuto) on balls showing chosen
  // shutters (s): three in a row at onExposure (1/217 s) or slower, two at
  // darkExposure (1/133 s) or slower; after a fast camera reading five in a
  // row and no two-ball rule; back to day after three night balls at
  // offExposure or faster. And when the frames contradict a reading.
  const rule = (shown, { raised = false, night = false } = {}) => {
    const A = new NightAuto();
    A.camera(raised ? 0.001 : null);
    let out = '';
    for (const x of shown) {
      A.balls.push({ t: 0, e: x / (night ? A.nightGain : A.dayGain), night, n: 9 });
      const w = A.decide(night);
      out += w === true ? 'N' : w === false ? 'D' : '.';
    }
    return out;
  };
  const ruleOk = {
    three: rule([0.0047, 0.0047, 0.0047]) === '..N',
    broken: rule([0.0047, 0.0045, 0.0047, 0.0047]) === '....',
    two: rule([0.008, 0.008]) === '.N',
    raised: rule([0.0047, 0.0047, 0.0047, 0.0047, 0.0047], { raised: true }) === '....N' && rule([0.008, 0.008, 0.008], { raised: true }) === '...',
    dusk250: rule(Array(12).fill(0.0042)) === '.'.repeat(12),
    off: rule([0.002, 0.003, 0.002, 0.002, 0.002], { night: true }) === '....D',
  };
  const contra = (shown, reading, night) => {
    const A = new NightAuto();
    for (const x of shown) A.balls.push({ t: 0, e: x / (night ? A.nightGain : A.dayGain), night, n: 9 });
    return A.contradicts(reading, night);
  };
  const contraOk = contra(Array(5).fill(0.008), 0.001, false) && !contra(Array(4).fill(0.008), 0.001, false) && !contra(Array(5).fill(0.0045), 0.004, false)
    && !contra(Array(5).fill(0.0036), 0.001, false) && contra(Array(5).fill(0.008), 1 / 60, true) && !contra(Array(5).fill(0.008), 1 / 60, false);
  check('contract: the frames\' rule (three at 1/217 s, two at 1/133 s, five after a fast reading, back at 1/400 s) and a reading contradicted',
    Object.values(ruleOk).every(Boolean) && contraOk, `${JSON.stringify(ruleOk)}, contradicted ${contraOk}`);

  // ... and the same after a long session: the observer keeps only the last
  // NIGHT_AUTO.keep balls, and must still take each new one into account
  // (balls given as observe() completes them, each decided as it comes):
  // a whole session in daylight, then dusk; or under lights, then brighter.
  const K = NIGHT_AUTO.keep;
  const observed = (shown, { night = false } = {}) => {
    const A = new NightAuto();
    let out = '';
    for (const x of shown) {
      A._ball({ t: 0, e: Array(A.minSamples).fill(x / (night ? A.nightGain : A.dayGain)), night });
      const w = A.decide(night);
      out += w === true ? 'N' : w === false ? 'D' : '.';
    }
    return { out, kept: A.balls.length };
  };
  const dots = (n) => '.'.repeat(n);
  const longRule = {
    two: observed([...Array(K + 10).fill(0.0021), 0.0084, 0.0084]).out === `${dots(K + 11)}N`,
    three: observed([...Array(4 * K).fill(0.0021), 0.0047, 0.0047, 0.0047]).out === `${dots(4 * K + 2)}N`,
    off: observed([...Array(K + 10).fill(1 / 60), 0.002, 0.002, 0.002], { night: true }).out === `${dots(K + 12)}D`,
    kept: observed(Array(4 * K).fill(0.0021)).kept === K,
  };
  check(`contract: the frames' rule goes on after more balls than the observer keeps (${K})`, Object.values(longRule).every(Boolean), JSON.stringify(longRule));

  // 'auto' from the frames under lights (the day path's blobs stretched as
  // by 1/120 s): two balls in a row take it up. The second ball is lost at
  // its bounce, and announced after the change: on the day path it was
  // followed, so its 놓쳤어요 carries no night; the calls after it do.
  const f = make({ night: 'auto' }, { dayE: 0.0058, hide: (i) => i === 1 });
  f.step(30 * 3.5 * 4);
  const lostF = f.events.find((x) => x.type === 'unsure' && x.ball === 1), switchF = f.lights.find((x) => x.light.night);
  const callsF = calls(f).filter((x) => x.ball >= 2);
  check('contract: auto, two balls under lights take up the night path; a ball lost before is announced as day', !!switchF && switchF.light.why === 'frames' && switchF.ball <= 2
    && !!lostF && lostF.at > switchF.at && !lostF.night && callsF.length >= 1 && callsF.every((x) => x.night === true),
    `changed at ${switchF ? `${switchF.at.toFixed(2)} s (ball ${switchF.ball + 1})` : '-'}; ball 2 lost, announced at ${lostF ? `${lostF.at.toFixed(2)} s, ${lostF.night ? 'night' : 'day'}` : '-'}; later calls at night ${callsF.filter((x) => x.night).length}/${callsF.length}`);

  // ... and when the frame times start again while the path stays: a second
  // video file (resetLight, then resetState as the app's seek to its start
  // does) or a seek back (resetState). Every call made on the path in use
  // carries its mark, whenever the change was made in the first run: night
  // from [켬] chosen after the 2nd serve, then a second file; day from
  // 'auto' with a fast reading, chosen on the night path after the 2nd
  // serve, then a seek back.
  const again = (S, file) => {
    if (file) S.pipe.resetLight();
    S.pipe.resetState();
    S.restart();
    const from = S.events.length;
    S.step(30 * 3.5 * 4);
    return calls({ events: S.events.slice(from) });
  };
  const nf = make({});
  nf.step(30 * 3.5 * 2);
  nf.pipe.setNight('on');
  nf.step(30 * 3.5 * 3);
  const chN = nf.pipe.light.changedAt, cN = again(nf, true);
  const ds = make({ night: 'on' });
  ds.step(30 * 3.5 * 2);
  ds.pipe.setExposure(0.001, { from: 'camera', at: 7 });
  ds.pipe.setNight('auto');
  ds.step(30 * 3.5 * 3);
  const chD = ds.pipe.light.changedAt, cD = again(ds, false);
  const at1 = (x) => (x === null ? '-' : x.toFixed(1));
  check('contract: the night marks after the frame times start again (a second file, a seek back)',
    chN > 3.5 && nf.pipe.light.night && cN.length >= 3 && cN.every((x) => x.night === true) && chD > 3.5 && !ds.pipe.light.night && cD.length >= 3 && cD.every((x) => !x.night),
    `night from ${at1(chN)} s, then a second file from 0 s: calls marked night ${cN.filter((x) => x.night).length}/${cN.length}; day from ${at1(chD)} s, then a seek back to 0 s: calls marked night ${cD.filter((x) => x.night).length}/${cD.length}`);
  // The dwell counts in the same way: in a second file, under lights from
  // its 3rd serve on, 'auto' takes up the night path as soon as the frames
  // ask, not `dwell` seconds after a change made in the first file (night
  // from the frames, then [끔] and [자동] again: the day path).
  let second = false;
  const dw = make({ night: 'auto' }, { dayE: (i) => (!second || i >= 2 ? 0.0058 : null) });
  dw.step(30 * 3.5 * 2);
  dw.pipe.setNight('off');
  dw.step(30);
  dw.pipe.setNight('auto');
  dw.step(30);
  const chA = dw.pipe.light.changedAt, dayA = !dw.pipe.light.night, nA = dw.lights.length;
  second = true;
  dw.pipe.resetLight();
  dw.pipe.resetState();
  dw.restart();
  dw.step(30 * 3.5 * 6);
  const nightB = dw.lights.slice(nA).find((x) => x.light.night);
  check('contract: in a second file the frames\' change is not held by the dwell of one made in the first',
    dayA && chA > 3.5 && !!nightB && nightB.light.why === 'frames' && nightB.at < chA + NIGHT_AUTO.dwell,
    `first file: day again from ${at1(chA)} s; second file: night from the frames at ${nightB ? `${at1(nightB.at)} s (ball ${nightB.ball + 1})` : '-'}`);

  // The same at dusk after a long session in daylight (one camera stream, no
  // reading, as the sun sets during play): more balls than the observer
  // keeps on the day path (blobs stretched as by 1/1000 s), then under
  // lights (as by 1/120 s): the night path from the third ball at dusk on.
  const nDay = K + 8, longServes = serveAcc.makeServes(nDay + 4, 37);
  const m = make({ night: 'auto' }, { dayE: (i) => (i < nDay ? 0.001 : 0.0058), list: longServes });
  const Am = m.pipe._nt.auto, ownBall = Am._ball;
  let measured = 0;
  Am._ball = function (rec) {
    const last = this.balls[this.balls.length - 1];
    ownBall.call(this, rec);
    if (this.balls[this.balls.length - 1] !== last) measured++;
  };
  m.step(Math.round(30 * (0.5 + 3.5 * nDay)));
  const inDay = { measured, lights: m.lights.length, calls: calls(m).length };
  m.step(30 * 3.5 * 4);
  const switchM = m.lights.find((x) => x.light.night), callsM = calls(m).filter((x) => x.ball >= nDay + 2);
  check('contract: auto, dusk after more balls in daylight than the observer keeps: night from the frames by the third ball at dusk',
    inDay.measured > K && !inDay.lights && !!switchM && switchM.light.why === 'frames' && switchM.ball <= nDay + 2 && callsM.length >= 1 && callsM.every((x) => x.night === true),
    `${inDay.measured} balls measured in daylight (${inDay.calls} calls, ${K} kept), no change then: ${!inDay.lights}; changed at ${switchM ? `${switchM.at.toFixed(1)} s (ball ${switchM.ball - nDay + 1} at dusk)` : '-'}; later calls at night ${callsM.filter((x) => x.night).length}/${callsM.length}`);

  // A camera reading the frames contradict (one of 1/1000 s taken when the
  // camera started, the light at 1/60 s now): set aside after a full window
  // of balls; the shutter in use is then the frames' (light, the bounce
  // fit), and 'auto' chosen afterwards does not go back to the reading.
  const g = make({ night: 'on' });
  g.pipe.setExposure(0.001, { from: 'camera', at: 0 });
  g.step(30 * 3.5 * 6);
  const Lg = { ...g.pipe.light }, Eg = g.pipe._bentSpan();
  g.pipe.setNight('auto');
  g.step(30 * 3.5 * 3);
  const Lg2 = g.pipe.light;
  check('contract: a reading the frames contradict is set aside; auto again keeps the path', Lg.exposureFrom === 'frames' && Math.abs(Lg.exposure / E - 1) < 0.15 && Math.abs(Eg / E - 1) < 0.15 && Lg.slow && g.pipe._camera.aside
    && Lg2.setting === 'auto' && Lg2.night && Lg2.exposureFrom === 'frames' && g.lights.length === 1,
    `exposure ${(Lg.exposure * 1000).toFixed(1)} ms (${Lg.exposureFrom}), fit ${(Eg * 1000).toFixed(1)} ms; auto again: ${Lg2.night ? 'night' : 'day'} (${Lg2.why}), changes ${g.lights.length}`);

  // 'auto' with that reading from before and the frames at 1/120 s: the
  // fast reading asks for more balls (five), and is set aside once a full
  // window of balls contradicts it; night from the frames by the sixth ball.
  const h = make({ night: 'auto' }, { dayE: 0.0058 });
  h.pipe.setExposure(0.001, { from: 'camera', at: 0 });
  h.step(30 * 3.5 * 7);
  const switchH = h.lights.find((x) => x.light.night);
  check('contract: auto, a fast reading from before: night from the frames by the sixth ball, the reading set aside', !!switchH && switchH.light.why === 'frames' && switchH.ball <= 5 && h.pipe._camera.aside && h.pipe.light.exposureFrom === 'frames',
    `changed at ${switchH ? `${switchH.at.toFixed(2)} s (ball ${switchH.ball + 1})` : '-'}, exposure from ${h.pipe.light.exposureFrom}`);
}

// ---- The quick checks (npm test) --------------------------------------------------

async function quick() {
  let failed = 0;
  const check = (name, ok, detail = '') => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
    if (!ok) failed++;
  };
  contract(check);
  console.log('');
  // (with day references of the same spots, balls and settings; the stroke
  // case takes 30 balls: the stroke spot's day errors are small, 0.7 cm, and
  // the median of fewer balls varies too much to compare with 1.5 times it)
  const cases = [
    { kind: 'serve', cfg: 'A25', fps: 30, shutter: 60, n: 10 },
    { kind: 'serve', cfg: 'A25', fps: 30, shutter: 120, n: 10 },
    { kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 60, n: 30 },
    { kind: 'serve', cfg: 'A25', fps: 29.5, shutter: 180, n: 10, court: 'turf', flicker: { depth: 0.5, hz: 120, readout: 0.025 } },
    // auto: never by day; from the frames by the 3rd ball at 1/120, by the
    // 8th at 1/200; from the camera's reading at once; not from a reading of
    // 1/500; with a reading of 1/1000 s from before, at 1/120 s by the 6th
    // ball, the reading set aside
    { kind: 'serve', cfg: 'A25', fps: 30, shutter: 1000, n: 10, night: 'auto', report: false, streak: false },
    { kind: 'serve', cfg: 'A25', fps: 30, shutter: 120, n: 8, night: 'auto', report: false },
    { kind: 'serve', cfg: 'A25', fps: 30, shutter: 120, n: 3, night: 'auto', report: true },
    { kind: 'serve', cfg: 'A25', fps: 30, shutter: 500, n: 3, night: 'auto', report: true },
    { kind: 'serve', cfg: 'A25', fps: 30, shutter: 200, n: 10, night: 'auto', report: false },
    { kind: 'serve', cfg: 'A25', fps: 30, shutter: 120, n: 8, night: 'auto', reading: 0.001 },
  ];
  const days = [
    { kind: 'serve', cfg: 'A25', fps: 30, shutter: 1000, n: 10, night: 'off', streak: false, report: false, day: true },
    { kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 1000, n: 30, night: 'off', streak: false, report: false, day: true },
  ];
  const jobs = Math.max(1, Math.min(Number(opt('--jobs', Math.max(1, os.cpus().length - 1))), 4));
  const all = await runParallel([...cases, ...days], jobs);
  const res = all.slice(0, cases.length), [dServe, dStroke] = all.slice(cases.length);
  for (const r of res) console.log(line(r));
  for (const r of [dServe, dStroke]) console.log(line(r));
  console.log('');
  const t = (r, day, name) => { const v = verdict(r, day); check(name, v.ok, v.why.join('; ')); };
  t(res[0], dServe, 'serve A25 30 fps, 1/60 s: night path targets');
  t(res[1], dServe, 'serve A25 30 fps, 1/120 s: night path targets');
  t(res[2], dStroke, 'stroke FENCE30 30 fps, 1/60 s: night path targets');
  t(res[3], null, 'dusk: serve A25 29.5 fps, 1/180 s, flicker 0.5 with a 25 ms readout, turf');
  const a = res[4], b = res[5], c2 = res[6], d = res[7], e = res[8], g = res[9];
  check('auto, 1/1000 s, no reading: never switches', !a.light.night && a.light.changedAt === null && !a.nightCalls,
    `per-ball stretch at most ${ms(Math.max(0, ...a.balls.map((x) => x.e / 1000)))} of ${a.balls.length} balls; judged ${a.judged}/${a.nView}`);
  // (frames: night from the frames, its first ball judged at night by the
  // by-th, and every ball judged from it on)
  const frames = (r, by, name) => {
    const k = r.firstNight;
    check(name, r.light.night && r.light.why === 'frames' && k >= 0 && k < by && r.fromNight.judged === r.fromNight.n,
      `first ball judged at night: ${k + 1}, switched at ${r.light.changedAt === null ? '-' : r.light.changedAt.toFixed(1)} s, from it on ${r.fromNight.judged}/${r.fromNight.n} judged, exposure from ${r.light.exposureFrom}; balls ${r.balls.map((x) => `${x.night ? 'N' : 'D'}${x.e.toFixed(1)}`).join(' ')}`);
  };
  frames(b, 3, 'auto, 1/120 s, no reading: night from the frames by the 3rd ball');
  check('auto, a reading of 1/120 s: night from the camera, every ball', c2.light.night && c2.light.why === 'camera' && c2.nightCalls === c2.judged && c2.judged === c2.nView, `judged ${c2.judged}/${c2.nView}, ${c2.nightCalls} at night`);
  check('auto, a reading of 1/500 s: no night from the camera', !d.light.night && d.light.changedAt === null && d.judged === d.nView, `judged ${d.judged}/${d.nView}`);
  frames(e, 8, 'auto, dusk at 1/200 s, no reading: night from the frames by the 8th ball');
  frames(g, 6, 'auto, a reading of 1/1000 s from before, the light at 1/120 s: night from the frames by the 6th ball');
  check('auto, a reading of 1/1000 s from before, the light at 1/120 s: the reading set aside for the frames\' estimate', g.light.exposureFrom === 'frames' && Math.abs(g.light.exposure * 120 - 1) < 0.15,
    `exposure ${ms(g.light.exposure)} from ${g.light.exposureFrom}`);
  check('constants', DAY_MAX_EXPOSURE > 1 / 250 && DAY_MAX_EXPOSURE < 1 / 180 && NIGHT_MAX_EXPOSURE > 1 / 60, `day max 1/${Math.round(1 / DAY_MAX_EXPOSURE)} s, night max 1/${Math.round(1 / NIGHT_MAX_EXPOSURE)} s`);
  console.log(failed ? `\n${failed} night check(s) FAILED` : '\nall night checks passed');
  if (opt('--json', null)) fs.writeFileSync(opt('--json'), JSON.stringify(all, null, 1));
  process.exit(failed ? 1 : 0);
}

// ---- The matrix (--full, --matrix) ----------------------------------------------------

export function matrixCases() {
  const C = [];
  const add = (c) => C.push(c);
  const target = (c) => RECOMMENDED[c.kind].includes(c.cfg);
  // serve: every spot, 30 and 60 fps, 1/250 to 1/60 s (and 1/30 at 30 fps)
  for (const cfg of ['A25', 'A16', 'SIDE16', 'FENCE']) {
    for (const fps of [30, 60]) {
      for (const shutter of fps === 30 ? [250, 180, 120, 60, 30] : [250, 180, 120, 60]) {
        add({ kind: 'serve', cfg, fps, shutter, n: target({ kind: 'serve', cfg }) && (shutter === 60 || shutter === 120) ? 30 : 20 });
      }
    }
  }
  // stroke: four spots, 30 and 60 fps, 1/250 to 1/60 s (and 1/30 at 30 fps)
  for (const cfg of ['FENCE30', 'FENCE25', 'FENCE16', 'NETSIDE3M']) {
    for (const fps of [30, 60]) {
      for (const shutter of fps === 30 ? [250, 180, 120, 60, 30] : [250, 180, 120, 60]) add({ kind: 'stroke', cfg, fps, shutter, n: target({ kind: 'stroke', cfg }) && (shutter === 60 || shutter === 120) ? 30 : 20 });
    }
  }
  // doubles
  for (const cfg of ['FENCE30', 'FENCE25']) for (const fps of [30, 60]) add({ kind: 'stroke', cfg, fps, shutter: 60, n: 30, lines: 'doubles' });
  // courts and noise
  for (const court of ['green', 'clay', 'turf']) {
    add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 60, n: 20, court });
    add({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 60, n: 20, court });
  }
  add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 60, n: 20, noise: 5 });
  add({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 60, n: 20, noise: 5 });
  // flicker: dusk (1/180 s, a partial flicker period), and 1/100 s (anti-banding
  // set for 50 Hz under 60 Hz lamps), at 29.5 fps (the bands roll) with a 25 ms readout
  const dusk = { depth: 0.5, hz: 120, readout: 0.025 };
  add({ kind: 'serve', cfg: 'A25', fps: 29.5, shutter: 180, n: 20, flicker: dusk });
  add({ kind: 'serve', cfg: 'A25', fps: 29.5, shutter: 180, n: 20, flicker: dusk, court: 'turf' });
  add({ kind: 'stroke', cfg: 'FENCE30', fps: 29.5, shutter: 180, n: 20, flicker: dusk });
  add({ kind: 'serve', cfg: 'A25', fps: 29.5, shutter: 100, n: 20, flicker: dusk });
  add({ kind: 'stroke', cfg: 'FENCE30', fps: 29.5, shutter: 100, n: 20, flicker: dusk });
  // a lit court at night: the night palette, a warm cast, more noise
  for (const [kind, cfg] of [['serve', 'A25'], ['serve', 'SIDE16'], ['stroke', 'FENCE30'], ['stroke', 'FENCE25']]) {
    add({ kind, cfg, fps: 30, shutter: 60, n: 20, tint: 'warm', lighting: 'night', noise: 4 });
  }
  add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 60, n: 20, tint: 'warm' });
  // balls lying on the court, and camera shake with them
  add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 60, n: 10, balls: 30 });
  add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 60, n: 10, balls: 30, shake: 0.5 });
  add({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 60, n: 20, balls: 30, shake: 0.3 });
  // other balls in the picture, and a stream of balls from the low tripod
  for (const extra of ['roll', 'next', 'machine']) add({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 60, n: 20, extras: [extra] });
  add({ kind: 'stroke', cfg: 'FENCE16', fps: 30, shutter: 60, n: 24, gap: 2 });
  // the slowest shutters: a phone whose auto exposure lowers the frame rate
  // in the dark (a 30 fps request can become 20 or 15 fps at 1/20 or 1/15 s)
  add({ kind: 'serve', cfg: 'A25', fps: 20, shutter: 20, n: 20 });
  add({ kind: 'serve', cfg: 'A25', fps: 15, shutter: 15, n: 20 });
  add({ kind: 'stroke', cfg: 'FENCE30', fps: 20, shutter: 20, n: 20 });
  // the app's smallest processing sizes (its speed control for slow phones)
  add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 60, n: 20, settings: { maxPixels: 220000 } });
  add({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 60, n: 20, settings: { maxPixels: 300000 } });
  // the setting and the reading: 'on' without a reading, 'auto' without one
  add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 60, n: 20, report: false });
  add({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 60, n: 20, report: false });
  add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 60, n: 20, night: 'auto', report: true });
  // 'auto' from the frames (no reading; nightBy: night from that ball on at
  // the latest): under lights at once; at dusk (1/200, 1/180 s) within a
  // few serves; at 1/60 s a serve only once the day path has seen three
  // (it sees few, in fragments); between 1/240 and 1/215 s the day path
  // may stay (the named gap 'band'); strokes at 1/250 and 1/180 s, which the
  // day path judges as well, either way
  const auto = { night: 'auto', report: false };
  add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 120, n: 20, ...auto, nightBy: 3 });
  add({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 120, n: 20, ...auto, nightBy: 3 });
  for (const fps of [30, 60]) {
    add({ kind: 'serve', cfg: 'A25', fps, shutter: 200, n: 20, ...auto, nightBy: 8 });
    add({ kind: 'serve', cfg: 'A25', fps, shutter: 180, n: 20, ...auto, nightBy: 5 });
    add({ kind: 'serve', cfg: 'A25', fps, shutter: 60, n: 20, ...auto, nightBy: 9 });
    add({ kind: 'stroke', cfg: 'FENCE30', fps, shutter: 60, n: 20, ...auto, nightBy: 3 });
  }
  add({ kind: 'serve', cfg: 'SIDE16', fps: 30, shutter: 200, n: 20, ...auto, nightBy: 5 });
  add({ kind: 'serve', cfg: 'FENCE', fps: 30, shutter: 200, n: 20, ...auto, nightBy: 5 });
  add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 220, n: 20, ...auto, named: 'band' });
  for (const cfg of ['FENCE30', 'FENCE25', 'FENCE16', 'NETSIDE3M']) {
    for (const fps of [30, 60]) for (const shutter of [250, 180]) add({ kind: 'stroke', cfg, fps, shutter, n: 20, ...auto });
  }
  // ... and with a reading of 1/1000 s from when the camera started in
  // daylight, the light at 1/120 s now: five balls in a row, or the reading
  // set aside once a window of five balls contradicts it
  add({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 120, n: 20, night: 'auto', reading: 0.001, nightBy: 6 });
  add({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 120, n: 20, night: 'auto', reading: 0.001, nightBy: 7 });
  return C;
}

// The day reference for each night case at a recommended spot (same spot,
// court, fps, n and seed).
function referenceKey(c) {
  return JSON.stringify([c.kind, c.cfg, c.fps, c.n, c.lines || 'singles', c.court || 'blue', c.seed ?? 11, c.balls || 0, c.shake || 0, c.extras || [], c.gap || 0, c.settings || {}]);
}

async function matrix(jobs) {
  const cases = matrixCases();
  const refs = new Map();
  for (const c of cases) {
    if (!RECOMMENDED[c.kind].includes(c.cfg) || (c.fps !== 30 && c.fps !== 60) || fromDay(c)) continue;
    const d = dayOf(c), k = referenceKey(d);
    if (!refs.has(k)) refs.set(k, d);
  }
  const days = [...refs.values()];
  console.log(`night matrix: ${cases.length} cases and ${days.length} day references, ${jobs} at a time\n`);
  const t0 = Date.now();
  const all = await runParallel([...days, ...cases], jobs, (r, i, done) => console.error(`  [${done}/${days.length + cases.length} ${((Date.now() - t0) / 60000).toFixed(1)} min] ${line(r)}`));
  const dayRes = new Map(all.slice(0, days.length).map((r) => [referenceKey(r.case), r]));
  const res = all.slice(days.length);
  console.log('day references:');
  for (const r of all.slice(0, days.length)) console.log(`  ${line(r)}`);
  console.log('\nnight cases:');
  let failed = 0, gaps = 0, known = 0;
  const recovered = [];
  for (const r of res) {
    const day = RECOMMENDED[r.case.kind].includes(r.case.cfg) ? dayRes.get(referenceKey(dayOf(r.case))) : null;
    const v = verdict(r, day);
    const gap = gapOf(r.case), slow = r.case.shutter < 1 / NIGHT_MAX_EXPOSURE, isKnown = !v.ok && !gap && !slow && knownOk(r);
    const tag = v.ok ? 'ok  ' : gap ? 'GAP ' : slow ? 'SLOW' : isKnown ? 'KNWN' : 'FAIL';
    if (!v.ok && gap) gaps++; else if (isKnown) known++; else if (!v.ok && !slow) failed++;
    if (v.ok && KNOWN[label(r.case)]) recovered.push(label(r.case));
    r.verdict = { ...v, tag, day: day ? { errMed: day.errMed, err90: day.err90 } : null };
    const was = !v.ok && KNOWN[label(r.case)] && !isKnown ? ` (known shortfall, now worse than recorded: ${JSON.stringify(KNOWN[label(r.case)])})` : '';
    console.log(`${tag} ${line(r)}${day ? ` | day ${cm(day.errMed)}/${cm(day.err90)}` : ''}${v.ok ? '' : `\n       ${v.why.join('; ')}${was}`}`);
  }
  console.log(`\n${res.length} night cases: ${res.filter((r) => r.verdict.ok).length} meet the targets, ${gaps} named gaps short of them, ` +
    `${res.filter((r) => r.verdict.tag === 'SLOW').length} slower than NIGHT_MAX_EXPOSURE (1/${Math.round(1 / NIGHT_MAX_EXPOSURE)} s) short of them, ` +
    `${known} known shortfalls no worse than recorded (KNOWN), ${failed} other cases short of them`);
  if (recovered.length) console.log(`known shortfalls that now meet the targets (their KNOWN entries can go): ${recovered.join(' / ')}`);
  return { days: all.slice(0, days.length), res, failed };
}

// ---- The auto margin table (--full, --margins) ---------------------------------------
//
// Every daytime configuration of the existing harnesses, and a few long
// sessions, with the pipeline on 'auto' and no camera reading: the observer
// measures each ball's stretch (the per-ball median of E_s) and the shutter
// it shows (times dayGain, ms), and must never switch. Margins: each trigger
// (night.js NIGHT_AUTO: 3 balls in a row showing onExposure or slower, 2
// showing darkExposure) over the largest smallest value of that many balls
// in a row. And a session the sun sets during, which must switch.
export function marginCases() {
  const C = [];
  const auto = { night: 'auto', report: false, streak: false };
  for (const cfg of Object.keys(serveAcc.CONFIGS)) for (const fps of [30, 60]) C.push({ kind: 'serve', cfg, fps, shutter: 1000, n: 20, ...auto });
  C.push({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 1000, n: 20, court: 'clay', ...auto });
  C.push({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 250, n: 20, ...auto });
  C.push({ kind: 'serve', cfg: 'A25', fps: 60, shutter: 250, n: 20, ...auto });
  C.push({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 1000, n: 10, balls: 30, shake: 0.5, ...auto });
  C.push({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 1000, n: 10, balls: 30, shake: 0.5, court: 'clay', ...auto });
  C.push({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 1000, n: 20, mirror: true, ...auto });
  for (const cfg of Object.keys(strokeAcc.CONFIGS).filter((k) => !strokeAcc.CONFIGS[k].named)) for (const fps of [30, 60]) C.push({ kind: 'stroke', cfg, fps, shutter: 1000, n: 30, ...auto });
  for (const fps of [30, 60]) C.push({ kind: 'stroke', cfg: 'FENCE30', fps, shutter: 1000, n: 30, lines: 'doubles', ...auto });
  C.push({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 250, n: 20, ...auto });
  for (const extra of ['roll', 'next', 'machine']) C.push({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 1000, n: 20, extras: [extra], ...auto });
  C.push({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 1000, n: 20, balls: 30, shake: 0.3, ...auto });
  C.push({ kind: 'stroke', cfg: 'FENCE30', fps: 45, shutter: 1000, n: 20, ...auto });
  C.push({ kind: 'stroke', cfg: 'FENCE30', fps: 60, shutter: 1000, n: 20, drop: 0.5, ...auto });
  C.push({ kind: 'stroke', cfg: 'FENCE16', fps: 30, shutter: 1000, n: 24, gap: 2, ...auto });
  C.push({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 1000, n: 20, mirror: true, ...auto });
  // long sessions on one camera stream, more balls than the observer keeps
  // (NIGHT_AUTO.keep; it takes every one into account): at 1/250 s, the
  // slowest daylight shutter, with the ball drawn as a camera leaves it (a
  // continuous streak reads a little longer than the five sub-samples
  // above), and the tripod spot, whose single balls read longest at 1/1000 s
  C.push({ kind: 'serve', cfg: 'A25', fps: 30, shutter: 250, n: 150, ...auto, streak: true });
  C.push({ kind: 'serve', cfg: 'SIDE16', fps: 60, shutter: 250, n: 150, ...auto, streak: true });
  C.push({ kind: 'stroke', cfg: 'FENCE30', fps: 30, shutter: 250, n: 100, ...auto, streak: true });
  C.push({ kind: 'stroke', cfg: 'FENCE16', fps: 30, shutter: 1000, n: 100, ...auto });
  return C;
}

// A session the sun sets during (one camera stream, no reading, the ball
// drawn as a camera leaves it): serves in daylight, more balls than the
// observer keeps (NIGHT_AUTO.keep), then under lights at 1/120 s. 'auto'
// must stay on the day path in daylight, take up the night path from the
// frames by the third ball at dusk (nightBy), and judge the balls as the
// matrix's 'auto' cases do (verdict).
export function sessionCases() {
  const dayFirst = NIGHT_AUTO.keep + 4;
  return [{ kind: 'serve', cfg: 'A25', fps: 30, shutter: 120, n: dayFirst + 8, dayFirst, night: 'auto', report: false, nightBy: dayFirst + 3 }];
}

// The session's verdict: verdict() (from its first ball judged at night on)
// and its daylight part (on the day path, judged as by day).
function sessionVerdict(r) {
  const v = verdict(r);
  if (r.refused) return v;
  const why = [...v.why], dayN = r.nView - r.fromNight.n, dayJudged = r.judged - r.fromNight.judged;
  if (r.firstNight >= 0 && r.firstNight < r.case.dayFirst) why.push(`night from ball ${r.firstNight + 1}, before dusk (ball ${r.case.dayFirst + 1})`);
  if (r.firstNight >= 0 && r.light.why !== 'frames') why.push(`night from ${r.light.why}, not the frames`);
  if (dayJudged < 0.9 * dayN) why.push(`judged ${dayJudged}/${dayN} before the night path`);
  return { ok: !why.length, why };
}

export function marginOf(r) {
  const A = NIGHT_AUTO;
  const e = r.balls.filter((b) => !b.night).map((b) => b.e * A.dayGain);
  const run = (k) => { let m = 0; for (let i = k - 1; i < e.length; i++) m = Math.max(m, Math.min(...e.slice(i - k + 1, i + 1))); return m; };
  return { balls: e.length, max: e.length ? Math.max(...e) : 0, run3: run(A.inRow), run2: run(A.darkInRow), switched: r.light.night || r.light.changedAt !== null };
}

async function margins(jobs) {
  const cases = marginCases(), sessions = sessionCases();
  const on = NIGHT_AUTO.onExposure * 1000, dark = NIGHT_AUTO.darkExposure * 1000;
  console.log(`auto margin table: ${cases.length} daytime configurations on 'auto' without a camera reading, and ${sessions.length} session the sun sets during, ${jobs} at a time\n`);
  const t0 = Date.now();
  const all = await runParallel([...cases, ...sessions], jobs, (r, i, done) => console.error(`  [${done}/${cases.length + sessions.length} ${((Date.now() - t0) / 60000).toFixed(1)} min] ${label(r.case)}`));
  const res = all.slice(0, cases.length), ses = all.slice(cases.length);
  let worst = 0, worst2 = 0, switched = 0;
  const x = (bar, v) => (v > 0 ? `${(bar / v).toFixed(2)}x` : '-');
  console.log(`configuration | balls measured | largest per-ball shutter shown | largest of ${NIGHT_AUTO.inRow} in a row | margin to ${on.toFixed(1)} ms | largest of ${NIGHT_AUTO.darkInRow} in a row | margin to ${dark.toFixed(1)} ms | switched`);
  for (const r of res) {
    if (r.refused) { console.log(`${label(r.case)} | refused`); continue; }
    const m = marginOf(r);
    worst = Math.max(worst, m.run3);
    worst2 = Math.max(worst2, m.run2);
    if (m.switched) switched++;
    r.margin = m;
    console.log(`${label(r.case)} | ${m.balls} | ${m.max.toFixed(2)} ms | ${m.run3.toFixed(2)} ms | ${x(on, m.run3)} | ${m.run2.toFixed(2)} ms | ${x(dark, m.run2)} | ${m.switched ? 'SWITCHED' : 'no'}`);
  }
  console.log(`\nlargest ${NIGHT_AUTO.inRow}-in-a-row value ${worst.toFixed(2)} ms against the ${on.toFixed(1)} ms bar (${x(on, worst)} margin), largest ${NIGHT_AUTO.darkInRow}-in-a-row value ${worst2.toFixed(2)} ms against the ${dark.toFixed(1)} ms bar (${x(dark, worst2)}); switched in ${switched} of ${res.length}`);
  // the session the sun sets during
  console.log('\na session the sun sets during (one camera stream; the first balls in daylight, at 1/1000 s):');
  let sessionFailed = 0;
  for (const r of ses) {
    const v = sessionVerdict(r);
    if (!v.ok) sessionFailed++;
    r.verdict = v;
    const at = r.firstNight >= 0 ? `first ball judged at night: ${r.firstNight + 1} (ball ${r.firstNight - r.case.dayFirst + 1} at dusk), from it on ${r.fromNight.judged}/${r.fromNight.n} judged` : 'never judged at night';
    console.log(`${v.ok ? 'ok  ' : 'FAIL'} ${line(r)} | ${r.balls.length} balls measured | ${at}${v.ok ? '' : `\n       ${v.why.join('; ')}`}`);
  }
  return { res, worst, worst2, switched, sessions: ses, sessionFailed };
}

// ---- The cost (--full, --bench) ----------------------------------------------------------

// ms per frame of the day detector and the night detector on a serve (A25)
// and a stroke (FENCE30) region at the pipeline's processing size, with a
// ball streaking over 1/60 s; and of the whole Pipeline.process, day and night.
// The timings are interleaved: each round runs every subject once in turn on
// the same frames, so a busy stretch of the machine falls on the day and the
// night detector alike, and the ratio gated is the median of the per-round
// night/day ratios (the median of separately timed rounds let one noisy round
// push it over 1.5x).
const BENCH = { rounds: 15, frames: 96 };
function bench() {
  console.log(`cost per frame (this machine, node; ${BENCH.rounds} interleaved rounds of ${BENCH.frames} frames: the medians, and the median of the per-round night/day ratios)`);
  const out = [];
  for (const [kind, cfgKey] of [['serve', 'A25'], ['stroke', 'FENCE30']]) {
    const W = 1280, H = 720;
    const cam = kind === 'serve' ? makeCamera({ pos: serveAcc.CONFIGS[cfgKey].pos, target: [-2.05, 15.6, 0.3], W, H, hfov: 66 }) : strokeAcc.strokeCamera(strokeAcc.CONFIGS[cfgKey]);
    setCourt('blue');
    const fr = new FrameRenderer(cam, renderBackground(cam), { seed: 3 });
    const pipe = new Pipeline(kind === 'serve' ? {} : { mode: 'stroke' });
    pipe.setCalibration(kind === 'serve' ? serveTaps(cam) : strokeAcc.strokeTaps(cam), W, H);
    const roi = pipe.calib.roi;
    const traj = kind === 'serve' ? serveAcc.makeServes(1, 14)[0].traj : strokeAcc.makeStrokes(1, 14)[0].traj;
    const t0 = kind === 'serve' ? traj.contact.t - 0.4 : 0.1;
    const frames = [];
    for (let k = 0; k < 24; k++) {
      const full = fr.render(roi, exposurePath(traj, t0 + k / 30, 1 / 60, cam));
      frames.push(resampleTo(full, roi.w, roi.h, roi.outW, roi.outH));
    }
    const day = new Detector();
    day.configure({ ...pipe.detector, moments: false });
    const night = new NightDetector();
    night.configure({ ...pipe.nightDetector, exposure: 1 / 60, fps: 30 });
    const nightFull = new NightDetector();
    nightFull.configure({ ...pipe.nightDetector, exposure: 1 / 60, fps: 30, half: false });
    const pDay = new Pipeline(kind === 'serve' ? {} : { mode: 'stroke' }), pNight = new Pipeline(kind === 'serve' ? { night: 'on' } : { mode: 'stroke', night: 'on' });
    for (const p of [pDay, pNight]) p.setCalibration(kind === 'serve' ? serveTaps(cam) : strokeAcc.strokeTaps(cam), W, H);
    let tp = 0, tq = 0;
    // day then night (detectors, then pipelines) in every round, on the same frames
    const subjects = [
      (k) => day.process(frames[k % 24], roi.outW, roi.outH),
      (k) => night.process(frames[k % 24], roi.outW, roi.outH),
      (k) => nightFull.process(frames[k % 24], roi.outW, roi.outH),
      (k) => pDay.process(tp++ / 30, frames[k % 24], roi.outW, roi.outH, { trusted: true }),
      (k) => pNight.process(tq++ / 30, frames[k % 24], roi.outW, roi.outH, { trusted: true }),
    ];
    const per = subjects.map(() => []);
    for (const fn of subjects) for (let k = 0; k < 24; k++) fn(k); // warm up
    for (let r = 0; r < BENCH.rounds; r++) {
      subjects.forEach((fn, i) => {
        const a = process.hrtime.bigint();
        for (let k = 0; k < BENCH.frames; k++) fn(k);
        per[i].push(Number(process.hrtime.bigint() - a) / 1e6 / BENCH.frames);
      });
    }
    const median = (a) => { const v = [...a].sort((x, y) => x - y); return v[v.length >> 1]; };
    const [dd, nd, nf, pd, pn] = per.map(median);
    const ratio = median(per[1].map((v, r) => v / per[0][r])), pipeRatio = median(per[4].map((v, r) => v / per[3][r]));
    const row = { kind, cfg: cfgKey, px: roi.outW * roi.outH, size: `${roi.outW}x${roi.outH}`, day: dd, night: nd, nightFull: nf, pipeDay: pd, pipeNight: pn, ratio, pipeRatio };
    out.push(row);
    console.log(`${kind} ${cfgKey} ${row.size} (${row.px} px): day detector ${dd.toFixed(2)} ms, night detector ${nd.toFixed(2)} ms (${ratio.toFixed(2)}x; at full resolution ${nf.toFixed(2)} ms), ` +
      `whole pipeline day ${pd.toFixed(2)} ms, night ${pn.toFixed(2)} ms (${pipeRatio.toFixed(2)}x)`);
  }
  return out;
}

function serveTaps(cam) {
  return SERVE_CORNERS.map((c) => cam.project([0.025 - c.uv[0], 11.885 + c.uv[1], 0]).slice(0, 2));
}

function resampleTo(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src;
  const out = new Uint8ClampedArray(dw * dh * 4), kx = sw / dw, ky = sh / dh;
  for (let y = 0; y < dh; y++) {
    const fy = Math.min(sh - 1.001, Math.max(0, (y + 0.5) * ky - 0.5)), y0 = Math.floor(fy), wy = fy - y0;
    for (let x = 0; x < dw; x++) {
      const fx = Math.min(sw - 1.001, Math.max(0, (x + 0.5) * kx - 0.5)), x0 = Math.floor(fx), wx = fx - x0;
      const a = (y0 * sw + x0) * 4, d = a + sw * 4, o = (y * dw + x) * 4;
      for (let c = 0; c < 3; c++) out[o + c] = (src[a + c] * (1 - wx) + src[a + 4 + c] * wx) * (1 - wy) + (src[d + c] * (1 - wx) + src[d + 4 + c] * wx) * wy;
      out[o + 3] = 255;
    }
  }
  return out;
}

// ---- main ----------------------------------------------------------------------------

async function main() {
  if (flag('--case')) {
    const c = JSON.parse(opt('--case'));
    process.stdout.write(JSON.stringify(runCase(c)) + '\n');
    return;
  }
  const full = flag('--full'), jobs = Math.max(1, Number(opt('--jobs', Math.max(1, os.cpus().length - 1))));
  if (!full && !flag('--matrix') && !flag('--margins') && !flag('--bench') && !flag('--others')) { await quick(); return; }
  const out = {};
  const bad = [];
  if (full || flag('--matrix')) { out.matrix = await matrix(jobs); if (out.matrix.failed) bad.push(`matrix: ${out.matrix.failed} case(s) short of the targets`); console.log(''); }
  if (full || flag('--margins')) {
    out.margins = await margins(jobs);
    if (out.margins.switched) bad.push(`margins: switched in ${out.margins.switched} daytime run(s)`);
    if (out.margins.sessionFailed) bad.push(`margins: ${out.margins.sessionFailed} session(s) the sun sets during short of the targets`);
    console.log('');
  }
  // the event logic on streaks and the replay of a night clip, each in its own process
  if (full || flag('--others')) {
    for (const cmd of [['test/events.js', '--streak'], ['test/stroke-events.js', '--quick', '--streak'], ['test/replay.js', '--selftest']]) {
      console.log(`\n---- node ${cmd.join(' ')}`);
      const r = spawnSync(process.execPath, [fileURLToPath(new URL(`../${cmd[0]}`, import.meta.url)), ...cmd.slice(1)], { stdio: 'inherit' });
      if (r.status !== 0) bad.push(`${cmd.join(' ')} exited ${r.status}`);
    }
    console.log('');
  }
  // (last, on an otherwise idle machine: it measures time)
  if (full || flag('--bench')) {
    const over = (rows) => rows.some((b) => b.ratio > 1.5);
    out.bench = bench();
    // a ratio over 1.5x is measured again once before it fails the run
    if (over(out.bench)) { console.log('(a night/day ratio over 1.5x: measuring again)'); out.bench = bench(); }
    if (over(out.bench)) bad.push('bench: the night detector costs more than 1.5 times the day detector');
  }
  if (opt('--json', null)) fs.writeFileSync(opt('--json'), JSON.stringify(out, null, 1));
  console.log(bad.length ? `\nnight tests: ${bad.join('; ')}` : '\nnight tests: all targets met outside the named gaps');
  process.exit(bad.length ? 1 : 0);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
