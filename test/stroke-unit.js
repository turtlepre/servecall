// Stroke mode unit tests: node test/stroke-unit.js
//
// Mode profiles, the stroke judgement and its words, telling the camera side
// from the taps, refusing impossible tap orders, view coverage, and a handful
// of ideal groundstrokes (projected ball positions instead of the detector)
// through the pipeline in stroke mode.
//
// Stroke coordinates: u = world X of test/sim.js (positive to the hitter's
// right), v = Y - NET_Y (metres past the net).

import { Pipeline } from '../src/pipeline.js';
import { MODES, MODE_KEYS, getMode } from '../src/modes.js';
import {
  judgeStroke, judgeStrokePoint, phraseStroke, labelStroke, depthWords, resolveStrokeCorners, quadSignedArea,
  STROKE_CORNERS, STROKE_ZONE, BASELINE, SERVICE_LINE,
} from '../src/stroke.js';
import { CORNERS, GUIDE_LINES, NEAR_BAND, BOX_W, BOX_L, CONTACT_RADIUS, judgeMark, phrase, label, rectSignedDistance } from '../src/court.js';
import { contactMark } from '../src/bounce.js';
import { makeCamera, aimServe, ballAt, rng, boxToWorld, NET_Y, BALL_R } from './sim.js';
import { makeServes } from './accuracy.js';

let failed = 0, passed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.error(`✗ ${name} ${detail}`); }
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hasHangul = (s) => /[가-힣]/.test(s);
const W = 1280, H = 720;
const strokeToWorld = (u, v) => [u, NET_Y + v];

// Camera spots for the stroke court, camera on the hitter's right (X > 0);
// each is also run mirrored. FENCE: the recommended back-fence corner, about
// 6 m behind the far baseline and 3.5 m outside the doubles line, aimed
// diagonally at the opposite singles sideline 1 m behind the service line,
// about 14 degrees down.
const SPOTS = {
  FENCE30: { pos: [9.0, 29.8, 3.0], target: [-3.5, 19, -1] },
  FENCE25: { pos: [9.0, 29.8, 2.5], target: [-3.5, 19, -1] },
  FENCE16: { pos: [9.0, 29.8, 1.6], target: [-3.5, 19, -1] },
  FENCE13: { pos: [9.0, 29.8, 1.3], target: [-3.5, 19, -1] },
  FENCE35: { pos: [9.0, 29.8, 3.5], target: [-3.5, 19, -1] },
  SIDEBASE30: { pos: [9.0, 27.3, 3.0], target: [-2.0, 19.5, -1] }, // side fence 3.5 m behind the baseline extension
  SIDEBASE16: { pos: [9.0, 27.3, 1.6], target: [-2.0, 19.5, -1] },
  A25: { pos: [6.5, 25.3, 2.5], target: [1.5, 21.25, -0.5] }, // serve spot A
  NETSIDE30: { pos: [9.0, 13.4, 3.0], target: [-1.0, 21.0, -1] }, // side fence 1.5 m past the net
  NETSIDE16: { pos: [9.0, 13.4, 1.6], target: [-1.0, 21.0, -1] },
  BASEEXT20: { pos: [9.0, 23.77, 2.0], target: [-1.0, 19.5, -0.5] }, // baseline extension
  BACK2_16: { pos: [2.5, 29.8, 1.6], target: [-0.5, 19, -1] },
  BACKC30: { pos: [0.0, 29.8, 3.0], target: [0, 19, -1] }, // behind the baseline centre
  // (lower down, a 66-degree lens holds both baseline corners only from further back)
  BACKC16: { pos: [0.0, 30.8, 1.6], target: [0, 15, -2] },
  BACKC13: { pos: [0.0, 31.3, 1.3], target: [0, 18, -1] },
};
function camera(spot, mirror = 1) {
  const s = SPOTS[spot];
  return makeCamera({ pos: [s.pos[0] * mirror, s.pos[1], s.pos[2]], target: [s.target[0] * mirror, s.target[1], s.target[2]], W, H, hfov: 66 });
}
// The corners as a player tapping the profile's order would: "near" is the
// sideline on the camera's side (either one from behind the centre).
function tapsFor(cam, nearSide) {
  return STROKE_CORNERS.map((c) => cam.project([...strokeToWorld(nearSide * c.uv[0], c.uv[1]), 0]).slice(0, 2));
}
const rotate = (pts, k) => [0, 1, 2, 3].map((i) => pts[(i + k) % 4]);
const tryCalib = (pipe, pts) => {
  try { pipe.setCalibration(pts, W, H); return null; } catch (err) { return err.message || String(err); }
};

