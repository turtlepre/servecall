// What the toss pipeline gives out, with ideal detections ([토스] mode,
// phase C):
//   node test/toss-events.js           every scene at 30 and 60 fps (test:toss)
//   node test/toss-events.js --quick   a few scenes at 60 fps (npm test)
//   options: --only NAME[,NAME], --fps F, --seed N (5), --verbose
// Without --seed the scenes lob, lens15, wrongHeight and side35 also run seeds
// that once failed.
//
// The detector is replaced by each ball's projected centre plus pixel noise
// (stroke-events.js's pattern): a ball is seen when at least half of it is
// visible (of a ball just caught, a tenth), inside the picture, and not still
// for 0.6 s (the background median absorbs a ball at rest). This checks the
// event logic over sessions of tosses (tosssim.js): event types, kinds and
// `why`, no serve event before a toss, exactly one serve event per gated toss
// (none for a drop while Hc is unknown, none for a toss more than 3 m off),
// the order, `prev` and `n` of `toss-calib`, apex time within 5 ms and contact
// time within half a frame period. No pixels are passed, so the line watch is
// toss-unit's.
// (How well the ball is found in a picture is for toss-accuracy.js.)

import { rng, BALL_R } from './sim.js';
import { flyWithContact, makeTossSession, sensorFromCamera, tossCamera, visibleShare } from './tosssim.js';
import { TossPipeline } from '../src/toss.js';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const QUICK = args.includes('--quick');
const VERBOSE = args.includes('--verbose');
const ONLY = opt('--only', null);
const FPS = opt('--fps', null);
const SEED = Number(opt('--seed', 5));

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok || VERBOSE) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failed++;
  return ok;
};

// ---- one scene -------------------------------------------------------------------

// Probes may watch every scene's pipeline and result (none in the test itself).
export const hooks = { onPipe: null, onScene: null };

// An event with every time in it `by` s earlier.
function earlier(e, by) {
  const at = (o) => (o && o.t !== undefined ? { ...o, t: o.t - by } : o);
  return {
    ...at(e), ...(e.type === 'toss' ? { apex: at(e.apex), contact: at(e.contact), release: at(e.release) } : {}),
    ...(e.debug ? { debug: { ...e.debug, pts: e.debug.pts.map(at) } } : {}),
  };
}

// Runs a session through a TossPipeline with ideal detections.
//   cam: preset or tossCamera options; sess: makeTossSession options;
//   setup: { lensHeight, prior, sensor: 'exact' | null | { pitch, roll } };
//   sigma: detection noise (full-frame px); drop: share of frames not delivered;
//   clock: 'media' | 'now'; hide(t, ball, sess): true to hide a sighting;
//   stride2At: setStride(2) from this time; bump: { at, droll, dpitch } (the
//   camera turns at `at`; sensor convention, deg); readings: setSensor every
//   second with the mean of the last second's reading; jump: { at, before,
//   clock } (the frame times jump at `at`: until then the pipeline is given
//   times `before` s later, from the clock `clock`, and then resetState();
//   the events are given back in the scene's time); others(sess): more balls
//   that are not the server's, [{ t0, traj }] one after the other, as lobs.
// Returns { events (each with `at`), sess, cam, pipe, seen } (seen: { t, id }
// for every toss ball the pipeline was given on a frame it looked at).
export function scene({ cam = 'REC', fps = 60, sess: so = {}, setup = {}, sigma = 0.5, drop = 0, clock = 'media', hide = null, stride2At = null, bump = null, readings = false, jump = null, others = null, seed = SEED, onPipe = hooks.onPipe } = {}) {
  const r = rng(seed);
  const camera = tossCamera(cam);
  const sess = makeTossSession(r, { cam: camera, ...so });
  if (others) sess.lobs.push(...others(sess));
  const W = camera.W, H = camera.H, L = Math.max(W, H);
  const w = Math.round(W * 640 / L), h = Math.round(H * 640 / L);
  let pc = camera.atSize(w, h);
  const pipe = new TossPipeline({ fps });
  if (onPipe) onPipe(pipe);
  const truthSensor = sensorFromCamera(camera);
  const sensor = setup.sensor === undefined || setup.sensor === 'exact' ? truthSensor : setup.sensor;
  // the true baseline as two taps: the spot and a point toward the phone
  // (closer than the 1 m of sess.line when that is off the picture)
  const [A, B] = sess.lineWorld;
  let tap2 = null;
  for (const u of [1, 0.6, 0.3]) {
    const q = camera.project(A.map((v, i) => v + u * (B[i] - v)));
    if (q && q[0] >= 0 && q[0] <= W && q[1] >= 0 && q[1] <= H) { tap2 = { x: q[0], y: q[1] }; break; }
  }
  pipe.setup({
    W, H, taps: [{ x: sess.line[0].x, y: sess.line[0].y }, tap2], courtSide: camera.courtSide,
    lensHeight: setup.lensHeight ?? null, prior: setup.prior ?? null, sensor, hfov: camera.fovLong,
  });
  let cur = [], looked = false;
  pipe.detector.process = () => { looked = true; return cur; };
  // what the pipeline saw: the toss balls delivered on the frames it looked at
  const seen = [];
  const rn = rng(seed + 1), rd = rng(seed + 2);
  const still = new Map();
  const events = [];
  const phase = 0.37 / fps;
  // the instantaneous sensor (a bump turns it) and its 1 s means
  const sensorAt = (t) => {
    if (!bump || t < bump.at) return truthSensor;
    return { pitch: truthSensor.pitch + (bump.dpitch ?? 0), roll: truthSensor.roll + (bump.droll ?? 0) };
  };
  let nextReading = 1;
  let bumped = false, jumped = !jump;
  for (let k = 0; k / fps + phase < sess.tEnd; k++) {
    const t = k / fps + phase;
    if (bump && !bumped && t >= bump.at) {
      // sensor convention: roll + is the opposite of the camera's (tosssim.js)
      pc = camera.moved({ droll: -(bump.droll ?? 0), dpitch: bump.dpitch ?? 0 }).atSize(w, h);
      bumped = true;
    }
    if (stride2At !== null && t >= stride2At && pipe.stride !== 2) pipe.setStride(2);
    if (drop && rd() < drop) continue;
    const spec = sess.frameSpec(t, 1e-4, pc);
    cur = [];
    const ids = [];
    // the balls in flight or in a hand, and the extra balls (a second ball in
    // the tossing hand, one in the pocket) that are drawn with the body
    const prims = spec.back.concat(spec.front);
    const balls = spec.truth.slice();
    for (const p of prims) {
      if (!p.extraBall) continue;
      const q = pc.project(p.a);
      balls.push({ id: p.front ? 'pocket' : 'second', q, vis: visibleShare(pc, p.a, prims.filter((o) => o !== p)) });
    }
    for (const b of balls) {
      // (More than half of a ball lies behind the hand that caught it when the
      // player is tall. The detector finds what is left: in rendered catches of
      // players from 1.65 to 1.95 m all 1,584 sightings, 0.1 to 0.8 visible.)
      if (!b.q || b.vis < (b.phase === 'caught' ? 0.1 : 0.5)) continue;
      const [x, y, d] = b.q;
      if (x < 0 || x >= w || y < 0 || y >= h) continue;
      if (hide && hide(t, b, sess)) continue;
      // a ball still for 0.6 s is in the background median
      const hist = still.get(b.id) || [];
      hist.push({ t, x, y });
      while (hist.length && hist[0].t < t - 0.6) hist.shift();
      still.set(b.id, hist);
      if (hist.length > 5 && hist.every((p) => Math.hypot(p.x - x, p.y - y) < 0.5)) continue;
      const rr = pc.f * BALL_R / d, s = sigma * w / W;
      cur.push({ x: x + rn.gauss() * s, y: y + rn.gauss() * s, r: rr, area: Math.PI * rr * rr, cover: 1 });
      if (typeof b.id === 'number') ids.push(b.id);
    }
    if (!jumped && t >= jump.at) { pipe.resetState(); jumped = true; }
    const late = jumped ? 0 : jump.before;
    looked = false;
    const res = pipe.process(t + late, null, w, h, { trusted: true, clock: jumped ? clock : jump.clock ?? clock });
    if (looked) for (const id of ids) seen.push({ t, id });
    for (const e of res.events) events.push({ ...(late ? earlier(e, late) : e), at: t });
    if (readings && t >= nextReading) {
      // the mean of the last second (the bump half-way through it gives half)
      const m = { pitch: 0, roll: 0 };
      for (let i = 0; i < 10; i++) { const s = sensorAt(t - (i + 0.5) / 10); m.pitch += s.pitch / 10; m.roll += s.roll / 10; }
      pipe.setSensor(m);
      nextReading += 1;
    }
  }
  const res = { events, sess, cam: camera, pipe, seen };
  if (hooks.onScene) hooks.onScene(res);
  return res;
}

