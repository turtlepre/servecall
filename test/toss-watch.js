// The toss pipeline's line watch on courts drawn at random ([토스] mode, phase C):
//   node test/toss-watch.js           every kind of light and pose (test:toss)
//   node test/toss-watch.js --quick   a few sessions of each (npm test)
//   options: --only KIND[,KIND] (--list names them; no kind depends on another,
//            so they can run side by side), --seed N (1), --n N (sessions of each
//            kind), --session I (this one of each kind), --verbose (every session
//            on a line, not only those that went wrong)
//
// Three times the watch went blind on a kind of court or paint that the
// simulator's fixed colours do not have: nothing was said, and every toss after
// the phone had moved was measured 10-50 cm wrong front/back. So here each
// session has a court and a surround of its own, in the hues of real courts,
// light and dark, strong and pale (one in four one of five ordinary pairs, four
// of which the watch was once blind on; of the others one in five in one colour),
// and fresh white paint or, one in four, paint that is worn and hardly brighter
// than the court. The light is even, or sun and shade lie on the ground and drift
// slowly: the edge of a shadow, a strip of sun, the shadow of a pole or of
// leaves. The phone stands in a portrait pose like the ones the app recommends,
// or it lies on its side or is tilted up 8-12 deg, where the line runs up the
// picture behind the player's legs. It is set up by one tap on the full picture
// with nobody in it. Then come the looks between the tosses, with the player at
// his place or, in one pause of three, somewhere near it, and the phone stays as
// it is, or part-way it is turned 1-5 deg, pushed 10-40 cm, or both.
//
// sim.js draws the ground (tosssim.js gives it the colours, the wear and the
// light) and the pipeline is the app's. There is no ball, and its detector is not
// asked for one. "Never" is a phone that has moved while the app says nothing.

import { rng, renderBackground } from './sim.js';
import { tossCamera, sensorFromCamera, makeServer, makeTrial, TossRenderer, groundShares, paintGround, BASELINE_MID } from './tosssim.js';
import { TossPipeline } from '../src/toss.js';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const QUICK = args.includes('--quick'), VERBOSE = args.includes('--verbose');
const SEED = Number(opt('--seed', 1)), ONLY = opt('--only', null), ONE = opt('--session', null);

// ---- the kinds ------------------------------------------------------------------------------

const portrait = [{}, {}, { side: -1 }, { D: 4, Hc: 1.2, pitch: 6 }, { Yc: -0.7 }, { D: 5.5 }, { D: 5, Hc: 1.2 }, { D: 5, Hc: 1.0 }];
const sideways = { D: 5.5, W: 1280, H: 720, pitch: 3 };
const wide = [sideways, sideways, { ...sideways, side: -1 }, { pitch: 8 }, { pitch: 10, side: -1 }, { pitch: 12 }];
const SHADE = ['edge', 'strip', 'pole', 'leaves'];
// n: sessions of the full run, 0 to n - 1 and the quick one's. quick: those of the
// quick one, among them some on which versions 371697f and bf09cbe never told of a
// move, and one on whose pale court the looks of the set-up make the line nearly
// half too wide (643). most: how many may go wrong (shares: none and off of all
// sessions, the others of those with a line). In portrait and even light one odd
// session of a full run is let pass: seed 7 has a push of 0.4 of the lens height
// that only the notice tells of, seed 12 a false follow of a few cm.
const KINDS = {
  'port-even': { say: 'portrait, even light', poses: portrait, lights: ['even'], n: 150, quick: [1, 23, 48, 56, 65, 79, 85, 113, 643], most: { none: 0.3, off: 0, never: 0, notice: 0.01, stop: 0, follow: 0.01, idle: 0 } },
  'port-shade': { say: 'portrait, sun and shade', poses: portrait, lights: SHADE, n: 110, quick: [0, 1, 4, 5], most: { none: 0.4, off: 0.1, never: 0.05, notice: 0.2, stop: 0.03, follow: 0.05, idle: 0.05 } },
  'wide-even': { say: 'sideways or tilted up, even light', poses: wide, lights: ['even'], n: 120, quick: [8, 12, 21, 43], most: { none: 0.3, off: 0.03, never: 0.03, notice: 0.05, stop: 0.03, follow: 0.03, idle: 0.05 } },
  'wide-shade': { say: 'sideways or tilted up, sun and shade', poses: wide, lights: SHADE, n: 80, quick: [5, 8], most: { none: 0.4, off: 0.1, never: 0.1, notice: 0.2, stop: 0.05, follow: 0.05, idle: 0.1 } },
};