// --- profiles: the contract the screens code against
{
  check('mode keys', same(MODE_KEYS, ['serve', 'stroke']));
  check('getMode', getMode('stroke') === MODES.stroke && getMode('serve') === MODES.serve);
  check('unknown mode is serve', getMode('rally') === MODES.serve && getMode(undefined) === MODES.serve && getMode('toString') === MODES.serve);
  check('a built-in profile passed for a key', getMode(MODES.stroke) === MODES.stroke && getMode(MODES.serve) === MODES.serve);
  // a variant for tuning: every field and nothing else, used as a frozen copy
  const variant = { ...MODES.stroke, nearBand: 0.15, unsure: { ...MODES.stroke.unsure, overdue: 2.5 } };
  const vm = getMode(variant);
  check('a complete variant is used', vm !== variant && vm.key === 'stroke' && vm.nearBand === 0.15 && vm.unsure.overdue === 2.5 && vm.unsure.sameBall === MODES.stroke.unsure.sameBall
    && Object.isFrozen(vm) && Object.isFrozen(vm.unsure) && Object.isFrozen(vm.corners[0].uv) && vm.judge === MODES.stroke.judge);
  const throwsType = (f) => { try { f(); return false; } catch (e) { return e instanceof TypeError; } };
  check('an incomplete or misspelt variant throws', throwsType(() => getMode({ key: 'stroke' })) && throwsType(() => getMode({})) && throwsType(() => getMode({ ...MODES.stroke, nearband: 0.15 }))
    && throwsType(() => getMode({ ...MODES.stroke, unsure: { overdue: 2.5 } })) && throwsType(() => getMode({ ...MODES.stroke, key: 'rally' })) && throwsType(() => getMode({ ...MODES.stroke, nearBand: NaN }))
    && throwsType(() => getMode({ ...MODES.serve, judge: null })) && throwsType(() => getMode({ ...MODES.stroke, corners: MODES.stroke.corners.slice(1) })));
  // the variant's near band is the one its judgement uses
  const nmk = [{ u: 3, v: 11.78, a: CONTACT_RADIUS }];
  check('a variant judges with its own near band', vm.judge(nmk, { u: 3, v: 11.78 }).near && !MODES.stroke.judge(nmk, { u: 3, v: 11.78 }).near);
  const sv = getMode({ ...MODES.serve, nearBand: 0.25 }), smk = [{ u: 2, v: 6.2, a: CONTACT_RADIUS }];
  check('a serve variant too; the built-in serve judgement stays court.js', sv.judge(smk, { u: 2, v: 6.2 }).near && !MODES.serve.judge(smk, { u: 2, v: 6.2 }).near
    && same(MODES.serve.judge(smk, { u: 2, v: 6.2 }), judgeMark(smk, { u: 2, v: 6.2 })));
  const pv = new Pipeline({ mode: variant });
  check('a pipeline runs a variant; the mode is not kept as a setting', pv.mode.nearBand === 0.15 && pv.s.mode === undefined && new Pipeline({ mode: 'stroke' }).s.mode === undefined);
  for (const key of MODE_KEYS) {
    const m = MODES[key];
    check(`${key}: key and name`, m.key === key && typeof m.name === 'string' && hasHangul(m.name));
    check(`${key}: four corners`, m.corners.length === 4 && m.corners.every((c) => typeof c.key === 'string' && hasHangul(c.label) && c.uv.length === 2 && c.uv.every(Number.isFinite)));
    check(`${key}: four edge names`, m.edgeNames.length === 4 && m.edgeNames.every(hasHangul));
    const seg = (s) => s.length === 2 && s.every((p) => p.length === 2 && p.every(Number.isFinite));
    check(`${key}: overlay segments`, m.guideLines.length > 0 && m.guideLines.every(seg) && Array.isArray(m.depthMarks) && m.depthMarks.every(seg));
    const rect = (r) => r.uMin < r.uMax && r.vMin < r.vMax;
    check(`${key}: zones`, rect(m.zone) && rect(m.viewZone) && rect(m.roi) && rect(m.plausible) && m.roi.height > 0);
    check(`${key}: functions`, ['judge', 'phrase', 'label', 'resolveCorners'].every((f) => typeof m[f] === 'function'));
    const U = ['minSamples', 'speedFactor', 'pastNet', 'advance', 'bornCeiling', 'pastCeiling', 'delay', 'wait', 'overdue', 'sameBall', 'hopping', 'rejoin', 'arcSpan', 'arcMin', 'second', 'flatAge'];
    check(`${key}: timers`, U.every((k) => Number.isFinite(m.unsure[k])), JSON.stringify(m.unsure));
    check(`${key}: frozen`, Object.isFrozen(m) && Object.isFrozen(m.unsure) && Object.isFrozen(m.corners) && Object.isFrozen(m.corners[0].uv) && Object.isFrozen(m.zone));
  }
  // serve: today's values, exactly
  const s = MODES.serve;
  check('serve corners are court.js CORNERS', same(s.corners, CORNERS));
  check('serve guide lines are court.js GUIDE_LINES', same(s.guideLines, GUIDE_LINES) && s.depthMarks.length === 0);
  check('serve edge names', same(s.edgeNames, ['네트', '사이드라인', '서비스라인', '센터라인']));
  check('serve zone is the box', same(s.zone, { uMin: 0, uMax: BOX_W, vMin: 0, vMax: BOX_L }) && s.nearBand === NEAR_BAND);
  check('serve timers unchanged', same(s.unsure, { minSamples: 5, speedFactor: 1.0, pastNet: 0.5, advance: 1.0, bornCeiling: 4.5, pastCeiling: 4.5, delay: 0.25, wait: 1.0, overdue: 0.8, sameBall: 1.5, hopping: 6.0, rejoin: 0.35, arcSpan: 0.45, arcMin: 0.12, second: 2.0, flatAge: 1.4 }));
  check('serve engine values unchanged', same(s.roi, { uMin: -2.5, uMax: BOX_W + 2.5, vMin: -3.5, vMax: BOX_L + 5.6, height: 2.4 })
    && same(s.plausible, { uMin: -5, uMax: BOX_W + 5, vMin: -0.3, vMax: BOX_L + 6 })
    && s.tracker.refractory === 1.2 && s.detector.maxCands === 12 && same(s.bounce, { v1: [0, 28, -6.5], v2: [0, 18, 4.9] }));
  check('serve resolveCorners uses the taps as given', same(s.resolveCorners([[1, 2], [3, 4], [5, 7], [0, 9]]), { uv: CORNERS.map((c) => c.uv), side: 1 }));
  const r = rng(3);
  let agree = true;
  for (let k = 0; k < 200; k++) {
    const mk = contactMark(r.range(-0.5, 4.6), r.range(-0.4, 7), [r.range(-3, 3), r.range(15, 40), -r.range(3, 9)], [r.range(-2, 2), r.range(10, 25), r.range(2, 6)]);
    const ref = { u: r.range(0, 4), v: r.range(0, 6) };
    const a = s.judge(mk, ref), b = judgeMark(mk, ref);
    if (!same(a, b) || s.phrase(a) !== phrase(b) || !same(s.label(a), label(b))) agree = false;
  }
  check('serve judge, phrase and label are court.js', agree);
  // stroke: the starting values of the spec
  const t = MODES.stroke;
  check('stroke corners', same(t.corners.map((c) => [c.key, c.label, c.uv]), [
    ['baseNear', '베이스라인 · 가까운 사이드라인', [4.115, 11.885]],
    ['baseFar', '베이스라인 · 먼 사이드라인', [-4.115, 11.885]],
    ['serviceFar', '서비스라인 · 먼 사이드라인', [-4.115, 6.40]],
    ['serviceNear', '서비스라인 · 가까운 사이드라인', [4.115, 6.40]],
  ]));
  check('stroke edge names', same(t.edgeNames, ['베이스라인', '먼 사이드라인', '서비스라인', '가까운 사이드라인']));
  check('stroke zones', same(t.zone, { uMin: -4.115, uMax: 4.115, vMin: 0, vMax: 11.885 }) && same(t.viewZone, { uMin: -5.1, uMax: 5.1, vMin: 5.0, vMax: 14.885 }) && t.nearBand === 0.10);
  check('stroke depth marks 1, 2 and 3 m past the baseline', t.depthMarks.length > 0 && same([...new Set(t.depthMarks.map((m) => +(m[0][1] - BASELINE).toFixed(3)))].sort(), [1, 2, 3]));
  check('stroke engine values', same(t.roi, { uMin: -6.1, uMax: 6.1, vMin: -2.5, vMax: 15.9, height: 4.0 })
    && same(t.plausible, { uMin: -6.5, uMax: 6.5, vMin: -0.3, vMax: 16.0 })
    && t.tracker.refractory === 0.7 && t.detector.maxCands === 20);
  check('stroke timers', same(t.unsure, { minSamples: 5, speedFactor: 1.0, pastNet: 0.5, advance: 1.0, bornCeiling: 9.0, pastCeiling: 4.5, delay: 0.25, wait: 1.0, overdue: 1.9, sameBall: 0.7, hopping: 3.0, rejoin: 0.35, arcSpan: 0.6, arcMin: 0.12, second: 0.9, flatAge: 1.4 }));
}