// Serve events per toss: an event belongs to the toss whose flight (from
// 0.1 s before its release to its end) holds the middle of the event's free
// points (debug.pts; a second serve can be released before the first one's
// event is decided); others are stray.
export function byToss(out) {
  const rows = out.sess.trials.map((tr, i) => ({ i, tr, T: tr.truth, evs: [] }));
  const stray = [], lobs = [];
  // the ball a free point belongs to: the trial ball or lob drawn nearest to
  // it (within 3 % of the picture), else null (a lob flies at the same time
  // as a toss now and then, so the time alone cannot tell them apart)
  const owner = (p) => {
    let best = null, bd = 0.03 * Math.max(out.cam.W, out.cam.H);
    for (const b of out.sess.ballsAt(p.t)) {
      if (b.id !== 'lob' && typeof b.id !== 'number') continue;
      const q = out.cam.project(b.P);
      if (!q) continue;
      const d = Math.hypot(q[0] - p.x, q[1] - p.y);
      if (d < bd) { bd = d; best = b.id; }
    }
    return best;
  };
  for (const e of out.events) {
    if (e.type !== 'toss' && e.type !== 'toss-unmeasured') continue;
    const pts = e.debug.pts.filter((p) => p.phase === 'free');
    const P = (pts.length ? pts : e.debug.pts).slice().sort((a, b) => a.t - b.t);
    const tm = P[P.length >> 1].t;
    const votes = new Map();
    for (const p of P) { const o = owner(p); if (o !== null) votes.set(o, (votes.get(o) || 0) + 1); }
    let who = null, nv = 0;
    for (const [o, v] of votes) if (v > nv) { nv = v; who = o; }
    if (who === 'lob') { lobs.push(e); continue; }
    const row = typeof who === 'number' ? rows[who] : rows.find((x) => tm >= x.tr.tR - 0.1 && tm <= x.tr.tE);
    if (row) row.evs.push(e);
    else if ((out.sess.lobs || []).some((l) => tm >= l.t0 && tm <= l.t0 + l.traj.T[l.traj.T.length - 1])) lobs.push(e);
    else stray.push(e);
  }
  return { rows, stray, lobs, calibs: out.events.filter((e) => e.type === 'toss-calib') };
}

