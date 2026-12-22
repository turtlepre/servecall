// Toss accuracy ([토스] mode, phase C): rendered toss sessions (tosssim.js)
// through the real TossPipeline at the processing size (long side 640), as
// accuracy.js does for serves. Each session: the set-up on its first frame
// (one tap on the baseline and the snapped line, as the app does; --taps: the
// true line as two taps), a calibrating drop (or two, or an entered lens
// height), then tosses of every kind (hit, drop, catch) with gaps between
// them. Serve events are matched to tosses by time: an event belongs to the
// last toss released before it.
//
//   node test/toss-accuracy.js --quick    npm test: REC, 60 fps, one drop, 8 tosses (loose guards)
//   node test/toss-accuracy.js            test:toss: the REC targets (>= 200 hits) and every report preset
//   options: --n N (tosses per run), --fps F, --cam PRESET (one run of that camera), --sensor exact|noisy,
//            --seed S, --only NAME[,NAME] (runs by name; --list prints them), --taps, --noise
//
// Some runs go by name only (EXTRA below, marked in --list): the conditions
// behind the README's limits that test:toss leaves out.
//
// The error of a set-up (a sensor that is off, a finger beside the line) is one
// draw a session, however many tosses follow. So the runs with one take many
// short sessions (30 of 4 tosses), and all their draws come from one stream;
// the report says how large they turned out.
//
// The REC run first measures the real centroid noise (detections against the
// true ball centres, and a histogram of the flight fits' residuals). Each run
// prints the measured rate with the reasons, the kind confusion table, bias /
// sd / p50 / p90 / max per output, Hc / pitch / roll errors, session-mean
// errors, false events, the line watch's events, the release and the cost of
// process() per frame (the bench of the cost target).

import { rng } from './sim.js';
import { makeTossSession, renderSession, sensorFromCamera, tossCamera } from './tosssim.js';
import { TossPipeline } from '../src/toss.js';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const QUICK = args.includes('--quick');
const TAPS = args.includes('--taps');
const NOISE = args.includes('--noise');
const SEED = Number(opt('--seed', 11));
const N_OPT = opt('--n', null);
const FPS_OPT = opt('--fps', null);
const CAM_OPT = opt('--cam', null);
const SENSOR_OPT = opt('--sensor', null);
const ONLY = opt('--only', null);

// ---- runs ---------------------------------------------------------------------------