// --- stroke judgement
{
  const disc = (u, v, a = CONTACT_RADIUS) => [{ u, v, a }];
  const j = (u, v, a) => judgeStroke(disc(u, v, a), { u, v });
  const c1 = j(0.5, 9);
  check('middle of the court is in', c1.in && c1.dir === null && !c1.near && !c1.short && c1.side === 'right' && near(c1.depth, BASELINE - 9 - CONTACT_RADIUS, 1e-9), JSON.stringify(c1));
  check('call fields', same(Object.keys(c1).sort(), ['depth', 'dir', 'gap', 'in', 'near', 'short', 'side', 'u', 'v']));
  check('left half', j(-2, 9).side === 'left' && j(0, 9).side === null);
  const touch = j(1, BASELINE + 0.02);
  check('touching the baseline is in, close, depth 0', touch.in && touch.near && touch.depth === 0, JSON.stringify(touch));
  const long5 = j(1, BASELINE + 0.075);
  check('5 cm long is out, long', !long5.in && long5.dir === 'long' && near(long5.gap, 0.05, 1e-9) && long5.near && long5.depth === null && !long5.short);
  const wideR = j(4.115 + 0.3, 9), wideL = j(-4.115 - 0.3, 9);
  check('wide right', !wideR.in && wideR.dir === 'wide' && wideR.side === 'right' && near(wideR.gap, 0.275, 1e-9));
  check('wide left', !wideL.in && wideL.dir === 'wide' && wideL.side === 'left');
  const corner = j(4.4, 12.5);
  check('out both ways: the larger miss names it', !corner.in && corner.dir === 'long' && near(corner.gap, Math.hypot(0.285, 0.615) - CONTACT_RADIUS, 1e-9));
  check('wide beats long when it is the larger miss', j(-5.2, 12.0).dir === 'wide');
  check('short: before the back edge of the service line', j(1, 5.0).short && j(1, SERVICE_LINE - 0.01).short && !j(1, SERVICE_LINE + 0.01).short);
  check('close inside the baseline', j(3, 11.83).near && !j(3, 11.80).near);
  check('close inside a sideline', j(4.05, 8).near && j(-4.05, 8).near && !j(3.9, 8).near);
  check('landing before the net is "net"', j(1, -0.3).dir === 'net');
  check('single point', same(judgeStrokePoint(2, 10), judgeStroke(disc(2, 10))));
  check('near band can be passed', judgeStroke(disc(3, 11.70), { u: 3, v: 11.70 }, 0.25).near && !judgeStroke(disc(3, 11.70), { u: 3, v: 11.70 }).near);
  // contact marks (a typical groundstroke bounce)
  const v1 = [0, 20, -7], v2 = [0, 14, 5];
  const late = judgeStroke(contactMark(1, BASELINE + 0.015, v1, v2), { u: 1, v: BASELINE + 0.015 });
  check('vertex past the baseline, mark starts on it: in', late.in && late.depth === 0, JSON.stringify(late));
  const mk = contactMark(-1.5, 10.0, v1, v2);
  const deep = judgeStroke(mk, { u: -1.5, v: 10.0 });
  check('depth from the deepest point of the mark', deep.in && near(deep.depth, BASELINE - Math.max(...mk.map((d) => d.v + d.a)), 1e-12) && deep.depth < BASELINE - 10.0, `${deep.depth}`);
  const gapOk = (m) => near(judgeStroke(m).gap, Math.min(...m.map((d) => rectSignedDistance(d.u, d.v, STROKE_ZONE) - d.a)), 1e-12);
  check('gap is the signed distance of the mark', gapOk(mk) && gapOk(contactMark(4.3, 9, v1, v2)) && gapOk(contactMark(0, 12.4, v1, v2)));
  check('profile judge is judgeStroke', same(MODES.stroke.judge(mk, { u: -1.5, v: 10 }), deep));
}

