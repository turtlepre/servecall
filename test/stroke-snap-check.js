// Checks back-court line snapping (stroke mode) against the true corners in
// simulated frames, and compares it with using the taps as they are.
//   node test/stroke-snap-check.js            all cameras, both sides, hard and clay courts
//   node test/stroke-snap-check.js --quick    fewer trials and harder pictures, one court colour per side
//
// Corners are tapped in the stroke order (baseNear, baseFar, serviceFar,
// serviceNear) at the outer line edges (the service line: its back edge).
// Taps: careful (1.5 px per axis), rough (6 px), a finger (8-13 px), and the
// sideline corners on the doubles sideline by mistake. Then harder pictures:
// balls lying on the court, haze, other lines painted near the sidelines
// (another sport's line inside a singles line, the next court's doubles line
// outside a doubles line, a pickleball court across the back half), a singles
// line partly covered, half the court in shadow, blur; and camera spots close
// beside the alley, where the singles and doubles lines run apart on screen.
import { snapBackCourt } from '../src/snap.js';
import { homography, invert3, applyH } from '../src/geometry.js';
import { makeCamera, renderBackground, FrameRenderer, NET_Y, BALL_R, rng, setCourt } from './sim.js';

const quick = process.argv.includes('--quick');
const W = 1280, H = 720;
// Stroke coordinates: u across the court (+ = the hitter's right), v from the
// net towards the far baseline.
const strokeToWorld = (u, v) => [u, NET_Y + v];
const SINGLES = 4.115, DOUBLES = 5.485, BASE = 11.885, SERVICE = 6.40;
// Tap order for a camera on the +u side; u is mirrored for the other side.
const TAP_UV = [[SINGLES, BASE], [-SINGLES, BASE], [-SINGLES, SERVICE], [SINGLES, SERVICE]];
// A corner on two fitted lines (snapped) further than this off on the ground
// is a silent failure: the app would say the line was found. (From the 1.3 m
// tripod the far service line meets its sideline at 9 degrees on screen, and
// a tenth of a pixel moves that crossing by centimetres: 15 cm there.)
const silentCm = (key) => (key.startsWith('FENCE13') ? 15 : 10);

// Camera spots on the +u side (the hitter's right, at the far end), aimed so
// that the back court and 3 m past the baseline are in frame (66 degree lens).
const CAMERAS = {
  FENCE30: { name: 'back-fence corner, 3.0 m', pos: [9.0, 29.8, 3.0], target: [1.75, 23, 0] },
  FENCE25: { name: 'back-fence corner, 2.5 m', pos: [9.0, 29.8, 2.5], target: [1.75, 23, 0] },
  FENCE16: { name: 'back-fence corner, 1.6 m tripod', pos: [9.0, 29.8, 1.6], target: [-2.5, 19, 0] },
  FENCE13: { name: 'back-fence corner, 1.3 m tripod', pos: [9.0, 29.8, 1.3], target: [-2.5, 19, 0] },
  SIDEBASE30: { name: 'side fence 3.5 m behind the baseline, 3.0 m', pos: [9.0, 27.3, 3.0], target: [2.5, 22.5, 0] },
  NETSIDE30: { name: 'side fence 1.5 m past the net, 3.0 m', pos: [9.0, 13.4, 3.0], target: [0.75, 21.25, 0] },
  A25: { name: 'serve spot A (1.5 m behind the baseline), 2.5 m', pos: [6.5, 25.3, 2.5], target: [2.75, 22.25, 0] },
};
// Close beside the alley (0.5-1.5 m outside the doubles line, behind the
// baseline): the singles and doubles lines meet the tapped edge at very
// different angles on screen (15-80 degrees), as does the edge between a
// corner tapped on each of them. Hard court only.
const ALLEY_CAMERAS = {
  ALLEY65: { name: 'behind the baseline, 1 m outside the doubles line, 2.0 m', pos: [6.5, 29.5, 2.0], target: [0.5, 20.88, 0] },
  ALLEY70: { name: 'behind the baseline, 1.5 m outside the doubles line, 1.6 m', pos: [7.0, 28.5, 1.6], target: [-4, 14.88, 0] },
  ALLEY60: { name: 'behind the baseline, 0.5 m outside the doubles line, 1.6 m', pos: [6.0, 28.5, 1.6], target: [-2.5, 15.885, 0] },
};

