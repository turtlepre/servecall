// Unit checks of the toss engine ([토스] mode, phase C): node test/toss-unit.js
// (npm test, a few seconds). Geometry §7.7 item 1 and tracking §8 row 1 (spec
// E7): the rectifier, noise-free recovery through tossCamera, the drop
// calibration, the roll and pitch beliefs, every `why`, the Hc sources, the
// contact estimators, findRelease, the detector on synthetic discs, the
// tracker on candidate streams, the side-view snap, the set-up protocol, the
// line watch, the set-up pose and the contract's shape.
//
// Pipeline-level cases run sessions of tosssim.js through toss-events.js's
// scene() (the detector replaced by the true centres, noise-free unless said);
// the line watch and the snap use rendered frames.

import { rng, BALL_R, COURTS, renderBackground } from './sim.js';
import { tossCamera, sensorFromCamera, makeServer, makeTrial, makeTossSession, TossRenderer, groundShares, paintGround, BASELINE_MID } from './tosssim.js';
import { scene, byToss } from './toss-events.js';
import { TossPipeline } from '../src/toss.js';
import { TossDetector } from '../src/tossdet.js';
import { TossTracker } from '../src/tosstrack.js';
import { rectifier, focalFor, fitFlight, findRelease, releaseTime, trimFor, apexOf, DRAG_K, G } from '../src/tossfit.js';
import { TossCalib, PoseTracker, dropData, dropHeight, TOSS_MEASURE } from '../src/tossmeasure.js';
import { snapSideLine } from '../src/snap.js';

const args = process.argv.slice(2);
const VERBOSE = args.includes('--verbose');
let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
  if (!ok || VERBOSE) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
  if (ok) passed++; else failed++;
  return ok;
};
const TIMES = args.includes('--times');
const section = (name, fn) => {
  const t0 = performance.now();
  try { fn(); } catch (e) { check(`${name}: runs`, false, e.stack.split('\n').slice(0, 3).join(' | ')); }
  if (TIMES) console.log(`  ${name}: ${((performance.now() - t0) / 1000).toFixed(2)} s`);
};
const DEG = Math.PI / 180;
const cm = (v) => `${(100 * v).toFixed(2)} cm`;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// The rectified (level-camera) scale of a world point, px/m at full frame:
// f over its depth along the camera's level forward direction.
function levelScale(cam, P) {
  const h = Math.hypot(cam.fwd[0], cam.fwd[1]);
  return cam.f / dot([cam.fwd[0] / h, cam.fwd[1] / h, 0], sub(P, cam.C));
}

// A session through the pipeline with the measurements kept (onMeasure, the
// tests' hook): { out, rows, meas: [{ m, res }] }.
const ALL = []; // every event of every session here (the contract's shape, at the end)
function measured(o) {
  const meas = [];
  // a short lead and gaps (the unit checks need no idle seconds), hits not aimed (tosssim)
  const out = scene({ ...o, sess: { lead: 1.0, gap: [1.7, 1.9], aim: false, ...o.sess }, onPipe: (p) => { p.onMeasure = (m, res) => meas.push({ m, res }); if (o.onPipe) o.onPipe(p); } });
  ALL.push(...out.events);
  return { out, rows: byToss(out).rows, meas };
}
const calDrop = { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 };
const serveEvents = (out) => out.events.filter((e) => e.type === 'toss' || e.type === 'toss-unmeasured');
const calibEvents = (out) => out.events.filter((e) => e.type === 'toss-calib');

// ---- geometry -----------------------------------------------------------------------

section('rectifier', () => {
  let worst = 0;
  for (const [pitch, roll] of [[0, 0], [8, -3], [-4, 25]]) {
    const rc = rectifier({ f: 1080, cx: 360, cy: 640, pitch, roll });
    for (let x = 0; x <= 720; x += 90) for (let y = 0; y <= 1280; y += 160) {
      const q = rc.to(x, y), p = rc.from(q[0], q[1]);
      worst = Math.max(worst, Math.hypot(p[0] - x, p[1] - y));
    }
  }
  check('rectifier: to then from returns the point (3 poses, 72 points)', worst < 1e-6, `${worst.toExponential(1)} px`);
  // a vertical world line through a pitched and rolled camera is vertical once rectified
  const cam = tossCamera({ pitch: 9, roll: 4 });
  const s = sensorFromCamera(cam);
  const rc = rectifier({ f: cam.f, cx: cam.cx, cy: cam.cy, pitch: s.pitch, roll: s.roll });
  const a = cam.project([0.5, 0.3, 0.5]), b = cam.project([0.5, 0.3, 3.0]);
  const qa = rc.to(a[0], a[1]), qb = rc.to(b[0], b[1]);
  check('rectifier: a vertical world line is vertical in the rectified picture (sensor convention)', Math.abs(qa[0] - qb[0]) < 1e-6 * cam.f, `${(qa[0] - qb[0]).toExponential(1)} px`);
});

// Noise-free recovery: a hit, a drop and a catch after the calibrating drop
// (sensor exact) at REC, TILT and LEFTY.
section('noise-free recovery', () => {
  for (const camName of ['REC', 'TILT', 'LEFTY']) {
    const cam = tossCamera(camName);
    const { out, rows, meas } = measured({
      cam: camName, fps: 60, sigma: 0,
      sess: { trials: [calDrop, { kind: 'hit', dribbles: 0, dtc: 0.2, apexY: 0.4 }, { kind: 'drop', dribbles: 0, apexY: 0.1 }, { kind: 'catch', dribbles: 0, apexY: 0.3 }] },
    });
    const errs = [];
    for (const row of rows.slice(1)) {
      const e = row.evs[0];
      const m = meas.find((x) => x.m.apex && e && e.apex && Math.abs(x.m.apex.t - e.apex.t) < 1e-9);
      if (!e || e.type !== 'toss' || !m) { errs.push(`${row.T.kind}: ${e ? e.type + ' ' + (e.why ?? '') : 'no event'}`); continue; }
      const dZ = Math.abs(e.apex.Z - row.T.apex.Z), dY = Math.abs(e.apex.Y - row.T.apex.Y);
      const ds = Math.abs(m.m.apex.sc / levelScale(cam, row.T.apex.P) - 1);
      if (!(dZ <= 0.002 && dY <= 0.002 && ds <= 0.0005)) errs.push(`${row.T.kind}: Z ${cm(dZ)} Y ${cm(dY)} scale ${(100 * ds).toFixed(3)} %`);
    }
    check(`noise-free ${camName}: hit, drop and catch apex Z and front/back within 2 mm, scale within 0.05 %`, errs.length === 0 && rows.length === 4, errs.join('; '));
    void out;
  }
});

// The drop calibration with the contact-phase bounce (the ball's centre dips
// below BALL_R): Hc within 0.3 cm, and about 1.5 cm off when the bounce is
// taken at BALL_R instead of the vertex height zVertex.
section('drop calibration', () => {
  const drops = [];
  const { out } = measured({
    cam: 'REC', fps: 60, sigma: 0, sess: { trials: [calDrop] },
    onPipe: (p) => { const pend = p._pend.bind(p); p._pend = (res, t) => { if (res.end === 'drop') drops.push(res); pend(res, t); }; },
  });
  const cal = calibEvents(out)[0];
  check('drop calibration: Hc within 0.3 cm of 1.5 m (noise-free, REC)', !!(cal && cal.ok && Math.abs(cal.Hc - 1.5) <= 0.003), cal ? cm(cal.Hc - 1.5) : 'no toss-calib');
  const d = drops.length ? dropData(drops[0]) : null;
  const h = d ? dropHeight(out.pipe.cal, d, 0.5) : null;
  const plain = h ? h.Hc - h.zVertex + BALL_R : NaN;
  check('drop calibration: without zVertex (the bounce at BALL_R) about 1.5 cm off', Math.abs(plain - 1.5) >= 0.008 && Math.abs(plain - 1.5) <= 0.025, h ? `${cm(plain - 1.5)} (zVertex ${cm(h.zVertex)})` : 'no drop');
});

// Roll refinement: a camera rolled 3 deg, no sensor (roll assumed 0): the
// flights' gravity brings the belief to the true roll.
section('roll refinement', () => {
  const cam = tossCamera({ roll: 3 });
  const { out } = measured({
    cam: { roll: 3 }, fps: 60, sigma: 0, setup: { sensor: null },
    sess: { trials: [calDrop, { kind: 'hit', dribbles: 0 }, { kind: 'hit', dribbles: 0 }] },
  });
  const truth = sensorFromCamera(cam).roll;
  const c = out.pipe.calib;
  check('roll refinement: 3 deg from an assumed 0 to within 0.05 deg (flights)', Math.abs(c.roll - truth) <= 0.05 && c.rollFrom === 'flights', `${c.roll.toFixed(3)} vs ${truth} (${c.rollFrom})`);
});

// Two drops without a sensor, the second 2.0 m farther: the pitch from them.
section('two-drop pitch', () => {
  const cam = tossCamera('TILT');
  const { out } = measured({
    cam: 'TILT', fps: 60, sigma: 0, setup: { sensor: null },
    sess: { trials: [calDrop, { ...calDrop, X: cam.footX - cam.side * 2.0 }] },
  });
  const c = out.pipe.calib;
  check('two-drop pitch: within 0.05 deg, pitchFrom drops (TILT, no sensor)', c.pitchFrom === 'drops' && Math.abs(c.pitch - cam.pitch) <= 0.05, `${c.pitch.toFixed(3)} vs ${cam.pitch} (${c.pitchFrom}), Hc ${c.Hc?.toFixed(4)}`);
});

// ROLL (camera roll +2 deg in tosssim's convention) with the sensor exact:
// the belief is the sensor's -2 deg before any flight (E1's sign trap), and
// a hit is measured as at REC.
section('ROLL sign', () => {
  const cam = tossCamera('ROLL');
  const s = sensorFromCamera(cam);
  const pipe = new TossPipeline({ fps: 60 });
  pipe.setup({ W: cam.W, H: cam.H, taps: [{ x: 360, y: 1000 }, { x: 360, y: 1200 }], sensor: s, lensHeight: 1.5 });
  check('ROLL: the roll belief is the sensor reading before any flight (within 0.01 deg)', Math.abs(pipe.calib.roll - s.roll) <= 0.01 && s.roll === -2 && pipe.calib.rollFrom === 'sensor', `${pipe.calib.roll} (sensor ${s.roll})`);
  const { rows } = measured({ cam: 'ROLL', fps: 60, sigma: 0, sess: { trials: [calDrop, { kind: 'hit', dribbles: 0, dtc: 0.2 }] } });
  const e = rows[1].evs[0];
  check('ROLL: a noise-free hit within 2 mm (apex Z and front/back)', !!(e && e.type === 'toss' && Math.abs(e.apex.Z - rows[1].T.apex.Z) <= 0.002 && Math.abs(e.apex.Y - rows[1].T.apex.Y) <= 0.002), e && e.apex ? `${cm(e.apex.Z - rows[1].T.apex.Z)}, ${cm(e.apex.Y - rows[1].T.apex.Y)}` : 'no event');
});

// courtSide: + into the court whichever side the phone is on, and a flip
// with setCourtSide turns the sign from then on.
section('courtSide', () => {
  for (const camName of ['REC', 'LEFTY']) {
    const { rows } = measured({ cam: camName, fps: 60, sigma: 0, sess: { trials: [calDrop, { kind: 'hit', dribbles: 0, apexY: 0.6, dtc: 0.2 }] } });
    const e = rows[1].evs[0];
    check(`courtSide ${camName} (${tossCamera(camName).courtSide}): a toss 0.55 m into the court reads +0.55`, !!(e && e.apex && Math.abs(e.apex.Y - rows[1].T.apex.Y) < 0.005 && e.apex.Y > 0.5), e && e.apex ? e.apex.Y.toFixed(3) : 'no event');
  }
  let flipped = false;
  const { rows } = measured({
    cam: 'REC', fps: 60, sigma: 0, sess: { trials: [calDrop, { kind: 'hit', dribbles: 0, apexY: 0.6, dtc: 0.2, at: 8 }] },
    onPipe: (p) => { const pr = p.process.bind(p); p.process = (t, ...a) => { if (!flipped && t >= 7) { p.setCourtSide(-1); flipped = true; } return pr(t, ...a); }; },
  });
  const e = rows[1].evs[0];
  check('courtSide: after setCourtSide(-1) the same toss reads -0.55', !!(e && e.apex && Math.abs(e.apex.Y + rows[1].T.apex.Y) < 0.005), e && e.apex ? e.apex.Y.toFixed(3) : 'no event');
});

// ---- every why ------------------------------------------------------------------------

// The serve event of trial i of a scene (by the free points' owner).
const eventOf = (rows, i) => rows[i] && rows[i].evs.length === 1 ? rows[i].evs[0] : null;
const fmtE = (e) => (e ? `${e.type} ${e.kind ?? ''} ${e.why ?? ''}` : 'none');
// candidates of every frame changed by fn (scene() sets the detector after onPipe)
const mapCands = (fn) => (p) => {
  const pr = p.process.bind(p);
  p.process = (...a) => {
    const d = p.detector.process;
    p.detector.process = (...b) => d(...b).map(fn);
    try { return pr(...a); } finally { p.detector.process = d; }
  };
};

section('toss-unmeasured why', () => {
  const hit = { kind: 'hit', dribbles: 0, dtc: 0.15 };
  const cases = [
    ['height', { sess: { trials: [hit] } }, 0],
    ['clock', { clock: 'now', sess: { trials: [calDrop, hit] } }, 1],
    ['out', { sess: { trials: [calDrop, { kind: 'hit', dribbles: 0, Zr: 1.9, rise: 3.6, apexY: 0.2, xOff: 0, vx: 0, dtc: 0.75 }] } }, 1],
    ['hidden', { sess: { trials: [calDrop, { ...hit, rise: 1.6 }] }, hide: (t, b, sess) => b.id === 1 && t > sess.trials[1].tR + 0.2 && t < sess.trials[1].tR + 1.2 }, 1],
    ['short', { sess: { trials: [calDrop, { kind: 'hit', dribbles: 0, rise: 1.0, dtc: -0.03 }] }, hide: (t, b, sess) => b.id === 1 && t < sess.trials[1].tA - 0.28 }, 1],
    ['fit', { readings: true, bump: { at: 5.7, droll: 1 }, sess: { trials: [calDrop, { ...hit, at: 5.5 }] } }, 1],
    ['sideways', { sess: { trials: [calDrop, { ...hit, X: 0.5 - 3.5 }] } }, 1],
    ['far', { cam: 'LAND', sess: { trials: [calDrop, { kind: 'hit', dribbles: 0, apexY: 2.05, Yr: 1.95, xOff: -0.6, vx: 0, dtc: 0.1 }] } }, 1],
    ['tilt', { setup: { lensHeight: 1.5 }, bump: { at: 4.5, droll: 4 }, sess: { trials: [{ ...hit, at: 2 }, { ...hit, at: 6 }] } }, 1],
    ['dark', { onPipe: mapCands((c) => ({ ...c, peak: 20 })), sess: { trials: [calDrop, hit] } }, 1],
  ];
  for (const [why, o, i] of cases) {
    const { rows } = measured({ cam: 'REC', fps: 60, sigma: 0.5, ...o });
    const e = eventOf(rows, i);
    check(`toss-unmeasured '${why}' from a constructed case`, !!(e && e.type === 'toss-unmeasured' && e.why === why), fmtE(e));
  }
});