// ---- a court ----------------------------------------------------------------------------------

const luma = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
// rgb of a hue (deg) and a saturation, as bright as l
function colour(l, hue, sat) {
  const k = (n) => { const q = (n + hue / 60) % 6; return 1 - sat * Math.max(0, Math.min(q, 4 - q, 1)); };
  const c = [k(5), k(3), k(1)], m = luma(c);
  return c.map((v) => Math.min(250, v * l / m));
}
const BLUE = [195, 230], GREEN = [90, 160], CLAY = [8, 28], TURF = [45, 75], PURPLE = [250, 285];
// [court, surround]: ones on which a moved phone was not noticed, and sim.js's own
const PAIRS = [[[60, 99, 142], [108, 147, 92]], [[62, 95, 140], [62, 95, 75]], [[95, 70, 130], [70, 125, 85]], [[70, 125, 85], [150, 80, 60]], [[48, 95, 140], [58, 112, 78]]];
function drawCourt(r) {
  const pick = (a) => a[Math.floor(r() * a.length)];
  let court, surround;
  if (r() < 0.25) [court, surround] = pick(PAIRS).map((c) => c.map((v) => v * (1 + 0.03 * r.gauss())));
  else {
    const any = (hues) => colour(r.range(60, 170), r.range(...pick(hues)), r.range(0.12, 0.6));
    court = any([BLUE, BLUE, GREEN, GREEN, CLAY, TURF, PURPLE]);
    surround = r() < 0.2 ? court : any([GREEN, GREEN, CLAY, BLUE]);
  }
  const old = r() < 0.25, l = old ? Math.min(215, luma(court) * r.range(0.95, 1.4)) : r.range(185, 240), warm = 0.03 * r.gauss(), wr = old ? r.range(0.2, 0.5) : r.range(0, 0.15);
  const [a, b, c] = [9 * r(), 9 * r(), 9 * r()];
  // the paint is gone in patches of 5-50 cm: the share of it that is, at a place
  const worn = (X, Y) => Math.min(1, Math.max(0, 2 * wr * (0.5 + 0.25 * Math.sin(9.1 * X + a) + 0.17 * Math.sin(23.7 * X + 31 * Y + b) + 0.1 * Math.sin(61 * X - 47 * Y + c))));
  return { court, surround, line: [l * (1 + warm), l, l * (1.01 - warm)], worn, text: `court ${court.map(Math.round)} surround ${surround === court ? 'the same' : surround.map(Math.round)} line ${Math.round(l)} worn ${wr.toFixed(2)}` };
}
// The light on the ground: { sun(X, Y, t) in 0..1, lit and dark (its colour on the three channels) }
function drawLight(r, kind, X0) {
  const g = r.range(0.85, 1.2), depth = r.range(0.3, 0.62), warm = r() < 0.3;
  const lit = (warm ? [1.08, 1, 0.84] : [1, 1, 1]).map((v) => g * v), dark = [r.range(0.8, 0.98), 1, r.range(1.05, 1.4)].map((v) => g * depth * v);
  if (kind === 'even') return { lit, dark, sun: null, text: `even light ${g.toFixed(2)}` };
  const sg = r() < 0.5 ? -1 : 1, th = r() < 0.6 ? 0.4 * (r() - 0.5) : r() * Math.PI, nx = Math.sin(th), ny = Math.cos(th);
  const off = r.range(-0.5, 0.5), drift = r.range(-0.012, 0.012), soft = r.range(0.004, 0.08), half = r.range(0.03, 0.15), cut = r.range(-0.6, 0.6);
  const waves = Array.from({ length: 5 }, () => { const a = 2 * Math.PI * r(), k = 2 * Math.PI / r.range(0.25, 1.3); return [k * Math.cos(a), k * Math.sin(a), 6.3 * r(), r.range(-0.12, 0.12)]; });
  const across = (X, Y, t) => (X - X0) * nx + (Y - BASELINE_MID) * ny - off - drift * t, clip = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const sun = {
    edge: (X, Y, t) => clip(sg * across(X, Y, t) / soft + 0.5),
    strip: (X, Y, t) => clip((half - Math.abs(across(X, Y, t))) / soft + 0.5),
    pole: (X, Y, t) => 1 - clip((half - Math.abs(across(X, Y, t))) / soft + 0.5),
    leaves: (X, Y, t) => { let q = 0; for (const [a, b, c, w] of waves) q += Math.sin(a * X + b * Y + c + w * t); return 1 / (1 + Math.exp((cut - q) / 0.25)); },
  }[kind];
  return { lit, dark, sun, text: `${kind} ${(100 * off).toFixed(0)} cm off, ${(th / Math.PI * 180).toFixed(0)} deg, soft ${(100 * soft).toFixed(1)}${kind === 'strip' || kind === 'pole' ? `, ${(200 * half).toFixed(0)} cm wide` : ''}, shade ${depth.toFixed(2)}` };
}