// Tap patterns: per-axis error (a range: drawn per trial), the search radius
// (the app uses about 18 screen px: 24-30 video px on a phone) and, for taps
// on the doubles sideline (1.37 m outside the singles line), which corners.
const n = (full, q) => (quick ? q : full);
const PATTERNS = [
  { key: 'careful', label: 'taps 1.5 px', sigma: [1.5, 1.5], radius: 14, trials: n(8, 3) },
  { key: 'rough', label: 'taps 6 px', sigma: [6, 6], radius: 24, trials: n(10, 4) },
  { key: 'finger', label: 'taps 8-13 px', sigma: [8, 13], radius: 30, trials: n(24, 8) },
  { key: 'dblAll', label: 'all 4 on doubles, 3 px', sigma: [3, 3], radius: 24, trials: n(4, 2), dbl: [1, 1, 1, 1] },
  { key: 'dblBase', label: 'baseline corners on doubles, 3 px', sigma: [3, 3], radius: 24, trials: n(4, 2), dbl: [1, 1, 0, 0] },
  { key: 'dblNear', label: 'near side on doubles, 3 px', sigma: [3, 3], radius: 24, trials: n(4, 2), dbl: [1, 0, 0, 1] },
  { key: 'dblFar', label: 'far side on doubles, 3 px', sigma: [3, 3], radius: 24, trials: n(4, 2), dbl: [0, 1, 1, 0] },
  { key: 'dblFinger', label: 'baseline corners on doubles, 8-13 px', sigma: [8, 13], radius: 30, trials: n(8, 3), dbl: [1, 1, 0, 0] },
];
const pats = (...keys) => PATTERNS.filter((p) => keys.includes(p.key));

// Harder pictures, hard court, camera on the +u side. Ground paint and
// shadows are rectangles in stroke coordinates for that side; boxes are dark
// image rectangles centred on a court point.
const LW = 0.05; // line width
const PB = { k: 2.134, b: 6.706, v0: 2.9, v1: 9.0 }; // pickleball court: kitchen lines, baselines, sidelines
const PICKLE = [
  { u0: PB.k - LW, u1: PB.k, v0: PB.v0, v1: PB.v1 }, { u0: -PB.k, u1: -PB.k + LW, v0: PB.v0, v1: PB.v1 },
  { u0: PB.b - LW, u1: PB.b, v0: PB.v0, v1: PB.v1 }, { u0: -PB.b, u1: -PB.b + LW, v0: PB.v0, v1: PB.v1 },
  { u0: -PB.b, u1: PB.b, v0: PB.v0, v1: PB.v0 + LW }, { u0: -PB.b, u1: PB.b, v0: PB.v1 - LW, v1: PB.v1 },
  { u0: PB.k, u1: PB.b, v0: (PB.v0 + PB.v1 - LW) / 2, v1: (PB.v0 + PB.v1 + LW) / 2 },
  { u0: -PB.b, u1: -PB.k, v0: (PB.v0 + PB.v1 - LW) / 2, v1: (PB.v0 + PB.v1 + LW) / 2 },
];
const along = (u0, u1) => ({ u0, u1, v0: -BASE, v1: BASE });
const EXTRAS = [
  { key: 'balls', label: '50 balls lying about', cams: ['FENCE30', 'FENCE16', 'A25'], pats: pats('careful', 'finger', 'dblBase') },
  { key: 'haze', label: 'hazy (contrast x0.45)', cams: ['FENCE30', 'FENCE16', 'A25'], pats: pats('careful', 'finger', 'dblBase') },
  { key: 'inner', label: 'a line 1.0 m inside the near singles line', cams: ['FENCE30', 'NETSIDE30', 'FENCE16'], quickCams: ['NETSIDE30'],
    paint: [along(SINGLES - 1.0 - LW, SINGLES - 1.0)], pats: pats('careful', 'finger', 'dblNear') },
  { key: 'inner12', label: 'a line 1.2 m inside the far singles line', cams: ['FENCE30', 'A25', 'FENCE16'], quickCams: ['A25'],
    paint: [along(-SINGLES + 1.2, -SINGLES + 1.2 + LW)], pats: pats('careful', 'finger', 'dblFar') },
  { key: 'nextCourt', label: "the next court's doubles line 2 m outside the far one", cams: ['FENCE25', 'SIDEBASE30', 'FENCE13'], quickCams: ['FENCE25'],
    paint: [along(-DOUBLES - 2.0 - LW, -DOUBLES - 2.0)], pats: pats('careful', 'finger', 'dblFar', 'dblAll') },
  { key: 'pickle', label: 'a pickleball court across the back half', cams: ['SIDEBASE30', 'NETSIDE30', 'A25', 'FENCE16'], quickCams: ['SIDEBASE30'],
    paint: PICKLE, pats: pats('careful', 'finger', 'dblAll') },
  { key: 'covered', label: 'near singles line covered 70 px (1.2 m behind the service line)', cams: ['FENCE16', 'FENCE13'], quickCams: ['FENCE16'],
    boxes: [{ u: SINGLES, v: 7.6, w: 70, h: 70 }], pats: pats('careful', 'dblNear') },
  { key: 'shadow', label: 'far half of the court in shadow (x0.5)', cams: ['FENCE30', 'FENCE13'], quickCams: ['FENCE13'],
    shadow: [{ u0: -9, u1: 0.5, v0: 4, v1: 18, k: 0.5 }], pats: pats('careful', 'finger', 'dblBase') },
  // (At 1.3 m, blurred, the far sidelines are a faint smear: there the
  // doubles taps are reported, not required to move in.)
  { key: 'blur', label: 'blurred (1 px)', cams: ['FENCE16', 'FENCE13'], quickCams: ['FENCE16'], blur: 1, pats: pats('careful', 'finger', 'dblBase'), soft: ['FENCE13'] },
];
const ALLEY_PATTERNS = pats('careful', 'finger', 'dblAll', 'dblBase', 'dblNear');