section('toss-calib why', () => {
  // an armed drop that cannot calibrate: ok false with far / fit / tilt
  const cases = [
    ['far', { cam: 'LAND', sess: { trials: [{ kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 2.05, Yr: 1.95, xOff: -0.6, vx: 0 }] } }],
    ['fit', { sess: { trials: [calDrop] }, hide: (t, b, sess) => b.id === 0 && sess.trials[0].truth.bounce && t > sess.trials[0].truth.bounce.t - 0.12 }],
    ['tilt', { setup: { lensHeight: 1.5 }, bump: { at: 4.5, droll: 4 }, sess: { trials: [{ kind: 'hit', dribbles: 0, at: 2 }, { ...calDrop, calib: false, at: 6 }] } }],
  ];
  for (const [why, o] of cases) {
    const { out } = measured({ cam: 'REC', fps: 60, sigma: 0.5, ...o });
    const c = calibEvents(out).filter((e) => e.from === 'drop');
    check(`toss-calib ok false '${why}' on an armed drop`, c.length === 1 && c[0].ok === false && c[0].why === why, c.map((e) => `${e.ok}/${e.why}`).join(' ') || 'none');
  }
  // Nor can a ball let fall and caught low (0.75 and 0.8 m): the hand turns
  // its fall as a bounce would, but it hardly comes up. Taken for a bounce,
  // these two gave a camera height of 0.93 and 0.85 m (1.5 true).
  {
    const got = [];
    for (const o of [{ rise: 1.2, apexY: 0.3, xOff: 0.3, catchZ: 0.75 }, { rise: 0.9, apexY: 0.4, xOff: 0.15, catchZ: 0.8 }]) {
      const { out } = measured({ cam: 'REC', fps: 30, sigma: 0.5, sess: { trials: [{ kind: 'catch', dribbles: 0, vx: 0, ...o }] } });
      got.push(calibEvents(out));
    }
    check(`toss-calib ok false 'fit' for a ball caught low instead of dropped`, got.every((c) => c.length === 1 && !c[0].ok && c[0].why === 'fit'), got.map((c) => c.map((e) => `${e.ok}/${e.why}/${e.Hc === null ? '-' : e.Hc.toFixed(2)}`).join(' ') || 'none').join('; '));
  }
  // the sensor off by 2 deg in roll: the first drop's flight disagrees
  const cam = tossCamera('REC');
  const s = sensorFromCamera(cam);
  {
    const { out } = measured({ cam: 'REC', fps: 60, sigma: 0.5, setup: { sensor: { pitch: s.pitch, roll: s.roll + 2 } }, sess: { trials: [calDrop] } });
    const c = calibEvents(out);
    check(`toss-calib ok true 'disagree' (sensor roll 2 deg off); roll from the flights`, c.length === 1 && c[0].ok && c[0].why === 'disagree' && c[0].rollFrom === 'flights' && Math.abs(c[0].roll - s.roll) < 0.1, c.map((e) => `${e.ok}/${e.why}/${e.rollFrom}/${e.roll.toFixed(2)}`).join(' '));
  }
  // the sensor off by 2 deg in pitch: two drops 2 m apart in depth disagree
  {
    const { out } = measured({ cam: 'REC', fps: 60, sigma: 0, setup: { sensor: { pitch: s.pitch + 2, roll: s.roll } }, sess: { trials: [calDrop, { ...calDrop, X: cam.footX - cam.side * 2.0 }] } });
    const c = calibEvents(out);
    const d = c.find((e) => e.why === 'disagree');
    check(`toss-calib ok true 'disagree' (sensor pitch 2 deg off, two drops); pitch from the drops`, !!(d && d.ok && d.pitchFrom === 'drops' && Math.abs(d.pitch - s.pitch) < 0.05 && Math.abs(d.Hc - 1.5) < 0.005), c.map((e) => `${e.ok}/${e.why}/${e.pitchFrom}/${e.pitch.toFixed(2)}/${e.Hc.toFixed(3)}`).join(' '));
  }
});

// ---- rendered pictures ------------------------------------------------------------------

// Pictures at the processing size. The REC background is rendered (about
// 0.15 s); other poses of the camera re-project it: a turn or a roll about the
// camera's centre maps the picture by a homography, and a push maps the
// ground by one (each pixel's ray meets the court plane and is projected into
// the REC picture; what lies above the horizon is taken as far away). The
// line watch and the snap look only at the court near the baseline, where
// this is exact up to the resampling; above the horizon every picture is the
// fence's plain colour. The snap's TILT and OFFSET frames are rendered anew. A
// frame of the empty court is its background plus the renderer's sensor
// noise; a frame with a body in it goes through TossRenderer.
const PW = 360, PH = 640, FENCE = [38, 62, 44, 255];
const pics = new Map();
// c1's picture from row y0 on, taken from c0's (of the same size)
function warpBackground(bg0, c0, c1, y0) {
  // where each pixel centre of c1 lies in c0's picture, on a grid every 4 px
  // (the map is a homography, smooth away from the horizon) and bilinear between
  const S = 4, { W, H } = c1, GW = W / S + 1, GH = H / S + 1, gu = new Float64Array(GW * GH), gv = new Float64Array(GW * GH), C1 = c1.C;
  for (let j = Math.floor(y0 / S); j < GH; j++) {
    for (let i = 0; i < GW; i++) {
      const d = c1.ray(i * S + 0.5, j * S + 0.5);
      const P = d[2] < -1e-6 ? [C1[0] - d[0] * C1[2] / d[2], C1[1] - d[1] * C1[2] / d[2], 0] : [c0.C[0] + 1e4 * d[0], c0.C[1] + 1e4 * d[1], c0.C[2] + 1e4 * d[2]];
      const q = c0.project(P);
      gu[j * GW + i] = q ? q[0] : -1; gv[j * GW + i] = q ? q[1] : -1;
    }
  }
  const out = new Float32Array(W * (H - y0) * 3);
  for (let y = y0; y < H; y++) {
    const j = Math.min(GH - 2, Math.floor(y / S)), fy0 = (y - j * S) / S;
    for (let x = 0; x < W; x++) {
      const i = Math.min(GW - 2, Math.floor(x / S)), fx0 = (x - i * S) / S, k = j * GW + i;
      const w00 = (1 - fx0) * (1 - fy0), w10 = fx0 * (1 - fy0), w01 = (1 - fx0) * fy0, w11 = fx0 * fy0;
      const qu = gu[k] * w00 + gu[k + 1] * w10 + gu[k + GW] * w01 + gu[k + GW + 1] * w11;
      const qv = gv[k] * w00 + gv[k + 1] * w10 + gv[k + GW] * w01 + gv[k + GW + 1] * w11;
      const u = Math.min(W - 1.001, Math.max(0, qu - 0.5)), v = Math.min(H - 1.001, Math.max(0, qv - 0.5));
      const u0 = Math.floor(u), v0 = Math.floor(v), fx = u - u0, fy = v - v0;
      const a = (v0 * W + u0) * 3, b = ((y - y0) * W + x) * 3;
      for (let ch = 0; ch < 3; ch++) {
        out[b + ch] = (bg0[a + ch] * (1 - fx) + bg0[a + 3 + ch] * fx) * (1 - fy) + (bg0[a + W * 3 + ch] * (1 - fx) + bg0[a + W * 3 + 3 + ch] * fx) * fy;
      }
    }
  }
  return out;
}
// picture(name, cam full-frame, from = the name of the picture it re-projects, or null: rendered; w, h: landscape)
function picture(name, cam, from = null, w = PW, h = PH) {
  if (pics.has(name)) return pics.get(name);
  const pc = cam.atSize(w, h), bg = new Float32Array(w * h * 3), above = new Uint8ClampedArray(w * h * 4);
  let y0 = 0; // the first row that sees the ground
  while (pc.ray(0, y0)[2] > 0 && pc.ray(w, y0)[2] > 0) y0++;
  for (let i = 0; i < 3 * w * y0; i++) bg[i] = FENCE[i % 3];
  for (let i = 0; i < 4 * w * y0; i++) above[i] = FENCE[i % 4];
  bg.set(from ? warpBackground(pics.get(from).bg, pics.get(from).pc, pc, y0) : renderBackground({ W: w, H: h - y0, C: pc.C, ray: (x, y) => pc.ray(x, y + y0) }, 7), 3 * w * y0);
  const pic = { name, cam, pc, bg, above: above.subarray(0, 4 * w * y0), roi: { x: 0, y: 0, w, h } };
  pics.set(name, pic);
  return pic;
}
// The picture `from` on another court: { surround, line } in other colours (rgb).
// (This, and a quarter of a picture, are there at once; a new one is rendered in 0.1-0.3 s.)
function repainted(name, from, to) {
  if (pics.has(name)) return pics.get(name);
  const src = pics.get(from), bg = src.bg.slice(), y0 = src.above.length / 4 * 3;
  src.shares ??= groundShares(bg.subarray(y0));
  bg.set(paintGround(src.shares, { ...COURTS.blue, ...to }), y0);
  const pic = { ...src, name, bg };
  pics.set(name, pic);
  return pic;
}
// The portrait picture `from` in a quarter of its size
function quartered(from) {
  const name = `${from}, quarter`;
  if (pics.has(name)) return pics.get(name);
  const { cam, bg: big, above } = pics.get(from), w = PW / 4, h = PH / 4, bg = new Float32Array(w * h * 3);
  for (let y = 0, i = 0; y < PH; y++) for (let x = 0; x < PW; x++) for (let ch = 0; ch < 3; ch++, i++) bg[3 * ((y >> 2) * w + (x >> 2)) + ch] += big[i] / 16;
  const pic = { name, cam, pc: cam.atSize(w, h), bg, above: above.subarray(0, 4 * w * Math.floor(above.length / (16 * PW))), roi: { x: 0, y: 0, w, h } };
  pics.set(name, pic);
  return pic;
}
const NOISE = (() => { const r = rng(3), a = new Float32Array(1 << 16); for (let i = 0; i < a.length; i++) a[i] = 2.5 * r.gauss(); return a; })();
const RGBA = new Uint8ClampedArray(PW * PH * 4); // reused: the engine keeps no frame
let RD = null; // one renderer for all pictures with a body in them
// a frame of a picture (with body primitives drawn in painter's order)
function frameOf(pic, t, prims = []) {
  if (prims.length) {
    const c = pic.pc, depth = (p) => dot(c.fwd, sub(p.b ? [(p.a[0] + p.b[0]) / 2, (p.a[1] + p.b[1]) / 2, (p.a[2] + p.b[2]) / 2] : p.a, c.C));
    if (!RD) RD = new TossRenderer(pic.pc, pic.bg, { noise: 2.5, seed: 3 });
    else if (RD.bg !== pic.bg) RD.setScene(pic.pc, pic.bg);
    return RD.renderScene(pic.roi, t, { ball: [], back: prims.slice().sort((a, b) => depth(b) - depth(a)), front: [] });
  }
  const { bg, above } = pic;
  let j = Math.round(t * 7919) & 0xffff;
  RGBA.set(above);
  for (let i = above.length / 4 * 3, o = above.length; i < bg.length; i += 3, o += 4) {
    RGBA[o] = bg[i] + NOISE[j]; RGBA[o + 1] = bg[i + 1] + NOISE[(j + 1) & 0xffff]; RGBA[o + 2] = bg[i + 2] + NOISE[(j + 2) & 0xffff]; RGBA[o + 3] = 255;
    j = (j + 3) & 0xffff;
  }
  return RGBA;
}
// Sun and shade on a frame of a picture (below the horizon of a level phone; the
// frame is changed in place): sun in the strips, { off, width: full-picture px
// from the spot, turn: rad from the line's direction }, and `dark` (the shares of
// red, green and blue) elsewhere.
function shaded(rgba, cam, strips, dark) {
  const k = cam.W / PW, [A, B] = truthLine(cam), th = Math.atan2(B[1] - A[1], B[0] - A[0]), shade = new Uint8Array(PW);
  for (let y = PH / 2; y < PH; y++) {
    shade.fill(1);
    for (const { off, width, turn } of strips) { // the stretch of this row that it crosses (its edges are never level)
      const nx = -Math.sin(th + turn), u = off - ((y + 0.5) * k - A[1]) * Math.cos(th + turn), x = (v) => (v / nx + A[0]) / k - 0.5;
      const p = x(u - width / 2), q = x(u + width / 2);
      shade.fill(0, Math.max(0, Math.ceil(Math.min(p, q))), Math.max(0, Math.floor(Math.max(p, q)) + 1));
    }
    for (let x = 0, o = y * PW * 4; x < PW; x++, o += 4) if (shade[x]) { rgba[o] *= dark[0]; rgba[o + 1] *= dark[1]; rgba[o + 2] *= dark[2]; }
  }
  return rgba;
}
const toXY = (q) => ({ x: q[0], y: q[1] });
// distance of a point [x, y] from the line through two { x, y }
const distToLine = (q, L) => {
  const dx = L[1].x - L[0].x, dy = L[1].y - L[0].y;
  return Math.abs((q[0] - L[0].x) * dy - (q[1] - L[0].y) * dx) / Math.hypot(dx, dy);
};
// the true baseline's centre line: the tapped spot and a point 0.6 m toward the phone
const truthLine = (cam) => [0, 0.6].map((u) => cam.project([cam.footX + cam.side * u, BASELINE_MID, 0]));

// ---- the set-up protocol and the side-view snap ------------------------------------------