const WARM = [1.05, 1.0, 0.85]; // night.js's warm cast
// REC carries the targets (spec E7); the others are reported, with the
// spec's soft guards (printed, not failing).
const RUNS = [
  { name: 'REC', cam: 'REC', hits: 200, target: true },
  { name: '30fps', cam: 'REC', fps: 30, soft: { apexP90: 7 } },
  { name: 'TILT', cam: 'TILT' },
  { name: 'LEFTY', cam: 'LEFTY' },
  { name: 'ROLL', cam: 'ROLL' },
  { name: 'OFFSET', cam: 'OFFSET', soft: { apexP90: 7 } },
  { name: 'FAR', cam: 'FAR' },
  { name: 'noisy', cam: 'REC', sensor: 'noisy', n: 120, per: 4, soft: { apexP90: 6 } },
  { name: 'twoDrops', cam: 'REC', sensor: 'none', calibration: 'twoDrops', soft: { pitchFrom: 'drops' } },
  { name: 'lens-3', cam: 'REC', calibration: 'none', lens: -0.03 },
  { name: 'lens+3', cam: 'REC', calibration: 'none', lens: 0.03 },
  { name: 'lens+12drop', cam: 'REC', calibration: 'drop', lens: 0.12, soft: { hc: 1.5 } },
  { name: 'SIDE2', cam: 'REC', spot: 2, soft: { measured: 85, apexP90: 7 } },
  { name: 'SIDE3', cam: 'REC', spot: 3 },
  { name: 'NEAR1', cam: 'REC', spot: -1 },
  { name: 'night60', cam: 'REC', lighting: 'night', exposure: 1 / 60, tint: WARM, noise: 4 },
  { name: 'flicker100', cam: 'REC', exposure: 1 / 180, light: { depth: 0.5, hz: 100, readout: 0.025 } },
  { name: 'flicker120', cam: 'REC', exposure: 1 / 180, light: { depth: 0.5, hz: 120, readout: 0.025 } },
  { name: 'shirt', cam: 'REC', shirt: 'yellow', gap: 'shirt' },
  { name: 'secondBall', cam: 'REC', secondBall: true, gap: 'second ball' },
  { name: 'LAND', cam: 'LAND' },
];
// By name only (--only). tapErr: the finger's error, sd per axis in full-frame
// px (8 px is about 0.8 mm on a phone's screen), of the one tap or, with taps,
// of the two; noHfov: the lens angle is not given, as in the app (the engine
// then takes 67 deg); jitter: sd of the frame times' error (s), passed as
// trusted times, or through the engine's FrameClock with untrusted (what the
// app asks for when the camera's clock jitters); ballScale: a dark ball.
const EXTRA = [
  { name: 'tap8', cam: 'REC', tapErr: 8, n: 120, per: 4 },
  { name: 'taps8', cam: 'REC', taps: true, tapErr: 8, n: 120, per: 4 },
  { name: 'taps8SIDE2', cam: 'REC', taps: true, tapErr: 8, spot: 2, n: 120, per: 4 },
  { name: 'fov60', cam: { D: 4.5, Hc: 1.5, pitch: 0, fovLong: 60 }, noHfov: true },
  { name: 'fov74', cam: { D: 4.5, Hc: 1.5, pitch: 0, fovLong: 74 }, noHfov: true },
  { name: 'fov60TILT', cam: { D: 4, Hc: 1.2, pitch: 'auto', fovLong: 60 }, noHfov: true },
  { name: 'fov74TILT', cam: { D: 4, Hc: 1.2, pitch: 'auto', fovLong: 74 }, noHfov: true },
  { name: 'low12at5', cam: { D: 5, Hc: 1.2, pitch: 0 } },
  { name: 'low10at5', cam: { D: 5, Hc: 1.0, pitch: 0 } },
  { name: 'low07at55', cam: { D: 5.5, Hc: 0.7, pitch: 0 } },
  { name: 'readout20', cam: { D: 4.5, Hc: 1.5, pitch: 0, readout: 0.02 } },
  { name: 'readout20LAND', cam: { D: 5.5, Hc: 1.5, pitch: 'auto', W: 1280, H: 720, readout: 0.02 } },
  { name: 'dark55', cam: 'REC', ballScale: 0.55 },
  { name: 'dark35', cam: 'REC', ballScale: 0.35 },
  { name: 'dark22', cam: 'REC', ballScale: 0.22 },
  { name: 'jitter1', cam: 'REC', jitter: 0.001 },
  { name: 'jitter2', cam: 'REC', jitter: 0.002 },
  { name: 'jitter5', cam: 'REC', jitter: 0.005 },
  { name: 'clock1', cam: 'REC', jitter: 0.001, untrusted: true },
  { name: 'clock2', cam: 'REC', jitter: 0.002, untrusted: true },
  { name: 'clock5', cam: 'REC', jitter: 0.005, untrusted: true },
];

// ---- one session --------------------------------------------------------------------

const median = (a) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const pct = (a, p) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

// --taps: the true baseline as two taps, the foot and a point 1 m along the
// line. The sim's point lies toward the camera's side, which falls below the
// picture when the foot is near its bottom (LAND: y 748 of 720, and setup()
// refuses 'offPicture'), so then the point 1 m the other way is tapped.
function twoTaps(sess, cam) {
  const on = (p) => p.x >= 0 && p.x < cam.W && p.y >= 0 && p.y < cam.H;
  const [a, b] = sess.line;
  if (on(b)) return [{ x: a.x, y: a.y }, { x: b.x, y: b.y }];
  const [A, B] = sess.lineWorld;
  const q = cam.project([2 * A[0] - B[0], 2 * A[1] - B[1], 2 * A[2] - B[2]]);
  return [{ x: a.x, y: a.y }, { x: q[0], y: q[1] }];
}

// The set-up errors of one session, from the run's own stream: the sensor's
// pitch and roll (sd 0.7 deg), the finger's on both taps (sd run.tapErr px).
function drawSetupError(run, re) {
  return {
    sensor: run.sensor === 'noisy' ? { pitch: 0.7 * re.gauss(), roll: 0.7 * re.gauss() } : null,
    taps: run.tapErr ? [0, 1].map(() => ({ x: run.tapErr * re.gauss(), y: run.tapErr * re.gauss() })) : null,
  };
}