const pct = (a, p) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
const f0 = (x) => (Number.isFinite(x) ? x.toFixed(0) : '-');
const inFrame = (q, m = 4) => q && q[0] >= m && q[0] <= W - m && q[1] >= m && q[1] <= H - m;

// Where camera rays (+u frame side m) meet the court plane, in stroke
// coordinates; null off the ground or beyond the side fences.
const groundAt = (cam, m, x, y) => {
  const d = cam.ray(x, y);
  if (d[2] >= 0) return null;
  const t = -cam.C[2] / d[2], X = cam.C[0] + d[0] * t, Y = cam.C[1] + d[1] * t;
  return Math.abs(X) > 9.15 ? null : [m * X, Y - NET_Y];
};
const hit = (R, q) => q[0] >= R.u0 && q[0] <= R.u1 && q[1] >= R.v0 && q[1] <= R.v1;
// White paint over the background, 4x4 supersampled near the rectangles.
function paintGround(cam, m, bg, rects) {
  const rgb = [236, 238, 240];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const c = groundAt(cam, m, x + 0.5, y + 0.5);
    const near = c && rects.filter((R) => c[0] > R.u0 - 0.5 && c[0] < R.u1 + 0.5 && c[1] > R.v0 - 0.5 && c[1] < R.v1 + 0.5);
    if (!near || !near.length) continue;
    let cov = 0;
    for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
      const q = groundAt(cam, m, x + (sx + 0.5) / 4, y + (sy + 0.5) / 4);
      if (q && near.some((R) => hit(R, q))) cov++;
    }
    const a = cov / 16, i = (y * W + x) * 3;
    for (let ch = 0; ch < 3; ch++) bg[i + ch] = bg[i + ch] * (1 - a) + rgb[ch] * a;
  }
}
function shadeGround(cam, m, bg, rects) {
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const c = groundAt(cam, m, x + 0.5, y + 0.5);
    const R = c && rects.find((S) => hit(S, c));
    if (R) for (let ch = 0, i = (y * W + x) * 3; ch < 3; ch++) bg[i + ch] *= R.k;
  }
}
// Separable Gaussian blur of RGBA bytes.
function blurred(data, s) {
  const r = Math.ceil(3 * s), k = [];
  for (let i = -r; i <= r; i++) k.push(Math.exp(-(i * i) / (2 * s * s)));
  const sum = k.reduce((a, b) => a + b, 0);
  const tmp = new Float32Array(W * H * 3), out = new Uint8ClampedArray(data.length);
  const pass = (src, get, put) => {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
      let a = 0;
      for (let i = -r; i <= r; i++) a += k[i + r] * get(src, x, y, i, c);
      put(x, y, c, a / sum);
    }
  };
  pass(data, (d, x, y, i, c) => d[(y * W + Math.min(W - 1, Math.max(0, x + i))) * 4 + c], (x, y, c, a) => { tmp[(y * W + x) * 3 + c] = a; });
  pass(tmp, (d, x, y, i, c) => d[(Math.min(H - 1, Math.max(0, y + i)) * W + x) * 3 + c], (x, y, c, a) => { out[(y * W + x) * 4 + c] = a; });
  for (let i = 3; i < out.length; i += 4) out[i] = 255;
  return out;
}