// The standard checks of a scene. expect(row) -> { type: 'toss' | 'toss-unmeasured' | null, kind?, why?, any? }
// (any: one serve event of any type); calibs: the expected toss-calib events in order,
// [{ from, ok, n, prev: null | 'entered' | 'drop' | ..., why }] (fields left out are not checked).
// Timing: the apex time within 5 ms when the ball was seen on 12 or more
// frames after its apex; for a hit sooner after it, 8 ms (9-11 frames), 10 ms
// (6-8), 20 ms (1-5) and 30 ms for a hit at or before the apex (no frame
// after it): a window that ends soon after the apex leaves the apex time to
// trade off against the ball's drift toward or away from the phone, which
// the few frames after it barely tell (a drift misjudged by 0.045 /s moves
// the apex of a 1.5 m higher ball by about 7 ms; 13 ms without noise for a
// hit 18 ms before its apex with a 0.3 m/s drift). Over 1254 hits (40 seeds
// of plain, side2, lob and secondBall at 30 and 60 fps, 0.5 px) the rms was
// 1.2, 2.3, 2.8, 4.2, 6.7 and 8.5 ms in the 12+, 9-11, 6-8, 2-5, 1 and 0
// classes, the largest (over the depth ratio below) 3.6, 5.3, 7.2, 15.1, 15.1
// and 18.3 ms, and 8.0 ms with 7 frames after in 'high'; 15.9 ms with one
// frame after the apex and frames dropped. All of these grow with the depth
// ratio for a toss farther than the tapped spot (see checkScene); the contact time
// within half the span between the ball's last sighting before the contact
// and its first after it (half a frame period when the frames on both sides
// of the contact saw the ball; no estimate can do better when the racket hid
// it or a frame was dropped), and with no sighting after it, within the time
// from the last sighting to the contact (at least half a period).
function checkScene(name, out, { expect, calibs = null, fps, strideFrom = null }) {
  const { rows, stray, lobs } = byToss(out);
  check(`${name}: no serve event outside a toss`, stray.length === 0, stray.map((e) => `${e.type}/${e.why ?? e.kind}@${e.at.toFixed(2)}`).join(' '));
  const period = 1 / fps;
  // A lob on the next court that passes the toss gate (rising from 1 m, its
  // apex within 3 m front/back) is a toss-like flight beside the spot: its
  // one event is unmeasured 'sideways' or 'far' ('short' when it left the
  // picture sooner than a measurement needs, as for a toss below), never a
  // measured toss.
  const free = (e) => { const P = e.debug.pts.filter((p) => p.phase === 'free'); return P.length ? P[P.length - 1].t - P[0].t : 0; };
  const lobOk = (e) => e.type === 'toss-unmeasured' && (e.why === 'sideways' || e.why === 'far' || (e.why === 'short' && free(e) < 0.35 + 2 * period));
  if (lobs.length) check(`${name}: next-court lobs that pass the gate are 'sideways' or 'far' (${lobs.length})`, lobs.every(lobOk), lobs.map((e) => `${e.type}/${e.why ?? e.kind}@${e.at.toFixed(2)}`).join(' '));
  // the period the pipeline sees (stride 2 skips every other frame)
  const periodAt = (t) => (strideFrom !== null && t >= strideFrom ? 2 : 1) / fps;
  const sightings = (i) => out.seen.filter((q) => q.id === i).map((q) => q.t);
  // A toss farther from the phone than the tapped spot (the serving spot
  // along the line, Decision 14) is seen at a smaller scale: the same pixel
  // noise is more of a metre, and the apex time is as much less precise (at
  // 2 m farther, 9-11 frames after the apex: rms 2.2 ms, largest 4.2 over 20
  // seeds, against 2 ms at the spot), so its apex tolerance grows with the
  // depth ratio.
  const depth = (P) => out.cam.project(P)[2];
  const dTap = depth([out.sess.X0, 0, 0]);
  let timing = 0, late = 0, wide = 0, riseOnly = 0, short = 0, farMax = 1, timingBad = [];
  for (const row of rows) {
    const x = expect(row);
    const label = `${name}: toss ${row.i} (${row.T.kind}${row.tr.calib ? ', calib' : ''})`;
    if (!x || x.type === null) {
      check(`${label} gives no serve event`, row.evs.length === 0, row.evs.map((e) => `${e.type}/${e.why ?? e.kind}`).join(' '));
      continue;
    }
    if (!check(`${label} gives one serve event`, row.evs.length === 1, `got ${row.evs.map((e) => `${e.type}/${e.why ?? e.kind}`).join(' ') || 'none'}`)) continue;
    const e = row.evs[0];
    if (x.any) continue;
    const st = sightings(row.i);
    const tEnd = row.T.contact ? row.T.contact.t : Infinity;
    const after = st.filter((t) => t > row.T.apex.t && t < tEnd).length;
    let okType = e.type === x.type && (x.kind === undefined || e.kind === x.kind) && (x.why === undefined || e.why === x.why);
    // A hit at or before its apex leaves the rise alone, which cannot tell
    // the ball's drift toward or away from the phone: with the drift free its
    // apex height can be less precise than the measurement gate (8 cm for a
    // 3.6 m toss at 30 fps), and 'fit' is then the right answer. So it is
    // when the ball was last seen within 0.07 s after its apex (it has fallen
    // under 2.5 cm by then: one frame at 15 fps).
    const seenAfter = Math.max(-1, ...st.filter((t) => t < tEnd)) - row.T.apex.t;
    if (!okType && x.type === 'toss' && row.T.kind === 'hit' && seenAfter <= 0.07 && e.type === 'toss-unmeasured' && e.kind === 'hit' && e.why === 'fit') { okType = true; riseOnly++; }
    // A flight seen free for less than the measurement's span (0.35 s, plus
    // the frames the release takes: a low toss hit before its apex with the
    // racket hiding the frames before the contact) is rightly 'short'.
    const seenFree = st.filter((t) => t >= row.tr.tR && t < (row.T.contact ? row.T.contact.t : row.tr.tE));
    const freeSpan = seenFree.length ? seenFree[seenFree.length - 1] - seenFree[0] : 0;
    if (!okType && x.type === 'toss' && e.type === 'toss-unmeasured' && e.why === 'short' && freeSpan < 0.35 + 2 * period) { okType = true; short++; }
    check(`${label} is ${x.type}${x.kind ? ' ' + x.kind : ''}${x.why ? ' ' + x.why : ''}`, okType, `got ${e.type} ${e.kind} ${e.why ?? ''}`);
    if (e.type === 'toss' && okType) {
      timing++;
      const early = row.T.kind === 'hit' && after < 12;
      if (early) late++;
      const da = Math.abs(e.apex.t - row.T.apex.t);
      const far = Math.max(1, depth(row.T.apex.P) / dTap);
      farMax = Math.max(farMax, far);
      const tolA = far * (!early ? 0.005 : after >= 9 ? 0.008 : after >= 6 ? 0.010 : after >= 1 ? 0.020 : 0.030);
      if (!(da <= tolA)) timingBad.push(`toss ${row.i} apex ${(1000 * da).toFixed(1)} ms${early ? ` (${after} frames after it)` : ''}`);
      if (e.kind === 'hit' && row.T.contact) {
        const tc = row.T.contact.t, per = periodAt(tc);
        const before = Math.max(...st.filter((t) => t < tc)), next = st.find((t) => t > tc);
        const tol = Math.max(per / 2, next !== undefined ? (next - before) / 2 : tc - before);
        if (tol > per / 2 + 1e-6) wide++;
        const dc = Math.abs(e.contact.t - tc);
        if (!(dc <= tol + 1e-6)) timingBad.push(`toss ${row.i} contact ${(1000 * dc).toFixed(1)} ms > ${(1000 * tol).toFixed(1)} (${e.contact.from})`);
      }
    }
  }
  if (timing) check(`${name}: apex time within 5 ms (8-30 ms for ${late} hits fewer than 12 frames after the apex${farMax > 1.05 ? `; x${farMax.toFixed(2)} at most for the depth` : ''}), contact time within half the unseen span (half a period but ${wide}) (${timing} tosses${riseOnly ? `; ${riseOnly} hit before the apex 'fit'` : ''}${short ? `; ${short} seen too briefly 'short'` : ''})`, timingBad.length === 0, timingBad.join(', '));
  if (calibs) {
    const got = out.events.filter((e) => e.type === 'toss-calib');
    const fmt = (e) => `${e.from}/${e.ok ? 'ok' : 'fail'}/n${e.n}/prev ${e.prev ? e.prev.from : null}/${e.why}@${e.at.toFixed(2)}`;
    // n '+1': one more than the event before it
    const like = (c, e, nBefore) => (c.from === undefined || e.from === c.from) && (c.ok === undefined || e.ok === c.ok)
      && (c.n === undefined || e.n === (c.n === '+1' ? nBefore + 1 : c.n))
      && (c.prev === undefined || (c.prev === null ? e.prev === null : !!(e.prev && e.prev.from === c.prev)))
      && (c.why === undefined || e.why === c.why);
    let ok;
    if (calibs.length && calibs.every((c) => c.win)) {
      // each expected event alone in its window (a drop's: from its trial to
      // the next), an optional one there or not, and none outside them
      let n = 0, claimed = 0;
      ok = calibs.every((c) => {
        const inWin = got.filter((e) => e.at >= c.win[0] && e.at < c.win[1]);
        claimed += inWin.length;
        if (inWin.length === 0) return !!c.optional;
        const good = inWin.length === 1 && like(c, inWin[0], n);
        n = inWin[0].n;
        return good;
      }) && claimed === got.length;
    } else {
      ok = got.length === calibs.length && calibs.every((c, i) => like(c, got[i], i ? got[i - 1].n : 0));
    }
    check(`${name}: toss-calib events`, ok, `got [${got.map(fmt).join(', ')}]`);
  }
  return rows;
}

