// Checks back-court line snapping (stroke mode) against the true corners in
// simulated frames, and compares it with using the taps as they are.
//   node test/stroke-snap-check.js            all cameras, both sides, hard and clay courts
//   node test/stroke-snap-check.js --quick    fewer trials, one court colour per side
//
// Corners are tapped in the stroke order (baseNear, baseFar, serviceFar,
// serviceNear) at the outer line edges (the service line: its back edge).
// Taps: careful (1.5 px per axis), rough (6 px), a finger (8-13 px), and the
// sideline corners on the doubles sideline by mistake. Then balls lying on
// the court and a hazy, low-contrast picture.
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
// Harder pictures, hard court, camera on the +u side.
const EXTRAS = [
  { key: 'balls', label: '50 balls lying about', cams: ['FENCE30', 'FENCE16', 'A25'] },
  { key: 'haze', label: 'hazy (contrast x0.45)', cams: ['FENCE30', 'FENCE16', 'A25'] },
];
const EXTRA_PATTERNS = PATTERNS.filter((p) => ['careful', 'finger', 'dblBase'].includes(p.key));

const pct = (a, p) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : '-');
const f0 = (x) => (Number.isFinite(x) ? x.toFixed(0) : '-');
const inFrame = (q, m = 4) => q && q[0] >= m && q[0] <= W - m && q[1] >= m && q[1] <= H - m;

function scene(cfg, side, court, extra = null) {
  setCourt(court);
  const m = side;
  const cam = makeCamera({ pos: [m * cfg.pos[0], cfg.pos[1], cfg.pos[2]], target: [m * cfg.target[0], cfg.target[1], cfg.target[2]], W, H, hfov: 66 });
  const fr = new FrameRenderer(cam, renderBackground(cam), { seed: 5 });
  setCourt('blue');
  if (extra === 'balls') {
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
  const data = fr.render({ x: 0, y: 0, w: W, h: H }, []);
  if (extra === 'haze') for (let i = 0; i < data.length; i++) if ((i & 3) !== 3) data[i] = 128 + (data[i] - 128) * 0.45;
  const uv = TAP_UV.map(([u, v]) => [m * u, v]);
  const P = (u, v) => { const q = cam.project([...strokeToWorld(u, v), 0]); return q ? [q[0], q[1]] : null; };
  const truth = uv.map(([u, v]) => P(u, v));
  const Htrue = homography(uv, truth);
  return { img: { data, width: W, height: H }, uv, P, truth, Htrue, HtrueInv: invert3(Htrue) };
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
  farTaps: 0, far: 0, bad: 0, worse: 0, found: 0, snapped: 0, falseReports: 0,
  dblSides: 0, beyond: 0, sideOk: 0, reported: 0,
});

function runTrials(sc, pat, r, a) {
  // Where the taps aim: the singles corner, or the doubles sideline at the same v.
  const aim = sc.uv.map(([u, v], i) => sc.P(pat.dbl && pat.dbl[i] ? Math.sign(u) * DOUBLES : u, v));
  if (!aim.every((q) => inFrame(q, 10))) return;
  for (let t = 0; t < pat.trials; t++) {
    const sigma = pat.sigma[0] + (pat.sigma[1] - pat.sigma[0]) * r();
    const taps = aim.map(([x, y]) => [x + r.gauss() * sigma, y + r.gauss() * sigma]);
    const res = snapBackCourt(sc.img, taps, { uv: sc.uv, radius: pat.radius });
    a.n++;
    for (let i = 0; i < 4; i++) {
      const b = Math.hypot(taps[i][0] - sc.truth[i][0], taps[i][1] - sc.truth[i][1]);
      const e = Math.hypot(res.pts[i][0] - sc.truth[i][0], res.pts[i][1] - sc.truth[i][1]);
      a.before.push(b); a.after.push(e);
      a.beforeCm.push(groundCm(sc, taps[i], sc.uv[i]));
      a.afterCm.push(groundCm(sc, res.pts[i], sc.uv[i]));
      // Corners over 40 px off, as tapped and after snapping; a move that
      // leaves a corner over 40 px off and no nearer than its tap; a corner
      // made more than 10 px worse than its tap.
      if (b > 40) a.farTaps++;
      if (e > 40) a.far++;
      if (e > 40 && res.moved[i] > 0.5 && e >= b) a.bad++;
      if (e > b + 10) a.worse++;
      if (res.snapped[i]) a.snapped++;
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
      for (const pat of PATTERNS) runTrials(sc, pat, r, (acc[pat.key] ||= newAcc()));
    }
  }
  rows.push({ key, pats: PATTERNS, acc });
}
for (const ex of EXTRAS) {
  for (const key of ex.cams) {
    const acc = {};
    const sc = scene(CAMERAS[key], 1, 'blue', ex.key);
    const r = rng(3000);
    for (const pat of EXTRA_PATTERNS) runTrials(sc, pat, r, (acc[pat.key] ||= newAcc()));
    rows.push({ key: `${key}:${ex.key}`, pats: EXTRA_PATTERNS, acc });
  }
}