section('set-up protocol', () => {
  for (const name of ['REC', 'TILT', 'OFFSET']) {
    const cam = tossCamera(name);
    const pic = picture(name, cam);
    const T = truthLine(cam);
    const pipe = new TossPipeline({ fps: 60 });
    const res = pipe.setup({ W: cam.W, H: cam.H, frame: { rgba: frameOf(pic, 0), w: PW, h: PH }, taps: [toXY(T[0])], courtSide: cam.courtSide, sensor: sensorFromCamera(cam), hfov: cam.fovLong });
    const off = res.line ? Math.max(...T.map((q) => distToLine(q, res.line))) : Infinity;
    check(`side-view snap ${name} (rendered, one tap): from 'snap', the baseline's centre line within 1 px`, res.ok && res.from === 'snap' && res.need === null && res.why === null && off <= 1, `${res.from}, ${off.toFixed(2)} px`);
  }
  // The second, wider look: a finger 5.5 mm beside the line, and a low lens,
  // where the line toward the phone is as wide as the first look's window. The
  // low picture is painted (a white 10 cm band on a plain court, the renderer
  // takes 0.3 s): what counts there is the band's width in it.
  const low = tossCamera({ D: 5.5, Hc: 0.7, pitch: 0 }), painted = new Uint8ClampedArray(PW * PH * 4).fill(255);
  const pl = low.atSize(PW, PH), groundY = (x, y) => { const d = pl.ray(x, y); return pl.C[1] - d[1] * pl.C[2] / d[2]; };
  for (let y = 0; y < PH; y++) {
    const Y0 = groundY(0, y + 0.5), dY = (groundY(PW, y + 0.5) - Y0) / PW; // (linear along a row: the camera is level)
    for (let x = 0; x < PW; x++) {
      let w = 0; // two samples a pixel, across the line
      if (y >= PH / 2) for (const sx of [0.25, 0.75]) if (Math.abs(Y0 + dY * (x + sx) - BASELINE_MID) < 0.05) w += 0.5;
      const n = NOISE[(y * PW + x) & 0xffff], o = (y * PW + x) * 4;
      painted[o] = 60 + 175 * w + n; painted[o + 1] = 95 + 140 * w + n; painted[o + 2] = 130 + 105 * w + n;
    }
  }
  for (const [name, cam, rgba, dx] of [['REC', tossCamera('REC'), frameOf(picture('REC'), 0), [-55, 55]], ['the lens at 0.7 m (5.5 m away)', low, painted, [-30, 0, 30]]]) {
    const T = truthLine(cam);
    const got = dx.map((d) => {
      const r = new TossPipeline({ fps: 60 }).setup({ W: cam.W, H: cam.H, frame: { rgba, w: PW, h: PH }, taps: [{ x: T[0][0] + d, y: T[0][1] }], courtSide: cam.courtSide, sensor: sensorFromCamera(cam), hfov: cam.fovLong });
      return { d, from: r.from, off: r.line ? Math.max(...T.map((q) => distToLine(q, r.line))) : Infinity };
    });
    check(`side-view snap, ${name}: a tap ${dx.includes(0) ? 'on the line and ' : ''}${Math.max(...dx)} px beside it finds the centre line within 1 px`,
      got.every((g) => g.from === 'snap' && g.off <= 1), got.map((g) => `${g.d}: ${g.from} ${g.off.toFixed(2)} px`).join(', '));
  }
  // Sun and shade beside the line and across it. A strip of sun is as straight
  // and as bright as the line itself, and a half-lit line's middle lies in its
  // lit half: by brightness alone the line was more than 2.5 cm off in 6 of
  // these 32 (up to 20 cm).
  {
    const N = 16, r = rng(11), side = () => (r() < 0.5 ? -1 : 1), turn = (a) => (r() - 0.5) * a;
    const LIGHT = {
      'a strip of sun beside it': () => [{ off: side() * r.range(30, 50), width: r.range(14, 26), turn: turn(0.35) }],
      'sun through a tree': () => Array.from({ length: 6 }, () => ({ off: r.range(-150, 150), width: r.range(10, 60), turn: turn(1.6) })),
    };
    for (const [label, strips] of Object.entries(LIGHT)) {
      const off = [];
      for (let i = 0; i < N; i++) {
        const cam = tossCamera(['REC', 'TILT'][i % 2]), T = truthLine(cam), d = r.range(0.35, 0.55);
        const rgba = shaded(frameOf(picture(['REC', 'TILT'][i % 2]), 0), cam, strips(), i % 4 < 2 ? [d, d, d] : [0.93 * d, d, 1.15 * d]); // (half of them the blue shade of a clear sky)
        const res = new TossPipeline({ fps: 60 }).setup({ W: cam.W, H: cam.H, frame: { rgba, w: PW, h: PH }, taps: [toXY(T[0])], courtSide: cam.courtSide, sensor: sensorFromCamera(cam), hfov: cam.fovLong });
        off.push(res.from === 'snap' ? 100 * distToLine(T[0], res.line) * cam.D / cam.f : Infinity);
      }
      off.sort((a, b) => a - b);
      check(`side-view snap, ${label} (${N} pictures): the line within 2.5 cm at the spot`, off[N - 1] < 2.5, `median ${off[N >> 1].toFixed(1)}, most ${off[N - 1].toFixed(1)} cm, over 2.5 cm ${off.filter((v) => v > 2.5).length}, not found ${off.filter((v) => v === Infinity).length}`);
    }
  }
  const cam = tossCamera('REC');
  const T = truthLine(cam);
  const base = { W: cam.W, H: cam.H, courtSide: cam.courtSide, sensor: sensorFromCamera(cam), hfov: cam.fovLong };
  const pipe = new TossPipeline({ fps: 60 });
  const two = pipe.setup({ ...base, taps: T.map(toXY) });
  check(`setup: two taps give { ok, from 'taps', need null, why null } and the taps as the line`, two.ok && two.from === 'taps' && two.need === null && two.why === null && two.line[1].x === T[1][0] && pipe.calib.from === 'taps', JSON.stringify(two).slice(0, 80));
  const gray = new Uint8ClampedArray(PW * PH * 4).fill(128);
  const one = pipe.setup({ ...base, frame: { rgba: gray, w: PW, h: PH }, taps: [toXY(T[0])] });
  check(`setup: one tap and no line in the frame gives { ok, from 'one-tap', need 'tap2', why 'noLine' }, straight up the picture when level`, one.ok && one.from === 'one-tap' && one.need === 'tap2' && one.why === 'noLine' && Math.abs(one.line[1].x - one.line[0].x) < 1e-6 && one.line[1].y < one.line[0].y, `${one.from}/${one.need}/${one.why}`);
  // the one-tap line is the picture's vertical through the tap (sensor convention: TILT pitched, ROLL rolled)
  for (const name of ['TILT', 'ROLL']) {
    const c = tossCamera(name);
    const G0 = [c.footX, BASELINE_MID, 0], q0 = c.project(G0), q1 = c.project([G0[0], G0[1], 1.0]);
    const r = new TossPipeline().setup({ W: c.W, H: c.H, taps: [toXY(q0)], sensor: sensorFromCamera(c), hfov: c.fovLong });
    check(`setup: the one-tap line on ${name} is the world's vertical through the tap (within 0.1 px 1 m up)`, r.from === 'one-tap' && distToLine(q1, r.line) < 0.1, `${distToLine(q1, r.line).toFixed(3)} px`);
  }
  const offP = pipe.setup({ ...base, taps: [{ x: -3, y: 1000 }] });
  check(`setup: a tap off the picture gives { ok false, why 'offPicture' } and nulls`, offP.ok === false && offP.why === 'offPicture' && offP.line === null && offP.from === null && offP.need === null, JSON.stringify(offP));
  // (level: the horizon is the picture's middle row, 640)
  const sky = [[{ x: 280, y: 500 }], [toXY(T[0]), { x: 300, y: 630 }]].map((taps) => pipe.setup({ ...base, taps }));
  check(`setup: a tap above the horizon, alone or as the second, gives { ok false, why 'noLine' } and nulls`, sky.every((q) => q.ok === false && q.why === 'noLine' && q.line === null && q.from === null && q.need === null), JSON.stringify(sky));
  const size = pipe.setup({ ...base, frame: { rgba: new Uint8ClampedArray(PW * 600 * 4), w: PW, h: 600 }, taps: [toXY(T[0])] });
  check(`setup: a frame of another shape gives { ok false, why 'size' } and nulls`, size.ok === false && size.why === 'size' && size.line === null && size.from === null && size.need === null, JSON.stringify(size));
});

// ---- the line watch -----------------------------------------------------------------------

// The true centres of the balls of a session in a picture (as toss-events.js
// feeds them), a ball still for 0.6 s left out (the background median has it).
function idealCands(sess, pc, t, still) {
  const out = [];
  const spec = sess.frameSpec(t, 1e-4, pc);
  for (const b of spec.truth) {
    if (!b.q || b.vis < 0.5) continue;
    const [x, y, d] = b.q;
    if (x < 0 || x >= PW || y < 0 || y >= PH) continue;
    const hist = still.get(b.id) || [];
    hist.push({ t, x, y });
    while (hist.length && hist[0].t < t - 0.6) hist.shift();
    still.set(b.id, hist);
    if (hist.length > 5 && hist.every((p) => Math.hypot(p.x - x, p.y - y) < 0.5)) continue;
    const rr = pc.f * BALL_R / d;
    out.push({ x, y, r: rr, area: Math.PI * rr * rr, cover: 1 });
  }
  return out;
}

// A session at a frame a second, one in two (`step` s) of them rendered: the
// line watch looks every 2 s, and the detector is not asked (the balls are
// `ideal`'s). The set-up (one tap, snapped; lens height 1.5 m) is on the first.
// o: { pic0, move: { at, pic }, prims(t), setup, reading(t) (once a second,
// after the frame at t), at(pipe, t) (after the frame), ideal: { sess, from }
// (60 fps of the session's true centres from `from` on), until,
// light(rgba, t, cam): the frame in another light (shaded) }
function watchRun(o) {
  const cam = o.pic0.cam, T = truthLine(cam), { w, h } = o.pic0.roi;
  const pipe = new TossPipeline({ fps: 60 });
  const events = [];
  let cur = [], setupRes = null;
  const still = new Map();
  for (let k = 0; k / 60 <= o.until; k++) {
    const t = k / 60, second = k % 60 === 0, rendered = k % (60 * (o.step ?? 2)) === 0;
    if (!second && !(o.ideal && t >= o.ideal.from)) continue;
    const pic = o.move && t >= o.move.at ? o.move.pic : o.pic0;
    let rgba = rendered ? frameOf(pic, t, o.prims ? o.prims(t) : []) : null;
    if (rgba && o.light) rgba = o.light(rgba, t, pic.cam);
    if (k === 0) {
      setupRes = pipe.setup({ W: cam.W, H: cam.H, frame: { rgba, w, h }, taps: [toXY(T[0])], courtSide: cam.courtSide, sensor: sensorFromCamera(cam), hfov: cam.fovLong, lensHeight: 1.5, ...o.setup });
      pipe.detector.process = () => cur;
    }
    if (o.ideal) cur = t >= o.ideal.from ? idealCands(o.ideal.sess, pic.pc, t, still) : [];
    const r = pipe.process(t, rgba, w, h, { trusted: true });
    for (const e of r.events) events.push({ ...e, at: t });
    if (o.at) o.at(pipe, t);
    if (second && o.reading) { const s = o.reading(t); if (s) pipe.setSensor(s); }
  }
  ALL.push(...events);
  const line = events.filter((e) => e.type === 'toss-calib' && e.from === 'line');
  return { pipe, events, line, setupRes };
}
const fmtLine = (L) => L.map((e) => `${e.ok}/${e.why}@${e.at.toFixed(1)}`).join(' ') || 'none';