function scene(cfg, side, court, extra = null) {
  setCourt(court);
  const m = side;
  const cam = makeCamera({ pos: [m * cfg.pos[0], cfg.pos[1], cfg.pos[2]], target: [m * cfg.target[0], cfg.target[1], cfg.target[2]], W, H, hfov: 66 });
  const bg = renderBackground(cam);
  if (extra?.paint) paintGround(cam, m, bg, extra.paint);
  if (extra?.shadow) shadeGround(cam, m, bg, extra.shadow);
  const fr = new FrameRenderer(cam, bg, { seed: 5 });
  setCourt('blue');
  if (extra?.key === 'balls') {
    // 25 balls anywhere in and behind the back court, 25 lying on or next to
    // the lines (along the baseline, sidelines, service line, doubles lines).
    const r = rng(42);
    const balls = [];
    for (let i = 0; i < 25; i++) balls.push([r.range(-6, 6), NET_Y + r.range(5, 15), BALL_R]);
    for (let i = 0; i < 25; i++) {
      const k = r(), s = r() < 0.5 ? -1 : 1;
      if (k < 0.3) balls.push([r.range(-5.4, 5.4), NET_Y + BASE + r.gauss() * 0.15, BALL_R]);
      else if (k < 0.6) balls.push([s * (SINGLES + r.gauss() * 0.15), NET_Y + r.range(SERVICE, BASE), BALL_R]);
      else if (k < 0.8) balls.push([r.range(-SINGLES, SINGLES), NET_Y + SERVICE + r.gauss() * 0.15, BALL_R]);
      else balls.push([s * (DOUBLES + r.gauss() * 0.15), NET_Y + r.range(SERVICE, BASE), BALL_R]);
    }
    fr.bakeBalls(balls);
  }
  let data = fr.render({ x: 0, y: 0, w: W, h: H }, []);
  if (extra?.key === 'haze') for (let i = 0; i < data.length; i++) if ((i & 3) !== 3) data[i] = 128 + (data[i] - 128) * 0.45;
  const P = (u, v) => { const q = cam.project([...strokeToWorld(u, v), 0]); return q ? [q[0], q[1]] : null; };
  for (const b of extra?.boxes || []) {
    const [cx, cy] = P(m * b.u, b.v);
    for (let y = Math.max(0, Math.round(cy - b.h / 2)); y < Math.min(H, Math.round(cy + b.h / 2)); y++) {
      for (let x = Math.max(0, Math.round(cx - b.w / 2)); x < Math.min(W, Math.round(cx + b.w / 2)); x++) data.fill(30, (y * W + x) * 4, (y * W + x) * 4 + 3);
    }
  }
  if (extra?.blur) data = blurred(data, extra.blur);
  const uv = TAP_UV.map(([u, v]) => [m * u, v]);
  const truth = uv.map(([u, v]) => P(u, v));
  const dbl = uv.map(([u, v]) => P(Math.sign(u) * DOUBLES, v)); // the doubles line's crossings
  const Htrue = homography(uv, truth);
  return { img: { data, width: W, height: H }, uv, P, truth, dbl, Htrue, HtrueInv: invert3(Htrue) };
}