// ---- the pictures -------------------------------------------------------------------------------

const FENCE = [38, 62, 44];
// What a camera sees in the window [x0, y0, x1, y1] of a w x h picture: the
// ground's shares (groundShares) and each pixel's place on it.
function view(cam, w, h, [x0, y0, x1, y1], paint) {
  const pc = cam.atSize(w, h), W = x1 - x0, H = y1 - y0, { C, f, cx, cy, fwd, right, down } = pc;
  const shares = groundShares(renderBackground({ W, H, C, ray: (x, y) => pc.ray(x + x0, y + y0) })), at = new Float32Array(2 * W * H), worn = new Float32Array(W * H);
  for (let y = 0, k = 0; y < H; y++) for (let x = 0; x < W; x++, k++) {
    const u = (x + x0 + 0.5 - cx) / f, v = (y + y0 + 0.5 - cy) / f, s = -C[2] / Math.min(-1e-4, fwd[2] + u * right[2] + v * down[2]);
    const X = at[2 * k] = C[0] + s * (fwd[0] + u * right[0] + v * down[0]), Y = at[2 * k + 1] = C[1] + s * (fwd[1] + u * right[1] + v * down[1]);
    if (shares[3 * k + 1] > 0.05) worn[k] = paint.worn(X, Y);
  }
  return { pc, w, h, x0, y0, W, H, shares, at, worn };
}
// Its colours in this light at time t, in the whole picture (rgb)
function picture(v, paint, light, t) {
  const n = v.W * v.H, lights = new Float32Array(3 * n), { lit, dark, sun } = light;
  for (let k = 0; k < n; k++) {
    const l = sun ? sun(v.at[2 * k], v.at[2 * k + 1], t) : 1;
    for (let c = 0; c < 3; c++) lights[3 * k + c] = l * lit[c] + (1 - l) * dark[c];
  }
  const part = paintGround(v.shares, { ...paint, worn: v.worn, light: lights }), out = new Float32Array(3 * v.w * v.h);
  for (let i = 0; i < out.length; i++) out[i] = FENCE[i % 3];
  for (let y = 0; y < v.H; y++) out.set(part.subarray(3 * y * v.W, 3 * (y + 1) * v.W), 3 * ((v.y0 + y) * v.w + v.x0));
  return out;
}

// ---- a session -----------------------------------------------------------------------------------