section('line watch', () => {
  const rec = tossCamera('REC');
  const p0 = picture('REC', rec);
  const at = 2.05; // just after the check at 2 s
  // a drop after the move (true centres), to see what a stop does to it
  const dropSess = makeTossSession(rng(7), { cam: rec, aim: false, trials: [{ ...calDrop, at: 9 }] });
  const moves = [
    ['a 0.5 deg turn', 'turn0.5', { dyaw: 0.5 }, true],
    ['a 1 deg turn', 'turn1', { dyaw: 1 }, false],
    ['a 3 deg turn', 'turn3', { dyaw: 3 }, false],
    ['a 10 cm push toward the net', 'push10', { push: 0.1 }, false],
    ['a 25 cm push toward the net', 'push25', { push: 0.25 }, false],
  ];
  for (const [label, name, mv, follow] of moves) {
    const pic = picture(name, rec.moved(mv), 'REC');
    const armedBefore = name === 'push10';
    const { line, events, setupRes } = watchRun({
      pic0: p0, move: { at, pic }, until: 12, ideal: follow ? null : { sess: dropSess, from: 6.5 },
      // the app asked for a drop just before the stop: the first-drop rule is armed
      at: armedBefore ? (pipe, t) => { if (Math.abs(t - 4) < 1e-9) pipe.remeasureHeight(); } : null,
    });
    const want = follow ? true : false;
    const ok1 = setupRes.from === 'snap' && line.length === 1 && line[0].ok === want && line[0].why === 'moved' && line[0].at - at <= 4.5;
    check(`line watch: ${label} is ${follow ? 'followed (ok true)' : 'stopped (ok false)'} within 4.5 s`, ok1, fmtLine(line));
    if (!follow) {
      const after = events.filter((e) => e.at > line[0]?.at);
      const serve = after.filter((e) => e.type === 'toss' || e.type === 'toss-unmeasured');
      check(`line watch: after ${label}'s stop a drop gives 'moved' and no toss-calib${armedBefore ? ' (remeasureHeight() just before the stop)' : ''}`, serve.length === 1 && serve[0].why === 'moved' && !after.some((e) => e.type === 'toss-calib'), after.map(fmtE).join('; ') || 'none');
    }
  }
  // the sensor reports a 3 deg roll that came just after a check: a 1 s mean
  // gives half of it first, then all of it every second after
  {
    const tb = 2.5, rolled = rec.moved({ droll: 3 });
    const pic = picture('roll3', rolled, 'REC');
    const s0 = sensorFromCamera(rec), s1 = sensorFromCamera(rolled);
    const { line, pipe } = watchRun({
      pic0: p0, move: { at: tb, pic }, until: 10,
      reading: (t) => { const w = Math.min(1, Math.max(0, t - tb)); return { pitch: s0.pitch, roll: s0.roll + w * (s1.roll - s0.roll) }; },
    });
    check(`line watch: a 3 deg roll the sensor reports (a 1 s mean, half first) gives no line-watch event`, line.length === 0 && Math.abs(pipe.calib.roll - s1.roll) < 0.01, `${fmtLine(line)}; calib roll ${pipe.calib.roll.toFixed(2)}`);
  }
  // no sensor, the camera rolled 3 deg since before the set-up: the flights
  // refine the roll belief from 0 to the true roll on frames that did not move
  {
    const rolled = tossCamera({ roll: 3 });
    const pic = picture('roll3still', rolled, 'REC');
    const sess = makeTossSession(rng(9), { cam: rolled, aim: false, trials: [{ kind: 'hit', dribbles: 0, at: 3 }, { kind: 'hit', dribbles: 0, at: 6.5 }, { kind: 'hit', dribbles: 0, at: 10 }] });
    const { line, pipe } = watchRun({ pic0: pic, until: 13, step: 1, setup: { sensor: null }, ideal: { sess, from: 0 } });
    const c = pipe.calib;
    check(`line watch: no sensor, a camera rolled 3 deg since before the set-up, the belief refined by flights: no line-watch event`, line.length === 0 && c.rollFrom === 'flights' && Math.abs(c.roll - sensorFromCamera(rolled).roll) < 0.2, `${fmtLine(line)}; roll ${c.roll.toFixed(2)} (${c.rollFrom})`);
  }
  // the server at rest, d [x, y] m from the spot
  const rest = makeTrial(rng(4), makeServer({ footX: rec.footX, footY: BASELINE_MID, side: rec.side }), { kind: 'hit', dribbles: 0, t0: 100, Yr: 0.5, apexY: 0.6, aim: false }).primsAt(99);
  const by = (p, d) => [p[0] + d[0], p[1] + d[1], p[2]];
  const bodyAt = (d) => rest.map((p) => ({ ...p, a: by(p.a, d), ...(p.b ? { b: by(p.b, d) } : {}) }));
  // a player standing on the line, walking across it, then 2 m along it to a farther spot
  {
    const lerp = (a, b, u) => a + (b - a) * Math.min(1, Math.max(0, u));
    const offAt = (t) => {
      if (t < 4) return [0, 0];
      if (t < 6) return [0, t < 5 ? lerp(0, 0.7, t - 4) : lerp(0.7, -0.7, t - 5)];
      return [lerp(0, -rec.side * 2, (t - 6) / 3), lerp(-0.7, 0, (t - 6) / 3)];
    };
    const { line } = watchRun({ pic0: p0, until: 12, prims: (t) => (t < 0.5 ? [] : bodyAt(offAt(t))) });
    check(`line watch: a player standing on the line, walking across it and 2 m along it: no line-watch event`, line.length === 0, fmtLine(line));
  }
  // the phone tilted up 12 deg: the tap near the bottom, the watched line runs
  // up the picture behind the legs (in white trousers) of the server standing
  // on it; a 3 deg turn is seen once the server has left
  {
    const up = rec.moved({ dpitch: 12 });
    const pic = picture('up12', up, 'REC'), turned = picture('up12turn3', up.moved({ dyaw: 3 }), 'REC');
    const trousers = bodyAt([0, 0.2]).map((p) => (p.kind === 'capsule' && p.a[2] < 0.1 ? { ...p, r: 0.075, col: [232, 232, 230] } : p));
    const { line, setupRes, pipe } = watchRun({ pic0: pic, move: { at: 5, pic: turned }, until: 8, prims: (t) => (t < 0.5 || t > 5 ? [] : trousers) });
    check(`line watch: a phone tilted up 12 deg, the server in white trousers standing on the line: no line-watch event, a 3 deg turn stops it`, setupRes.from === 'snap' && line.length === 1 && !line[0].ok && line[0].at > 5, `${setupRes.from} ${fmtLine(line)}`);
    // Somebody stands beside the spot while it is tapped (the search runs up the
    // picture through the legs): a leg is as white as the line in trousers, half
    // as white when bare, but it does not widen toward the phone as the line does.
    // On its side the phone sees a leg that stands on the line run into it: there
    // brightness finds the line, and keeps the word.
    const land = tossCamera('LAND'), wide = picture('land', land, null, PH, PW);
    const bare = { col: [240, 205, 186] }, white = { col: [232, 232, 230], r: 0.075 };
    const places = [[pic, bare, 0, 0.14], [pic, white, 0, 0.44], [wide, bare, 0, 0.46], [wide, white, 0.3, 0.33]];
    const got = places.map(([pi, leg, dx, dy]) => {
      const c = pi.cam, T = truthLine(c), prims = bodyAt([dx, dy]).map((p) => (p.kind === 'capsule' && p.a[2] < 0.1 ? { ...p, ...leg } : p));
      const res = new TossPipeline({ fps: 60 }).setup({ W: c.W, H: c.H, frame: { rgba: frameOf(pi, 0, prims), w: pi.roi.w, h: pi.roi.h }, taps: [toXY(T[0])], courtSide: c.courtSide, sensor: sensorFromCamera(c), hfov: c.fovLong });
      return { at: `${pi.name} ${dx}/${dy}`, cm: res.from === 'snap' ? 100 * distToLine(T[0], res.line) * c.D / c.f : Infinity };
    });
    check(`side-view snap, a phone tilted up 12 deg or in landscape, a leg beside the line or on it: the line within 1.5 cm at the spot`, got.every((g) => g.cm < 1.5), got.filter((g) => !(g.cm < 1.5)).map((g) => `${g.at} m: ${g.cm.toFixed(1)} cm`).join(', '));
    // The server's leg hides the line, and a black post stands behind him: as
    // colourless as the line and about as wide, it was taken for the line moved
    // there, though the phone had not. (It is darker than the court beside it, or
    // hardly brighter in dark grey.)
    {
      const x = land.footX + 0.8, y = BASELINE_MID - 1.1;
      const runs = [[[34, 34, 38], 8], [[97, 99, 103], 4]].map(([col, until]) => {
        const post = { kind: 'capsule', a: [x, y, 0.02], b: [x, y, 1], r: 0.035, col };
        return watchRun({ pic0: wide, move: { at: 5, pic: picture('land3', land.moved({ dyaw: 3 }), 'land', PH, PW) }, until, prims: (t) => (t < 0.5 ? [] : t < 5 ? [...bodyAt([0, -0.06]), post] : [post]) });
      });
      check(`line watch: in landscape, the server's leg over the line and a black or a dark grey post behind him: no line-watch event`, runs.every(({ line, setupRes }) => setupRes.from === 'snap' && !line.some((e) => e.at < 5)), runs.map(({ line, setupRes }) => `${setupRes.from} ${fmtLine(line)}`).join(' | '));
      check(`line watch: and a 3 deg turn there stops it`, runs[0].line.some((e) => !e.ok && e.at > 5), fmtLine(runs[0].line));
    }
    // (the horizon is low in this picture: a line snapped up past it gave no front/back at all)
    const onGround = (q) => { const c = pipe.cal, [x, y] = c.rect().to(q[0], q[1]), k = c.Hc / (y - c.cy); return [(x - c.cx) * k, c.Hc, c.f * k]; };
    const off = [-0.6, 0, 0.6].map((u) => pipe.cal.frontBack(onGround(up.project([up.footX + u, BASELINE_MID, 0]))));
    check(`setup: a phone tilted up 12 deg: the snapped line's front/back is 0 (within 5 mm) at the spot and 0.6 m nearer and farther`, off.every((v) => v !== null && Math.abs(v) < 0.005), off.map((v) => (v === null ? 'null' : cm(v))).join(', '));
  }
  // a leg beside the covered line is a straight bright band too, of another
  // colour or, in white trousers, of another width: the line narrows with distance
  {
    const PIC = [70, 100, 150], WHITE = [230, 230, 230], q = [[180, 610], [180, 330]], own = { tint: [1, 0.15], width: [12, 5] };
    const shape = (rgba, mid, width, y0, y1, c) => {
      for (let y = y0; y < y1; y++) {
        const r = width(y) / 2;
        for (let x = Math.max(0, Math.floor(mid - r) - 1); x < Math.min(PW, mid + r + 1); x++) {
          const cover = Math.min(1, Math.max(0, r + 0.5 - Math.abs(x + 0.5 - mid)));
          for (let i = 0; i < 3; i++) { const o = 4 * (y * PW + x) + i; rgba[o] += cover * (c[i] - rgba[o]); }
        }
      }
    };
    const narrowing = (y) => 12 - 7 * (610 - y) / 280;
    const scene = (leg, hidden) => {
      const rgba = new Uint8ClampedArray(PW * PH * 4); shape(rgba, PW / 2, () => 2 * PW, 0, PH, PIC);
      shape(rgba, 180.5, narrowing, 320, hidden ? 380 : 620, WHITE);
      shape(rgba, 199.5, () => leg.w, 320, 620, leg.c);
      return { data: rgba, width: PW, height: PH };
    };
    const at = (sn) => (sn ? sn.a[0].toFixed(1) : 'none');
    for (const [name, leg, opt] of [['bare', { w: 11, c: [206, 160, 128] }, { tint: own.tint }], ['white trousers', { w: 14, c: WHITE }, { width: own.width }]]) {
      const look = (img, o) => snapSideLine(img, ...q, { radius: 30, ...o });
      const hidden = scene(leg, true), any = look(hidden, {}), none = look(hidden, opt), line = look(scene(leg, false), own);
      check(`snapSideLine: a leg (${name}) beside the covered line is no line of its ${opt.tint ? 'colour' : 'width'}, and the line itself is`,
        Math.abs(any?.a[0] - 199.5) < 0.1 && none === null && Math.abs(line?.a[0] - 180.5) < 0.1 && Math.abs(line.tint - 1) < 0.01 && Math.abs(line.width[0] - 12) < 1 && Math.abs(line.width[1] - 5) < 1,
        `${at(any)}, ${at(none)}, ${at(line)} width ${line?.width.map((v) => v.toFixed(1))}`);
    }
  }
  // Sun and shade that wander over the line draw its brightness aside: under the
  // edge of a shadow it was "found" elsewhere and followed, and a 3 deg turn
  // under that edge or a strip of sun was missed.
  {
    const still = [], turned = [];
    for (const { off, v, turn, width, dark } of [
      { off: 5035, v: -2.2, turn: -0.11, width: 10000, dark: [0.49, 0.53, 0.61] }, // (the blue shade of a clear sky)
      { off: -41, v: 2, turn: -0.05, width: 20, dark: [0.37, 0.37, 0.37] },
    ]) {
      const light = (rgba, t, cam) => shaded(rgba, cam, [{ off: off + v * t, width, turn }], dark);
      still.push(watchRun({ pic0: p0, until: 20, light }).line);
      turned.push(watchRun({ pic0: p0, move: { at: 9, pic: picture('turn3', rec.moved({ dyaw: 3 }), 'REC') }, until: 17, light }).line);
    }
    check(`line watch: a shadow's edge or a strip of sun wandering over the line (20 s each): no line-watch event`, still.every((l) => l.length === 0), still.map(fmtLine).join(' | '));
    check(`line watch: and a 3 deg turn under them stops it within 7 s`, turned.every((l) => l.length === 1 && !l[0].ok && l[0].at > 9 && l[0].at <= 16), turned.map(fmtLine).join(' | '));
  }
  // A washed-out picture leaves a line hardly brighter than the court, and an old
  // grey line can be darker than it: a turned phone is noticed all the same. (The
  // edge of a shadow lies along the old line at the set-up.)
  {
    const washed = (a) => { for (let o = 0; o < a.length; o++) a[o] *= 2.5; return a; };
    const old = (a, t, cam) => {
      for (let o = 0; o < a.length; o += 4) { // the whiter, the darker: the line 0.9 times as bright as the court
        const k = 1 - 1.2 * Math.max(0, Math.min(a[o], a[o + 1], a[o + 2]) / Math.max(1, a[o], a[o + 1], a[o + 2]) - 0.4);
        a[o] *= k; a[o + 1] *= k; a[o + 2] *= k;
      }
      return t < 1 ? shaded(a, cam, [{ off: 2484, width: 5000, turn: 0 }], [0.45, 0.48, 0.55]) : a;
    };
    for (const [name, light] of [['a washed-out picture', washed], ['an old line darker than the court', old]]) {
      const { line, setupRes } = watchRun({ pic0: p0, move: { at, pic: picture('turn3', rec.moved({ dyaw: 3 }), 'REC') }, until: 6.5, light });
      check(`line watch: ${name}: a 3 deg turn stops it within 4.5 s`, setupRes.from === 'snap' && line.length === 1 && !line[0].ok && line[0].at - at <= 4.5, `${setupRes.from} ${fmtLine(line)}`);
    }
  }
  // On a court that fills more of the picture than the ground beside it, and is
  // the darker or more colourful of the two, that ground lies above the level at
  // which a band ends: it melted with the line into one, and a moved phone was
  // never noticed.
  for (const [name, surround] of [['light green', [108, 147, 92]], ['dark green', [62, 95, 75]]]) {
    const on = (from) => repainted(`${from}, ${name}`, from, { surround });
    const got = ['turn3', 'push25'].map((mv) => watchRun({ pic0: on('REC'), move: { at, pic: on(mv) }, until: 6.5 }));
    check(`line watch: a blue court with a ${name} surround: a 3 deg turn and a 25 cm push stop it within 4.5 s`, got.every(({ setupRes, line }) => setupRes.from === 'snap' && line.length === 1 && !line[0].ok && line[0].at - at <= 4.5), got.map(({ line }) => fmtLine(line)).join(' | '));
  }
  // On its side the phone sees the server's front leg cover one side of the line:
  // the middle of what is left of it is not the line's.
  {
    const { setupRes, line } = watchRun({ pic0: repainted('land, light green', 'land', { surround: [108, 147, 92] }), until: 5, prims: (t) => (t < 0.5 ? [] : bodyAt([0, 0.05])) });
    check('line watch: in landscape, a leg over one side of the line, a light green surround: no line-watch event', setupRes.from === 'snap' && line.length === 0, `${setupRes.from} ${fmtLine(line)}`);
  }
  // The line not seen in its place for 12 s (6 looks or more): said once, and again
  // only after it was back for three looks in a row and 5 min after the last time.
  // (Small pictures, and frames only when the watch looks: what counts is the count.)
  {
    const on = quartered('REC'), off = repainted('REC, quarter, no line', on.name, { line: COURTS.blue.court }), turned = quartered('turn3'), pushed = quartered('push10'), { w, h } = on.roi;
    const watch = (setup = {}) => {
      const pipe = new TossPipeline({ fps: 60 });
      pipe.setup({ W: rec.W, H: rec.H, frame: { rgba: frameOf(on, 0), w, h }, taps: [toXY(truthLine(rec)[0])], courtSide: rec.courtSide, sensor: sensorFromCamera(rec), hfov: rec.fovLong, lensHeight: 1.5, ...setup });
      pipe.detector.process = () => [];
      let t = 0;
      // the looks of a word (. the line in place, - none, < the phone turned, >
      // pushed), and what they say: ! not seen, m moved
      return {
        pipe, wait: (s) => { t += s; },
        look: (word) => [...word].map((c) => {
          t += 2;
          const ev = pipe.process(t, frameOf({ '.': on, '-': off, '<': turned, '>': pushed }[c], t), w, h, { trusted: true }).events.filter((e) => e.from === 'line');
          ALL.push(...ev);
          return ev.length === 0 ? c : ev.length === 1 && ev[0].ok && ev[0].why === 'unseen' ? '!' : ev.length === 1 && !ev[0].ok && ev[0].why === 'moved' ? 'm' : '?';
        }).join(''),
      };
    };
    const a = watch(), first = a.look('.------.') + a.look('.-------'), before = JSON.stringify(a.pipe.calib.line);
    check("line watch: the line not in its place on 6 looks within 10 s: nothing; on 7 in 12 s: 'unseen'", first === '.------..------!', first);
    const away = a.look('-') + (a.wait(300), a.look('-')) + a.look('..-------');
    check("line watch: 'unseen' does not come again while the line stays away, nor when it was back for two looks", away === '--..-------', away);
    const again = a.look('...-------') + a.look('...-------');
    check("line watch: 'unseen' comes again once the line was back for three looks, but not within 5 min", again === '...------!...-------', again);
    check("line watch: 'unseen' leaves the measuring and the line as they are", a.pipe.calib.ready && JSON.stringify(a.pipe.calib.line) === before);
    const b = watch().look('.<><><><>');
    check("line watch: a line seen elsewhere, each time in another place: 'unseen' too", b === '.<><><>!>', b);
    const c = watch().look('.<<-------'), d = watch({ taps: truthLine(rec).map(toXY) }).look('-------');
    check("line watch: after a stop, and with a two-tap set-up, no 'unseen'", c === '.<m-------' && d === '-------', `${c} ${d}`);
  }
  // a two-tap set-up is not watched
  {
    const T = truthLine(rec);
    const { line } = watchRun({ pic0: p0, move: { at, pic: picture('turn3', rec.moved({ dyaw: 3 }), 'REC') }, until: 8, setup: { taps: T.map(toXY) } });
    check(`line watch: a two-tap set-up gives no line-watch event (a 3 deg turn)`, line.length === 0, fmtLine(line));
  }
});