// --- spoken depth, phrases and labels
{
  const cases = [[0, '10센티'], [0.04, '10센티'], [0.149, '10센티'], [0.7, '70센티'], [0.94, '90센티'], [0.96, '1미터'], [0.99, '1미터'], [1.0, '1미터'],
    [1.5, '1미터 50'], [2.94, '2미터 90'], [2.96, '3미터'], [3.3, '3미터 50'], [3.74, '3미터 50'], [3.76, '4미터'], [4.0, '4미터'], [5.4, '5미터 50']];
  const bad = cases.filter(([m, w]) => depthWords(m) !== w).map(([m, w]) => `${m}: ${depthWords(m)} (want ${w})`);
  check('depth words', bad.length === 0, bad.join(', '));
  check('never "100센티"', [0.95, 0.951, 0.96, 0.97, 0.99].every((m) => !/100센티/.test(depthWords(m))));
  const call = (o) => ({ in: true, dir: null, gap: -1, near: false, short: false, depth: 1.5, side: 'right', u: 1, v: 10, ...o });
  check('phrase: in, close', phraseStroke(call({ near: true })) === '인. 라인 근처');
  check('phrase: close beats short', phraseStroke(call({ near: true, short: true })) === '인. 라인 근처');
  check('phrase: short', phraseStroke(call({ short: true, depth: 6.2 })) === '인. 짧아요');
  check('phrase: depth', phraseStroke(call({ depth: 1.5 })) === '인. 1미터 50 안쪽' && phraseStroke(call({ depth: 0.72 })) === '인. 70센티 안쪽' && phraseStroke(call({ depth: 3.8 })) === '인. 4미터 안쪽');
  const out = (dir, gap) => call({ in: false, dir, gap, depth: null });
  check('phrase: long out', phraseStroke(out('long', 0.30)) === '아웃. 길게 30센티', phraseStroke(out('long', 0.30)));
  check('phrase: wide out', phraseStroke(out('wide', 1.32)) === '아웃. 옆으로 1미터 30', phraseStroke(out('wide', 1.32)));
  check('phrase: far out', phraseStroke(out('long', 3.4)) === '아웃. 길게 3미터 이상');
  check('label: in, close', same(labelStroke(call({ near: true })), { main: 'IN', sub: '라인 근처' }));
  check('label: short', same(labelStroke(call({ short: true })), { main: 'IN', sub: '짧음 (서비스라인 앞)' }));
  check('label: depth', same(labelStroke(call({ depth: 1.46 })), { main: 'IN', sub: '베이스라인 1.5m 안쪽' }));
  check('label: long out in cm', same(labelStroke(out('long', 0.4)), { main: 'OUT', sub: '길게 40cm' }));
  check('label: wide out in cm', same(labelStroke(out('wide', 0.3)), { main: 'OUT', sub: '옆으로 30cm' }));
  check('label: metres from 1 m', same(labelStroke(out('long', 1.24)), { main: 'OUT', sub: '길게 1.2m' }) && labelStroke(out('long', 0.996)).sub === '길게 1.0m' && labelStroke(out('wide', 0.004)).sub === '옆으로 1cm');
  check('label: the depth as spoken (tenths, at least 0.1 m)', labelStroke(call({ depth: 0.013 })).sub === '베이스라인 0.1m 안쪽' && labelStroke(call({ depth: 0 })).sub === '베이스라인 0.1m 안쪽'
    && labelStroke(call({ depth: 0.96 })).sub === '베이스라인 1.0m 안쪽' && labelStroke(call({ depth: 2.94 })).sub === '베이스라인 2.9m 안쪽');
  // a mark that reaches the baseline from 13 cm inside: not "close", depth 0
  const edge = judgeStroke(contactMark(1.0, 11.81, [0, 29, -7], [0, 20, 5]), { u: 1.0, v: 11.81 });
  check('label and voice agree for a mark that ends on the baseline', edge.in && !edge.near && edge.depth < 0.05 && labelStroke(edge).sub === '베이스라인 0.1m 안쪽' && phraseStroke(edge) === '인. 10센티 안쪽',
    `${JSON.stringify(labelStroke(edge))} ${phraseStroke(edge)}`);
  check('profile phrase and label', MODES.stroke.phrase === phraseStroke && MODES.stroke.label === labelStroke);
}

// --- which side the camera is on, and the camera recovered from the taps
{
  let n = 0;
  for (const spot of Object.keys(SPOTS)) {
    const centre = SPOTS[spot].pos[0] === 0;
    for (const mirror of centre ? [1] : [1, -1]) {
      const cam = camera(spot, mirror);
      // behind the centre either sideline may be called near; elsewhere the one on the camera's side
      for (const nearSide of centre ? [1, -1] : [mirror]) {
        const taps = tapsFor(cam, nearSide);
        const res = resolveStrokeCorners(taps);
        const label = `${spot}${mirror < 0 ? ' mirrored' : ''}${centre ? ` (near ${nearSide > 0 ? 'right' : 'left'})` : ''}`;
        check(`all four corners can be tapped, ${label}`, taps.every(([x, y]) => x > 0 && x < W && y > 0 && y < H), JSON.stringify(taps.map((p) => p.map(Math.round))));
        check(`side from the taps, ${label}`, res.side === nearSide && same(res.uv, STROKE_CORNERS.map((c) => [nearSide * c.uv[0], c.uv[1]])), `${res.side}`);
        check(`winding sign, ${label}`, Math.sign(quadSignedArea(taps)) === -nearSide);
        check(`side does not change when the tap list is rotated, ${label}`, [1, 2, 3].every((k) => resolveStrokeCorners(rotate(taps, k)).side === nearSide));
        const pipe = new Pipeline({ mode: 'stroke' });
        const err = tryCalib(pipe, taps);
        check(`calibration accepted, ${label}`, !err, err || '');
        if (err) continue;
        const c = pipe.calib, P = cam.C;
        check(`calib side and uv, ${label}`, c.side === nearSide && same(c.uv, res.uv));
        check(`camera position, ${label}`, near(c.cam.C[0], P[0], 0.03) && near(c.cam.C[1], P[1] - NET_Y, 0.03) && near(c.cam.C[2], P[2], 0.03) && c.cam.estimated && near(c.cam.hfov, 66, 0.3), `${c.cam.C.map((x) => x.toFixed(3))} vs ${[P[0], P[1] - NET_Y, P[2]].map((x) => x.toFixed(3))}`);
        // a ball centre 2 cm above the court maps back to the point below it
        let worst = 0;
        for (const [u, v] of [[0, 9], [3.9, 11.7], [-4.0, 6.5], [2, 12.8], [-4.4, 10]]) {
          const q = cam.project([...strokeToWorld(u, v), 0.02]);
          const g = pipe.imageToCourt(q[0], q[1], 0.02);
          worst = Math.max(worst, Math.hypot(g.u - u, g.v - v));
        }
        check(`court coordinates, ${label}`, worst < 0.005, `${(worst * 100).toFixed(2)}cm`);
        n++;
      }
    }
  }
  check('camera spots covered', n >= 25, `${n}`);
}