let RD = null; // one renderer for all sessions: a new one fills a table of noise first (0.1 s)
function session(kind, i) {
  const { poses, lights } = KINDS[kind], r = rng(SEED * 1000003 + 7919 * i + 104729 * Object.keys(KINDS).indexOf(kind));
  for (let q = 0; q < 5; q++) r();
  const pick = (a) => a[Math.floor(r() * a.length)], some = (sd) => sd * r.gauss();
  // the phone, so that the player's feet are in the picture (A, the place that is tapped)
  const p = pick(poses), footX = pick([0.5, 0.5, 1.2, 2.5]), spot = [footX, BASELINE_MID, 0];
  let cam, A;
  do {
    cam = tossCamera({ ...p, footX, D: (p.D ?? 4.5) + some(0.12), Hc: (p.Hc ?? 1.5) + some(0.05), pitch: (p.pitch ?? 0) + some(0.8), roll: some(0.8), Yc: (p.Yc ?? 0) + some(0.06), yawIn: r.range(2, 9), fovLong: r.range(62, 72) });
    A = cam.project(spot);
  } while (A[1] > cam.H - 20);
  const paint = drawCourt(r), light = drawLight(r, pick(lights), footX);
  // what becomes of it: nothing (two in five), a turn, a push, or both the same way
  const how = pick(['still', 'still', 'turn', 'push', 'both']), sg = r() < 0.5 ? -1 : 1;
  const move = how === 'still' ? null : { dyaw: how === 'push' ? 0 : sg * r.range(1, how === 'both' ? 3 : 5), push: how === 'turn' ? 0 : sg * (how === 'both' ? r.range(0.02, 0.15) : r.range(0.1, 0.4)), droll: some(0.15) };
  const moved = move && cam.moved(move), at = move ? r.range(9, 22) : Infinity, end = move ? at + 40 : 60;

  // the set-up: the full picture (drawn about the line only), one tap
  // (with the feet near the lower edge the watched line runs up the picture)
  const land = cam.W > cam.H, [w, h] = land ? [640, 360] : [360, 640], x0 = Math.max(0, Math.floor(A[0]) - 240), up = A[1] > 0.84 * cam.H;
  const set = view(cam, cam.W, cam.H, [x0, Math.floor(A[1]) - (up ? 260 : 60), Math.min(cam.W, x0 + 480), cam.H], paint);
  RD ??= new TossRenderer(set.pc, new Float32Array(3 * cam.W * cam.H), { noise: 2.5, seed: 3 });
  RD.r = rng(SEED + 31 * i); // (its place in the table of noise)
  RD.setScene(set.pc, picture(set, paint, light, 0));
  const first = RD.renderScene({ x: 0, y: 0, w: cam.W, h: cam.H }, 0, { ball: [], back: [], front: [] });
  const s0 = sensorFromCamera(cam), pipe = new TossPipeline({ fps: 30 });
  const res = pipe.setup({ W: cam.W, H: cam.H, frame: { rgba: first, w: cam.W, h: cam.H }, taps: [{ x: A[0] + some(5), y: A[1] + some(5) }], courtSide: cam.courtSide, sensor: { pitch: s0.pitch + some(0.2), roll: s0.roll + some(0.2) }, hfov: null, lensHeight: cam.Hc });
  const out = {
    i, line: res.from === 'snap',
    text: `${land ? 'sideways' : 'upright'}${cam.side < 0 ? ', left' : ''}, ${cam.D.toFixed(1)} m, lens ${cam.Hc.toFixed(2)} m, ${cam.pitch.toFixed(0)} deg up, ${paint.text}; ${light.text}; ${how}${move ? ` ${move.dyaw.toFixed(1)} deg, ${(100 * move.push).toFixed(0)} cm at ${at.toFixed(1)} s` : ''}`,
  };
  if (!out.line) return out;
  // cm that the pipeline's line is off the true one at the player's feet, front/back
  const off = (c) => { const L = pipe.cal.line, a = c.project(spot), b = c.project([footX + 0.8 * cam.side, BASELINE_MID, 0]), y = L[0][1]; return 100 * (L[0][0] - a[0] - (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1])) * cam.D / cam.f; };
  const right = (cm) => Math.abs(cm) < 3;
  out.off = off(cam);
  if (!right(out.off)) return out; // (the app draws the line and asks the player to look at it)
  pipe.detector.process = () => [];

  // the looks: the player at rest, in each pause between two tosses at a place of his
  const rest = makeTrial(r, makeServer({ height: r.range(1.6, 1.95), footX, footY: -0.12, side: cam.side, hand: cam.side > 0 ? 'R' : 'L', shirt: pick(['white', 'navy']) }), { kind: 'hit', dribbles: 0, t0: 1000, aim: false }).primsAt(999);
  const ground = (c) => { const q = c.atSize(w, h); let y0 = up ? 0 : Math.floor(q.project(spot)[1] - 80); while (q.ray(0, y0)[2] > -0.02 || q.ray(w, y0)[2] > -0.02) y0++; return view(c, w, h, [0, y0, w, h], paint); };
  const views = [ground(cam), move && ground(moved)];
  let shown = null, place = [0, 0];
  out.events = [];
  for (let t = r.range(1, 3), pause = t + r.range(3, 7); t < end;) {
    const c = t < at ? cam : moved, v = t < at ? views[0] : views[1], was = off(c);
    if (light.sun || shown !== v) { RD.setScene(v.pc, picture(v, paint, light, t)); shown = v; }
    const depth = (q) => { const m = q.b ? q.a.map((x, j) => (x + q.b[j]) / 2) : q.a; return v.pc.fwd.reduce((s, x, j) => s + x * (m[j] - v.pc.C[j]), 0); };
    const to = (a) => [a[0] + place[0], a[1] + place[1], a[2]], body = rest.map((q) => ({ ...q, a: to(q.a), ...(q.b ? { b: to(q.b) } : {}) })).sort((a, b) => depth(b) - depth(a));
    const rgba = RD.renderScene({ x: 0, y: 0, w, h }, t, { ball: [], back: body, front: [] });
    for (const e of pipe.process(t, rgba, w, h, { trusted: true }).events) if (e.type === 'toss-calib' && e.from === 'line') out.events.push({ t, ok: e.ok, why: e.why, was, off: off(c) });
    if (out.events.some((e) => !e.ok)) break;
    t += 2.01;
    if (t < pause) continue;
    t += r.range(2.5, 3.5); pause = t + r.range(3, 7); // a toss
    place = r() < 1 / 3 ? [cam.side * r.range(-1.5, 1.5), r.range(-1.5, 1.5)] : [cam.side * r.range(-0.3, 0.3), r.range(-0.25, 0.1)];
  }
  // What came of it. A stop or a notice is wrong while the line is where the
  // pipeline has it, a follow when it puts the line somewhere else.
  const E = out.events;
  out.stop = E.some((e) => !e.ok && right(e.was)); out.follow = E.some((e) => e.why === 'moved' && e.ok && !right(e.off)); out.idle = E.some((e) => e.why === 'unseen' && right(e.was));
  if (move && !E.some((e) => e.t < at && !e.ok)) {
    const e = E.find((q) => q.t >= at && q.why === 'moved' && (!q.ok || right(q.off)));
    out.told = e ? e.t - at : E.some((q) => q.t >= at && q.why === 'unseen') ? 'notice' : 'never';
  }
  return out;
}