// ---- scenes ---------------------------------------------------------------------------

const asKind = (row) => ({ type: 'toss', kind: row.T.kind });
// the usual session: a calibrating drop first (only its toss-calib), then one toss event each
const usual = (row) => (row.tr.calib && row.i === 0 ? { type: null } : asKind(row));
// toss-calib of the usual session: the first drop (n 1), then one per later
// drop (n one more each time), each between its trial's start and the next's.
// A later drop whose rebound was seen on 3 frames or fewer in the 0.35 s after
// the bounce (it left the picture or went behind the body) may give none: the
// bounce fit wants 3 points after it, and once Hc rests on measured values a
// drop that gives no usable value gives no toss-calib (E6).
const usualCalibs = (out) => {
  const list = [], T = out.sess.trials;
  T.forEach((tr, i) => {
    if (tr.kind !== 'drop') return;
    const b = tr.truth.bounce;
    const after = b ? out.seen.filter((q) => q.id === i && q.t > b.t && q.t < b.t + 0.35).length : 0;
    const win = [i === 0 ? -Infinity : tr.t0, i + 1 < T.length ? T[i + 1].t0 : Infinity];
    list.push(i === 0 ? { from: 'drop', ok: true, n: 1, prev: null, win } : { from: 'drop', ok: true, n: '+1', prev: 'drop', why: null, win, optional: after <= 3 });
  });
  return list;
};
// After an entered value or a prior (Hc0) and then one drop: the drop's Hc
// replaces it within 1.5 cm of the truth (1.5 m) and stays in use, and the
// toss after the drop is measured with it (apex within 3 cm; it would be
// about as far off as Hc0 with the old value).
function nextUsesDrop(name, out, Hc0) {
  const cal = out.events.filter((e) => e.type === 'toss-calib');
  const d = cal[1];
  check(`${name}: the drop's Hc within 1.5 cm, its prev the first ${Hc0}`, !!(d && Math.abs(d.Hc - 1.5) <= 0.015 && Math.abs(d.prev.Hc - Hc0) < 1e-9 && out.pipe.calib.Hc === d.Hc), d ? `${d.Hc.toFixed(4)}, in use ${out.pipe.calib.Hc.toFixed(4)}` : '');
  const { rows } = byToss(out);
  const next = rows[rows.findIndex((r) => r.tr.calib) + 1], e = next.evs[0];
  check(`${name}: the next toss is measured with the drop's Hc (apex within 3 cm)`, !!(e && e.type === 'toss' && Math.abs(e.apex.Z - next.T.apex.Z) <= 0.03), e && e.apex ? `${(100 * (e.apex.Z - next.T.apex.Z)).toFixed(2)} cm` : '');
}