// ---- the Hc sources --------------------------------------------------------------------

const fmtC = (c) => c.map((e) => `${e.from}/${e.ok}/n${e.n}/${e.prev ? `${e.prev.from} ${e.prev.Hc.toFixed(3)}` : 'null'}/${e.why}/${e.Hc === null ? '-' : e.Hc.toFixed(3)}`).join(' ') || 'none';
const unitCalib = (sensor = { pitch: 0, roll: 0 }) => new TossCalib({ W: 720, H: 1280, f: focalFor(720, 1280, 66), line: [[300, 970], [302, 1100]], tap: [300, 970], from: 'taps', courtSide: 1, sensor });

section('Hc sources', () => {
  const cam = tossCamera('REC'), s = sensorFromCamera(cam);
  const two = truthLine(cam).map(toXY);
  // an entered value and a prior, each replaced outright by the first good drop
  for (const [label, setup, was] of [['entered', { lensHeight: 1.62 }, 1.62], ['prior', { prior: { Hc: 1.42, sdHc: 0.03, pitch: s.pitch, roll: s.roll, at: 0 } }, 1.42]]) {
    const { out } = measured({ cam: 'REC', fps: 30, sigma: 0.5, setup, sess: { trials: [calDrop] } });
    const c = calibEvents(out), d = c[1], sv = serveEvents(out);
    const ok = c.length === 2 && c[0].from === label && c[0].ok && c[0].n === 0 && c[0].prev === null && c[0].Hc === was
      && d.from === 'drop' && d.ok && d.n === 1 && d.prev && d.prev.from === label && d.prev.Hc === was && Math.abs(d.Hc - 1.5) < 0.015
      && sv.length === 1 && sv[0].kind === 'drop';
    check(`Hc sources: ${label === 'entered' ? 'an entered value' : 'a prior'} replaced outright by the first good drop (prev ${label}, n 1), which gives its serve event too`, ok, `${fmtC(c)}; ${sv.map(fmtE).join(', ')}`);
  }
  // a single value 6 cm off is kept out until a second one agrees
  {
    const c = unitCalib();
    c.addHeight(1.500, 0.005); c.addHeight(1.506, 0.005);
    const hc = c.Hc, a = c.addHeight(hc + 0.06, 0.005), out = !a.used && c.Hc === hc && c.n === 2;
    const b = c.addHeight(hc + 0.065, 0.005);
    check(`Hc sources: a value 6 cm off is kept out until a second agrees within 3 cm; the two then replace the old`, out && b.used && b.replaced && c.n === 2 && Math.abs(c.Hc - (hc + 0.0625)) < 1e-9, `${c.Hc.toFixed(4)}, n ${c.n}`);
  }
  // remeasureHeight() re-arms the first-drop rule
  {
    const p = new TossPipeline();
    p.setup({ W: cam.W, H: cam.H, taps: two, sensor: s, hfov: cam.fovLong });
    p.cal.addHeight(1.50, 0.005); p.cal.addHeight(1.51, 0.005);
    const before = p.cal.armed;
    p.remeasureHeight();
    const r = p.cal.addHeight(1.70, 0.005);
    check(`Hc sources: remeasureHeight() re-arms: the next value replaces Hc outright (n 1)`, before === false && r.replaced && p.cal.n === 1 && p.cal.Hc === 1.7, `armed before ${before}, n ${p.cal.n}, Hc ${p.cal.Hc}`);
  }
  // a sensor change of more than 1 deg held for 2 s re-arms it, one reading of it does not
  {
    const p = new TossPipeline();
    p.setup({ W: cam.W, H: cam.H, taps: two, sensor: s, hfov: cam.fovLong, lensHeight: 1.5 });
    p.detector.process = () => [];
    p.cal.addHeight(1.5, 0.005); // a measured value: the rule is no longer armed
    const armed = {};
    for (let t = 0.5; t <= 9; t += 0.5) {
      p.process(t, null, PW, PH, { trusted: true });
      if (Number.isInteger(t)) p.setSensor({ pitch: s.pitch, roll: s.roll + (t === 3 || t >= 6 ? 1.5 : 0) });
      armed[t] = p.cal.armed;
    }
    check(`Hc sources: a 1.5 deg sensor change held 2 s re-arms the first-drop rule; one reading of it does not`, armed[5.5] === false && armed[7.5] === false && armed[8] === true, `armed at 5.5 ${armed[5.5]}, 7.5 ${armed[7.5]}, 8 ${armed[8]}`);
  }
  // a hold in progress keeps its seconds across a resetState() after which the times start again
  {
    const p = new TossPipeline();
    p.setup({ W: cam.W, H: cam.H, taps: two, sensor: s, hfov: cam.fovLong, lensHeight: 1.5 });
    p.detector.process = () => [];
    p.cal.addHeight(1.5, 0.005);
    let armedAt = null;
    for (let t = 0.5; t <= 9; t += 0.5) {
      if (t === 4.5) p.resetState();
      p.process(t < 4.5 ? t + 300 : t - 4.4, null, PW, PH, { trusted: true });
      if (Number.isInteger(t)) p.setSensor({ pitch: s.pitch, roll: s.roll + (t >= 3 ? 1.5 : 0) });
      if (armedAt === null && p.cal.armed) armedAt = t;
    }
    // 1 s held before the jump (readings at 3 and 4), 1 s after it (5 and 6)
    check(`Hc sources: a sensor change held 1 s before a resetState() and 1 s after it re-arms the first-drop rule`, armedAt === 6, `armed at ${armedAt}`);
  }
  // two flights in a row off the roll belief that agree re-arm it; one gusty flight does not
  {
    const c = unitCalib();
    c.addRoll(0.02, 0.05); c.addRoll(-0.01, 0.05);
    const gust = c.addRoll(1.2, 0.05), back = c.addRoll(0.0, 0.05);
    const j1 = c.addRoll(1.5, 0.05), j2 = c.addRoll(1.45, 0.05);
    check(`Hc sources: one gusty flight neither moves the roll belief nor re-arms; two agreeing flights 1.5 deg off do (TossCalib)`, !gust.accepted && !gust.jump && back.accepted && !back.jump && !j1.accepted && !j1.jump && j2.accepted && j2.jump && Math.abs(c.roll - 1.475) < 0.05, `roll ${c.roll.toFixed(3)}`);
    const armedAfter = [];
    measured({
      cam: 'REC', fps: 60, sigma: 0.5, bump: { at: 4.2, droll: 2 },
      sess: { trials: [calDrop, { kind: 'hit', dribbles: 0, at: 5.5 }, { kind: 'hit', dribbles: 0, at: 8.5 }] },
      onPipe: (p) => { const d = p._decide.bind(p); p._decide = (...a) => { d(...a); armedAfter.push(p.cal.armed); }; },
    });
    check(`Hc sources: after a 2 deg roll bump (no readings) the first flight does not re-arm, the second agreeing one does`, armedAfter.join() === 'false,false,true', armedAfter.join());
  }
  // once calibrated: a dribbled hit (3 caught dribbles) and a drop with its bounce hidden give no toss-calib
  {
    const { out } = measured({
      cam: 'REC', fps: 30, sigma: 0.5,
      sess: { trials: [calDrop, { kind: 'hit', dribbles: 3 }, { kind: 'drop', dribbles: 0, apexY: 0.2 }] },
      hide: (t, b, sess) => b.id === 2 && t > sess.trials[2].truth.bounce.t - 0.12,
    });
    const c = calibEvents(out), sv = serveEvents(out);
    check(`Hc sources: after the calibration a hit with 3 caught dribbles and a drop with its bounce hidden give no toss-calib (each its serve event)`, c.length === 1 && c[0].from === 'drop' && sv.length === 2 && sv[1].kind === 'drop', `${fmtC(c)}; ${sv.map(fmtE).join(', ')}`);
  }
});

// ---- the contact estimators and the release ------------------------------------------------

section('contact estimators', () => {
  const P = 1 / 60;
  const hit = { kind: 'hit', dribbles: 0, dtc: 0.15, apexY: 0.4, speed: 45 };
  let shown = false;
  const { rows } = measured({
    cam: 'REC', fps: 60, sigma: 0.5, sess: { trials: [calDrop, hit, hit, hit] },
    // trial 2: the hit ball on its first visible frame after the contact only; trial 3: never
    hide: (t, b, sess) => {
      if (b.id === 3) return t > sess.trials[3].tE;
      if (b.id !== 2 || t <= sess.trials[2].tE) return false;
      if (!shown) { shown = true; return false; }
      return true;
    },
  });
  for (const [i, from, what] of [[1, 'extrapolated', '2 or more hit sightings: within half a period'], [2, 'gap', 'one sighting: within half the span from the last free point to it'], [3, 'track-end', 'none: within a period']]) {
    const e = eventOf(rows, i), T = rows[i].T;
    const dt = e && e.contact ? e.contact.t - T.contact.t : NaN;
    let tol = i === 1 ? P / 2 : P;
    if (i === 2 && e) {
      const fr = e.debug.pts.filter((q) => q.phase === 'free'), post = e.debug.pts.filter((q) => q.phase === 'post');
      tol = post.length === 1 && fr.length ? (post[0].t - fr[fr.length - 1].t) / 2 + 1e-4 : -1;
    }
    check(`contact '${from}' (${what})`, !!(e && e.type === 'toss' && e.contact && e.contact.from === from && Math.abs(dt) <= tol), e && e.contact ? `${e.contact.from} ${(1000 * dt).toFixed(1)} ms (tolerance ${(1000 * tol).toFixed(1)})` : fmtE(e));
  }
});

section('findRelease', () => {
  // The jerk hand of tosssim (its acceleration rises as j tau, so the ball
  // leaves it smoothly), seen from 0.1 s before the release, as the tracker
  // picks the ball up in the event scenes (66-84 ms before it there). The
  // measurement's path: the free tail grown back, the window from its start
  // plus the trim, the change point on that window's fit.
  const cam = tossCamera('REC'), P = 1 / 60;
  for (const j of [150, 350]) {
    const sess = makeTossSession(rng(12), { cam, aim: false, trials: [{ kind: 'hit', dribbles: 0, j, rise: 1.3, apexY: 0.3, xOff: 0, vx: 0, dtc: 0.28, at: 2 }] });
    const tr = sess.trials[0];
    const pts = [];
    for (let t = tr.tR - 0.1 + 0.004; t < tr.tA + 0.2; t += P) {
      const b = tr.ballAt(t);
      if (b) { const q = cam.project(b.P); pts.push({ t, x: q[0], y: q[1] }); }
    }
    // REC is level: its picture is the rectified one
    const epsPrior = { sd: TOSS_MEASURE.epsSd, sigmaPx: 0.5 };
    const fr = findRelease(pts, { sigma: 0.5, cx: cam.cx, cy: cam.cy, epsPrior });
    const t0 = fr ? pts[fr.start].t : NaN;
    const win = fr ? pts.slice(fr.start).filter((p) => p.t >= t0 + trimFor(0.5)) : [];
    const lead = win.length ? j * Math.max(0, tr.tR - win[0].t) ** 3 / 6 : NaN; // the hand's lead over the free flight there (m)
    check(`findRelease (jerk ${j} m/s^3, noise-free): the free tail reaches into the hand phase, and the window after the trim starts where the hand leads the free flight by under 1 mm`, !!(fr && t0 <= tr.tR && lead < 0.001), fr ? `tail from ${(1000 * (t0 - tr.tR)).toFixed(1)} ms, window from ${(1000 * (win[0].t - tr.tR)).toFixed(1)} ms, lead ${(1000 * lead).toFixed(2)} mm` : 'none');
    const span = win.length ? win[win.length - 1].t - win[0].t : 0;
    const fit = win.length >= 6 ? fitFlight(win, { K: DRAG_K, cx: cam.cx, cy: cam.cy, useEps: span > 0.45, epsPrior: span > 0.45 ? epsPrior : null }) : null;
    const rl = fit ? releaseTime(pts, fit, t0, P, { sigma: 0.5 }) : null;
    check(`releaseTime (jerk ${j} m/s^3) on that window's fit: a 'kink' within 5 ms of the release`, !!(rl && rl.how === 'kink' && Math.abs(rl.t - tr.tR) <= 0.005), rl ? `${rl.how} ${(1000 * (rl.t - tr.tR)).toFixed(1)} ms` : 'no fit');
  }
});