// --- tap orders no camera could have seen are refused; correct ones never
{
  for (const spot of Object.keys(SPOTS)) {
    const centre = SPOTS[spot].pos[0] === 0;
    for (const mirror of centre ? [1] : [1, -1]) {
      const cam = camera(spot, mirror);
      const taps = tapsFor(cam, mirror);
      const pipe = new Pipeline({ mode: 'stroke' });
      pipe.setCalibration(taps, W, H);
      const good = pipe.calib;
      for (const k of [1, 2, 3]) {
        const err = tryCalib(pipe, rotate(taps, k));
        check(`started ${k} corner(s) off is refused, ${spot}${mirror < 0 ? ' mirrored' : ''}`, !!err && hasHangul(err), err || 'accepted');
      }
      check(`a refused calibration keeps the previous one, ${spot}${mirror < 0 ? ' mirrored' : ''}`, pipe.calib === good);
    }
  }
  // tap error: correct taps pass, wrong starts are still refused
  const r = rng(11);
  for (const [spot, sigma] of [['FENCE30', 1], ['FENCE16', 1], ['SIDEBASE30', 1], ['A25', 1], ['NETSIDE30', 1], ['BASEEXT20', 1], ['BACKC30', 1], ['FENCE30', 2], ['A25', 2], ['BACKC30', 2]]) {
    const cam = camera(spot);
    const taps = tapsFor(cam, 1);
    let refused = 0, missed = 0;
    const N = 100;
    for (let k = 0; k < N; k++) {
      const noisy = taps.map(([x, y]) => [x + r.gauss() * sigma, y + r.gauss() * sigma]);
      const pipe = new Pipeline({ mode: 'stroke' });
      if (tryCalib(pipe, noisy)) refused++;
      for (const s of [1, 2, 3]) if (!tryCalib(pipe, rotate(noisy, s))) missed++;
    }
    check(`${sigma} px tap error, ${spot}: correct taps accepted, wrong starts refused`, refused === 0 && missed === 0, `refused ${refused}/${N}, wrong starts accepted ${missed}/${3 * N}`);
  }
  // a camera behind the hitter cannot see a ball come over the net
  const behind = makeCamera({ pos: [5, -6, 3], target: [0, 18, 0], W, H, hfov: 66 });
  const err = tryCalib(new Pipeline({ mode: 'stroke' }), tapsFor(behind, 1));
  check('camera behind the hitter is refused', !!err && /네트/.test(err), err || 'accepted');
  // serve mode keeps accepting what it always accepted (it warns on screen instead)
  const a25 = makeCamera({ pos: [6.5, 25.3, 2.5], target: [-2.05, 15.6, 0.3], W, H, hfov: 66 });
  const box = CORNERS.map((c) => a25.project([...boxToWorld(c.uv[0], c.uv[1]), 0]).slice(0, 2));
  check('serve mode does not refuse a wrong corner order', !tryCalib(new Pipeline(), rotate(box, 1)) && !tryCalib(new Pipeline(), rotate(box, 3)));
}