// Renders one session through a fresh pipeline. Returns what score() reads.
// (err: its set-up errors, see drawSetupError)
export function runSession(run, { seed, n, fps, gap = [2, 4], taps = TAPS, noise = false, err = drawSetupError(run, rng(seed + 101)) } = {}) {
  const r = rng(seed);
  const cam = tossCamera(run.cam ?? 'REC');
  const sess = makeTossSession(r, {
    cam, n, calibration: run.calibration ?? 'drop', gap, spot: run.spot ?? 0,
    shirt: run.shirt, secondBall: run.secondBall,
  });
  const L = Math.max(cam.W, cam.H), w = Math.round(cam.W * 640 / L), h = Math.round(cam.H * 640 / L);
  const truthSensor = sensorFromCamera(cam);
  let sensor = truthSensor;
  if (run.sensor === 'none') sensor = null;
  if (err.sensor) sensor = { pitch: truthSensor.pitch + err.sensor.pitch, roll: truthSensor.roll + err.sensor.roll };
  const pipe = new TossPipeline({ fps });
  const lens = run.lens !== undefined ? cam.Hc + run.lens : null;
  const out = { sess, cam, w, h, sensor, truthSensor, err, events: [], costs: [], setup: null, centroid: [], resid: [], rms: [] };
  pipe.onMeasure = (m) => {
    if (!m.ok || !m.fit) return;
    out.rms.push(m.rms);
    if (noise) for (const q of m.fit.residuals()) out.resid.push(q);
  };
  const exposure = run.exposure ?? 1 / 500;
  renderSession(sess, {
    fps, W: w, H: h, seed: seed + 7, exposure, lighting: run.lighting ?? 'day', noise: run.noise ?? 2.5,
    light: run.light ? { ...run.light, exposure } : null, tint: run.tint ?? null,
    jitter: run.jitter ?? 0, ballScale: run.ballScale ?? 1,
  }, (f) => {
    if (!out.setup) {
      const tp = taps || run.taps ? twoTaps(sess, cam) : [{ x: sess.tap.x, y: sess.tap.y }];
      if (err.taps) tp.forEach((q, i) => { q.x += err.taps[i].x; q.y += err.taps[i].y; });
      out.setup = pipe.setup({ W: cam.W, H: cam.H, frame: { rgba: f.rgba, w: f.w, h: f.h }, taps: tp, courtSide: cam.courtSide, lensHeight: lens, sensor, hfov: run.noHfov ? null : cam.fovLong });
    }
    const a = performance.now();
    const res = pipe.process(f.t, f.rgba, f.w, f.h, { trusted: !run.untrusted, clock: 'media' });
    out.costs.push(performance.now() - a);
    for (const e of res.events) out.events.push({ ...e, at: f.t });
    if (noise) {
      // detections against the true centres of free, fully visible balls (processing px)
      for (const b of f.spec.truth) {
        if (b.held || !(b.phase === 'rise' || b.phase === 'fall') || b.vis < 0.999 || !b.q) continue;
        const [x, y] = b.q;
        if (x < 6 || y < 6 || x > f.w - 6 || y > f.h - 6) continue;
        let best = null, bd = 3;
        for (const cd of res.cands) {
          const d = Math.hypot(cd.x * w / cam.W - x, cd.y * h / cam.H - y);
          if (d < bd) { bd = d; best = cd; }
        }
        if (best) out.centroid.push([best.x * w / cam.W - x, best.y * h / cam.H - y]);
      }
    }
  });
  out.calib = pipe.calib;
  return out;
}

// Matches serve events to tosses: an event belongs to the last toss released
// (0.05 s of slack) before it, if it comes within 3 s of that toss's end;
// anything else is a false event, as is a second event for one toss.
export function score(out) {
  const { sess, events } = out;
  const rows = sess.trials.map((tr, i) => ({ i, tr, truth: tr.truth, calib: tr.calib, evs: [] }));
  const stray = [];
  for (const e of events) {
    if (e.type !== 'toss' && e.type !== 'toss-unmeasured') continue;
    let row = null;
    for (const x of rows) if (e.at >= x.tr.tR - 0.05) row = x;
    if (row && e.at <= row.tr.tE + 3) row.evs.push(e); else stray.push(e);
  }
  const calibs = events.filter((e) => e.type === 'toss-calib');
  return { rows, stray, calibs, firstCal: calibs.find((e) => e.from === 'drop' && e.ok) ?? null };
}