// Ground error (cm) of image point q against court point c.
const groundCm = (sc, q, c) => {
  const [u, v] = applyH(sc.HtrueInv, q[0], q[1]);
  return 100 * Math.hypot(u - c[0], v - c[1]);
};
// Largest error (cm) along the judged lines (the baseline, and both sidelines
// from 1.4 m before the service line to the baseline) with the court mapped
// through these four corners, as the app maps it.
function lineCm(sc, pts) {
  const Hs = homography(sc.uv, pts);
  const Hsi = Hs && invert3(Hs);
  if (!Hsi) return Infinity;
  const B = [];
  for (let k = 0; k <= 8; k++) B.push([-SINGLES + (2 * SINGLES * k) / 8, BASE]);
  for (const u of [-SINGLES, SINGLES]) for (const v of [5.0, 6.4, 8.0, 9.5, 11.0]) B.push([u, v]);
  let worst = 0;
  for (const b of B) {
    const x = applyH(sc.Htrue, b[0], b[1]);
    const [u, v] = applyH(Hsi, x[0], x[1]);
    worst = Math.max(worst, 100 * Math.hypot(u - b[0], v - b[1]));
  }
  return worst;
}

const newAcc = () => ({
  n: 0, before: [], after: [], beforeCm: [], afterCm: [], lineBefore: [], lineAfter: [],
  farTaps: 0, far: 0, bad: 0, worse: 0, beyondR: 0, silent: 0, snappedCm: 0, found: 0, snapped: 0, falseReports: 0,
  dblSides: 0, beyond: 0, sideOk: 0, reported: 0,
});

function runTrials(sc, pat, r, a, limitCm) {
  // Where the taps aim: the singles corner, or the doubles sideline at the same v.
  const aim = sc.uv.map((_, i) => (pat.dbl && pat.dbl[i] ? sc.dbl[i] : sc.truth[i]));
  if (!aim.every((q) => inFrame(q, 10))) return;
  for (let t = 0; t < pat.trials; t++) {
    const sigma = pat.sigma[0] + (pat.sigma[1] - pat.sigma[0]) * r();
    const taps = aim.map(([x, y]) => [x + r.gauss() * sigma, y + r.gauss() * sigma]);
    const res = snapBackCourt(sc.img, taps, { uv: sc.uv, radius: pat.radius });
    a.n++;
    for (let i = 0; i < 4; i++) {
      const b = Math.hypot(taps[i][0] - sc.truth[i][0], taps[i][1] - sc.truth[i][1]);
      const e = Math.hypot(res.pts[i][0] - sc.truth[i][0], res.pts[i][1] - sc.truth[i][1]);
      const cm = groundCm(sc, res.pts[i], sc.uv[i]);
      a.before.push(b); a.after.push(e);
      a.beforeCm.push(groundCm(sc, taps[i], sc.uv[i]));
      a.afterCm.push(cm);
      // Corners over 40 px off, as tapped and after snapping; a move that
      // leaves a corner over 40 px off and no nearer than its tap; a corner
      // made more than 10 px worse than its tap.
      if (b > 40) a.farTaps++;
      if (e > 40) a.far++;
      if (e > 40 && res.moved[i] > 0.5 && e >= b) a.bad++;
      if (e > b + 10) a.worse++;
      // A move further than the radius, from a tap not within the radius of
      // the doubles line's crossing (only a tap on the doubles line may move
      // that far; 2 px for where that crossing is estimated); a corner on two
      // fitted lines yet far off on the ground.
      if (res.moved[i] > pat.radius + 1e-6 && Math.hypot(taps[i][0] - sc.dbl[i][0], taps[i][1] - sc.dbl[i][1]) > pat.radius + 2) a.beyondR++;
      if (res.snapped[i]) {
        a.snapped++;
        a.snappedCm = Math.max(a.snappedCm, cm);
        if (cm > limitCm) a.silent++;
      }
    }
    a.found += res.found.length;
    a.lineBefore.push(lineCm(sc, taps));
    a.lineAfter.push(lineCm(sc, res.pts));
    if (!pat.dbl) {
      if (res.movedSide) a.falseReports++;
      continue;
    }
    // Each sideline with a corner tapped on the doubles line: did both of its
    // corners end on the singles corners (within 15 cm)? Asked only when both
    // taps lie within the search radius of where they aimed, since no corner
    // moves further than that from its tap (apart from the alley).
    for (const [c1, c2, name] of [[0, 3, 'sideNear'], [1, 2, 'sideFar']]) {
      if (!pat.dbl[c1] && !pat.dbl[c2]) continue;
      if (![c1, c2].every((i) => Math.hypot(taps[i][0] - aim[i][0], taps[i][1] - aim[i][1]) < pat.radius - 1)) { a.beyond++; continue; }
      a.dblSides++;
      if (groundCm(sc, res.pts[c1], sc.uv[c1]) < 15 && groundCm(sc, res.pts[c2], sc.uv[c2]) < 15) a.sideOk++;
      if (res.movedSides.includes(name)) a.reported++;
    }
  }
}