// --- view coverage
{
  // the same definitions, worked out with the simulated camera instead of the homography
  function expected(cam, mode) {
    const inFrame = (u, v) => {
      const q = cam.project([...(mode.key === 'serve' ? boxToWorld(u, v) : strokeToWorld(u, v)), 0]);
      return !!q && q[0] >= 0 && q[0] <= W && q[1] >= 0 && q[1] <= H;
    };
    const V = mode.viewZone, Z = mode.zone;
    const nu = Math.round((V.uMax - V.uMin) / 0.1), nv = Math.round((V.vMax - V.vMin) / 0.1);
    let n = 0;
    for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) if (inFrame(V.uMin + (V.uMax - V.uMin) * (i + 0.5) / nu, V.vMin + (V.vMax - V.vMin) * (j + 0.5) / nv)) n++;
    const reach = (fits, max) => {
      if (!fits(0)) return 0;
      let lo = 0, hi = max;
      if (fits(max)) return max;
      for (let k = 0; k < 40; k++) { const m = (lo + hi) / 2; if (fits(m)) lo = m; else hi = m; }
      return lo;
    };
    const [a, b] = mode.cover.wideV;
    return {
      frac: n / (nu * nv),
      behind: reach((d) => inFrame(Z.uMin, Z.vMax + d) && inFrame(Z.uMax, Z.vMax + d), 4),
      wideL: reach((w) => inFrame(Z.uMin - w, a) && inFrame(Z.uMin - w, b), 2),
      wideR: reach((w) => inFrame(Z.uMax + w, a) && inFrame(Z.uMax + w, b), 2),
    };
  }
  const got = {};
  for (const [spot, mirror] of [['FENCE30', 1], ['FENCE30', -1], ['FENCE16', 1], ['SIDEBASE30', 1], ['A25', 1], ['NETSIDE30', 1], ['BACKC30', 1]]) {
    const cam = camera(spot, mirror);
    const pipe = new Pipeline({ mode: 'stroke' });
    pipe.setCalibration(tapsFor(cam, mirror), W, H);
    const cov = pipe.calib.coverage, e = expected(cam, MODES.stroke);
    const label = `${spot}${mirror < 0 ? ' mirrored' : ''}`;
    got[label] = cov;
    check(`coverage fields, ${label}`, same(Object.keys(cov).sort(), ['behind', 'frac', 'ok', 'wideL', 'wideR']));
    check(`coverage matches the camera, ${label}`, near(cov.frac, e.frac, 0.002) && near(cov.behind, e.behind, 0.01) && near(cov.wideL, e.wideL, 0.01) && near(cov.wideR, e.wideR, 0.01),
      `${JSON.stringify(cov)} vs ${JSON.stringify(e)}`);
    check(`coverage ok rule, ${label}`, cov.ok === (cov.frac >= 0.98 && cov.behind >= 2.5));
  }
  const r2 = (x) => (typeof x === 'number' ? +x.toFixed(2) : x);
  console.log(`stroke coverage: ${Object.entries(got).map(([k, c]) => `${k} frac ${r2(c.frac)} behind ${r2(c.behind)} wideL ${r2(c.wideL)} wideR ${r2(c.wideR)}${c.ok ? ' ok' : ' NOT ok'}`).join(' | ')}`);
  const f = got.FENCE30, fm = got['FENCE30 mirrored'];
  check('back-fence corner sees the whole zone and 4 m past the baseline', f.ok && f.frac === 1 && f.behind === 4, JSON.stringify(f));
  check('mirrored camera: the same numbers, left and right swapped', near(fm.frac, f.frac, 1e-9) && near(fm.behind, f.behind, 1e-6) && near(fm.wideL, f.wideR, 1e-3) && near(fm.wideR, f.wideL, 1e-3), `${JSON.stringify(fm)}`);
  check('serve spot A misses long balls', !got.A25.ok && got.A25.behind < 2.5, JSON.stringify(got.A25));
  // serve: the box plus 1 m
  const a25 = makeCamera({ pos: [6.5, 25.3, 2.5], target: [-2.05, 15.6, 0.3], W, H, hfov: 66 });
  const sp = new Pipeline();
  const sc = sp.setCalibration(CORNERS.map((c) => a25.project([...boxToWorld(c.uv[0], c.uv[1]), 0]).slice(0, 2)), W, H);
  const se = expected(a25, MODES.serve);
  check('serve coverage: box plus 1 m in view from spot A', sc.coverage.ok && sc.coverage.frac === 1 && near(sc.coverage.behind, se.behind, 0.01) && near(sc.coverage.wideL, se.wideL, 0.01) && near(sc.coverage.wideR, se.wideR, 0.01), JSON.stringify(sc.coverage));
  check('serve calib uv and side', same(sc.uv, CORNERS.map((c) => c.uv)) && sc.side === 1);
}

// --- ideal groundstrokes through the pipeline
// The detector is replaced by the projected ball position plus 0.3 px of
// noise. Strokes are launched from the hitter's baseline at 0.7-1.1 m with
// sim.js aimServe (60-130 km/h, slice to topspin) and flown on through their
// second bounce; the whole flight is visible, from the racket.
function makeStrokes(n, seed) {
  const r = rng(seed);
  const out = [];
  for (let guard = 0; out.length < n && guard < 60 * n; guard++) {
    const kind = r();
    let u, v;
    if (kind < 0.45) { u = r.range(-3.8, 3.8); v = r.range(8.5, 11.6); } // deep
    else if (kind < 0.6) { u = r.range(-3.8, 3.8); v = r.range(4.0, 8.5); } // mid court and short
    else if (kind < 0.8) { u = r.range(-3.8, 3.8); v = r.range(12.1, 14.5); } // long
    else { u = (r() < 0.5 ? -1 : 1) * r.range(4.3, 5.2); v = r.range(6.5, 11.5); } // wide
    const traj = aimServe({
      start: [r.range(-3, 3), r.range(-0.8, 0), r.range(0.7, 1.1)], X: u, Y: NET_Y + v,
      speed: r.range(17, 36), spin: r() < 0.2 ? -r.range(3, 8) : r.range(0, 25),
      e: r.range(0.7, 0.85), mu: r.range(0.55, 0.75), tauC: r.range(0.0035, 0.0055), tMax: 3.5,
    });
    if (!traj || traj.netClear < 0.05) continue;
    const c = traj.contact;
    let gap = Infinity, reach = -Infinity;
    for (const d of c.mark) {
      gap = Math.min(gap, rectSignedDistance(d.X, d.Y - NET_Y, STROKE_ZONE) - d.a);
      reach = Math.max(reach, d.Y - NET_Y + d.a);
    }
    out.push({ traj, u: c.X, v: c.Y - NET_Y, gap, depth: gap <= 0 ? Math.max(0, BASELINE - reach) : null });
  }
  return out;
}

// One continuous stream: a ball every `gap` seconds; hide(i, tl) hides ball i
// at time tl of its flight. Returns the events and, per ball, its call.
function runStrokes({ spot = 'FENCE30', mirror = 1, fps = 30, strokes, gap = 4, sigma = 0.3, hide = null, onFrame = null }) {
  const cam = camera(spot, mirror);
  const pipe = new Pipeline({ mode: 'stroke' });
  pipe.setCalibration(tapsFor(cam, mirror), W, H);
  let cur = [];
  pipe.detector.process = () => cur;
  const rn = rng(17);
  const events = [];
  const tEnd = 0.5 + strokes.length * gap + 3;
  for (let k = 0, tg = 0; tg < tEnd; tg = ++k / fps) {
    const roi = pipe.calib.roi, sx = roi.w / roi.outW, sy = roi.h / roi.outH;
    cur = [];
    strokes.forEach((s, i) => {
      const tl = tg - (0.5 + i * gap), T = s.traj.T;
      if (tl < 0 || tl > T[T.length - 1] || (hide && hide(i, tl, s))) return;
      const q = cam.project(ballAt(s.traj, tl));
      if (q && q[0] >= 0 && q[0] < W && q[1] >= 0 && q[1] < H) {
        cur.push({ x: (q[0] + rn.gauss() * sigma - roi.x) / sx, y: (q[1] + rn.gauss() * sigma - roi.y) / sy, area: 6, w: 3, h: 3, weight: 300 });
      }
    });
    for (const e of pipe.process(tg, null, roi.outW, roi.outH, { trusted: true }).events) events.push(e);
    if (onFrame) onFrame(pipe, tg);
  }
  const calls = strokes.map((s, i) => events.find((e) => e.type === 'bounce' && Math.abs(e.t - (0.5 + i * gap + s.traj.contact.t)) < 0.15) || null);
  return { pipe, events, calls };
}