// ---- the run ----------------------------------------------------------------------------------------

if (args.includes('--list')) { for (const [k, { say, n }] of Object.entries(KINDS)) console.log(`${k.padEnd(11)} ${say}: ${n} sessions`); process.exit(0); }
const names = ONLY ? ONLY.split(',') : Object.keys(KINDS), strange = names.filter((k) => !KINDS[k]);
if (strange.length) { console.error(`unknown kind in --only: ${strange} (see --list)`); process.exit(2); }
let failed = 0;
for (const kind of names) {
  const t0 = Date.now(), { say, n, quick, most } = KINDS[kind];
  const all = Number(opt('--n', n)), I = ONE !== null ? [Number(ONE)] : QUICK ? quick : [...Array.from({ length: all }, (_, i) => i), ...(all === n ? quick.filter((i) => i >= n) : [])];
  const S = I.map((i) => session(kind, i));
  const L = S.filter((s) => s.events), count = (f) => L.filter(f).length;
  const times = L.map((s) => s.told).filter((q) => typeof q === 'number').sort((a, b) => a - b), late = times.filter((q) => q > 6).length;
  const got = { none: S.filter((s) => !s.line).length, off: S.filter((s) => s.line && !s.events).length, never: count((s) => s.told === 'never'), notice: count((s) => s.told === 'notice'), stop: count((s) => s.stop), follow: count((s) => s.follow), idle: count((s) => s.idle) };
  const bad = Object.keys(most).filter((k) => got[k] > most[k] * (k === 'none' || k === 'off' ? S.length : L.length));
  if (bad.length) failed++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} ${say}: ${S.length} sessions, ${got.none} set-ups without a line, ${got.off} more than 3 cm off; moves ${count((s) => s.told !== undefined)}: told within 6 s ${times.length - late}, later ${late}${times.length ? ` (the middle one ${times[times.length >> 1].toFixed(1)} s, the last ${times.at(-1).toFixed(1)} s)` : ''}, only by the notice ${got.notice}, never ${got.never}; false stops ${got.stop}, false follows ${got.follow}, notices with the phone in place ${got.idle} (${((Date.now() - t0) / 1000).toFixed(0)} s)${bad.length ? `: too many (${bad.join(', ')})` : ''}`);
  for (const s of S) {
    const wrong = [s.told === 'never' && 'NEVER TOLD', s.told === 'notice' && 'told only by the notice', s.stop && 'FALSE STOP', s.follow && 'FALSE FOLLOW', s.idle && 'notice with the phone in place'].filter(Boolean);
    if (!VERBOSE && !(wrong.length && bad.length)) continue;
    const what = !s.line ? 'no line' : !s.events ? `set up ${s.off.toFixed(1)} cm off` : wrong.join(', ') || (s.told === undefined ? 'still' : `told after ${s.told.toFixed(1)} s`);
    console.log(`     ${s.i}: ${what}; ${s.text}${(s.events ?? []).map((e) => `; ${e.why === 'unseen' ? 'not seen' : e.ok ? 'followed' : 'stopped'} at ${e.t.toFixed(1)} s (${e.was.toFixed(1)}${e.why === 'moved' && e.ok ? ` -> ${e.off.toFixed(1)}` : ''} cm off)`).join('')}`);
  }
}
if (failed) process.exit(1);