// ---- the detector on synthetic discs ------------------------------------------------------

section('TossDetector', () => {
  const w = 360, h = 640, court = [70, 120, 60], ball = [214, 228, 72], skin = [206, 160, 128];
  const empty = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) { empty[4 * i] = court[0]; empty[4 * i + 1] = court[1]; empty[4 * i + 2] = court[2]; empty[4 * i + 3] = 255; }
  const blank = () => empty.slice();
  // a shape drawn with its area coverage (8x8 samples a pixel)
  const draw = (img, [x0, y0, x1, y1], inside, col) => {
    for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(h - 1, Math.ceil(y1)); y++) {
      for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(w - 1, Math.ceil(x1)); x++) {
        let n = 0;
        for (let sy = 0; sy < 8; sy++) for (let sx = 0; sx < 8; sx++) if (inside(x + (sx + 0.5) / 8, y + (sy + 0.5) / 8)) n++;
        if (!n) continue;
        const a = n / 64, i = (y * w + x) * 4;
        for (let ch = 0; ch < 3; ch++) img[i + ch] = img[i + ch] * (1 - a) + col[ch] * a;
      }
    }
  };
  const disc = (img, cx, cy, r, col) => draw(img, [cx - r - 1, cy - r - 1, cx + r + 1, cy + r + 1], (x, y) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r, col);
  const capsule = (img, a, b, r, col) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
    draw(img, [Math.min(a[0], b[0]) - r - 1, Math.min(a[1], b[1]) - r - 1, Math.max(a[0], b[0]) + r + 1, Math.max(a[1], b[1]) + r + 1], (x, y) => {
      const u = Math.min(1, Math.max(0, ((x - a[0]) * dx + (y - a[1]) * dy) / L2));
      return (x - a[0] - u * dx) ** 2 + (y - a[1] - u * dy) ** 2 <= r * r;
    }, col);
  };
  const det = new TossDetector();
  for (let k = 0; k <= 5; k++) det.process(blank(), w, h, 0.2 * k);
  const img = blank();
  const centres = [[60.37, 100.81], [150.5, 300.5], [250.13, 500.42], [300.9, 150.06]];
  for (const [x, y] of centres) disc(img, x, y, 4.2, ball);
  disc(img, 100, 450, 6, skin);
  for (let y = 180; y < 240; y++) for (let x = 180; x < 220; x++) img.set(ball, (y * w + x) * 4); // a ball-coloured shirt, 40 x 60 px
  capsule(img, [200, 400], [214, 416], 2.5, ball); // a streak
  const cands = det.process(img, w, h, 1.2);
  const near = (x, y, r) => cands.filter((c) => Math.hypot(c.x - x, c.y - y) <= r);
  const errs = centres.map(([x, y]) => { const c = near(x, y, 3); return c.length === 1 ? Math.hypot(c[0].x - x, c[0].y - y) : Infinity; });
  check(`TossDetector: the centres of 4 anti-aliased discs (r 4.2 px) within 0.1 px`, errs.every((e) => e < 0.1), errs.map((e) => e.toFixed(3)).join(' '));
  check(`TossDetector: a skin-coloured disc is no candidate`, near(100, 450, 8).length === 0, `${near(100, 450, 8).length}`);
  const bigOk = det.big.some((b) => b.x0 <= 181 && b.x1 >= 219 && b.y0 <= 181 && b.y1 >= 239);
  check(`TossDetector: a big ball-coloured region is no candidate and is listed in big`, cands.every((c) => !(c.x > 176 && c.x < 224 && c.y > 176 && c.y < 244)) && bigOk, JSON.stringify(det.big));
  const st = near(207, 408, 4);
  check(`TossDetector: a streak is kept, flagged streak`, st.length === 1 && st[0].streak === true, JSON.stringify(st.map((c) => ({ x: c.x.toFixed(1), y: c.y.toFixed(1), streak: c.streak }))));
  // a ball that stays put joins the background median (3 of its 5 samples 0.2 s apart)
  const seen = [];
  for (let k = 7; k <= 13; k++) {
    const f = blank();
    disc(f, 120.3, 560.7, 4.2, ball);
    seen.push(det.process(f, w, h, 0.2 * k).filter((c) => Math.hypot(c.x - 120.3, c.y - 560.7) < 3).length);
  }
  check(`TossDetector: a ball held still is found when it appears and absorbed within 0.8 s`, seen[0] === 1 && seen.slice(4).every((n) => n === 0), seen.join(','));
});

// ---- the tracker on hand-made candidate streams -------------------------------------------

section('TossTracker', () => {
  const cam = tossCamera('REC'), g = 9.81, side = cam.side;
  const two = truthLine(cam).map(toXY);
  // the tracker as the pipeline makes it (a lens height entered: its gate has heights)
  const tracker = (lensHeight = 1.5) => {
    const p = new TossPipeline({ fps: 60 });
    p.setup({ W: cam.W, H: cam.H, taps: two, courtSide: cam.courtSide, sensor: sensorFromCamera(cam), hfov: cam.fovLong, lensHeight });
    return p.tracker;
  };
  // A toss: the hand lifts the ball from rest for c = 0.2 s at a constant
  // acceleration, then the free flight; after(u, P, V) takes over from the
  // free time uEnd. Positions over time (t = 0 when the hand starts).
  const toss = ({ Zr = 1.9, rise = 1.3, apexY = 0.4, Yr = 0.15, X = cam.footX + side * 0.1, uEnd = Infinity, after = null } = {}) => {
    const vz = Math.sqrt(2 * g * rise), tA = vz / g, vy = (apexY - Yr) / tA, c = 0.2;
    const free = (u) => [X, Yr + vy * u, Zr + vz * u - g / 2 * u * u];
    const at = (t) => {
      if (t < c) return [X, Yr - vy * c / 2 + vy / (2 * c) * t * t, Zr - vz * c / 2 + vz / (2 * c) * t * t];
      const u = t - c;
      if (u <= uEnd || !after) return free(u);
      return after(u - uEnd, free(uEnd), [0, vy, vz - g * uEnd]);
    };
    return { at, tA, c };
  };
  const run = (ts, hidden = () => false, T1 = 3, other = null, lens = 1.5) => {
    const tk = tracker(lens), outs = [];
    for (let k = 0; k / 60 <= T1; k++) {
      const t = k / 60 + 0.004, P = ts.at(t);
      const q = P && P[2] > 0 && !hidden(t) ? cam.project(P) : null;
      const cands = q && q[0] >= 0 && q[0] < cam.W && q[1] >= 0 && q[1] < cam.H ? [{ x: q[0], y: q[1], r: cam.f * BALL_R / q[2], area: 30, cover: 1 }] : [];
      const b = other && other(t);
      if (b) cands.push({ x: b[0], y: b[1], r: 6, area: 30, cover: 1 });
      for (const o of tk.update(t, cands, [])) outs.push(o);
    }
    return outs;
  };
  const tA = (o) => Math.sqrt(2 * g * (o.rise ?? 1.3)) / g;
  const cases = [];
  // a hit 0.15 s after the apex: the hit ball flies into the court at 35 m/s
  const hitAfter = (dt, P) => [P[0], P[1] + side * 35 * dt, P[2] - 3 * dt];
  cases.push(['contact, seen', toss({ uEnd: tA({}) + 0.15, after: hitAfter }), null, 'contact', (r) => r.seen === true]);
  cases.push(['contact, unseen', toss({ uEnd: tA({}) + 0.15, after: hitAfter }), (t) => t > 0.2 + tA({}) + 0.15, 'contact', (r) => r.seen === false]);
  // a low toss hit at 2.5 m, and a lob passes its place 3 frames later: the
  // ball was seen hit, so it was not caught
  const low = { rise: 0.8 }, tc = 0.2 + tA(low) + 0.2, at = cam.project(toss(low).at(tc));
  cases.push(['contact, seen, then a lob where a caught ball would be', toss({ ...low, uEnd: tA(low) + 0.2, after: hitAfter }), null, 'contact', (r) => r.seen === true, (t) => (t > tc + 0.045 && t < tc + 0.2 ? [at[0] + 100 * (t - tc - 0.1), at[1]] : null)]);
  // caught 0.35 s after the apex: the hand stops the ball within about 0.1 s
  cases.push(['catch', toss({ uEnd: tA({}) + 0.35, after: (dt, P, V) => P.map((p, i) => p + V[i] * 0.03 * (1 - Math.exp(-dt / 0.03))) }), null, 'catch', () => true]);
  // the same with a stray detection beside the hand just after the ball first
  // slowed, or with another ball crossing there on two frames: neither is the
  // hit ball, the ball in the hand is seen all along
  const caught = toss({ uEnd: tA({}) + 0.35, after: (dt, P, V) => P.map((p, i) => p + V[i] * 0.03 * (1 - Math.exp(-dt / 0.03))) }), t1 = 0.2 + tA({}) + 0.35;
  const beside = (way) => (t) => { const q = cam.project(caught.at(t)), d = way[Math.floor((t - t1) * 60)]; return d ? [q[0] + d[0], q[1] + d[1]] : null; };
  cases.push(['catch, a stray detection beside the hand', caught, null, 'catch', () => true, beside({ 2: [-45, 45] })]);
  cases.push(['catch, another ball crossing beside the hand', caught, null, 'catch', () => true, beside({ 1: [110, 10], 2: [220, 20] })]);
  // dropped: the court at BALL_R, a rebound of 0.7
  cases.push(['drop', toss({ after: null }), null, 'drop', () => true]);
  {
    // a bouncing fall: replace the free fall below the court by its rebound
    const base = toss({ apexY: 0.3 });
    const vz0 = Math.sqrt(2 * g * 1.3), zr = 1.9, ub = (vz0 + Math.sqrt(vz0 * vz0 + 2 * g * (zr - BALL_R))) / g;
    const vb = 0.7 * (g * ub - vz0);
    cases[cases.length - 1][1] = { at: (t) => { const u = t - 0.2; if (u <= ub) return base.at(t); const P = base.at(0.2 + ub), d = u - ub; return [P[0], P[1] + 0.5 * d, BALL_R + vb * d - g / 2 * d * d]; } };
  }
  // hidden as it falls past the release height (a small toss from high: its
  // prediction stays above the court while it is waited for)
  const small = { Zr: 2.1, rise: 0.6 };
  cases.push(['unknown', toss(small), (t) => t > 0.2 + 2 * tA(small) + 0.02, 'unknown', () => true]);
  // above the picture and not found again after coming back
  const high = { rise: 4.0, apexY: 0.3 };
  cases.push(["lost 'out'", toss(high), (t) => t > 0.2 + tA(high) + 0.45, 'lost', (r) => r.why === 'out']);
  // hidden while still rising fast
  cases.push(["lost 'hidden'", toss({ rise: 1.6 }), (t) => t > 0.2 + 0.25, 'lost', (r) => r.why === 'hidden']);
  for (const [label, ts, hidden, end, more, other] of cases) {
    const outs = run(ts, hidden || (() => false), 4.5, other);
    check(`TossTracker on a hand-made stream: ${label}`, outs.length === 1 && outs[0].end === end && more(outs[0]), outs.map((o) => `${o.end}${o.why ? ' ' + o.why : ''} seen ${o.seen}`).join('; ') || 'no end');
  }
  // At night specks of noise flicker along the server's legs. Three of them
  // chained into a track 0.8 m behind the ball, near the court, and the ball
  // joined it as it left the hip (toss-accuracy's night60, session 3): taken
  // for a rebound, the toss gave no event at all. It is followed, without them.
  {
    const ts = toss({ Zr: 1.5, rise: 1.6, uEnd: tA({ rise: 1.6 }) + 0.15, after: hitAfter }), t0 = 0.15, q0 = cam.project(ts.at(0.004));
    const specks = { 2: [-224, 181], 4: [-172, 143], 6: [-128, 75] }; // by frame, px from the ball's first place
    const outs = run({ at: (t) => (t < t0 ? null : ts.at(t - t0)) }, undefined, 3, (t) => { const d = specks[Math.round((t - 0.004) * 60)]; return d ? [q0[0] + d[0], q0[1] + d[1]] : null; });
    check('TossTracker: specks of noise near the court beside the ball do not make its toss a rebound, and are cut from its track', outs.length === 1 && outs[0].end === 'contact' && outs[0].pts[0].t > t0, outs.map((o) => `${o.end} from ${o.pts[0].t.toFixed(3)} s`).join('; ') || 'no end');
  }
  // Specks in the ball's own way: five that lay still at the court under the
  // hip, one at the shin, then the ball, already on its way up (toss 7 of
  // night60 with the seed 4777). The toss was refused as a rebound at every
  // look, with no event. A ball that came up from the court on this flight
  // would still have been far under it when the specks were seen.
  {
    const t0 = 0.35, tR = t0 + 0.15, v = 4.6, tC = tR + v / g + 0.13;
    const flight = (t) => { const u = Math.max(0, t - tR); return [cam.footX + side * 0.1, 0.17 + 1.15 * (t - tR), 1.63 + v * (t - tR) - g / 2 * u * u]; };
    const ts = { at: (t) => (t < t0 ? null : t < tC ? flight(t) : hitAfter(t - tC, flight(tC))) }, q0 = cam.project(ts.at(21 / 60 + 0.004));
    const specks = { 7: [-73, 156], 8: [-73, 156], 9: [-73, 162], 10: [-73, 158], 11: [-73, 155], 15: [-49, 114] }; // by frame (the ball's first: 21), px from its place there
    const outs = run(ts, undefined, 3, (t) => { const d = specks[Math.round((t - 0.004) * 60)]; return d ? [q0[0] + d[0], q0[1] + d[1]] : null; });
    check('TossTracker: nor do specks that lay still near the court in its way', outs.length === 1 && outs[0].end === 'contact' && outs[0].pts[0].t >= t0, outs.map((o) => `${o.end} from ${o.pts[0].t.toFixed(3)} s`).join('; ') || 'no end');
  }
  // With the lens height typed 0.4 m too low the hand that lifts the ball from
  // the hip (0.85 m) reads as near the court: no rebound either, the ball rode
  // the hand, slower than its flight. (That toss has to be told of: measured
  // or not, its event is what shows that the typed height is wrong.)
  {
    const low = { Zr: 1.4, rise: 1.6 };
    const outs = run(toss({ ...low, uEnd: tA(low) + 0.15, after: hitAfter }), undefined, 3, null, 1.1);
    check('TossTracker: nor does the hand at the hip with the lens height typed 0.4 m too low', outs.length === 1 && outs[0].end === 'contact', outs.map((o) => `${o.end} from ${o.pts[0].t.toFixed(3)} s`).join('; ') || 'no end');
  }
  // A ball that came up from the court on its flight's own way is one: its
  // first sightings, half hidden by a shoe, are 13 px low, so the free flight
  // starts above them (0.6 m up, as a toss can).
  {
    const z = (t) => BALL_R + 6.3 * t - g / 2 * t * t;
    const outs = run({ at: (t) => [cam.footX, 0.2, z(t) - (z(t) < 0.62 && t < 0.3 ? 0.06 : 0)] }, undefined, 2);
    check('TossTracker: a ball that came up from the court (its first sightings off its curve) is no toss', outs.length === 0, outs.map((o) => `${o.end} from ${o.pts[0].t.toFixed(3)} s`).join('; ') || 'none');
  }
  // A ball thrown down hard comes up in a new track, its fall was the end of
  // another. Until a toss has borne out the lens height in use, both of the
  // gate's heights can put a hand under it: the tapped ground row for a ball 2
  // m farther away than the spot, by the rough scale of its short tail (31 of
  // 400 were followed as tosses, the lens height typed right), and a height
  // typed 0.3 m too high for any ball (34 of 400 at the spot). It had come
  // down faster than it went up: it bounced.
  const bounced = (dx, lens, seed) => {
    const tk = tracker(lens), r = rng(seed), z0 = 1.0, v = r.range(5.5, 7.5), t1 = 0.3;
    const vb = Math.sqrt(v * v + 2 * g * (z0 - BALL_R)), tb = t1 + (vb - v) / g, vr = 0.75 * vb;
    let took = false;
    for (let i = 0; i / 60 < tb + 2 * vr / g; i++) {
      const t = i / 60 + 0.004, d = Math.max(0, t - t1), e = t - tb;
      const q = cam.project([cam.footX - side * dx, 0.1, e < 0 ? z0 - v * d - g / 2 * d * d : BALL_R + vr * e - g / 2 * e * e]);
      tk.update(t, [{ x: q[0] + 0.5 * r.gauss(), y: q[1] + 0.5 * r.gauss(), r: 6, area: 30, cover: 1 }], []);
      took ||= !!tk.toss;
    }
    return took;
  };
  const hard = (dx, lens) => Array.from({ length: 6 }, (_, i) => bounced(dx, lens, i + 25)).filter(Boolean).length; // (2 of these 6 were followed, at either)
  const farther = hard(2, 1.5), typedHigh = hard(0, 1.8);
  check('TossTracker: a ball that bounces hard 2 m farther away than the spot is no toss, the lens height typed right (6 noisy runs)', farther === 0, `${farther} followed`);
  check('TossTracker: nor is one at the spot with the lens height typed 0.3 m too high (6 noisy runs)', typedHigh === 0, `${typedHigh} followed`);
  // A fall before the flight is not all: a ball that dropped 0.46 m into the
  // hand (3 m/s) and is thrown up from there at once goes up faster than it
  // came down (5 m/s), as no bounce does.
  {
    const free = toss({ uEnd: tA({}) + 0.15, after: hitAfter }), t0 = 0.5, R = free.at(0.2);
    const again = { at: (t) => (t < t0 ? [R[0], R[1], R[2] + 0.46 - g / 2 * Math.max(0, t - t0 + 0.306) ** 2] : free.at(t - t0 + 0.2)) };
    const outs = [1.5, 1.8, 1.1].map((lens) => run(again, undefined, 3, null, lens));
    check('TossTracker: a ball dropped into the hand and thrown up at once is a toss, whatever lens height was typed', outs.every((o) => o.length === 1 && o[0].end === 'contact'), outs.map((o) => o.map((x) => x.end).join(' ') || 'no end').join('; '));
  }
  // A lob from the next court (125 px/m at its apex, the spot's scale is 219)
  // comes down beside the spot in the picture and its settle is cut, as the
  // pipeline does: its rebound starts no toss, nor when the ball comes nearer
  // (its scale up 12 % a second) or bounces unseen (behind the server for
  // 0.36 s), but the server's toss going up from that very place and moment
  // does. The toss is the hardest one to tell apart: lifted at 2 m/s for
  // 0.05 s and thrown at 4 m/s, it keeps the rebound's speed in the picture
  // for half a second.
  const afterLob = ({ near = 0, unseen = false, toss = false }, seed) => {
    const tk = tracker(), r = rng(seed), x = cam.project([cam.footX, 0, 0])[0], z0 = 1.0, v0 = 8, t1 = 0.5;
    const vb = Math.sqrt(v0 * v0 + 2 * g * (z0 - BALL_R)), tb = t1 + (v0 + vb) / g, vr = 0.75 * vb;
    const z = (t) => (t < tb ? z0 + v0 * (t - t1) - g / 2 * (t - t1) ** 2 : BALL_R + vr * (t - tb) - g / 2 * (t - tb) ** 2);
    const lob = (t) => [x, cam.H / 2 + (cam.Hc - z(t)) * 125 * (1 + near * (t - t1 - v0 / g))];
    let at = (t) => (t < t1 || (unseen && (t < t1 + 0.15 || (t > tb - 0.12 && t < tb + 0.24))) ? null : lob(t)), end = null, from = null, more = 0;
    for (let i = 0; i / 60 < tb + vr / g + 0.6; i++) {
      const t = i / 60 + 0.004, was = tk.toss, q = at(t);
      for (const o of tk.update(t, q ? [{ x: q[0] + 0.5 * r.gauss(), y: q[1] + 0.5 * r.gauss(), r: 6, area: 30, cover: 1 }] : [], [])) {
        if (end !== null || o.end !== 'drop') { more++; continue; }
        end = t;
        tk.quietUntil = t;
        if (toss) {
          const t0 = t + 1 / 60, y0 = lob(t0)[1], k = 219;
          at = (u) => { const d = u - t0 - 0.05; return [x, d < 0 ? y0 - k * 2 * (u - t0) : y0 - k * (0.1 + 4 * d - g / 2 * d * d)]; };
        }
      }
      if (end !== null && from === null && tk.toss !== was) from = t - end;
    }
    return { end, from, more };
  };
  const many = (o) => Array.from({ length: 12 }, (_, i) => afterLob(o, i + 1));
  const said = (a) => a.map((o) => (o.end === null ? 'no drop' : o.from === null ? '-' : o.from.toFixed(2))).join(' ');
  const none = (a) => a.every((o) => o.end !== null && o.from === null && o.more === 0);
  const reb = many({}), nearer = many({ near: 0.12 }), blind = many({ near: 0.12, unseen: true }), up = many({ toss: true });
  check("TossTracker: a lob's rebound beside the spot starts no toss (12 noisy runs)", none(reb), said(reb));
  check("TossTracker: nor does the rebound of a lob coming nearer (12 noisy runs)", none(nearer), said(nearer));
  check("TossTracker: nor when its bounce was not seen (12 noisy runs)", none(blind), said(blind));
  check("TossTracker: a toss from the place and moment of a lob's rebound is followed (12 noisy runs)", up.every((o) => o.end !== null && o.from !== null && o.from < 0.7), `s after the lob's end: ${said(up)}`);
});