function summarize(strokes, res) {
  const o = { n: strokes.length, called: 0, unsure: res.events.filter((e) => e.type === 'unsure').length, extra: 0, wrongClear: 0, sideWrong: 0, err: [], depthErr: [], modeOk: true };
  o.extra = res.events.filter((e) => e.type === 'bounce').length - res.calls.filter(Boolean).length;
  strokes.forEach((s, i) => {
    const e = res.calls[i];
    if (!e) return;
    o.called++;
    if (e.mode !== 'stroke') o.modeOk = false;
    o.err.push(Math.hypot(e.court.u - s.u, e.court.v - s.v));
    if (Math.abs(s.gap) > 0.15) {
      if (e.call.in !== (s.gap <= 0)) o.wrongClear++;
      if (Math.abs(s.u) > 0.3 && e.call.side !== (s.u > 0 ? 'right' : 'left')) o.sideWrong++;
    }
    if (e.call.in && s.depth !== null) o.depthErr.push(Math.abs(e.call.depth - s.depth));
  });
  o.err.sort((a, b) => a - b);
  o.median = o.err.length ? o.err[o.err.length >> 1] : NaN;
  o.max = o.err.length ? o.err[o.err.length - 1] : NaN;
  o.depthMax = o.depthErr.length ? Math.max(...o.depthErr) : 0;
  return o;
}
const cm = (m) => `${(m * 100).toFixed(1)}cm`;
const show = (o) => `called ${o.called}/${o.n}, "not judged" ${o.unsure}, extra calls ${o.extra}, clear in/out wrong ${o.wrongClear}, side wrong ${o.sideWrong}, landing error median ${cm(o.median)} max ${cm(o.max)}, depth error max ${cm(o.depthMax)}`;

// The same strokes hit to the other side (the court and the flight are symmetric).
const mirrorStroke = (s) => ({
  ...s,
  u: -s.u,
  traj: {
    T: s.traj.T,
    P: s.traj.P.map(([x, y, z]) => [-x, y, z]),
    contact: { ...s.traj.contact, X: -s.traj.contact.X, mark: s.traj.contact.mark.map((d) => ({ ...d, X: -d.X })) },
  },
});

const strokes = makeStrokes(16, 7);
check('strokes generated', strokes.length === 16 && strokes.some((s) => s.gap > 0.15) && strokes.some((s) => s.gap < -0.15) && strokes.some((s) => s.traj.contact.second));
for (const [spot, mirror, fps] of [['FENCE30', 1, 30], ['FENCE30', -1, 60], ['FENCE25', 1, 60]]) {
  // the mirrored camera sees the same strokes, mirrored
  const set = mirror > 0 ? strokes : strokes.map(mirrorStroke);
  const o = summarize(set, runStrokes({ spot, mirror, fps, strokes: set }));
  const label = `${spot}${mirror < 0 ? ' mirrored' : ''} ${fps} fps`;
  console.log(`stroke e2e ${label}: ${show(o)}`);
  check(`every stroke called once, at its first bounce, ${label}`, o.called === o.n && o.unsure === 0 && o.extra === 0 && o.modeOk, show(o));
  check(`calls right, ${label}`, o.wrongClear === 0 && o.sideWrong === 0, show(o));
  check(`landing spot and depth, ${label}`, o.median < 0.03 && o.max < 0.10 && o.depthMax < 0.10, show(o));
}

// a bounce out of sight: announced as not judged, never silent, never guessed
{
  const set = makeStrokes(12, 9);
  const hidden = (i) => i % 3 === 1;
  const res = runStrokes({ strokes: set, gap: 4, hide: (i, tl, s) => hidden(i) && Math.abs(tl - s.traj.contact.t) < 0.05 });
  let unsure = 0, wrong = 0, calledVisible = 0;
  set.forEach((s, i) => {
    const t0 = 0.5 + i * 4;
    const mine = res.events.filter((e) => e.t >= t0 && e.t < t0 + 4);
    if (hidden(i)) {
      if (mine.some((e) => e.type === 'bounce')) wrong++;
      if (mine.some((e) => e.type === 'unsure')) unsure++;
    } else if (res.calls[i]) calledVisible++;
  });
  const nh = set.filter((s, i) => hidden(i)).length;
  console.log(`stroke e2e bounce out of sight: "not judged" ${unsure}/${nh}, called anyway ${wrong}, visible balls called ${calledVisible}/${set.length - nh}`);
  check('a bounce out of sight is announced as not judged', unsure === nh && wrong === 0 && calledVisible === set.length - nh, `${unsure}/${nh}, wrong ${wrong}, visible ${calledVisible}`);
}

// strokes stopped by the net say nothing
{
  const set = makeStrokes(10, 10).map((s) => {
    const k = s.traj.P.findIndex((p) => p[1] >= NET_Y - 0.05);
    const T = s.traj.T.slice(0, k), P = s.traj.P.slice(0, k);
    const p0 = P[k - 1], t0 = T[k - 1];
    for (let t = 0.002; t < 1; t += 0.002) {
      const z = p0[2] - 4.905 * t * t;
      if (z < BALL_R) break;
      T.push(t0 + t);
      P.push([p0[0], p0[1] - 0.05 - 0.3 * t, z]);
    }
    return { ...s, traj: { T, P, contact: s.traj.contact } };
  });
  const res = runStrokes({ strokes: set, gap: 3 });
  check('strokes into the net are silent', res.events.length === 0, `${res.events.length} events`);
}