console.log(`Back-court snapping (snapBackCourt): ${Object.keys(CAMERAS).length} camera spots, camera on either side, ${quick ? 'hard or clay court' : 'hard and clay courts'}; ` +
  `then ${EXTRAS.map((e) => e.label).join(', ')} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
for (const [key, cfg] of Object.entries(CAMERAS)) console.log(`  ${key.padEnd(11)} ${cfg.name}`);
console.log('Per corner: error in image px and on the ground (cm), as tapped and after snapping. "line" = largest error (cm) along');
console.log('the judged lines (baseline; sidelines from 1.4 m before the service line) with the court mapped through the 4 corners.');
console.log('>40px: corners over 40 px off (tapped/snapped). bad: moved to over 40 px off and no nearer than the tap. worse: made');
console.log('over 10 px worse than the tap. found/snapped: lines found, corners on two found lines. R: search radius (px).\n');
const head = `${'camera'.padEnd(17)} ${'taps'.padEnd(42)} ${'n'.padStart(3)} | ${'tapped px'.padEnd(10)} ${'cm med/90'.padEnd(10)} ${'line 90'.padEnd(7)} | ` +
  `${'snapped px med/90/max'.padEnd(21)} ${'cm med/90/max'.padEnd(14)} ${'line 90/max'.padEnd(11)} | >40px bad worse found snapped`;
console.log(head);
console.log('-'.repeat(head.length + 2));
for (const { key, pats, acc } of rows) {
  for (const pat of pats) {
    const a = acc[pat.key];
    const label = `${pat.label} (R${pat.radius})`;
    if (!a || !a.n) { console.log(`${key.padEnd(17)} ${label.padEnd(42)}   - | (a doubles corner is out of frame)`); continue; }
    console.log(`${key.padEnd(17)} ${label.padEnd(42)} ${String(a.n).padStart(3)} | ` +
      `${(f1(pct(a.before, 0.5)) + '/' + f1(pct(a.before, 0.9))).padEnd(10)} ${(f0(pct(a.beforeCm, 0.5)) + '/' + f0(pct(a.beforeCm, 0.9))).padEnd(10)} ${f0(pct(a.lineBefore, 0.9)).padEnd(7)} | ` +
      `${(f1(pct(a.after, 0.5)) + '/' + f1(pct(a.after, 0.9)) + '/' + f1(Math.max(...a.after))).padEnd(21)} ` +
      `${(f1(pct(a.afterCm, 0.5)) + '/' + f1(pct(a.afterCm, 0.9)) + '/' + f0(Math.max(...a.afterCm))).padEnd(14)} ` +
      `${(f1(pct(a.lineAfter, 0.9)) + '/' + f0(Math.max(...a.lineAfter))).padEnd(11)} | ` +
      `${(a.farTaps + '/' + a.far).padStart(5)} ${String(a.bad).padStart(3)} ${String(a.worse).padStart(5)} ` +
      `${(Math.round((100 * a.found) / (4 * a.n)) + '%').padStart(5)} ${(Math.round((100 * a.snapped) / (4 * a.n)) + '%').padStart(7)}` +
      (pat.dbl
        ? `  doubles sides moved in ${a.sideOk}/${a.dblSides}, reported ${a.reported}${a.beyond ? `; ${a.beyond} more with a tap beyond R` : ''}`
        : (a.falseReports ? `  ${a.falseReports} false doubles reports` : '')));
    // Requirements: no move that leaves a corner far off or makes it worse;
    // corners clearly better than the taps; taps on the doubles line moved in
    // to the singles line (every view here shows the alley at least 7 px
    // wide, so the two sidelines are distinguishable).
    const bad = [];
    if (a.bad > 0) bad.push(`${a.bad} corners moved to over 40 px off`);
    if (a.worse > 0) bad.push(`${a.worse} corners made over 10 px worse`);
    if (!pat.dbl && !(pct(a.afterCm, 0.5) <= 0.5 * pct(a.beforeCm, 0.5) && pct(a.afterCm, 0.9) <= pct(a.beforeCm, 0.9))) bad.push('not clearly better than the taps');
    if (pat.dbl && a.sideOk < a.dblSides) bad.push(`${a.dblSides - a.sideOk} doubles sides not moved in to the singles line`);
    if (bad.length) { failed = true; problems.push(`${key} ${pat.label}: ${bad.join(', ')}`); }
  }
}
// Totals over all rows
const all = rows.flatMap((r) => Object.values(r.acc));
const sum = (f) => all.reduce((s, a) => s + f(a), 0);
console.log(`\ntotal ${sum((a) => 4 * a.n)} corners: over 40 px off ${sum((a) => a.farTaps)} as tapped, ${sum((a) => a.far)} after snapping; ` +
  `bad moves ${sum((a) => a.bad)}, made worse ${sum((a) => a.worse)}; doubles sides moved in ${sum((a) => a.sideOk)}/${sum((a) => a.dblSides)}; ` +
  `false doubles reports ${sum((a) => a.falseReports)} of ${sum((a) => (a.dblSides || a.beyond ? 0 : a.n))} snaps`);
for (const p of problems) console.log(`  problem: ${p}`);
if (failed) { console.error('\nSTROKE SNAP CHECK FAILED'); process.exit(1); }
console.log('\nstroke snap check passed');