let failed = false;
const problems = [];
const rows = [];
const t0 = Date.now();
for (const [key, cfg] of Object.entries(CAMERAS)) {
  const acc = {};
  for (const side of [1, -1]) {
    for (const court of quick ? [side > 0 ? 'blue' : 'clay'] : ['blue', 'clay']) {
      const sc = scene(cfg, side, court);
      if (!sc.truth.every((q) => inFrame(q, 20))) { problems.push(`${key} side ${side}: a corner out of frame`); failed = true; continue; }
      const r = rng(1000 + (side > 0 ? 0 : 500) + (court === 'clay' ? 77 : 0));
      for (const pat of PATTERNS) runTrials(sc, pat, r, (acc[pat.key] ||= newAcc()), silentCm(key));
    }
  }
  rows.push({ key, pats: PATTERNS, acc });
}
for (const ex of EXTRAS) {
  for (const key of quick && ex.quickCams ? ex.quickCams : ex.cams) {
    const acc = {};
    const sc = scene(CAMERAS[key], 1, 'blue', ex);
    const r = rng(3000);
    for (const pat of ex.pats) runTrials(sc, pat, r, (acc[pat.key] ||= newAcc()), silentCm(key));
    rows.push({ key: `${key}:${ex.key}`, pats: ex.pats, acc, soft: (ex.soft || []).includes(key) });
  }
}
for (const [key, cfg] of Object.entries(ALLEY_CAMERAS)) {
  if (quick && key !== 'ALLEY65') continue;
  const acc = {};
  for (const side of quick ? [1] : [1, -1]) {
    const sc = scene(cfg, side, 'blue');
    const r = rng(4000 + (side > 0 ? 0 : 500));
    for (const pat of ALLEY_PATTERNS) runTrials(sc, pat, r, (acc[pat.key] ||= newAcc()), silentCm(key));
  }
  rows.push({ key, pats: ALLEY_PATTERNS, acc });
}

