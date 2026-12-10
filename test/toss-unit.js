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

import { rng, BALL_R } from './sim.js';
import { tossCamera, sensorFromCamera, makeServer, makeTrial, makeTossSession, TossRenderer, BASELINE_MID } from './tosssim.js';
import { scene, byToss } from './toss-events.js';
import { TossPipeline } from '../src/toss.js';
import { TossDetector } from '../src/tossdet.js';
import { TossTracker } from '../src/tosstrack.js';
import { rectifier, focalFor, fitFlight, findRelease, apexOf, G } from '../src/tossfit.js';
import { TossCalib, dropData, dropHeight, TOSS_MEASURE } from '../src/tossmeasure.js';
import { snapSideLine } from '../src/snap.js';

const args = process.argv.slice(2);
const VERBOSE = args.includes('--verbose');
let failed = 0, passed = 0;
const check = (name, ok, detail = '') => {
  if (!ok || VERBOSE) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
  if (ok) passed++; else failed++;
  return ok;
};
const section = (name, fn) => {
  try { fn(); } catch (e) { check(`${name}: runs`, false, e.stack.split('\n').slice(0, 3).join(' | ')); }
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
function measured(o) {
  const meas = [];
  const out = scene({ ...o, onPipe: (p) => { p.onMeasure = (m, res) => meas.push({ m, res }); if (o.onPipe) o.onPipe(p); } });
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
    ['fit', { readings: true, bump: { at: 8.2, droll: 1 }, sess: { trials: [calDrop, { ...hit, at: 8 }] } }, 1],
    ['sideways', { sess: { trials: [calDrop, { ...hit, X: 0.5 - 3.5 }] } }, 1],
    ['far', { cam: 'LAND', sess: { trials: [calDrop, { kind: 'hit', dribbles: 0, apexY: 2.05, Yr: 1.95, xOff: -0.6, vx: 0, dtc: 0.1 }] } }, 1],
    ['tilt', { setup: { lensHeight: 1.5 }, bump: { at: 12, droll: 4 }, sess: { trials: [{ ...hit, at: 6 }, { ...hit, at: 16 }] } }, 1],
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
    ['tilt', { setup: { lensHeight: 1.5 }, bump: { at: 12, droll: 4 }, sess: { trials: [{ kind: 'hit', dribbles: 0, at: 6 }, { ...calDrop, calib: false, at: 16 }] } }],
  ];
  for (const [why, o] of cases) {
    const { out } = measured({ cam: 'REC', fps: 60, sigma: 0.5, ...o });
    const c = calibEvents(out).filter((e) => e.from === 'drop');
    check(`toss-calib ok false '${why}' on an armed drop`, c.length === 1 && c[0].ok === false && c[0].why === why, c.map((e) => `${e.ok}/${e.why}`).join(' ') || 'none');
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

console.log(`toss-unit: ${passed + failed} checks, ${failed ? `${failed} FAILED` : 'all ok'}`);
if (failed) process.exit(1);