// The seeds a scene runs: the one asked for; by default 5 and the seeds that
// once failed there, each for the reason its scene names.
const seeds = (...more) => (SEED === 5 ? [5, ...more] : [SEED]);
const named = (name, seed) => (seed === SEED ? name : `${name} seed ${seed}`);

const mixed = { hit: 0.6, drop: 0.2, catch: 0.2 };
const hitOnly = { hit: 1, drop: 0, catch: 0 };
const nearTime = (t, t0, d) => Math.abs(t - t0) < d;

export const SCENES = [
  {
    name: 'plain', quick: true,
    opts: { sess: { n: 6, kinds: mixed, dribbles: 0 } },
    run(name, fps, o) { const out = scene({ ...o, fps }); checkScene(name, out, { fps, expect: usual, calibs: usualCalibs(out) }); },
  },
  {
    name: 'dribbles4',
    opts: { sess: { n: 4, kinds: hitOnly, dribbles: 4 } },
    run(name, fps, o) {
      // and, after the calibration, a dropped toss with its bounce hidden: its
      // serve event, no toss-calib (the height rests on a measured value)
      const out = scene({
        ...o, fps,
        sess: { ...o.sess, trials: [{ kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 }, { kind: 'hit' }, { kind: 'drop', rise: 1.2, apexY: 0.2, xOff: 0.1 }, { kind: 'hit' }, { kind: 'hit' }].map((s) => ({ dribbles: 4, ...s })) },
        hide: (t, b, sess) => b.id === 2 && sess.trials[2].truth.bounce && nearTime(t, sess.trials[2].truth.bounce.t, 0.12),
      });
      checkScene(name, out, { fps, expect: (row) => (row.i === 0 ? { type: null } : row.i === 2 ? { any: true, type: 'any' } : asKind(row)), calibs: [{ from: 'drop', ok: true, n: 1, prev: null }] });
    },
  },
  {
    name: 'secondBall', quick: true,
    opts: { sess: { n: 5, kinds: mixed, secondBall: true } },
    run(name, fps, o) { const out = scene({ ...o, fps }); checkScene(name, out, { fps, expect: usual, calibs: usualCalibs(out) }); },
  },
  {
    name: 'pocket',
    opts: { sess: { n: 5, kinds: mixed, pocket: true } },
    run(name, fps, o) { const out = scene({ ...o, fps }); checkScene(name, out, { fps, expect: usual, calibs: usualCalibs(out) }); },
  },
  {
    name: 'lob',
    opts: { sess: { n: 6, kinds: hitOnly, lob: true } },
    run(name, fps, o) {
      // Of 1200 sessions: a lob's rebound beside the spot measured as a toss
      // (109, 336; 405, 686: the ball coming nearer; 1044: its bounce hidden),
      // and the server's own toss missed meanwhile (108, 160, 438); a toss
      // that begins where a lob was last seen (105, 153, 661) or while one
      // comes down (441, 718); a hit said to be a catch, for a lob passing
      // beside it (1021); a lob's second bounce at the edge of the scale gate,
      // 'sideways' and no toss-calib (44); a lob seen on 9 frames, 'short'
      // (101). Left as they are: 286, 409, 638, 716 and 759, where a lob that
      // was not followed bounces unseen 1.6 to 2.8 m farther than the spot and
      // comes up in the measurement's scale gate: a measured toss; 960 at
      // 30 fps, a hit seen once before the lob: a catch; 821, 851, 892 and
      // 903, times a little past the tolerance (and one hit 'fit').
      for (const seed of seeds(44, 101, 105, 108, 109, 153, 160, 336, 405, 438, 441, 661, 686, 718, 1021, 1044)) {
        const out = scene({ ...o, fps, seed });
        checkScene(named(name, seed), out, { fps, expect: usual, calibs: usualCalibs(out) });
      }
    },
  },
  {
    name: 'catch',
    opts: { sess: { n: 5, kinds: { hit: 0, drop: 0, catch: 1 } } },
    run(name, fps, o) { const out = scene({ ...o, fps }); checkScene(name, out, { fps, expect: usual, calibs: usualCalibs(out) }); },
  },
  {
    name: 'drop',
    opts: { sess: { n: 5, kinds: { hit: 0, drop: 1, catch: 0 } } },
    run(name, fps, o) { const out = scene({ ...o, fps }); checkScene(name, out, { fps, expect: usual, calibs: usualCalibs(out) }); },
  },
  {
    name: 'high',
    run(name, fps) {
      // the picture's top at the foot's depth: 1.5 + 4.5 * 640 / f(66 deg) = 4.42 m
      const out = scene({
        fps,
        sess: { trials: [
          { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 },
          // hit after falling back to about 3 m
          { kind: 'hit', dribbles: 0, Zr: 1.9, rise: 2.65, apexY: 0.2, xOff: 0, vx: 0, dtc: 0.55 },
          { kind: 'hit', dribbles: 0, Zr: 1.9, rise: 3.6, apexY: 0.2, xOff: 0, vx: 0, dtc: 0.75 },
          { kind: 'hit', dribbles: 0 },
        ] },
      });
      const rows = checkScene(name, out, { fps, expect: (row) => (row.i === 0 ? { type: null } : row.i === 2 ? { type: 'toss-unmeasured', why: 'out' } : asKind(row)), calibs: [{ from: 'drop', ok: true, n: 1, prev: null }] });
      const e = rows[1].evs[0];
      check(`${name}: the toss 0.2 m above the top is flagged apexAbove`, !!(e && e.type === 'toss' && e.quality.flags.includes('apexAbove')), e ? e.quality?.flags.join(',') : 'no event');
    },
  },
  {
    name: 'hiddenApex',
    run(name, fps) {
      // 0.16 s around the apex unseen; hit 0.22-0.30 s after it
      const trials = [{ kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 }];
      for (const dtc of [0.22, 0.25, 0.28, 0.3]) trials.push({ kind: 'hit', dribbles: 0, dtc });
      const out = scene({ fps, sess: { trials }, hide: (t, b, sess) => typeof b.id === 'number' && b.id > 0 && nearTime(t, sess.trials[b.id].tA, 0.08) });
      checkScene(name, out, { fps, expect: usual, calibs: usualCalibs(out) });
    },
  },
  {
    name: 'racketContact',
    opts: { sess: { n: 5, kinds: hitOnly, dribbles: 0 } },
    run(name, fps, o) {
      // The racket hides the last two frames before the contact; the
      // contact is then placed within the unseen span (checkScene).
      const out = scene({ ...o, fps, hide: (t, b, sess) => typeof b.id === 'number' && b.id > 0 && t < sess.trials[b.id].tE && t >= sess.trials[b.id].tE - 2 / fps - 1e-9 });
      checkScene(name, out, { fps, expect: usual, calibs: usualCalibs(out) });
    },
  },
  {
    name: 'droppedFrames',
    opts: { sess: { n: 6, kinds: mixed }, drop: 0.08 },
    run(name, fps, o) {
      const out = scene({ ...o, fps });
      checkScene(name, out, { fps, expect: usual, calibs: usualCalibs(out) });
    },
  },
  {
    name: 'nowClock', quick: true,
    run(name, fps) {
      // Hc unknown: a hit and a drop, both 'clock', the drop without toss-calib
      const out = scene({ fps, clock: 'now', sess: { trials: [{ kind: 'hit', dribbles: 0 }, { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 }, { kind: 'hit', dribbles: 0 }] } });
      checkScene(name, out, { fps, expect: () => ({ type: 'toss-unmeasured', why: 'clock' }), calibs: [] });
      // with a lens height: its toss-calib comes, every toss is 'clock', a drop calibrates nothing
      const out2 = scene({ fps, clock: 'now', setup: { lensHeight: 1.5 }, sess: { trials: [{ kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 }, { kind: 'hit', dribbles: 0 }] } });
      checkScene(`${name} with a lens height`, out2, { fps, expect: () => ({ type: 'toss-unmeasured', why: 'clock' }), calibs: [{ from: 'entered', ok: true, n: 0, prev: null }] });
    },
  },
  {
    name: 'timeJump', quick: true,
    run(name, fps) {
      // The frame times jump (resetState): what the engine keeps from before
      // must not count against the tosses after. First: one frame on the
      // display clock, 500 s ahead, before the camera's own clock starts
      // (every toss was 'clock' for those 500 s). Then: the camera closed
      // after 300 s and opened again, its times from 0, the phone turned
      // meanwhile (every toss was 'fit': the old readings, at 'later' times,
      // looked like a turn during it).
      const drop = { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 }, hit = { kind: 'hit', dribbles: 0 };
      const calibs = [{ from: 'drop', ok: true, n: 1, prev: null }];
      const a = scene({ fps, jump: { at: 1 / fps, before: 500, clock: 'now' }, sess: { trials: [drop, hit, hit] } });
      checkScene(`${name} to the camera's clock`, a, { fps, expect: usual, calibs });
      const trials = [{ ...drop, at: 3 }, { ...hit, at: 7 }, { ...hit, at: 14 }, { ...hit, at: 18 }];
      const b = scene({ fps, jump: { at: 10.2, before: 300 }, readings: true, bump: { at: 10, dpitch: 0.6 }, sess: { trials } });
      checkScene(`${name} of a reopened camera`, b, { fps, expect: usual, calibs });
    },
  },
  {
    name: 'twoServes1s',
    run(name, fps) {
      // the second toss starts 1 s after the first (its ball still in the air)
      const out = scene({ fps, sess: { trials: [{ kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0, at: 3 }, { kind: 'hit', dribbles: 0, at: 9, dtc: 0.1 }, { kind: 'hit', dribbles: 0, at: 10, dtc: 0.1 }, { kind: 'hit', dribbles: 0, at: 14 }] } });
      checkScene(name, out, { fps, expect: usual, calibs: [{ from: 'drop', ok: true, n: 1, prev: null }] });
    },
  },
  {
    name: 'dropRebound',
    run(name, fps) {
      // dropped tosses with apexes 2.9-3.6 m: the rebound makes no second event
      const trials = [{ kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 }];
      for (const apex of [2.9, 3.2, 3.6]) trials.push({ kind: 'drop', dribbles: 0, Zr: 1.9, rise: apex - 1.9, apexY: 0.3, xOff: 0.1, vx: 0 });
      trials.push({ kind: 'hit', dribbles: 0 });
      const out = scene({ fps, sess: { trials } });
      checkScene(name, out, { fps, expect: usual, calibs: usualCalibs(out) });
    },
  },
  {
    name: 'bump',
    run(name, fps) {
      // roll +2 deg mid-session, reported as 1 s means; then, more than 3 s
      // later, one drop that replaces Hc (the held change re-armed the rule)
      const trials = [
        { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0, at: 3 },
        { kind: 'hit', dribbles: 0, at: 8 }, { kind: 'hit', dribbles: 0, at: 13 },
        { kind: 'hit', dribbles: 0, at: 21 },
        { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0, at: 26 },
        { kind: 'hit', dribbles: 0, at: 31 }, { kind: 'hit', dribbles: 0, at: 36 }, { kind: 'hit', dribbles: 0, at: 41 },
        { kind: 'hit', dribbles: 0, at: 46 }, { kind: 'hit', dribbles: 0, at: 51 },
      ];
      const out = scene({ fps, readings: true, bump: { at: 17.3, droll: 2 }, sess: { trials } });
      const rows = checkScene(name, out, { fps, expect: usual, calibs: [{ from: 'drop', ok: true, n: 1, prev: null }, { from: 'drop', ok: true, n: 1, prev: 'drop' }] });
      const after = rows.filter((r) => r.i > 4 && r.evs[0] && r.evs[0].type === 'toss').map((r) => Math.abs(r.evs[0].apex.Y - r.T.apex.Y));
      const mean = after.length ? after.reduce((a, b) => a + b, 0) / after.length : NaN;
      // (four or five measured: a hit before its apex may rightly be 'fit';
      // one such hit alone can be 3.5 cm off at 30 fps, the ball's drift
      // toward the phone unseen; the mean over seeds is 0.5 cm)
      check(`${name}: tosses after the drop within 1.5 cm front/back on average`, after.length >= 4 && mean <= 0.015, `${(100 * mean).toFixed(2)} cm over ${after.length}`);
    },
  },
  {
    name: 'stride2',
    opts: { sess: { n: 8, kinds: mixed } },
    run(name, fps, o) {
      const probe = makeTossSession(rng(SEED), { cam: tossCamera('REC'), ...o.sess });
      const mid = probe.trials[4].t0;
      const out = scene({ ...o, fps, stride2At: mid });
      // From 30 fps, stride 2 leaves 15 fps, below what the measurement is
      // made for (8 free points at 30 fps): each toss after the change still
      // gives its one serve event, of any type.
      const expect = fps >= 45 ? usual : (row) => (row.tr.t0 > mid ? { type: 'any', any: true } : usual(row));
      const rows = checkScene(name, out, { fps, expect, calibs: usualCalibs(out), strideFrom: mid });
      const late = rows.filter((r) => r.tr.t0 > mid && r.evs[0] && r.evs[0].type === 'toss').map((r) => r.evs[0]);
      check(`${name}: tosses after setStride(2) carry 'slow' and fps ${fps / 2}`, late.length > 0 && late.every((e) => e.quality.flags.includes('slow') && Math.abs(e.quality.fps - fps / 2) < 1), late.map((e) => `${e.quality.fps}/${e.quality.flags.join(',')}`).join(' '));
    },
  },
  {
    name: 'lens15',
    run(name, fps) {
      // the toss after the drop is hit 0.2 s after its apex, so that its apex
      // height shows the camera height in use, not a hit before the apex
      // (10680: the first toss, hit 4 ms before its apex, puts the roll 1.8 deg
      // off. The drop after it sets that right, and the sensor is not blamed.)
      for (const seed of seeds(10680)) {
        const label = named(name, seed);
        const out = scene({ fps, seed, setup: { lensHeight: 1.65 }, sess: { trials: [{ kind: 'hit', dribbles: 0 }, { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 }, { kind: 'hit', dribbles: 0, dtc: 0.2 }, { kind: 'hit', dribbles: 0 }] } });
        checkScene(label, out, { fps, expect: (row) => (row.tr.calib ? { type: 'toss', kind: 'drop' } : asKind(row)), calibs: [{ from: 'entered', ok: true, n: 0, prev: null }, { from: 'drop', ok: true, n: 1, prev: 'entered', why: null }] });
        nextUsesDrop(label, out, 1.65);
      }
    },
  },
  {
    name: 'prior20',
    run(name, fps) {
      const out = scene({ fps, setup: { prior: { Hc: 1.7, sdHc: 0.01, pitch: 0, roll: 0 } }, sess: { trials: [{ kind: 'hit', dribbles: 0 }, { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 }, { kind: 'hit', dribbles: 0, dtc: 0.2 }] } });
      checkScene(name, out, { fps, expect: (row) => (row.tr.calib ? { type: 'toss', kind: 'drop' } : asKind(row)), calibs: [{ from: 'prior', ok: true, n: 0, prev: null }, { from: 'drop', ok: true, n: 1, prev: 'prior', why: null }] });
      nextUsesDrop(name, out, 1.7);
    },
  },
  {
    name: 'wrongHeight',
    run(name, fps) {
      // A lens height typed (or resumed with the tripod moved, the baseline
      // tapped anew) 60 or 100 cm too low, or 90 cm too high: the first drop at
      // the spot replaces it, whatever the difference (E5), as one drop with
      // one event. Before: at 0.90 the drop was refused as 'far', or started so
      // low by that height that the toss gate heard nothing; at 2.40 its rebound
      // came up above the height at which a stopped ball is a caught one, and
      // the drop gave two or three catches.
      const trials = [{ kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 }, { kind: 'hit', dribbles: 0, dtc: 0.2 }, { kind: 'hit', dribbles: 0 }];
      for (const seed of seeds(6)) for (const [from, Hc] of [['entered', 0.5], ['entered', 0.9], ['entered', 2.4], ['prior', 0.9], ['prior', 2.4]]) {
        const label = named(`${name} ${from} ${Hc.toFixed(2)}`, seed);
        const out = scene({ fps, seed, setup: from === 'entered' ? { lensHeight: Hc } : { prior: { Hc, sdHc: 0.01, pitch: 0, roll: 0 } }, sess: { trials } });
        checkScene(label, out, { fps, expect: asKind, calibs: [{ from, ok: true, n: 0, prev: null }, { from: 'drop', ok: true, n: 1, prev: from, why: null }] });
        nextUsesDrop(label, out, Hc);
      }
    },
  },
  {
    name: 'farBounce',
    run(name, fps) {
      // Somebody bounces a ball hard (5.5-7.5 m/s down from 1 m) before the
      // first toss, 1.5 to 3 m farther away than the spot with the lens height
      // typed right, or near the spot with one typed 0.3 m too high: it comes
      // up from the court, no toss. Before (100 seeds): 14 % of the balls
      // farther away and 42 % of those near the spot gave a serve event, a
      // 'catch' or a 'drop'.
      const trials = [{ kind: 'hit', dribbles: 0, at: 21, dtc: 0.2 }, { kind: 'catch', dribbles: 0, at: 25 }];
      for (const seed of seeds()) for (const [label, lensHeight, near, far] of [['1.5-3 m farther', 1.5, 1.5, 3], ['near the spot, typed 0.3 m too high', 1.8, 0, 1]]) {
        const out = scene({
          fps, seed, setup: { lensHeight }, sess: { trials },
          others: (sess) => {
            const r = rng(seed + 3);
            return Array.from({ length: 8 }, (_, i) => ({ t0: 1 + 2.4 * i, traj: flyWithContact([sess.X0 - sess.cam.side * r.range(near, far), r.range(0.3, 0.8), 1.0], [r.range(-0.2, 0.2), r.range(-0.2, 0.2), -r.range(5.5, 7.5)], { tMax: 1.7, bounces: 1 }) }));
          },
        });
        checkScene(named(`${name} ${label}`, seed), out, { fps, expect: asKind, calibs: [{ from: 'entered', ok: true, n: 0, prev: null }] });
        const { lobs } = byToss(out);
        check(`${named(`${name} ${label}`, seed)}: no serve event for a ball that bounces`, lobs.length === 0, lobs.map((e) => `${e.type}/${e.why ?? e.kind}@${e.at.toFixed(2)}`).join(' '));
      }
    },
  },
  {
    name: 'far', quick: true,
    run(name, fps) {
      // tosses straight up 2 m in front of the baseline ('far') and 4 m in
      // front (no event), seen by the landscape camera (in portrait, 4 m in
      // front is out of the picture)
      const out = scene({ fps, cam: 'LAND', sess: { trials: [
        { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 },
        { kind: 'hit', dribbles: 0, apexY: 2.05, Yr: 1.95, xOff: -0.6, vx: 0, dtc: 0.1 },
        { kind: 'hit', dribbles: 0, apexY: 4.05, Yr: 3.95, xOff: -1.2, vx: 0, dtc: 0.1 },
        { kind: 'hit', dribbles: 0 },
      ] } });
      checkScene(name, out, { fps, expect: (row) => (row.i === 0 ? { type: null } : row.i === 1 ? { type: 'toss-unmeasured', why: 'far' } : row.i === 2 ? { type: null } : asKind(row)), calibs: [{ from: 'drop', ok: true, n: 1, prev: null }] });
    },
  },
  {
    name: 'side2',
    run(name, fps) {
      // the serving spot 2 m farther: measured; 3 dribbles before each serve
      // and a dropped toss that rebounds give no extra event
      const out = scene({ fps, sess: { spot: 2, trials: [
        { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 },
        { kind: 'hit', dribbles: 3 }, { kind: 'hit', dribbles: 3 }, { kind: 'drop', dribbles: 3, Zr: 1.9, rise: 1.4, apexY: 0.3, xOff: 0.1, vx: 0 }, { kind: 'hit', dribbles: 3 },
      ] } });
      checkScene(name, out, { fps, expect: usual, calibs: usualCalibs(out) });
    },
  },
  {
    name: 'side35',
    run(name, fps) {
      // the serving spot 3.5 m farther: past the scale gate, every toss
      // 'sideways'; a dropped toss there that rebounds high still gives one
      // event (its rebound is the player's ball: the settle after a drop
      // stays, E6; before that rule two of these drops gave two events each).
      // The hits are tossed over the spot itself (xOff 0, no drift) and hit
      // 0.15 s after the apex: the sim's usual hit, up to 0.6 m toward the
      // phone, can come back inside the gate (depth 1.65 times the tap's
      // against the gate's 1 / 0.6) and is then rightly measured or 'fit'
      // (seeds 65, 95, 115 and 205); a hit at its apex leaves the drift free,
      // so its apex scale can be 'fit', 'short' or, rarely, inside the gate
      // (seeds 64, 113, 213, 227 and 262 of 400).
      // Seed 114: the release of one of the drops went unseen (a lob's sign,
      // which cuts the settle short), and its rebound was a second event.
      const hit = { kind: 'hit', dribbles: 0, xOff: 0, vx: 0, dtc: 0.15 };
      for (const seed of seeds(114)) {
        const out = scene({ fps, seed, sess: { spot: 3.5, trials: [
          { kind: 'drop', calib: true, dribbles: 0, rise: 1.2, apexY: 0.2, xOff: 0, vx: 0 },
          { ...hit }, { kind: 'drop', dribbles: 0, Zr: 1.9, rise: 2.0, apexY: 0.3, xOff: 0.1, vx: 0 },
          { ...hit }, { kind: 'drop', dribbles: 0, Zr: 1.9, rise: 2.6, apexY: 0.3, xOff: 0.1, vx: 0 }, { ...hit },
        ] } });
        checkScene(named(name, seed), out, { fps, expect: (row) => (row.i === 0 ? { type: null } : { type: 'toss-unmeasured', kind: row.T.kind, why: 'sideways' }), calibs: [{ from: 'drop', ok: true, n: 1, prev: null }] });
      }
    },
  },
];

// ---- main -----------------------------------------------------------------------------

function main() {
  const t0 = Date.now();
  let list = SCENES;
  if (ONLY) { const names = ONLY.split(','); list = SCENES.filter((s) => names.includes(s.name)); }
  else if (QUICK) list = SCENES.filter((s) => s.quick);
  const rates = FPS ? [Number(FPS)] : QUICK ? [60] : [30, 60];
  let n = 0;
  for (const fps of rates) {
    for (const s of list) {
      const before = failed;
      s.run(`${s.name} ${fps}fps`, fps, s.opts || {});
      n++;
      if (VERBOSE || failed > before) console.log(`-- ${s.name} ${fps}fps: ${failed > before ? `${failed - before} failed` : 'ok'}`);
    }
  }
  console.log(`toss-events${QUICK ? ' --quick' : ''}${SEED !== 5 ? ` --seed ${SEED}` : ''}: ${n} scenes, ${failed ? `${failed} FAILED` : 'all ok'} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (failed) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