// ---- statistics ---------------------------------------------------------------------

function stats(a) {
  if (!a.length) return null;
  const n = a.length, m = a.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, n - 1));
  const ab = a.map(Math.abs);
  return { n, bias: m, sd, p50: median(ab), p90: pct(ab, 0.9), max: Math.max(...ab) };
}
const f1 = (v) => (v === null || v === undefined || Number.isNaN(v) ? '    -' : v.toFixed(1).padStart(5));
const f2 = (v) => (v === null || v === undefined || Number.isNaN(v) ? '-' : v.toFixed(2));

function newAcc(run, fps) {
  return {
    name: run.name, fps, sessions: 0, trials: 0, hits: 0, measuredHits: 0, measured: 0, why: {}, table: {}, kindRight: 0,
    zA: [], yA: [], zC: [], yC: [], dt: [], tA: [], tC: [], fall: [], zAall: [], yAall: [], kink: 0, relN: 0, tossErr: [], struck: [],
    hc: [], hcEnd: [], roll: [], pitch: [], pitchFrom: [], rollFrom: [], falseEv: 0, gross: 0, costs: [], centroid: [], resid: [], rms: [],
    sessMean: [], flagged: {}, lineOk: 0, lineStop: 0, setupFrom: {}, unknownWithContact: 0, drawn: { sensor: [], taps: [] }, t0: Date.now(),
  };
}

// Adds one session's numbers to acc.
function addSession(acc, run, out) {
  const sc = score(out);
  acc.sessions++;
  acc.costs.push(...out.costs);
  acc.centroid.push(...out.centroid);
  acc.resid.push(...out.resid);
  acc.rms.push(...out.rms);
  // a refused set-up is counted by its why (every toss of that session is then missing)
  const from = out.setup ? (out.setup.ok ? out.setup.from : `refused ${out.setup.why}`) : 'none';
  acc.setupFrom[from] = (acc.setupFrom[from] || 0) + 1;
  acc.falseEv += sc.stray.length;
  if (out.err.sensor) acc.drawn.sensor.push(out.err.sensor.pitch, out.err.sensor.roll);
  if (out.err.taps) for (const q of out.err.taps.slice(0, run.taps ? 2 : 1)) acc.drawn.taps.push(q.x, q.y);
  const sess = [];
  for (const row of sc.rows) {
    const T = row.truth, evs = row.evs;
    // a calibrating drop while the height is unknown gives only its toss-calib
    if (row.calib) {
      const hcKnown = run.lens !== undefined || row.i > 0;
      if (!hcKnown && evs.length) acc.falseEv += evs.length;
      if (hcKnown && evs.length > 1) acc.falseEv += evs.length - 1;
      continue;
    }
    if (evs.length > 1) acc.falseEv += evs.length - 1;
    acc.trials++;
    const isHit = T.kind === 'hit';
    if (isHit) acc.hits++;
    const e = evs[0] ?? null;
    const got = !e ? 'missing' : e.type === 'toss' ? e.kind : `unmeasured ${e.why}`;
    const key = `${T.kind}->${got}`;
    acc.table[key] = (acc.table[key] || 0) + 1;
    if (e && e.kind === T.kind) acc.kindRight++;
    if (!e) { acc.why.missing = (acc.why.missing || 0) + 1; continue; }
    if (e.type !== 'toss') { acc.why[e.why] = (acc.why[e.why] || 0) + 1; continue; }
    acc.measured++;
    if (e.kind === 'unknown' && (e.contact || e.dt !== null || e.fall !== null)) acc.unknownWithContact++;
    for (const fl of e.quality.flags) acc.flagged[fl] = (acc.flagged[fl] || 0) + 1;
    const ezA = 100 * (e.apex.Z - T.apex.Z), eyA = 100 * (e.apex.Y - T.apex.Y);
    acc.zAall.push(ezA); acc.yAall.push(eyA);
    acc.tA.push(1000 * (e.apex.t - T.apex.t));
    if (e.release) {
      acc.relN++;
      if (e.release.how === 'kink') { acc.kink++; if (e.toss !== null) acc.tossErr.push(100 * (e.toss - T.toss)); }
    }
    if (!isHit || e.kind !== 'hit') continue; // a hit read as another kind: its apex counts above, no contact
    acc.measuredHits++;
    acc.zA.push(ezA); acc.yA.push(eyA);
    acc.struck.push([T.dt, ezA]);
    sess.push(ezA);
    if (Math.abs(ezA) > 15) acc.gross++;
    if (e.contact && T.contact) {
      acc.zC.push(100 * (e.contact.Z - T.contact.Z)); acc.yC.push(100 * (e.contact.Y - T.contact.Y));
      acc.tC.push(1000 * (e.contact.t - T.contact.t));
      acc.dt.push(1000 * (e.dt - T.dt));
      acc.fall.push(100 * (e.fall - T.fall));
    }
  }
  if (sess.length >= 3) acc.sessMean.push(sess.reduce((q, x) => q + x, 0) / sess.length);
  if (sc.firstCal) {
    acc.hc.push(100 * (sc.firstCal.Hc - out.cam.Hc));
    acc.roll.push(sc.firstCal.roll - out.truthSensor.roll);
  }
  for (const e of sc.calibs) if (e.from === 'line') { if (e.ok) acc.lineOk++; else acc.lineStop++; }
  const cal = out.calib;
  if (cal && cal.Hc !== null) acc.hcEnd.push(100 * (cal.Hc - out.cam.Hc));
  if (cal) { acc.pitch.push(cal.pitch - out.truthSensor.pitch); acc.pitchFrom.push(cal.pitchFrom); acc.rollFrom.push(cal.rollFrom); }
}