// processing resolution changed mid-flight: the ball is still followed and called
{
  const set = makeStrokes(1, 12);
  const s = set[0];
  const tMid = 0.5 + s.traj.contact.t - 0.3;
  let before = null, after = null;
  const res = runStrokes({
    strokes: set, gap: 4, fps: 30,
    onFrame: (pipe, tg) => {
      if (before || tg < tMid) return;
      const tr = pipe.tracker.tracks.find((x) => x.count > 10);
      pipe.pendingLost = { t: tg - 5, due: tg + 100 }; // stand-ins: must survive untouched
      pipe.lostHigh = { t: tg - 6 };
      pipe.lastEventT = tg - 7;
      before = { id: tr && tr.id, count: tr && tr.count, roi: { ...pipe.calib.roi }, maxArea: pipe.detector.maxArea, pending: pipe.pendingLost, lostHigh: pipe.lostHigh, last: pipe.lastEventT, calib: pipe.calib };
      pipe.setMaxPixels(300000);
      const tr2 = pipe.tracker.tracks.find((x) => x.id === before.id);
      after = { count: tr2 && tr2.count, roi: pipe.calib.roi, maxArea: pipe.detector.maxArea, pending: pipe.pendingLost, lostHigh: pipe.lostHigh, last: pipe.lastEventT, calib: pipe.calib };
      pipe.pendingLost = null;
      pipe.lostHigh = null;
      pipe.lastEventT = -Infinity;
    },
  });
  const b = before, a = after;
  check('setMaxPixels keeps the track and the report state', b && b.id && a.count === b.count && a.pending === b.pending && a.lostHigh === b.lostHigh && a.last === b.last && a.calib === b.calib,
    JSON.stringify({ b: b && { id: b.id, count: b.count }, a: a && { count: a.count } }));
  check('setMaxPixels rescales the region only', a && a.roi.scale < b.roi.scale && a.roi.x === b.roi.x && a.roi.y === b.roi.y && a.roi.w === b.roi.w && a.roi.h === b.roi.h && a.roi.outW * a.roi.outH <= 300000 * 1.01 && a.maxArea < b.maxArea,
    JSON.stringify({ b: b && b.roi, a: a && a.roi }));
  check('ball still called after the change', !!res.calls[0] && res.events.filter((e) => e.type === 'bounce').length === 1);
}

// switching modes
{
  const cam = camera('FENCE30');
  const pipe = new Pipeline({ mode: 'stroke' });
  check('mode option', pipe.mode === MODES.stroke && pipe.detector.maxCands === 20 && pipe.tracker.o.refractory === 0.7);
  check('default mode is serve', new Pipeline().mode === MODES.serve && new Pipeline({ threshold: 20 }).mode.key === 'serve');
  pipe.setCalibration(tapsFor(cam, 1), W, H);
  pipe.tracker.update(1, [{ x: 100, y: 100, area: 4 }]);
  pipe.pendingLost = { t: 1, due: 2 };
  pipe.lostHigh = { t: 1 };
  pipe.lastEventT = 1;
  const m = pipe.setMode('serve');
  check('setMode clears the calibration and every ball', m === MODES.serve && pipe.mode === MODES.serve && pipe.calib === null && pipe.tracker.tracks.length === 0
    && pipe.pendingLost === null && pipe.lostHigh === null && pipe.lastEventT === -Infinity);
  check('setMode applies the detector and tracker values', pipe.detector.maxCands === 12 && pipe.tracker.o.refractory === 1.2);
  check('nothing is processed without a calibration', pipe.process(2, null, 10, 10, { trusted: true }).events.length === 0);
  pipe.setMode('stroke');
  check('back to stroke', pipe.mode.key === 'stroke' && pipe.detector.maxCands === 20 && pipe.tracker.o.refractory === 0.7);
  check('serve mode takes any four corners as box corners (no camera checks)', (() => { pipe.setMode('serve'); return !tryCalib(pipe, tapsFor(cam, 1)) && pipe.calib.side === 1; })());
}

// serve calls carry their mode too
{
  const cam = makeCamera({ pos: [6.5, 25.3, 2.5], target: [-2.05, 15.6, 0.3], W, H, hfov: 66 });
  const pipe = new Pipeline();
  const roi = pipe.setCalibration(CORNERS.map((c) => cam.project([...boxToWorld(c.uv[0], c.uv[1]), 0]).slice(0, 2)), W, H).roi;
  let cur = [];
  pipe.detector.process = () => cur;
  const serves = makeServes(4, 24);
  const events = [];
  const rn = rng(2);
  let k = 0, slot = 0.5;
  for (const s of serves) {
    const tc = s.traj.contact.t, T = s.traj.T, end = slot + 4;
    for (let tg = k / 30; tg < end; tg = ++k / 30) {
      cur = [];
      const tl = tg - slot + (tc - 0.55);
      if (tl >= T[0] && tl <= T[T.length - 1]) {
        const q = cam.project(ballAt(s.traj, tl));
        if (q && q[0] > roi.x && q[0] < roi.x + roi.w && q[1] > roi.y && q[1] < roi.y + roi.h) cur = [{ x: (q[0] + rn.gauss() * 0.25 - roi.x) * roi.outW / roi.w, y: (q[1] + rn.gauss() * 0.25 - roi.y) * roi.outH / roi.h, area: 12, w: 4, h: 4, weight: 600 }];
      }
      events.push(...pipe.process(tg, null, roi.outW, roi.outH, { trusted: true }).events);
    }
    slot = end;
  }
  check('serve calls carry mode "serve" and today\'s call fields', events.length === 4 && events.every((e) => e.type === 'bounce' && e.mode === 'serve' && same(Object.keys(e.call).sort(), ['dir', 'gap', 'in', 'near', 'u', 'v'])), `${events.length} events`);
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