console.log(`Back-court snapping (snapBackCourt): ${Object.keys(CAMERAS).length} camera spots, camera on either side, ${quick ? 'hard or clay court' : 'hard and clay courts'}; ` +
  `then harder pictures and spots beside the alley (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
for (const [key, cfg] of Object.entries({ ...CAMERAS, ...ALLEY_CAMERAS })) console.log(`  ${key.padEnd(11)} ${cfg.name}`);
for (const ex of EXTRAS) console.log(`  :${ex.key.padEnd(10)} ${ex.label}`);
console.log('Per corner: error in image px and on the ground (cm), as tapped and after snapping. "line" = largest error (cm) along');
console.log('the judged lines (baseline; sidelines from 1.4 m before the service line) with the court mapped through the 4 corners.');
console.log('>40px: corners over 40 px off (tapped/snapped). bad: moved to over 40 px off and no nearer than the tap. worse: made');
console.log('over 10 px worse than the tap. >R: moved further than R without a tap on the doubles line. silent: on two fitted lines');
console.log('yet over 10 cm off (FENCE13: 15 cm); sn.cm: the worst corner on two fitted lines. found/snapped: lines used, corners on');
console.log('two found lines. R: search radius (px).\n');
const head = `${'camera'.padEnd(17)} ${'taps'.padEnd(42)} ${'n'.padStart(3)} | ${'tapped px'.padEnd(10)} ${'cm med/90'.padEnd(10)} ${'line 90'.padEnd(7)} | ` +
  `${'snapped px med/90/max'.padEnd(21)} ${'cm med/90/max'.padEnd(14)} ${'line 90/max'.padEnd(11)} | >40px bad worse >R silent sn.cm found snapped`;
console.log(head);
console.log('-'.repeat(head.length + 2));
for (const { key, pats: rowPats, acc, soft } of rows) {
  for (const pat of rowPats) {
    const a = acc[pat.key];
    const label = `${pat.label} (R${pat.radius})`;
    if (!a || !a.n) { console.log(`${key.padEnd(17)} ${label.padEnd(42)}   - | (a doubles corner is out of frame)`); continue; }
    console.log(`${key.padEnd(17)} ${label.padEnd(42)} ${String(a.n).padStart(3)} | ` +
      `${(f1(pct(a.before, 0.5)) + '/' + f1(pct(a.before, 0.9))).padEnd(10)} ${(f0(pct(a.beforeCm, 0.5)) + '/' + f0(pct(a.beforeCm, 0.9))).padEnd(10)} ${f0(pct(a.lineBefore, 0.9)).padEnd(7)} | ` +
      `${(f1(pct(a.after, 0.5)) + '/' + f1(pct(a.after, 0.9)) + '/' + f1(Math.max(...a.after))).padEnd(21)} ` +
      `${(f1(pct(a.afterCm, 0.5)) + '/' + f1(pct(a.afterCm, 0.9)) + '/' + f0(Math.max(...a.afterCm))).padEnd(14)} ` +
      `${(f1(pct(a.lineAfter, 0.9)) + '/' + f0(Math.max(...a.lineAfter))).padEnd(11)} | ` +
      `${(a.farTaps + '/' + a.far).padStart(5)} ${String(a.bad).padStart(3)} ${String(a.worse).padStart(5)} ${String(a.beyondR).padStart(2)} ${String(a.silent).padStart(6)} ${f1(a.snappedCm).padStart(5)} ` +
      `${(Math.round((100 * a.found) / (4 * a.n)) + '%').padStart(5)} ${(Math.round((100 * a.snapped) / (4 * a.n)) + '%').padStart(7)}` +
      (pat.dbl
        ? `  doubles sides moved in ${a.sideOk}/${a.dblSides}, reported ${a.reported}${a.beyond ? `; ${a.beyond} more with a tap beyond R` : ''}`
        : (a.falseReports ? `  ${a.falseReports} false doubles reports` : '')));
    // Requirements: no move that leaves a corner far off or makes it worse;
    // no move beyond the radius except in from a tap on the doubles line; no
    // corner on two fitted lines far off; corners clearly better than the
    // taps; taps on the doubles line moved in to the singles line (every view
    // here shows the alley at least 7 px wide, so the two sidelines are
    // distinguishable).
    const bad = [];
    if (a.bad > 0) bad.push(`${a.bad} corners moved to over 40 px off`);
    if (a.worse > 0) bad.push(`${a.worse} corners made over 10 px worse`);
    if (a.beyondR > 0) bad.push(`${a.beyondR} corners moved beyond the radius without a doubles tap`);
    if (a.silent > 0) bad.push(`${a.silent} snapped corners over ${silentCm(key)} cm off`);
    if (!pat.dbl && !(pct(a.afterCm, 0.5) <= 0.5 * pct(a.beforeCm, 0.5) && pct(a.afterCm, 0.9) <= pct(a.beforeCm, 0.9))) bad.push('not clearly better than the taps');
    if (pat.dbl && a.sideOk < a.dblSides && !soft) bad.push(`${a.dblSides - a.sideOk} doubles sides not moved in to the singles line`);
    if (bad.length) { failed = true; problems.push(`${key} ${pat.label}: ${bad.join(', ')}`); }
  }
}
// Totals over all rows
const all = rows.flatMap((r) => Object.values(r.acc));
const sum = (f) => all.reduce((s, a) => s + f(a), 0);
const plain = sum((a) => (a.dblSides || a.beyond ? 0 : a.n)), falseReports = sum((a) => a.falseReports);
console.log(`\ntotal ${sum((a) => 4 * a.n)} corners: over 40 px off ${sum((a) => a.farTaps)} as tapped, ${sum((a) => a.far)} after snapping; ` +
  `bad moves ${sum((a) => a.bad)}, made worse ${sum((a) => a.worse)}, moved beyond R without a doubles tap ${sum((a) => a.beyondR)}, ` +
  `snapped yet far off ${sum((a) => a.silent)}; doubles sides moved in ${sum((a) => a.sideOk)}/${sum((a) => a.dblSides)}; ` +
  `false doubles reports ${falseReports} of ${plain} snaps`);
// The doubles message for taps aimed at the singles corners: rare (the corner is the same either way).
if (falseReports > 0.005 * plain) { failed = true; problems.push(`${falseReports} false doubles reports (over 0.5% of ${plain})`); }
for (const p of problems) console.log(`  problem: ${p}`);
if (failed) { console.error('\nSTROKE SNAP CHECK FAILED'); process.exit(1); }
console.log('\nstroke snap check passed');