// ---- the set-up pose (the motion sensor's tilt) ------------------------------------------

// A hit with every parameter fixed: two of them in a session are the same toss.
const fixedHit = (at) => ({ kind: 'hit', dribbles: 0, at, Zr: 1.9, rise: 1.3, apexY: 0.4, Yr: 0.15, xOff: 0.1, vx: 0, dtc: 0.15, j: 250, speed: 45 });
const errOf = (a, b) => ({ apexZ: a.apex.Z - b.apex.Z, apexY: a.apex.Y - b.apex.Y, contactZ: a.contact.Z - b.contact.Z, contactY: a.contact.Y - b.contact.Y });
const maxAbs = (o) => Math.max(...Object.values(o).map(Math.abs));
const fmtErr = (o) => Object.entries(o).map(([k, v]) => `${k} ${cm(v)}`).join(', ');

section('set-up pose', () => {
  const cam = tossCamera('REC');
  const bump = { at: 4.5, droll: -3, dpitch: 2 }; // sensor convention (scene() turns the camera the other way in roll)
  const tilted = cam.moved({ droll: 3, dpitch: 2 });
  // the 3.6 m point at the nearest toss depth: the tap's lateral place in the
  // level camera, 0.6 m nearer, 3.6 m up (calib.marks.top36)
  const top36 = (() => {
    const G0 = [cam.footX, BASELINE_MID, 0], hz = Math.hypot(cam.fwd[0], cam.fwd[1]);
    const hf = [cam.fwd[0] / hz, cam.fwd[1] / hz, 0], rt = [hf[1], -hf[0], 0];
    const d = sub(G0, cam.C), X = dot(d, rt), z = dot(d, hf) - 0.6;
    return [cam.C[0] + X * rt[0] + z * hf[0], cam.C[1] + X * rt[1] + z * hf[1], 3.6];
  })();
  const marksOff = (pipe) => {
    const c = pipe.calib;
    return { line: Math.max(...truthLine(tilted).map((q) => distToLine(q, c.line))), top36: Math.abs(c.marks.top36 - tilted.project(top36)[1]) };
  };
  // a two-tap set-up: the same hit before the tilt and once two readings have it
  const A = measured({ cam: 'REC', fps: 60, sigma: 0, readings: true, bump, setup: { lensHeight: 1.5 }, sess: { trials: [fixedHit(2), fixedHit(7.6)] } });
  const h1 = eventOf(A.rows, 0), h2 = eventOf(A.rows, 1);
  const e = h1 && h2 && h1.contact && h2.contact ? errOf(h2, h1) : null;
  check(`set-up pose (two taps): a hit after a -3 deg roll and +2 deg pitch (1 s means) within 1 cm of the same hit before it`, !!(e && maxAbs(e) <= 0.01), e ? fmtErr(e) : `${fmtE(h1)} / ${fmtE(h2)}`);
  const mA = marksOff(A.out.pipe);
  check(`set-up pose (two taps): calib.line within 1 px of the baseline and marks.top36 within 1 px of the 3.6 m point in the tilted picture`, mA.line <= 1 && mA.top36 <= 1, `line ${mA.line.toFixed(2)} px, top36 ${mA.top36.toFixed(2)} px`);
  // the same with a snapped set-up
  const f0 = frameOf(picture('REC', cam), 0).slice();
  let snapFrom = null;
  const B = measured({
    cam: 'REC', fps: 60, sigma: 0, readings: true, bump: { ...bump, at: 2.2 }, setup: { lensHeight: 1.5 }, sess: { trials: [], tEnd: 5.5 },
    onPipe: (p) => { const su = p.setup.bind(p); p.setup = (o) => { const r = su({ ...o, frame: { rgba: f0, w: PW, h: PH }, taps: [o.taps[0]] }); snapFrom = r.from; return r; }; },
  });
  const mB = marksOff(B.out.pipe);
  check(`set-up pose (snapped): calib.line and marks.top36 within 1 px in the tilted picture`, snapFrom === 'snap' && mB.line <= 1 && mB.top36 <= 1, `${snapFrom}: line ${mB.line.toFixed(2)} px, top36 ${mB.top36.toFixed(2)} px`);
  // without the de-rotation the tilted hit is far off
  const C = measured({ cam: 'REC', fps: 60, sigma: 0, readings: true, bump, setup: { lensHeight: 1.5 }, sess: { trials: [fixedHit(7.6)] }, onPipe: (p) => { p._toSetup = () => (x, y) => [x, y]; } });
  const mc = C.meas.length ? C.meas[0].m : null;
  const ec = mc && mc.apex && mc.contact && h1 ? errOf(mc, h1) : null;
  check(`set-up pose: without the de-rotation the same hit is about 10 cm off front/back and 14 cm in height`, !!(ec && Math.abs(ec.apexZ) >= 0.08 && Math.abs(ec.apexZ) <= 0.25 && Math.abs(ec.apexY) >= 0.05 && Math.abs(ec.apexY) <= 0.2), ec ? fmtErr(ec) : 'not measured');
  // a new setup() after the tilt starts again from its reading: delta 0
  {
    const p = A.out.pipe, before = p.pose.delta.slice(), st = sensorFromCamera(tilted);
    p.setup({ W: cam.W, H: cam.H, taps: truthLine(tilted).map(toXY), sensor: st, hfov: cam.fovLong, lensHeight: 1.5 });
    check(`set-up pose: a new setup() after a tilt: delta back to 0, calib from the new reading`, Math.abs(before[1] + 3) < 0.05 && p.pose.delta[0] === 0 && p.pose.delta[1] === 0 && p.calib.roll === st.roll && p.calib.pitch === st.pitch, `delta before ${before.map((v) => v.toFixed(2))}, after ${p.pose.delta}`);
  }
  // a toss released 0.5 s after the tilt, and one during which one reading is 0.5 deg off: 'fit'
  {
    const D = measured({
      cam: 'REC', fps: 60, sigma: 0, readings: true, bump: { ...bump, at: 3 }, setup: { lensHeight: 1.5 }, sess: { trials: [fixedHit(3.2), fixedHit(8.6)] },
      onPipe: (p) => { const ss = p.setSensor.bind(p); p.setSensor = (m) => ss(p.lastT >= 9 && p.lastT < 9.5 ? { ...m, roll: m.roll + 0.5 } : m); },
    });
    const d1 = eventOf(D.rows, 0), d2 = eventOf(D.rows, 1);
    check(`set-up pose: a toss released 0.5 s after the tilt gives toss-unmeasured 'fit'`, !!(d1 && d1.type === 'toss-unmeasured' && d1.why === 'fit'), `${fmtE(d1)} (release ${(D.out.sess.trials[0].tR - 3).toFixed(2)} s after)`);
    check(`set-up pose: a toss during which one reading is 0.5 deg off gives toss-unmeasured 'fit'`, !!(d2 && d2.type === 'toss-unmeasured' && d2.why === 'fit'), fmtE(d2));
  }
  // a still camera whose readings carry 0.03 deg of noise: delta stays 0, every hit within 1 cm
  {
    const rn = rng(77);
    let maxD = 0;
    const S = measured({
      cam: 'REC', fps: 60, sigma: 0, readings: true, setup: { lensHeight: 1.5 }, sess: { trials: [fixedHit(2.5), { kind: 'hit', dribbles: 0, at: 6 }] },
      onPipe: (p) => {
        const ss = p.setSensor.bind(p); p.setSensor = (m) => ss({ pitch: m.pitch + 0.03 * rn.gauss(), roll: m.roll + 0.03 * rn.gauss() });
        const pr = p.process.bind(p); p.process = (...a) => { const r = pr(...a); maxD = Math.max(maxD, Math.abs(p.dUse[0]), Math.abs(p.dUse[1])); return r; };
      },
    });
    const errs = S.rows.map((row, i) => { const ev = eventOf(S.rows, i); return ev && ev.type === 'toss' && ev.contact ? maxAbs(errOf(ev, row.T)) : Infinity; });
    check(`set-up pose: readings with 0.03 deg of noise on a still camera: delta stays 0, every hit within 1 cm`, maxD === 0 && errs.every((v) => v <= 0.01), `max |delta| ${maxD}, errors ${errs.map(cm).join(', ')}`);
  }
  // 30 min of readings, one a second, through PoseTracker and the pipeline's
  // own test of a track's readings (_poseMoved), a hit every 30 s
  const poseRun = (seed, { noise, drift = 0, step = 0, outlierAt = null }) => {
    const r = rng(seed), P = new PoseTracker(), s0 = { pitch: 0.3, roll: -0.4 };
    P.reset(s0);
    const moved = TossPipeline.prototype._poseMoved;
    const hits = [], trace = [];
    for (let t = 1; t <= 1800; t++) {
      const k = t / 1800;
      const v = { pitch: s0.pitch + drift * k + noise * r.gauss(), roll: s0.roll + drift * k + noise * r.gauss() + (t > 900 ? step : t === 900 ? step / 2 : 0) };
      if (t === outlierAt) v.roll += 0.5;
      P.add(v, t + 0.004);
      trace.push({ t, d: P.delta.slice(), tilting: P.tilting });
      // the hit released at 30 n + 10.3 s, decided after the first reading past its last frame (+1.5 s)
      if (t % 30 === 12) {
        const t0 = t - 1.7, ref = P.before(t0);
        const d = trace.find((x) => x.t === t - 2).d;
        hits.push({ d, moved: moved.call({ pose: P }, { t0, ref, tiltAtStart: !!(ref && ref.tilting), sAtStart: ref ? ref.s : 0.1 }) });
      }
    }
    return { hits, trace, end: P.delta.slice() };
  };
  {
    let nHits = 0, nFit = 0, worst = 0;
    const ends = [];
    for (let seed = 1; seed <= 10; seed++) {
      const o = poseRun(seed, { noise: 0.1, drift: 0.5 });
      for (const hh of o.hits) { nHits++; if (hh.moved) nFit++; else worst = Math.max(worst, Math.abs(hh.d[0]), Math.abs(hh.d[1])); }
      ends.push(Math.max(Math.abs(o.end[0]), Math.abs(o.end[1])));
    }
    ends.sort((a, b) => a - b);
    // the worst delta a measured hit used, applied to the same hit: its error against delta 0
    const { rows } = measured({ cam: 'REC', fps: 60, sigma: 0, setup: { lensHeight: 1.5 }, sess: { trials: [fixedHit(2)] }, onPipe: (p) => { const su = p.setup.bind(p); p.setup = (o) => { const res = su(o); p.pose.delta = [worst, worst]; return res; }; } });
    const ew = eventOf(rows, 0), err = ew && ew.contact && h1 ? maxAbs(errOf(ew, h1)) : Infinity;
    check(`set-up pose: readings with 0.1 deg of noise and 0.5 deg of drift for 30 min (10 seeds, a hit every 30 s): at most 10 % 'fit', every measured hit within 3 cm, median end |delta| under 0.1 deg`, nFit <= 0.1 * nHits && err <= 0.03 && ends[ends.length >> 1] < 0.1, `'fit' ${nFit}/${nHits}, worst |delta| ${worst.toFixed(3)} deg -> ${cm(err)}, median end ${ends[ends.length >> 1].toFixed(3)} deg`);
  }
  {
    const o = poseRun(3, { noise: 0.03, outlierAt: 600 });
    const before = o.trace.find((x) => x.t === 599).d;
    const settled = o.trace.find((x) => x.t > 600 && !x.tilting);
    check(`set-up pose: one reading 0.5 deg off: delta exactly as before it once two readings agree again`, !!(settled && settled.t <= 605 && settled.d[0] === before[0] && settled.d[1] === before[1]), settled ? `settled at ${settled.t}: ${settled.d} vs ${before}` : 'not settled');
  }
  {
    const o = poseRun(4, { noise: 0.03, drift: 0.5 });
    const worst = Math.max(...o.trace.map((x) => Math.max(Math.abs(x.d[0]), Math.abs(x.d[1]))));
    const st = poseRun(4, { noise: 0.03, drift: 0.5, step: 2 });
    const after = st.trace.filter((x) => x.t >= 902);
    const rollOff = Math.max(...after.map((x) => Math.abs(x.d[1] - 2)));
    const pre = Math.max(...st.trace.filter((x) => x.t < 900).map((x) => Math.max(Math.abs(x.d[0]), Math.abs(x.d[1]))));
    check(`set-up pose: readings drifting 0.5 deg over 30 min (0.03 deg noise), camera still: delta within 0.05 deg throughout (a hit as without the drift)`, worst <= 0.05, `max |delta| ${worst.toFixed(3)} deg`);
    check(`set-up pose: with a 2 deg roll step half-way: the roll within 0.1 deg of the set-up's plus 2 from the second reading after it`, pre <= 0.05 && rollOff <= 0.1, `before ${pre.toFixed(3)}, after ${rollOff.toFixed(3)} deg`);
  }
  // a set-up with no reading, readings from 5 s on: the first changes no belief and gives no event; a drop later gives no 'disagree'
  {
    let first = null;
    const S = measured({
      cam: 'TILT', fps: 30, sigma: 0.5, readings: true, setup: { sensor: null }, sess: { trials: [{ ...calDrop, at: 7 }] },
      onPipe: (p) => {
        const ss = p.setSensor.bind(p);
        p.setSensor = (m) => {
          if (p.lastT < 5) return;
          if (first) return ss(m);
          const b = p.calib;
          ss(m);
          const a = p.calib;
          first = { t: p.lastT, same: a.pitch === b.pitch && a.roll === b.roll && a.pitchFrom === b.pitchFrom && a.rollFrom === b.rollFrom };
        };
      },
    });
    const evNear = first ? S.out.events.filter((x) => x.at >= first.t && x.at < first.t + 1) : [];
    const c = calibEvents(S.out);
    check(`set-up pose: no reading at the set-up, readings from 5 s: the first changes no belief and gives no event; the drop gives no 'disagree'`, !!(first && first.same && evNear.length === 0 && c.length === 1 && c[0].ok && c[0].why === null), `${first ? `first at ${first.t.toFixed(2)} same ${first.same}` : 'no reading'}; events after it ${evNear.length}; ${fmtC(c)}`);
  }
});