// Runs sessions of a run until it has n tosses (or, for the target run
// without --n, `run.hits` hits).
export function collect(run, { n = null, fps, seed, perSession = 12, gap = [2, 4], noise = false, taps = TAPS } = {}) {
  const acc = newAcc(run, fps), per = run.per ?? perSession;
  const re = rng(seed + 101); // the set-up errors of all its sessions
  for (let s = 0; ; s++) {
    if (n !== null && acc.trials >= n) break;
    if (n === null && acc.hits >= (run.hits ?? 0) && acc.trials >= 60) break;
    const k = n !== null ? Math.min(per, n - acc.trials) : per;
    const out = runSession(run, { seed: seed + 1000 * s, n: k, fps, gap, noise, taps, err: drawSetupError(run, re) });
    addSession(acc, run, out);
  }
  acc.secs = (Date.now() - acc.t0) / 1000;
  return acc;
}

export function report(acc, run, { targets = false } = {}) {
  const lines = [];
  const rate = acc.hits ? 100 * acc.measuredHits / acc.hits : NaN;
  const kindRate = 100 * acc.kindRight / Math.max(1, acc.trials);
  const whys = Object.entries(acc.why).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  const T = (s) => (targets ? `  [target ${s}]` : '');
  lines.push(`== ${acc.name}: ${acc.fps} fps, ${acc.sessions} sessions, ${acc.trials} tosses (${acc.hits} hits), set-up ${Object.entries(acc.setupFrom).map(([k, v]) => `${k} ${v}`).join(', ')}, ${acc.secs.toFixed(0)} s`);
  const rmsOf = (a) => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length);
  if (acc.drawn.sensor.length) lines.push(`  the sensor's errors as drawn: rms ${rmsOf(acc.drawn.sensor.filter((_, i) => i % 2 === 0)).toFixed(2)} deg of pitch, ${rmsOf(acc.drawn.sensor.filter((_, i) => i % 2)).toFixed(2)} deg of roll`);
  if (acc.drawn.taps.length) lines.push(`  the finger's errors as drawn: rms ${rmsOf(acc.drawn.taps).toFixed(1)} px per axis`);
  lines.push(`  measured hits ${acc.measuredHits}/${acc.hits} = ${rate.toFixed(1)} %${T('>= 90 %')}; all kinds measured ${acc.measured}/${acc.trials}; unmeasured or missing: ${whys}`);
  lines.push(`  kind right ${acc.kindRight}/${acc.trials} = ${kindRate.toFixed(1)} %${T('>= 95 %')}; unknown ends with a contact ${acc.unknownWithContact}`);
  lines.push(`  kinds (truth -> event): ${Object.entries(acc.table).sort().map(([k, v]) => `${k} ${v}`).join(', ')}`);
  lines.push('  output                      n   bias    sd   p50   p90   max');
  const row = (label, a, tgt = '') => {
    const s = stats(a);
    lines.push(`  ${label.padEnd(24)} ${String(s ? s.n : 0).padStart(4)} ${s ? [s.bias, s.sd, s.p50, s.p90, s.max].map(f1).join(' ') : '  (none)'}${tgt ? T(tgt) : ''}`);
    return s;
  };
  const S = {
    zA: row('apex Z, hits (cm)', acc.zA, 'p90 < 5, median < 2.5, |bias| < 1'),
    zC: row('contact Z (cm)', acc.zC, 'p90 < 5'),
    yA: row('apex Y, hits (cm)', acc.yA, 'p90 < 10'),
    yC: row('contact Y (cm)', acc.yC, 'p90 < 10'),
    dt: row('apex to contact (ms)', acc.dt, 'p90 < 25'),
    fall: row('fall (cm)', acc.fall, 'p90 < 3'),
  };
  // A ball struck at its apex shows none of its fall, which is where the
  // apex height is weakest: the errors by the true time from apex to contact.
  const by = (label, a, b) => { const s = stats(acc.struck.filter(([d]) => d >= a && d < b).map((x) => x[1])); return `${label} ${s ? `n ${s.n} p50 ${s.p50.toFixed(1)} p90 ${s.p90.toFixed(1)} max ${s.max.toFixed(1)}` : 'n 0'}`; };
  lines.push(`  apex Z by when struck (cm): ${by('before or < 50 ms after the apex:', -Infinity, 0.05)}; ${by('50-100 ms:', 0.05, 0.1)}; ${by('>= 100 ms:', 0.1, Infinity)}`);
  row('contact time (ms)', acc.tC);
  row('apex time, all (ms)', acc.tA);
  row('apex Z, all kinds (cm)', acc.zAall);
  row('apex Y, all kinds (cm)', acc.yAall);
  const hc = stats(acc.hc), he = stats(acc.hcEnd), ro = stats(acc.roll), pi = stats(acc.pitch), sm = stats(acc.sessMean);
  lines.push(`  Hc after the first drop: ${hc ? `bias ${f2(hc.bias)} sd ${f2(hc.sd)} max |err| ${f2(hc.max)} cm over ${hc.n}` : '-'}${T('within 1.5 cm in every session')}; at the end: ${he ? `max |err| ${f2(he.max)} cm over ${he.n}` : '-'}`);
  lines.push(`  roll after the drop: ${ro ? `bias ${ro.bias.toFixed(3)} max |err| ${ro.max.toFixed(3)} deg` : '-'}${T('within 0.2 deg')}; pitch at the end: ${pi ? `bias ${pi.bias.toFixed(3)} max |err| ${pi.max.toFixed(3)} deg` : '-'} (pitch from ${[...new Set(acc.pitchFrom)].join('/') || '-'}, roll from ${[...new Set(acc.rollFrom)].join('/') || '-'})`);
  lines.push(`  session-mean apex Z error (hits): ${sm ? `bias ${f2(sm.bias)} sd ${f2(sm.sd)} max |mean| ${f2(sm.max)} cm over ${sm.n} sessions` : '-'}`);
  const tossP90 = acc.tossErr.length ? pct(acc.tossErr.map(Math.abs), 0.9) : NaN;
  lines.push(`  release (approximate): kink ${acc.kink}/${acc.relN} = ${(100 * acc.kink / Math.max(1, acc.relN)).toFixed(0)} %, toss height p90 ${f1(tossP90).trim()} cm over ${acc.tossErr.length} kink tosses`);
  lines.push(`  false events ${acc.falseEv}${T('0')}; apex errors > 15 cm ${acc.gross}${T('0')}; line watch: followed ${acc.lineOk}, stopped ${acc.lineStop}; flags ${Object.entries(acc.flagged).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  const c = acc.costs;
  lines.push(`  process() per frame: median ${median(c).toFixed(2)} ms, p90 ${pct(c, 0.9).toFixed(2)} ms, p99 ${pct(c, 0.99).toFixed(2)} ms, max ${Math.max(...c).toFixed(1)} ms over ${c.length} frames${T('median <= 3 ms')}`);
  const fail = [];
  if (targets) {
    if (!(S.zA && S.zA.p90 < 5 && S.zA.p50 < 2.5 && Math.abs(S.zA.bias) < 1)) fail.push('apex Z');
    if (!(S.zC && S.zC.p90 < 5)) fail.push('contact Z');
    if (!(S.yA && S.yA.p90 < 10)) fail.push('apex Y');
    if (!(S.yC && S.yC.p90 < 10)) fail.push('contact Y');
    if (!(S.dt && S.dt.p90 < 25)) fail.push('apex to contact');
    if (!(S.fall && S.fall.p90 < 3)) fail.push('fall');
    if (!(hc && hc.n === acc.sessions && hc.max <= 1.5)) fail.push('Hc');
    if (!(ro && ro.max <= 0.2)) fail.push('roll');
    if (!(rate >= 90)) fail.push('measured rate');
    if (!(kindRate >= 95)) fail.push('kinds');
    if (acc.unknownWithContact) fail.push('unknown with a contact');
    if (acc.falseEv) fail.push('false events');
    if (acc.gross) fail.push('gross errors');
    if (!(median(c) <= 3)) fail.push('cost');
  }
  if (run.soft) {
    const so = run.soft, miss = [];
    if (so.apexP90 !== undefined && !(S.zA && S.zA.p90 < so.apexP90)) miss.push(`apex p90 < ${so.apexP90} cm`);
    if (so.measured !== undefined && !(rate >= so.measured)) miss.push(`measured >= ${so.measured} %`);
    if (so.hc !== undefined && !(he && he.n === acc.sessions && he.max <= so.hc)) miss.push(`Hc within ${so.hc} cm after the drop`);
    if (so.pitchFrom && !(acc.pitchFrom.length && acc.pitchFrom.every((x) => x === so.pitchFrom))) miss.push(`pitchFrom ${so.pitchFrom}`);
    lines.push(`  soft guard: ${miss.length ? `missed (${miss.join(', ')})` : 'met'}`);
  }
  if (run.gap) lines.push(`  named gap (${run.gap}): measured and reported as is`);
  if (run.shirt) lines.push(`  yellowNear flagged on ${acc.flagged.yellowNear || 0} of ${acc.measured} measured tosses`);
  return { lines, fail, S, rate, kindRate, hc, he };
}

// The real centroid noise: detections against the true centres (processing
// px) and the flight fits' residuals (rectified full-frame px).
function noiseReport(acc, scale) {
  const out = [];
  const d = acc.centroid;
  if (d.length) {
    const e = d.map((q) => Math.hypot(q[0], q[1]));
    const sx = stats(d.map((q) => q[0])), sy = stats(d.map((q) => q[1]));
    const hist = new Array(8).fill(0);
    for (const v of e) hist[Math.min(7, Math.floor(v / 0.1))]++;
    out.push(`centroid noise: detections against the true centres of ${d.length} free, fully visible balls (processing px; x${scale} for full-frame px)`);
    out.push(`  x: bias ${sx.bias.toFixed(3)} sd ${sx.sd.toFixed(3)}; y: bias ${sy.bias.toFixed(3)} sd ${sy.sd.toFixed(3)}; |error| p50 ${median(e).toFixed(3)} p90 ${pct(e, 0.9).toFixed(3)} max ${Math.max(...e).toFixed(2)}`);
    out.push(`  |error| histogram, 0.1 px bins: ${hist.map((v, i) => `${(i / 10).toFixed(1)}${i === 7 ? '+' : ''}:${v}`).join(' ')}`);
  }
  const r = acc.resid;
  if (r.length) {
    const ax = r.flatMap((q) => [q[0], q[1]]);
    const s = stats(ax);
    const hist = new Array(9).fill(0);
    for (const v of ax) hist[Math.min(8, Math.floor(Math.abs(v) / 0.25))]++;
    out.push(`fit residuals (rectified full-frame px, per axis) over ${r.length} points of ${acc.rms.length} measured flights: sd ${s.sd.toFixed(3)}, |r| p50 ${s.p50.toFixed(3)} p90 ${s.p90.toFixed(3)} max ${s.max.toFixed(2)}; per-flight rms p50 ${median(acc.rms).toFixed(3)} p90 ${pct(acc.rms, 0.9).toFixed(3)}`);
    out.push(`  |r| histogram, 0.25 px bins: ${hist.map((v, i) => `${(i / 4).toFixed(2)}${i === 8 ? '+' : ''}:${v}`).join(' ')}`);
  }
  return out;
}

function summaryLine(acc, out) {
  const s = out.S;
  const p = (x, k = 'p90') => (x ? x[k].toFixed(1) : '-');
  return `${acc.name.padEnd(12)} ${String(acc.fps).padStart(3)} ${String(acc.trials).padStart(4)} ${out.rate.toFixed(0).padStart(4)}% ${out.kindRate.toFixed(0).padStart(4)}%  ${p(s.zA, 'p50').padStart(5)} ${p(s.zA).padStart(5)} ${(s.zA ? s.zA.bias.toFixed(1) : '-').padStart(6)} ${p(s.zC).padStart(5)} ${p(s.yA).padStart(5)} ${p(s.yC).padStart(5)} ${p(s.dt).padStart(5)} ${p(s.fall).padStart(6)} ${(out.hc ? out.hc.max.toFixed(1) : '-').padStart(5)} ${String(acc.falseEv).padStart(3)} ${median(acc.costs).toFixed(2).padStart(5)} ${acc.secs.toFixed(0).padStart(5)}`;
}

// ---- main -----------------------------------------------------------------------------

function main() {
  if (args.includes('--list')) { for (const r of RUNS) console.log(r.name); for (const r of EXTRA) console.log(`${r.name}  (by name only)`); return; }
  const t0 = Date.now();
  if (QUICK) {
    // npm test: REC, 60 fps, a drop calibration, then 8 tosses with gaps U(2, 3) s
    const run = { name: 'quick REC', cam: CAM_OPT ?? 'REC', ...(SENSOR_OPT === 'noisy' ? { sensor: 'noisy' } : {}) };
    const n = Number(N_OPT ?? 8);
    const acc = collect(run, { n, fps: Number(FPS_OPT ?? 60), seed: SEED, perSession: n, gap: [2, 3] });
    const out = report(acc, run);
    for (const l of out.lines) console.log(l);
    const maxZ = Math.max(0, ...acc.zAall.map(Math.abs)), maxY = Math.max(0, ...acc.yAall.map(Math.abs), ...acc.yC.map(Math.abs));
    const need = Math.ceil(0.75 * n), needK = Math.ceil(0.875 * n);
    const guards = [
      [acc.measured >= need, `measured ${acc.measured}/${acc.trials} (>= ${need})`],
      [acc.kindRight >= needK, `kinds right ${acc.kindRight}/${acc.trials} (>= ${needK})`],
      [maxZ < 8, `max apex error ${maxZ.toFixed(1)} cm (< 8)`],
      [maxY < 12, `max front/back error ${maxY.toFixed(1)} cm (< 12)`],
    ];
    const bad = guards.filter((g) => !g[0]);
    console.log(`toss-accuracy --quick: ${guards.map((g) => `${g[0] ? 'ok' : 'FAIL'} ${g[1]}`).join('; ')}; false events ${acc.falseEv} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    if (bad.length) process.exit(1);
    return;
  }
  let runs = RUNS;
  if (ONLY) {
    const names = ONLY.split(',');
    runs = [...RUNS, ...EXTRA].filter((r) => names.includes(r.name));
    if (runs.length !== names.length) { console.error(`unknown run in --only ${ONLY} (see --list)`); process.exit(2); }
  } else if (CAM_OPT) runs = [{ name: CAM_OPT, cam: CAM_OPT }];
  const fails = [], sums = [];
  for (const run0 of runs) {
    const run = { ...run0, ...(SENSOR_OPT ? { sensor: SENSOR_OPT } : {}) };
    const fps = Number(FPS_OPT ?? run.fps ?? 60);
    const n = N_OPT !== null ? Number(N_OPT) : run.hits ? null : run.n ?? 60;
    const acc = collect(run, { n, fps, seed: SEED, noise: !!run.target || NOISE });
    if (run.target || NOISE) for (const l of noiseReport(acc, 2)) console.log(l);
    // the targets hold for REC at 60 fps with the sensor exact
    const out = report(acc, run, { targets: !!run.target && fps === 60 && run.sensor !== 'noisy' });
    for (const l of out.lines) console.log(l);
    if (out.fail.length) { console.log(`  FAIL ${out.fail.join(', ')}`); fails.push(`${run.name}: ${out.fail.join(', ')}`); }
    sums.push(summaryLine(acc, out));
  }
  console.log('');
  console.log('run          fps    n  meas kinds   zA50  zA90 zAbias  zC90  yA90  yC90  dt90 fall90    Hc  FE  ms/f  secs');
  for (const l of sums) console.log(l);
  console.log(`toss-accuracy: ${fails.length ? `FAIL ${fails.join('; ')}` : 'ok'} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  if (fails.length) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