// ---- the contract's shape --------------------------------------------------------------------

section('contract shape', () => {
  const num = (v) => typeof v === 'number' && Number.isFinite(v), numN = (v) => v === null || num(v);
  const xy = (p) => !!p && num(p.x) && num(p.y) && Object.keys(p).length === 2;
  const keys = (o, k) => !!o && typeof o === 'object' && Object.keys(o).filter((x) => x !== 'at').sort().join() === k.slice().sort().join();
  const oneOf = (v, list) => list.includes(v);
  const bad = { toss: [], 'toss-unmeasured': [], 'toss-calib': [] }, seen = { toss: 0, 'toss-unmeasured': 0, 'toss-calib': 0 };
  const dbg = (d) => keys(d, ['pts', 'curve', 'apexPx', 'contactPx', 'releasePx']) && d.pts.every((p) => keys(p, ['t', 'x', 'y', 'phase']) && num(p.t) && num(p.x) && num(p.y)) && d.curve.every(xy) && [d.apexPx, d.contactPx, d.releasePx].every((p) => p === null || xy(p));
  const head = (e) => num(e.t) && num(e.id) && e.view === 'side' && e.cam === 0;
  for (const e of ALL) {
    seen[e.type]++;
    let ok = false;
    if (e.type === 'toss') {
      const hit = e.kind === 'hit';
      ok = keys(e, ['type', 't', 'id', 'view', 'cam', 'kind', 'apex', 'contact', 'dt', 'fall', 'release', 'toss', 'sd', 'quality', 'exitDir', 'debug']) && head(e)
        && oneOf(e.kind, ['hit', 'drop', 'catch', 'unknown']) && keys(e.apex, ['t', 'Z', 'Y']) && num(e.apex.t) && num(e.apex.Z) && num(e.apex.Y)
        && (hit ? keys(e.contact, ['t', 'Z', 'Y', 'seen', 'from']) && num(e.contact.t) && num(e.contact.Z) && num(e.contact.Y) && typeof e.contact.seen === 'boolean' && oneOf(e.contact.from, ['extrapolated', 'gap', 'track-end']) && num(e.dt) && num(e.fall) : e.contact === null && e.dt === null && e.fall === null)
        && (e.release === null || (keys(e.release, ['t', 'Z', 'Y', 'how']) && num(e.release.t) && num(e.release.Z) && numN(e.release.Y) && oneOf(e.release.how, ['kink', 'half'])))
        && (e.release && e.release.how === 'kink' ? num(e.toss) : e.toss === null)
        && keys(e.sd, ['apexZ', 'apexY', 'contactZ', 'contactY', 'dt', 'toss']) && Object.values(e.sd).every(numN) && (hit || (e.sd.contactZ === null && e.sd.dt === null))
        && keys(e.quality, ['fps', 'n', 'rms', 'flags']) && num(e.quality.fps) && num(e.quality.n) && num(e.quality.rms) && Array.isArray(e.quality.flags) && e.quality.flags.every((f) => typeof f === 'string')
        && oneOf(e.exitDir, [1, -1, 0]) && (hit || e.exitDir === 0) && dbg(e.debug);
    } else if (e.type === 'toss-unmeasured') {
      ok = keys(e, ['type', 't', 'id', 'view', 'cam', 'why', 'kind', 'apex', 'debug']) && head(e)
        && oneOf(e.why, ['hidden', 'out', 'short', 'fit', 'sideways', 'far', 'tilt', 'clock', 'dark', 'height', 'moved', 'other'])
        && oneOf(e.kind, ['hit', 'drop', 'catch', 'unknown', null]) && (e.apex === null || (keys(e.apex, ['Z', 'Y']) && numN(e.apex.Z) && numN(e.apex.Y))) && dbg(e.debug);
    } else if (e.type === 'toss-calib') {
      ok = keys(e, ['type', 't', 'ok', 'Hc', 'sdHc', 'pitch', 'pitchFrom', 'roll', 'rollFrom', 'from', 'n', 'prev', 'why']) && num(e.t) && typeof e.ok === 'boolean'
        && numN(e.Hc) && numN(e.sdHc) && num(e.pitch) && num(e.roll) && oneOf(e.pitchFrom, ['sensor', 'drops', 'assumed']) && oneOf(e.rollFrom, ['sensor', 'flights', 'assumed'])
        && oneOf(e.from, ['entered', 'prior', 'drop', 'dribble', 'line']) && Number.isInteger(e.n) && e.n >= 0
        && (e.prev === null || (keys(e.prev, ['Hc', 'from']) && num(e.prev.Hc))) && oneOf(e.why, [null, 'far', 'fit', 'disagree', 'tilt', 'moved', 'unseen']);
    }
    if (!ok && bad[e.type]) bad[e.type].push(e);
  }
  for (const type of Object.keys(bad)) check(`contract: every field of every '${type}' event (${seen[type]} events of this run)`, seen[type] > 0 && bad[type].length === 0, bad[type].length ? JSON.stringify(bad[type][0]).slice(0, 300) : '');
  // calib, the set-up result and process()'s result
  const cam = tossCamera('REC'), p = new TossPipeline();
  const r = p.setup({ W: cam.W, H: cam.H, taps: truthLine(cam).map(toXY), sensor: sensorFromCamera(cam), hfov: cam.fovLong, lensHeight: 1.5 });
  const c = p.calib;
  const calibOk = keys(c, ['roi', 'W', 'H', 'ready', 'Hc', 'sdHc', 'hcFrom', 'hcDoubt', 'pitch', 'pitchFrom', 'roll', 'rollFrom', 'courtSide', 'line', 'from', 'marks'])
    && keys(c.roi, ['x', 'y', 'w', 'h', 'outW', 'outH']) && c.roi.outW === 360 && c.roi.outH === 640 && c.ready === true && c.hcFrom === 'entered' && c.hcDoubt === true
    && c.line.length === 2 && c.line.every(xy) && keys(c.marks, ['base', 'ground', 'ticks', 'top36']) && c.marks.base.every(xy) && c.marks.ground.every(xy)
    && c.marks.ticks.length === 3 && c.marks.ticks.every((k) => keys(k, ['h', 'y']) && num(k.y)) && num(c.marks.top36);
  const before = new TossPipeline().calib;
  const pr = p.process(0.5, new Uint8ClampedArray(PW * PH * 4), PW, PH, { trusted: true });
  check(`contract: setup() result, calib (null before a set-up) and process() { events, cands }`, keys(r, ['ok', 'line', 'from', 'need', 'why']) && before === null && calibOk && keys(pr, ['events', 'cands']) && Array.isArray(pr.cands) && pr.events.length === 1 && pr.events[0].from === 'entered', JSON.stringify(c).slice(0, 200));
});

console.log(`toss-unit: ${passed + failed} checks, ${failed ? `${failed} FAILED` : 'all ok'}`);
if (failed) process.exit(1);
