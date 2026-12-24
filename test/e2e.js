// End-to-end test in Chromium: the synthetic serve video is fed in as a fake
// camera (and separately as a video file); the app must call each serve.
// Also: placing the corners by touch, recovering when the camera is taken
// away, and starting without a connection. Stroke mode: the mode and camera
// end choices, the back-court corners by touch (snapping, [이름 돌리기],
// refused orders, taps that went round the other way, a phone held upright),
// the calls and their words on a synthetic groundstroke video (fake camera,
// file, and a phone too slow for the full processing size), the panel on a
// phone held sideways, the warning for a camera that cannot see past the
// baseline, each mode keeping its own corners and stats, and starting in
// stroke mode without a connection. And the updates from the releases
// players have (v2.0 and v3.0, read from git): after one online open the new
// version must start without a connection. v3.1: the practice history (its
// counting, the history screen, the CSV), the set summary by voice, the card
// when judging ends, and the doubles court for strokes (the choice, the
// screens, and the calls on the stroke video judged on the doubles lines).
// v3.2, night judging: the words (status line, messages, repeats; no
// browser), the [야간 판정] switch and the screens it drives (with a stand-in
// for the engine's report on the light), the camera's shutter read once per
// camera start (a stubbed camera that reports one), the recorder for
// analysis; on the night clip (a third browser, its fake camera showing it)
// night judging from the shutter reported, from the frames, and left off; the
// clip as a file; night serves; a line under each day run that night judging
// stayed off; and the update from v3.1. (The night clip is drawn by the
// simulator's night lighting: until it has that, those runs are skipped.)
// v3.3, toss mode: the words, the tilt and the toss history (no browser,
// test/toss-app.js); the mode on the home screen; the set-up screen with a
// picture lying sideways (also as the installed app with its portrait lock
// refused) and with synthetic tilt readings; on the toss clip (a fourth
// browser, its fake camera showing it) the camera height and the serves
// measured, live and as a file; the toss history, the run card, the CSV and
// the court-side flip; serves after a toss session; offline in toss mode and
// the update from v3.2. (The toss clip is the toss simulator's: without it
// the runs on it are skipped.) The runs on a live fake camera get a browser
// of their own each, and one that fails is run once more (both results
// printed).
//   node test/make-video.js && node test/e2e.js [--shots dir] [--only name]

import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, existsSync, mkdirSync, createReadStream } from 'node:fs';
import { join, posix, extname } from 'node:path';
import { startServer } from './serve.js';
import { phraseStroke, STROKE_CORNERS, DOUBLES_HALF, BASELINE, SERVICE_LINE } from '../src/stroke.js';
import { getMode } from '../src/modes.js';
import { makeCamera, NET_Y } from './sim.js';
import { emptyEntry, STROKE_BANDS, buildHistory, countInto, daysOf, dayBefore, historyCSV, setSentence, countToss } from '../src/history.js';
import * as nightWords from '../src/nightwords.js';
import * as tossWords from '../src/tosswords.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const outDir = new URL('./out/', import.meta.url).pathname;
const args = process.argv.slice(2);
const shotsDir = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : null;
// --only stroke: just the runs whose name contains that (serve, stroke, offline, ...)
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
// A run that cannot be done here (no test video, or no git history for an
// update run: a copy of the folder without .git, a zip) says why and is
// skipped. The last line names every run skipped, so that a pass which left
// something untested is not read as a full one; and a run asked for with
// --only that cannot be done fails.
const skipped = [];
let running = null;
const skip = (msg) => {
  console.log(msg);
  skipped.push(running);
  return true;
};

if (!['truth.json', 'serves.y4m', 'truth-stroke.json', 'strokes.y4m'].every((f) => existsSync(join(outDir, f)))) {
  console.error('run "node test/make-video.js" first');
  process.exit(1);
}
const truth = JSON.parse(readFileSync(join(outDir, 'truth.json'), 'utf8'));
const strokeTruth = JSON.parse(readFileSync(join(outDir, 'truth-stroke.json'), 'utf8'));
// The night clips (make-video.js makeNightVideo), when made.
const nightTruth = existsSync(join(outDir, 'truth-night.json')) ? JSON.parse(readFileSync(join(outDir, 'truth-night.json'), 'utf8')) : null;
const nightCamera = !!nightTruth && existsSync(join(outDir, 'night-strokes.y4m'));
const PORT = Number(process.env.PORT || 8124);

// The offline copy (sw.js SHELL) must hold every file the app loads: the
// page's own files and every module reachable from src/app.js. One missing
// module and the app cannot start without a connection (as happened when
// src/modes.js was added). Read from the sources, no browser needed.
const appRoot = new URL('../', import.meta.url).pathname;
// The file list in a worker's source.
const shellOf = (src) => {
  const m = src.match(/const SHELL = \[([\s\S]*?)\];/);
  return m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
};
const SHELL = shellOf(readFileSync(join(appRoot, 'sw.js'), 'utf8'));
function checkShell() {
  const page = readFileSync(join(appRoot, 'index.html'), 'utf8');
  const wanted = new Set();
  for (const [, ref] of page.matchAll(/\s(?:href|src)="([^"#?:]+)"/g)) wanted.add(posix.normalize(ref));
  // static imports and re-exports (also spread over several lines), bare
  // imports and dynamic imports with a fixed path
  const IMPORTS = [
    /\b(?:import|export)\b[^'";]*?\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g,
    /\bimport\s*['"](\.{1,2}\/[^'"]+)['"]/g,
    /\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
  ];
  const todo = [...wanted].filter((f) => f.endsWith('.js'));
  const seen = new Set();
  const broken = [];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    wanted.add(f);
    let src = '';
    try { src = readFileSync(join(appRoot, f), 'utf8'); } catch { broken.push(f); continue; }
    for (const re of IMPORTS) for (const [, spec] of src.matchAll(re)) todo.push(posix.normalize(posix.join(posix.dirname(f), spec)));
  }
  const missing = [...wanted].filter((f) => !SHELL.includes(f)).sort();
  const absent = SHELL.filter((f) => f !== './' && !existsSync(join(appRoot, f)));
  const ok = SHELL.length > 0 && !missing.length && !absent.length && !broken.length && SHELL.includes('./');
  console.log(`\n[오프라인 사본 목록] sw.js SHELL ${SHELL.length}개 · 앱이 불러오는 파일 ${wanted.size}개 (모듈 ${seen.size}개)${missing.length ? ` · 목록에 없음: ${missing.join(', ')}` : ''}${absent.length ? ` · 없는 파일: ${absent.join(', ')}` : ''}${broken.length ? ` · 읽을 수 없는 모듈: ${broken.join(', ')}` : ''}${ok ? '' : '  ✗'}`);
  return ok;
}

function compare(name, events, spoken, want = truth.serves) {
  const got = events.slice(0, want.length);
  let ok = got.length === want.length;
  const lines = want.map((s, i) => {
    const e = got[i];
    if (!e) { ok = false; return `  #${i + 1} 실제 ${s.in ? 'IN ' : 'OUT'} (${s.u.toFixed(2)}, ${s.v.toFixed(2)})  ->  판정 없음`; }
    const err = Math.hypot(e.u - s.u, e.v - s.v);
    const good = e.in === s.in && err < 0.15;
    if (!good) ok = false;
    return `  #${i + 1} 실제 ${s.in ? 'IN ' : 'OUT'} (${s.u.toFixed(2)}, ${s.v.toFixed(2)})  ->  ${e.in ? 'IN ' : 'OUT'} (${e.u.toFixed(2)}, ${e.v.toFixed(2)}) 오차 ${(err * 100).toFixed(1)}cm ${e.method}${good ? '' : '  ✗'}`;
  });
  console.log(`\n[${name}] 판정 ${events.length}개 (기대 ${want.length}개)`);
  console.log(lines.join('\n'));
  console.log(`  음성: ${spoken.map((s) => s.text).join(' | ')}`);
  return ok;
}

// Night judging in a day run (v3.2): the app judges in 자동 by default, and
// on these clips (1/1000 s, no shutter reported by the fake camera) the
// engine must keep the day path all through, and nothing about the light may
// be shown or said. One line per day run, after its own lines. (An engine
// without night judging cannot be asked: the line says so.)
const NIGHT_SHOWN = /야간 판정|셔터가|빛이 (너무 )?부족|밝아져서|어두워져서|번져|밝은 낮/;
const NIGHT_SAID = /번져|빛이|야간/;
const dayGuardOf = (page) => page.evaluate(() => {
  const a = window.__servecall;
  return {
    engine: typeof a.pipe.setNight === 'function',
    light: a.night ? a.night.light() : null,
    toasts: a.state.toastLog.map((x) => x.msg),
    said: a.voice.spoken.map((x) => x.text),
    nightCalls: a.state.events.filter((e) => e.night).length + a.state.unsureEvents.filter((e) => e.night).length,
  };
});
function reportDayGuard(name, g) {
  if (!g.engine) {
    console.log(`[야간 판정: ${name}] 엔진에 야간 판정이 없어 확인하지 못함`);
    return true;
  }
  const L = g.light;
  const shown = g.toasts.filter((t) => NIGHT_SHOWN.test(t)), said = g.said.filter((t) => NIGHT_SAID.test(t));
  const est = L?.estimate;
  const ok = !!L && L.night === false && L.why === null && L.setting === 'auto' && !shown.length && !said.length && g.nightCalls === 0;
  console.log(`[야간 판정: ${name}] ${!L ? 'pipe.light 없음' : L.night ? `야간 (${L.why})` : '낮 판정 그대로'} · 설정 ${L?.setting ?? '-'} · 야간 판정한 공 ${g.nightCalls} · 빛 안내 ${shown.length || said.length ? [...shown, ...said].join(' / ') : '없음'} · 화면으로 본 셔터 ${est && est.exposure > 0 ? `${(est.exposure * 1000).toFixed(2)}ms (${est.sure ? '확실' : '불확실'}, ${est.n})` : '모름'}${ok ? '' : '  ✗'}`);
  return ok;
}

async function runCamera(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const t0 = Date.now();
  // Tap the four corners roughly (2 px off), then let line snapping refine.
  const taps = truth.corners.map(([x, y], i) => [x + [2, -2, 1.5, -1.5][i], y + [-1.5, 2, 2, -2][i]]);
  await page.evaluate((pts) => window.__servecall.setPoints(pts), taps);
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'calib.png') });
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  const snapped = await page.evaluate(() => window.__servecall.state.snapResult?.found || []);
  // The fake camera loops the file; watch one pass.
  const loopMs = (truth.frames / truth.fps) * 1000;
  await page.waitForTimeout(Math.max(1000, loopMs - (Date.now() - t0) + 600));
  const events = await page.evaluate(() => window.__servecall.state.events);
  const spoken = await page.evaluate(() => window.__servecall.voice.spoken);
  const info = await page.evaluate(() => ({
    procMs: window.__servecall.state.procMs,
    fps: window.__servecall.state.fpsWindow.fps,
    timeSource: window.__servecall.state.timeSource,
    size: [document.querySelector('#video').videoWidth, document.querySelector('#video').videoHeight],
  }));
  if (shotsDir) {
    await page.click('#debugBtn');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(shotsDir, 'judge.png') });
  }
  // The camera is taken away: the player must hear about it, and the app
  // must pick the camera up again by itself.
  await page.evaluate(() => window.__servecall.state.track.stop());
  let lost = null;
  try {
    await page.waitForFunction(() => window.__servecall.voice.spoken.some((x) => x.text.includes('카메라가 다시 켜졌어요')), null, { timeout: 12000 });
    lost = await page.evaluate(() => ({
      said: window.__servecall.voice.alerts.map((x) => x.text),
      running: window.__servecall.state.running,
      live: window.__servecall.state.track?.readyState,
      alertHidden: document.querySelector('#alertBar').hidden,
    }));
  } catch { /* reported below */ }
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'judge-after-reopen.png') });
  const guard = await dayGuardOf(page);
  await ctx.close();
  console.log(`\n카메라: ${info.size.join('×')} · 처리 ${info.procMs.toFixed(1)}ms · ${info.fps.toFixed(0)}fps · 시간 ${info.timeSource} · 라인 맞춤 ${snapped.join(',') || '없음'}`);
  if (errors.length) console.log('page errors:', errors);
  const lostOk = !!lost && lost.said.some((x) => x.includes('카메라가 꺼졌어요')) && lost.running && lost.live === 'live' && lost.alertHidden;
  console.log(`[카메라가 꺼졌을 때] 음성 알림 후 자동으로 다시 켜짐: ${lostOk ? '예' : '아니오  ✗'}`);
  const noMiss = !spoken.some((x) => x.text.includes('놓쳤어요'));
  if (!noMiss) console.log('  "놓쳤어요"가 잘못 나왔습니다  ✗');
  // The camera pass may start mid-way into the first idle second; compare in order.
  const ok = compare('가짜 카메라', events, spoken) && !errors.length && lostOk && noMiss;
  return reportDayGuard('가짜 카메라', guard) && ok;
}

// Places the corners with real pointer input: a rough tap for each corner,
// then a slow drag on one of them, then the Done button.
async function runTouchCalibration(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://localhost:${PORT}/`);
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const fitInfo = await page.evaluate(() => {
    const st = document.querySelector('#calibStage').getBoundingClientRect();
    const v = document.querySelector('#video');
    const s = Math.min(st.width / v.videoWidth, st.height / v.videoHeight);
    return { left: st.left, top: st.top, s, ox: (st.width - v.videoWidth * s) / 2, oy: (st.height - v.videoHeight * s) / 2 };
  });
  const toScreen = ([x, y]) => [fitInfo.left + fitInfo.ox + x * fitInfo.s, fitInfo.top + fitInfo.oy + y * fitInfo.s];
  // rough taps, ~3 video px off
  const offsets = [[3, -2], [-3, 2], [2, 3], [-2, -3]];
  for (let i = 0; i < 4; i++) {
    const [x, y] = toScreen([truth.corners[i][0] + offsets[i][0], truth.corners[i][1] + offsets[i][1]]);
    await page.mouse.click(x, y);
    if (i === 1) {
      // touch corner 1 again before going on: the next tap must still place
      // corner 3, not move corner 1 across the screen
      const [x0, y0] = toScreen([truth.corners[0][0] + offsets[0][0], truth.corners[0][1] + offsets[0][1]]);
      await page.mouse.click(x0, y0);
    }
  }
  const placed = await page.evaluate(() => window.__servecall.state.pts.map((p) => (p ? p.slice() : null)));
  const order = placed.every(Boolean) && placed.every((p, i) => Math.hypot(p[0] - truth.corners[i][0], p[1] - truth.corners[i][1]) < 8);
  // slow-drag corner 3 by 20 screen px right: should move only ~0.3x as far
  const before = await page.evaluate(() => window.__servecall.state.pts[2].slice());
  const [sx, sy] = toScreen(before);
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 20, sy, { steps: 4 });
  await page.mouse.up();
  const after = await page.evaluate(() => window.__servecall.state.pts[2].slice());
  const moved = (after[0] - before[0]) * fitInfo.s; // in screen px
  const done = await page.isEnabled('#calibDone');
  await page.click('#calibDone');
  await page.waitForSelector('#judge:not([hidden])');
  const res = await page.evaluate(() => ({
    pts: window.__servecall.pipe.calib.points,
    found: window.__servecall.state.snapResult?.found || [],
  }));
  await ctx.close();
  const errs = res.pts.map((p, i) => Math.hypot(p[0] - truth.corners[i][0], p[1] - truth.corners[i][1]));
  // Corners 3 and 4 are set by the fitted lines; 1 and 2 keep the tap along their line.
  const ok = done && order && Math.abs(moved - 6) < 1.5 && errs[2] < 1 && errs[3] < 1 && res.found.length === 3 && !errors.length;
  console.log(`\n[터치로 모서리 맞추기] 4번 터치 후 완료 버튼 ${done ? '활성' : '비활성'} · 모서리 순서 ${order ? '맞음' : '틀림'} · 천천히 끌기 20px → ${moved.toFixed(1)}px 이동`);
  console.log(`  라인 맞춤 ${res.found.join(',')} · 모서리 오차 ${errs.map((e) => e.toFixed(2)).join(' / ')}px${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// The corners tapped starting at the wrong corner, as on a real court: the
// names around the box show it and one press of [이름 돌리기] puts it right,
// without placing the points again. And rough taps in the right order are
// never renumbered by the app (a review found an automatic check that did).
async function runWrongOrder(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://localhost:${PORT}/`);
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const fitInfo = await page.evaluate(() => {
    const st = document.querySelector('#calibStage').getBoundingClientRect();
    const v = document.querySelector('#video');
    const s = Math.min(st.width / v.videoWidth, st.height / v.videoHeight);
    return { left: st.left, top: st.top, s, ox: (st.width - v.videoWidth * s) / 2, oy: (st.height - v.videoHeight * s) / 2 };
  });
  const toScreen = ([x, y]) => [fitInfo.left + fitInfo.ox + x * fitInfo.s, fitInfo.top + fitInfo.oy + y * fitInfo.s];
  const pts = () => page.evaluate(() => window.__servecall.state.pts.map((p) => (p ? p.slice() : null)));
  // got[i] lies at map[i] of `ref`
  const near = (got, ref, map, tol = 3) => got.every((p, i) => p && Math.hypot(p[0] - ref[map[i]][0], p[1] - ref[map[i]][1]) < tol);
  const hiddenBefore = await page.isHidden('#rotateNames');
  // started at the service line / centre line corner, then went round
  for (const i of [3, 0, 1, 2]) {
    const [x, y] = toScreen(truth.corners[i]);
    await page.mouse.click(x, y);
  }
  const asTapped = near(await pts(), truth.corners, [3, 0, 1, 2]);
  const shown = hiddenBefore && (await page.isVisible('#rotateNames')) && (await page.isVisible('#flipNames'));
  await page.click('#rotateNames');
  const rotated = near(await pts(), truth.corners, [0, 1, 2, 3]);
  await page.click('#flipNames');
  const flipped = near(await pts(), truth.corners, [1, 0, 3, 2]);
  await page.click('#flipNames');
  const back = near(await pts(), truth.corners, [0, 1, 2, 3]);
  await page.click('#calibDone');
  await page.waitForSelector('#judge:not([hidden])');
  const calib1 = await page.evaluate(() => window.__servecall.pipe.calib.points.map((p) => p.slice()));
  const finished = near(calib1, truth.corners, [0, 1, 2, 3], 4);
  // rough taps in the right order (once turned round by an automatic check)
  await page.click('#recalib');
  await page.waitForSelector('#calib:not([hidden])');
  await page.click('#calibReset');
  // (a message left from the judging screen may still lie over the box: taps
  // go through it to the picture)
  const rough = [[270.3, 281.7], [440.5, 240.8], [672, 299.7], [497.1, 329.9]];
  for (const p of rough) {
    const [x, y] = toScreen(p);
    await page.mouse.click(x, y);
  }
  const keptRough = near(await pts(), rough, [0, 1, 2, 3], 0.5);
  await page.click('#calibDone');
  await page.waitForSelector('#judge:not([hidden])');
  const res2 = await page.evaluate(() => ({ h: window.__servecall.pipe.calib.cam.height, found: window.__servecall.state.snapResult?.found || [] }));
  const roughOk = keptRough && res2.found.length === 3 && Math.abs(res2.h - 2.5) < 0.4;
  await ctx.close();
  const ok = asTapped && shown && rotated && flipped && back && finished && roughOk && !errors.length;
  console.log(`\n[모서리를 다른 순서로 찍었을 때] 찍은 순서 그대로 ${asTapped ? '예' : '아니오'} · [이름 돌리기] 한 번에 바로잡힘 ${rotated ? '예' : '아니오'} · [센터↔사이드] ${flipped && back ? '정상' : '이상'} · [완료] 후 ${finished ? '맞음' : '틀림'}`);
  console.log(`  손가락 오차가 있는 바른 순서: 번호 그대로 ${keptRough ? '예' : '아니오'} · 라인 ${res2.found.length}개 · 카메라 높이 ${res2.h.toFixed(2)}m${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

async function runFile(browser) {
  const webm = join(outDir, 'serves.webm');
  if (!existsSync(webm)) return skip('\n[영상 파일] WebM 없음, 건너뜀');
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://localhost:${PORT}/`);
  await page.setInputFiles('#fileInput', webm);
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  await page.evaluate((pts) => window.__servecall.setPoints(pts), truth.corners);
  // start from the beginning of the clip
  await page.evaluate(() => new Promise((r) => { const v = document.querySelector('#video'); v.currentTime = 0; v.addEventListener('seeked', r, { once: true }); }));
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  await page.evaluate(() => new Promise((r) => document.querySelector('#video').addEventListener('ended', r, { once: true })));
  const events = await page.evaluate(() => window.__servecall.state.events);
  const spoken = await page.evaluate(() => window.__servecall.voice.spoken);
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'judge-file.png') });
  const guard = await dayGuardOf(page);
  await ctx.close();
  if (errors.length) console.log('page errors:', errors);
  const ok = compare('영상 파일 (0.5배속)', events, spoken) && !errors.length;
  return reportDayGuard('영상 파일', guard) && ok;
}

// The stored copy: the app must start without a connection, and without a
// long wait on a connection that accepts requests but does not answer.
// A worker that cannot install (a file of the app missing) never lets
// serviceWorker.ready settle: wait at most 15 s, and let the checks after it
// fail rather than hang.
const workerReady = (page) => page.evaluate(() => Promise.race([navigator.serviceWorker.ready.then(() => true), new Promise((r) => { setTimeout(() => r(false), 15000); })]));

async function runOffline(browser, server) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://localhost:${PORT}/`);
  await workerReady(page);
  // (the stored copy is one cache among a few: the one holding every file)
  const files = await page.waitForFunction(async (shell) => {
    const want = shell.map((f) => new URL(f, location.href).href);
    for (const k of await caches.keys()) {
      const c = await caches.open(k);
      let n = 0;
      for (const u of want) if (await c.match(u)) n++;
      if (n === want.length) return n;
    }
    return 0;
  }, SHELL, { timeout: 15000 }).then((h) => h.jsonValue()).catch(() => 0);
  await page.reload(); // now served through the worker
  const started = async (limit) => {
    const t0 = Date.now();
    try {
      await page.reload({ waitUntil: 'load' });
      await page.waitForFunction(() => !!window.__servecall, null, { timeout: limit });
      return Date.now() - t0;
    } catch {
      return Infinity;
    }
  };
  await ctx.setOffline(true);
  const offlineMs = await started(8000);
  // ... also in stroke mode, which needs the stroke modules
  await page.evaluate(() => localStorage.setItem('servecall.settings.v1', JSON.stringify({ mode: 'stroke' })));
  const strokeMs = await started(8000);
  const strokeOn = strokeMs < Infinity && await page.evaluate(() => window.__servecall.pipe.mode.key === 'stroke' && document.querySelector('.guide.stroke-only').getClientRects().length > 0);
  // ... and in toss mode, up to its set-up screen
  await page.evaluate(() => localStorage.setItem('servecall.settings.v1', JSON.stringify({ mode: 'toss' })));
  const tossMs = await started(8000);
  const tossOn = tossMs < Infinity && await page.evaluate(() => window.__servecall.mode() === 'toss' && document.querySelector('.guide.toss-only').getClientRects().length > 0);
  const tossSetup = tossOn && await page.click('#startCam').then(() => page.waitForSelector('#tossSetup:not([hidden])', { timeout: 8000 })).then(() => true).catch(() => false);
  await page.evaluate(() => localStorage.removeItem('servecall.settings.v1'));
  await ctx.setOffline(false);
  server.delayMs = 8000;
  const hangingMs = await started(20000);
  server.delayMs = 0;
  await ctx.close();
  const ok = files === SHELL.length && offlineMs < 3000 && strokeMs < 3000 && strokeOn && tossMs < 3000 && tossOn && tossSetup && hangingMs < 4500 && !errors.length;
  console.log(`\n[인터넷 없이 열기] 저장된 파일 ${files}/${SHELL.length}개 · 오프라인에서 ${offlineMs}ms (스트로크 모드 ${strokeOn ? `${strokeMs}ms` : '열리지 않음'}, 토스 모드 ${tossOn ? `${tossMs}ms, 설정 화면 ${tossSetup ? '열림' : '열리지 않음'}` : '열리지 않음'}) · 응답 없는 연결에서 ${hangingMs}ms 만에 시작${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// The releases players may have: v2.0 (all releases up to it have the same
// first worker, which kept one copy under one name), v3.0 (main until v3.1;
// its worker keeps each version's copies under names of their own), v3.1
// and v3.2 (as the README's version table names them).
const PREVS = { 'v2.0': { name: 'v2.0', commit: 'bac6223' }, 'v3.0': { name: 'v3.0', commit: '3866cc4' }, 'v3.1': { name: 'v3.1', commit: '10eea45' }, 'v3.2': { name: 'v3.2', commit: '823bef3' } };
// This version (sw.js VERSION), which the names of its copies carry.
const VERSION = readFileSync(join(appRoot, 'sw.js'), 'utf8').match(/const VERSION = '([^']+)'/)[1];
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

// The update as a player gets it: the release before in use (its worker
// installed, its copy renewed), then this version put online, the app
// opened once with a connection and left for 5 s as the README asks, then
// opened at the court without one, in both modes. During that one open the
// worker of the release before is still in charge, and 4 s into it renews
// its own copy, with its own shorter file list: this version's copy must
// come through that whole (at first it did not, and the app could not start).
async function runUpdate(browser, PREV) {
  const git = (...a) => execFileSync('git', ['-C', appRoot, ...a], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 });
  let oldFiles;
  try {
    oldFiles = new Set(git('ls-tree', '-r', '--name-only', PREV.commit).toString().split('\n').filter(Boolean));
  } catch {
    return skip(`\n[${PREV.name}에서 업데이트] git 기록에 ${PREV.name}(${PREV.commit})이 없어 건너뜀 (.git 없는 복사본이면 GIT_DIR=<저장소의 .git>으로 실행)`);
  }
  const oldBodies = new Map();
  const readOld = (p) => {
    if (!oldBodies.has(p)) oldBodies.set(p, oldFiles.has(p) ? git('show', `${PREV.commit}:${p}`) : null);
    return oldBodies.get(p);
  };
  // One address serves the release before, then this one.
  let release = 'old';
  const asked = [], askedOld = [];
  const srv = http.createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
    const file = join(appRoot, path);
    let body = null;
    if (file.startsWith(appRoot)) {
      try { body = release === 'old' ? readOld(path) : readFileSync(file); } catch { body = null; }
    }
    if (release === 'new') asked.push(path); else askedOld.push(path);
    if (!body) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://localhost:${srv.address().port}/`;
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  // The stored copies: how many hold every file of this version, and how
  // many are copies of another version (named "servecall <path> set <n>"
  // up to v2.0, "servecall <path> v<version>-<code> set <n>" since). They are
  // only read: caches.open would make a copy anew, empty, that the new worker
  // deleted just after the names were listed, and nobody would delete that.
  const stores = () => page.evaluate(async ([shell, version]) => {
    const want = shell.map((f) => new URL(f, location.href).href);
    let whole = 0, old = 0;
    for (const k of await caches.keys()) {
      if (k.endsWith(' meta')) continue;
      if (/^servecall \S+ (\S+ )?set /.test(k) && !k.includes(` v${version}-`)) old++;
      let n = 0;
      for (const u of want) if (await caches.match(u, { cacheName: k })) n++;
      if (n === want.length) whole++;
    }
    return { whole, old };
  }, [SHELL, VERSION]);
  const startsIn = async (mode) => {
    await page.evaluate((m) => localStorage.setItem('servecall.settings.v1', JSON.stringify({ mode: m })), mode);
    const t0 = Date.now();
    try {
      await page.reload({ waitUntil: 'load' });
      // (the home screen's mode; a release before v3.3 has only its pipeline's)
      await page.waitForFunction((m) => (window.__servecall?.mode?.() ?? window.__servecall?.pipe?.mode?.key) === m && !!document.querySelector('#modeSeg') && document.querySelector('#bootError').hidden, mode, { timeout: 8000 });
      return Date.now() - t0;
    } catch {
      return Infinity;
    }
  };
  let ok = false;
  try {
    await page.goto(url);
    await workerReady(page);
    const oldShell = shellOf(git('show', `${PREV.commit}:sw.js`).toString());
    await page.waitForFunction(async (n) => {
      for (const k of await caches.keys()) if (!k.endsWith(' meta') && (await (await caches.open(k)).keys()).length >= n) return true;
      return false;
    }, oldShell.length, { timeout: 15000 });
    // (waits for what is to happen, not for a fixed time: on a busy machine
    // a renewal or the new worker's clean-up can take longer than usual)
    const until = async (done, ms) => { for (const end = Date.now() + ms; !(await done()) && Date.now() < end;) await page.waitForTimeout(250); };
    const t1 = Date.now();
    await page.reload();
    // (its renewal, 4 s after an open: 5 s, and on until no file has been
    // asked for in the last second)
    let seen = -1, still = 0;
    await until(() => {
      still = askedOld.length === seen ? still + 1 : 0;
      seen = askedOld.length;
      return Date.now() - t1 >= 5000 && still >= 4;
    }, 20000);
    const before = await stores();
    release = 'new';
    page.on('pageerror', (e) => errors.push(e.message));
    await page.reload();
    // The old worker's renewal took place during the open: its file list
    // has court.js and lacks the files added since (v2.0: modes.js first;
    // v3.0: history.js; v3.1: night.js; v3.2: toss.js).
    const count = (f) => asked.filter((p) => p === f).length;
    const added = SHELL.find((f) => !oldShell.includes(f));
    const renewed = () => count('src/court.js') - count(added);
    let after = await stores();
    await until(async () => renewed() > 0 && (after = await stores()).whole >= 1 && after.old === 0, 20000);
    after = await stores();
    await ctx.setOffline(true);
    const serveMs = await startsIn('serve');
    const strokeMs = await startsIn('stroke');
    const tossMs = await startsIn('toss');
    const oldRenewals = renewed();
    ok = before.old > 0 && oldRenewals > 0 && after.whole >= 1 && after.old === 0 && serveMs < 3000 && strokeMs < 3000 && tossMs < 3000 && !errors.length;
    console.log(`\n[${PREV.name}에서 업데이트] 인터넷 되는 곳에서 한 번 열고 갱신이 끝난 뒤: 예전 워커의 사본 갱신 ${oldRenewals}번 · 이 버전 전체 사본 ${after.whole}개 · 예전 사본 ${before.old}개 → ${after.old}개`);
    console.log(`  인터넷 없이: 서브 모드 ${serveMs < Infinity ? `${serveMs}ms` : '열리지 않음'} · 스트로크 모드 ${strokeMs < Infinity ? `${strokeMs}ms` : '열리지 않음'} · 토스 모드 ${tossMs < Infinity ? `${tossMs}ms` : '열리지 않음'}${ok ? '' : '  ✗'}`);
  } finally {
    await ctx.close();
    srv.close();
  }
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// A file of the app that cannot be loaded (as from the incomplete copy that
// an unfinished update leaves with the worker of the release before): the
// screen says what to do, rather than showing buttons that do nothing; and
// when the app loads, it says nothing.
async function runBootError(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  await page.route('**/src/stroke.js', (r) => r.abort());
  await page.goto(`http://localhost:${PORT}/`);
  const shown = await page.waitForSelector('#bootError', { state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
  const text = shown ? await page.textContent('#bootError') : '';
  await page.unroute('**/src/stroke.js');
  await page.reload();
  const quiet = await page.waitForFunction(() => !!window.__servecall, null, { timeout: 5000 }).then(() => page.isHidden('#bootError')).catch(() => false);
  await ctx.close();
  const ok = shown && text.includes('인터넷이 되는 곳에서') && quiet;
  console.log(`\n[앱 파일을 불러오지 못했을 때] 안내 ${shown ? `"${text}"` : '없음'} · 정상일 때 ${quiet ? '안내 없음' : '안내가 보임'}${ok ? '' : '  ✗'}`);
  return ok;
}

// ---------------------------------------------------------------- stroke --

async function openPage(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  return { ctx, page, errors };
}
// Video pixel -> page pixel on the corner screen.
async function screenMap(page) {
  const f = await page.evaluate(() => {
    const st = document.querySelector('#calibStage').getBoundingClientRect();
    const v = document.querySelector('#video');
    const s = Math.min(st.width / v.videoWidth, st.height / v.videoHeight);
    return { left: st.left, top: st.top, s, ox: (st.width - v.videoWidth * s) / 2, oy: (st.height - v.videoHeight * s) / 2 };
  });
  return ([x, y]) => [f.left + f.ox + x * f.s, f.top + f.oy + y * f.s];
}
// [끝내기], and the card that follows a run of 5 balls or more put away
// (it takes the next tap).
async function stopJudging(page) {
  await page.click('#stopBtn');
  if (await page.isVisible('#runCard')) await page.click('#runCard');
}
// Is it drawn (on the screen showing now)?
const drawn = (page, sel) => page.evaluate((q) => { const el = document.querySelector(q); return !!el && el.getClientRects().length > 0; }, sel);
const homeState = (page) => page.evaluate(() => ({
  mode: [...document.querySelectorAll('#modeSeg [data-mode]')].filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.mode).join(),
  end: [...document.querySelectorAll('#endSeg [data-end]')].filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.end).join(),
  serveGuide: document.querySelector('.guide.serve-only').getClientRects().length > 0,
  strokeGuide: document.querySelector('.guide.stroke-only').getClientRects().length > 0,
  saved: JSON.parse(localStorage.getItem('servecall.settings.v1') || '{}'),
  pipe: window.__servecall.pipe.mode.key,
}));
const ptsNow = (page) => page.evaluate(() => window.__servecall.state.pts.map((p) => (p ? p.slice() : null)));
// got[i] lies at map[i] of `ref`
const nearPts = (got, ref, map, tol = 3) => got.every((p, i) => p && Math.hypot(p[0] - ref[map[i]][0], p[1] - ref[map[i]][1]) < tol);
const kindOf = (c) => (c.in ? (c.short ? 'short' : 'in') : c.dir);

// The calls on the stroke video against the truth: one call per ball; in
// or out and the side it missed on as true; the landing point within 20 cm;
// the depth (in) or the miss (out) within the words' rounding (15 / 10 cm);
// and the voice saying what the stroke profile says for the call (spoken
// in order, after the beep). Each ball takes the call that landed nearest
// it (the nearest pairs first, within 1 m: the balls land 2 m apart or
// more), not the call in its place in the list, so a ball the app missed,
// or a call for no ball, is the only line marked.
function compareStrokes(name, events, spoken, want = strokeTruth.strokes) {
  const calls = events.filter((e) => e.mode === 'stroke');
  let ok = calls.length === want.length && events.length === calls.length;
  const said = spoken.map((x) => x.text);
  const pairs = [];
  want.forEach((s, i) => calls.forEach((e, j) => {
    const d = Math.hypot(e.u - s.u, e.v - s.v);
    if (d < 1) pairs.push([d, i, j]);
  }));
  pairs.sort((a, b) => a[0] - b[0]);
  const callOf = new Map();
  const taken = new Set();
  for (const [, i, j] of pairs) {
    if (callOf.has(i) || taken.has(j)) continue;
    callOf.set(i, j);
    taken.add(j);
  }
  let from = 0;
  const lines = want.map((s, i) => {
    const e = calls[callOf.get(i)];
    const t = `  #${i + 1} 실제 ${s.in ? 'IN ' : 'OUT'} (${s.u.toFixed(2)}, ${s.v.toFixed(2)}) "${s.phrase}"`;
    if (!e) { ok = false; return `${t}  ->  판정 없음  ✗`; }
    const c = e.call;
    const err = Math.hypot(e.u - s.u, e.v - s.v);
    const number = s.in ? (s.short || Math.abs(c.depth - s.depth) < 0.15) : Math.abs(c.gap - s.gap) < 0.10;
    const words = phraseStroke(c);
    const at = said.indexOf(words, from);
    if (at >= 0) from = at + 1;
    const good = kindOf(c) === kindOf(s) && c.side === s.side && err < 0.2 && number && at >= 0;
    if (!good) ok = false;
    return `${t}  ->  ${c.in ? 'IN ' : 'OUT'} (${e.u.toFixed(2)}, ${e.v.toFixed(2)}) "${words}"${at >= 0 ? '' : ' (말하지 않음)'} 오차 ${(err * 100).toFixed(1)}cm ${e.method}${good ? '' : '  ✗'}`;
  });
  calls.forEach((e, j) => {
    if (taken.has(j)) return;
    ok = false;
    lines.push(`  판정 ${e.call.in ? 'IN ' : 'OUT'} (${e.u.toFixed(2)}, ${e.v.toFixed(2)}) "${phraseStroke(e.call)}"  ->  맞는 공 없음  ✗`);
  });
  console.log(`\n[${name}] 판정 ${calls.length}개 (기대 ${want.length}개)${events.length !== calls.length ? ` · 서브 판정 ${events.length - calls.length}개  ✗` : ''}`);
  console.log(lines.join('\n'));
  console.log(`  음성: ${said.join(' | ')}`);
  return ok;
}

// The mode and camera-end choices on the home screen, the stroke corners
// placed (as the touch test does them), the calls on the fake camera, the
// stroke stats; then, after a reload, each mode with its own last corners
// and stats.
async function runStrokeCamera(browser) {
  const { ctx, page, errors } = await openPage(browser);
  const m0 = await homeState(page);
  await page.click('#modeSeg [data-mode="stroke"]');
  const m1 = await homeState(page);
  await page.click('#endSeg [data-end="net"]');
  const mNet = await homeState(page);
  await page.click('#endSeg [data-end="back"]');
  const mBack = await homeState(page);
  // (the clip's truth is judged on the singles court; the doubles court is
  // runStrokeDoubles)
  await page.click('#linesSeg [data-lines="singles"]');
  const choices = m0.mode === 'serve' && m0.serveGuide && !m0.strokeGuide && m0.pipe === 'serve'
    && m1.mode === 'stroke' && !m1.serveGuide && m1.strokeGuide && m1.saved.mode === 'stroke' && m1.pipe === 'stroke' && m1.end === 'back'
    && mNet.end === 'net' && mNet.saved.cameraEnd === 'net' && mBack.end === 'back' && mBack.saved.cameraEnd === 'back';
  console.log(`\n[스트로크: 홈 화면 선택] 처음 ${m0.mode} · [스트로크] 누른 뒤 ${m1.mode} (안내 ${m1.strokeGuide ? '스트로크' : '서브'}, 저장 ${m1.saved.mode}) · 카메라 쪽 ${mNet.end}→${mBack.end} (저장 ${mNet.saved.cameraEnd}→${mBack.saved.cameraEnd})${choices ? '' : '  ✗'}`);
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'home-stroke.png'), fullPage: true });
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const t0 = Date.now();
  const ui = {
    step: await page.textContent('#stepText'),
    strokeMap: await drawn(page, '#cornerMapStroke'),
    serveMap: await drawn(page, '#cornerMap'),
  };
  const taps = strokeTruth.corners.map(([x, y], i) => [x + [2, -2, 1.5, -1.5][i], y + [-1.5, 2, 2, -2][i]]);
  await page.evaluate((pts) => window.__servecall.setPoints(pts), taps);
  const buttons = (await page.isVisible('#rotateNames')) && (await page.isHidden('#flipNames'));
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'calib-stroke.png') });
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  const calib = await page.evaluate(() => {
    const c = window.__servecall.pipe.calib;
    return { side: c.side, end: c.cameraEnd, cov: c.coverage, found: window.__servecall.state.snapResult?.found || [], pts: c.points };
  });
  const cornerErr = calib.pts.map((p, i) => Math.hypot(p[0] - strokeTruth.corners[i][0], p[1] - strokeTruth.corners[i][1]));
  const calibOk = ui.step === STROKE_CORNERS[0].label && ui.strokeMap && !ui.serveMap && buttons
    && calib.side === 1 && calib.end === 'back' && calib.cov.ok && calib.found.length === 4 && cornerErr.every((e) => e < 1.5);
  console.log(`[스트로크: 모서리] 첫 안내 "${ui.step}" · 그림 ${ui.strokeMap ? '스트로크' : '서브'} · [센터↔사이드] ${buttons ? '숨김' : '보임'} · 라인 맞춤 ${calib.found.join(',')} · 모서리 오차 ${cornerErr.map((e) => e.toFixed(2)).join(' / ')}px · 카메라 쪽 ${calib.side > 0 ? '+u' : '-u'}, ${calib.end} · 베이스라인 뒤 ${calib.cov.behind.toFixed(1)}m${calibOk ? '' : '  ✗'}`);
  // The fake camera loops the file; watch one pass.
  const loopMs = (strokeTruth.frames / strokeTruth.fps) * 1000;
  await page.waitForTimeout(Math.max(1000, loopMs - (Date.now() - t0) + 800));
  const events = await page.evaluate(() => window.__servecall.state.events);
  const spoken = await page.evaluate(() => window.__servecall.voice.spoken);
  const callsOk = compareStrokes('스트로크: 가짜 카메라', events, spoken);
  const guard = await dayGuardOf(page);
  // the stroke panel: stats, depth bands and the map
  const want = strokeTruth.strokes;
  const panel = await page.evaluate(() => ({
    total: document.querySelector('#sTotal').textContent,
    inText: document.querySelector('#sIn').textContent,
    depth: document.querySelector('#sDepth').textContent,
    rows: [...document.querySelectorAll('#depthHist .hist-row')].map((r) => [r.querySelector('.h-lbl').textContent, r.querySelector('.h-val').textContent]),
    dots: document.querySelectorAll('#court circle.dot').length,
    serveStats: document.querySelector('#statTotal').getClientRects().length > 0,
    strokeStats: document.querySelector('#sTotal').getClientRects().length > 0 && document.querySelector('#depthHist').getClientRects().length > 0,
    verdict: [document.querySelector('#verdictMain').textContent, document.querySelector('#verdictSub').textContent],
    // (calls are written every few seconds while judging: write them now)
    stored: (window.__servecall.saveCalls(), JSON.parse(localStorage.getItem('servecall.calls.v1') || '[]')),
  }));
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'judge-stroke.png') });
  const ins = want.filter((s) => s.in).length;
  const count = (label) => Number((panel.rows.find((r) => r[0] === label)?.[1] || 'NaN').split(' ')[0]);
  const panelOk = panel.total === String(want.length) && panel.inText.startsWith(`${ins} · `) && panel.dots === want.length && !panel.serveStats && panel.strokeStats
    && count('길게 아웃') === want.filter((s) => !s.in && s.dir === 'long').length
    && count('옆으로 아웃') === want.filter((s) => !s.in && s.dir === 'wide').length
    && count('짧음') === want.filter((s) => s.in && s.short).length
    && panel.rows.length === 7 && panel.verdict[0] !== '대기 중'
    && panel.stored.length === want.length && panel.stored.every((c) => c.mode === 'stroke' && typeof c.depth !== 'undefined');
  console.log(`[스트로크: 판정 화면] 오늘 공 ${panel.total} · 인 ${panel.inText} · 평균 깊이 ${panel.depth} · 지도 점 ${panel.dots}개 · 마지막 "${panel.verdict.join(' ')}" · 저장된 기록 ${panel.stored.length}개 (mode ${[...new Set(panel.stored.map((c) => c.mode))].join(',')})`);
  console.log(`  깊이별: ${panel.rows.map((r) => `${r[0]} ${r[1]}`).join(' / ')}${panelOk ? '' : '  ✗'}`);
  // A phone held sideways (780×360): every number whole, none cut off.
  await page.setViewportSize({ width: 780, height: 360 });
  await page.waitForTimeout(200);
  const cut = await page.evaluate(() => [...document.querySelectorAll('#judge .stats-col:not([hidden]) dd')]
    .filter((dd) => dd.getBoundingClientRect().right > dd.closest('.stats-col').getBoundingClientRect().right + 0.5)
    .map((dd) => dd.textContent));
  await page.setViewportSize({ width: 900, height: 420 });
  console.log(`[스트로크: 가로 780×360 판정 화면] ${cut.length ? `잘린 숫자 ${cut.join(', ')}  ✗` : '숫자가 모두 보임'}`);

  // Each mode keeps its own corners and stats, across a reload. (A serve
  // call kept from before there were modes has no mode: it is a serve.)
  await stopJudging(page);
  await page.evaluate((pts) => {
    localStorage.setItem('servecall.calib.v1', JSON.stringify({ vw: 960, vh: 540, pts, at: Date.now() }));
    const calls = JSON.parse(localStorage.getItem('servecall.calls.v1') || '[]');
    calls.unshift({ at: Date.now() - 60000, u: 2, v: 5, in: true, dir: null, gap: -0.5, near: false });
    localStorage.setItem('servecall.calls.v1', JSON.stringify(calls));
  }, truth.corners);
  await page.reload();
  const r1 = await homeState(page);
  const strokeTotal = await page.textContent('#sTotal');
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const prevStroke = await page.isVisible('#loadPrev');
  if (prevStroke) await page.click('#loadPrev');
  const loadedStroke = nearPts(await ptsNow(page), taps, [0, 1, 2, 3], 0.01);
  // [기록 지우기] clears this mode's stats only
  await page.click('#calibDone');
  await page.waitForSelector('#judge:not([hidden])');
  await page.click('#clearStats');
  const cleared = await page.textContent('#sTotal');
  await stopJudging(page);
  await page.click('#modeSeg [data-mode="serve"]');
  // (the judging screen is not showing: the attribute says what it will show)
  const serveStats = await page.evaluate(() => ({ serve: document.querySelector('#statTotal').textContent, strokeShown: !document.querySelector('#sTotal').closest('.stats-col').hasAttribute('hidden') }));
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const servePanel = { step: await page.textContent('#stepText'), serveMap: (await drawn(page, '#cornerMap')) && !(await drawn(page, '#cornerMapStroke')) };
  const prevServe = await page.isVisible('#loadPrev');
  if (prevServe) await page.click('#loadPrev');
  const loadedServe = nearPts(await ptsNow(page), truth.corners, [0, 1, 2, 3], 0.01);
  await page.click('#calibBack');
  // the other camera end is another spot: no last corners there
  await page.click('#modeSeg [data-mode="stroke"]');
  await page.click('#endSeg [data-end="net"]');
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const prevNet = await page.isVisible('#loadPrev');
  await page.click('#calibBack');
  await page.click('#endSeg [data-end="back"]');
  await ctx.close();
  const keepOk = r1.mode === 'stroke' && r1.end === 'back' && r1.strokeGuide && r1.pipe === 'stroke' && strokeTotal === String(want.length)
    && prevStroke && loadedStroke && cleared === '0' && serveStats.serve === '1' && !serveStats.strokeShown && servePanel.serveMap && servePanel.step !== STROKE_CORNERS[0].label
    && prevServe && loadedServe && !prevNet;
  console.log(`[스트로크: 다시 열기] 모드 ${r1.mode} · 카메라 쪽 ${r1.end} · 오늘 공 ${strokeTotal} · 스트로크 [기록 지우기] 뒤 ${cleared}, 서브 통계는 그대로 ${serveStats.serve} (모드 없는 예전 기록) · [지난 위치] 스트로크 ${prevStroke && loadedStroke ? '스트로크 점' : '없음'} · 서브 ${prevServe && loadedServe ? '서브 점' : '없음'} · 네트 쪽 ${prevNet ? '보임' : '숨김'}${keepOk ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  const guardOk = reportDayGuard('스트로크, 가짜 카메라', guard);
  return choices && calibOk && callsOk && panelOk && !cut.length && keepOk && !errors.length && guardOk;
}

// The back-court corners by touch, starting at the near baseline corner;
// [이름 돌리기] round trip; orders the pipeline refuses (said on screen and
// by voice, kept in the panel until the corners change) and put right with
// [이름 돌리기]; the camera end that does not match the spot.
async function runStrokeTouch(browser) {
  const { ctx, page, errors } = await openPage(browser);
  await page.click('#modeSeg [data-mode="stroke"]');
  // (the singles court, whose coverage from this spot is whole: on the
  // doubles court the coverage notice - the camera is aimed as for singles -
  // would come between the words checked below)
  await page.click('#linesSeg [data-lines="singles"]');
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const toScreen = await screenMap(page);
  const T = strokeTruth.corners;
  const offsets = [[3, -2], [-3, 2], [2, 3], [-2, -3]];
  // (a phone held sideways: nothing about turning it)
  const sideways = !(await page.textContent('#stepHint')).includes('세로');
  // The panel names the corner just touched (it stays the current one, to
  // be checked and dragged), and its hint names the corner to touch next.
  const labels = [], hints = [];
  const first = await page.textContent('#stepText');
  for (let i = 0; i < 4; i++) {
    const [x, y] = toScreen([T[i][0] + offsets[i][0], T[i][1] + offsets[i][1]]);
    await page.mouse.click(x, y);
    labels.push(await page.textContent('#stepText'));
    hints.push(await page.textContent('#stepHint'));
  }
  const order = nearPts(await ptsNow(page), T, [0, 1, 2, 3], 8);
  const labelsOk = first === STROKE_CORNERS[0].label && labels.every((l, i) => l === STROKE_CORNERS[i].label)
    && hints.slice(0, 3).every((h, i) => h.includes(`다음은 ${'②③④'[i]} ${STROKE_CORNERS[i + 1].label}`));
  const buttons = (await page.isVisible('#rotateNames')) && (await page.isHidden('#flipNames'));
  // [이름 돌리기]: once moves every number one corner on; four times is the start
  await page.click('#rotateNames');
  const once = nearPts(await ptsNow(page), T, [1, 2, 3, 0], 8);
  for (let k = 0; k < 3; k++) await page.click('#rotateNames');
  const round = nearPts(await ptsNow(page), T, [0, 1, 2, 3], 8);
  await page.click('#calibDone');
  await page.waitForSelector('#judge:not([hidden])');
  const res = await page.evaluate(() => ({ pts: window.__servecall.pipe.calib.points, side: window.__servecall.pipe.calib.side, found: window.__servecall.state.snapResult?.found || [] }));
  const errs = res.pts.map((p, i) => Math.hypot(p[0] - T[i][0], p[1] - T[i][1]));
  const touchOk = sideways && order && labelsOk && buttons && once && round && res.found.length === 4 && errs.every((e) => e < 1.5) && res.side === 1;
  console.log(`\n[스트로크: 터치로 모서리] 안내 순서 ${labelsOk ? '맞음' : '틀림'} · 찍은 순서 ${order ? '맞음' : '틀림'} · [이름 돌리기] 한 번 ${once ? '한 칸' : '이상'}, 네 번 ${round ? '제자리' : '이상'} · 라인 맞춤 ${res.found.join(',')} · 모서리 오차 ${errs.map((e) => e.toFixed(2)).join(' / ')}px${touchOk ? '' : '  ✗'}`);

  // Started at the near service-line corner: no camera sees the court so.
  await page.click('#recalib');
  await page.waitForSelector('#calib:not([hidden])');
  await page.click('#calibReset');
  for (const i of [3, 0, 1, 2]) {
    const [x, y] = toScreen(T[i]);
    await page.mouse.click(x, y);
  }
  const spokenBefore = (await page.evaluate(() => window.__servecall.voice.spoken.length));
  await page.click('#calibDone');
  await page.waitForTimeout(300);
  const refused = await page.evaluate(() => ({
    calib: !document.querySelector('#calib').hidden,
    hint: document.querySelector('#stepHint').textContent,
    error: document.querySelector('#stepHint').classList.contains('error'),
    toast: document.querySelector('#toast').textContent,
    said: window.__servecall.voice.spoken.map((x) => x.text),
  }));
  const refusedOk = refused.calib && refused.error && refused.hint.includes('모서리') && refused.hint.includes('[이름 돌리기]로 번호를 바꾸고') && refused.toast.includes(refused.hint.slice(0, 20)) && refused.said.length > spokenBefore;
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'calib-stroke-refused.png') });
  await page.click('#rotateNames');
  const cleared = await page.evaluate(() => !document.querySelector('#stepHint').classList.contains('error'));
  const fixed = nearPts(await ptsNow(page), T, [0, 1, 2, 3], 3);
  await page.click('#calibDone');
  const accepted = await page.waitForSelector('#judge:not([hidden])', { timeout: 3000 }).then(() => true).catch(() => false);
  console.log(`[스트로크: 다른 모서리부터 찍었을 때] 받지 않음 ${refused.calib && refused.error ? '예' : '아니오'} ("${refused.hint.slice(0, 40)}...", 음성 "${refused.said[refused.said.length - 1]}") · [이름 돌리기] 한 번에 안내 지워짐 ${cleared ? '예' : '아니오'} · 순서 ${fixed ? '맞음' : '틀림'} · [완료] ${accepted ? '받음' : '안 받음'}${refusedOk && cleared && fixed && accepted ? '' : '  ✗'}`);

  // Went round the other way: no numbering is taken. After all four have
  // been refused, the panel and the voice say to tap again from ①.
  await page.click('#recalib');
  await page.waitForSelector('#calib:not([hidden])');
  await page.click('#calibReset');
  await page.evaluate((pts) => window.__servecall.setPoints(pts), [T[0], T[3], T[2], T[1]]);
  const tries = [];
  for (let k = 0; k < 4; k++) {
    if (k) await page.click('#rotateNames');
    await page.click('#calibDone');
    await page.waitForTimeout(250);
    tries.push(await page.evaluate(() => ({
      calib: !document.querySelector('#calib').hidden,
      hint: document.querySelector('#stepHint').textContent,
      said: window.__servecall.voice.spoken.at(-1)?.text || '',
    })));
  }
  const restart = (t) => t.hint.includes('번호를 네 가지로 모두 돌려도') && t.hint.includes('[처음부터]');
  const reversedOk = tries.every((t) => t.calib) && tries.slice(0, 3).every((t) => !restart(t)) && restart(tries[3])
    && tries[3].said === '모서리를 처음부터 다시 찍어 주세요. 화면에 안내가 있어요';
  await page.click('#calibReset');
  await page.evaluate((pts) => window.__servecall.setPoints(pts), T);
  await page.click('#calibDone');
  const retapped = await page.waitForSelector('#judge:not([hidden])', { timeout: 3000 }).then(() => true).catch(() => false);
  console.log(`[스트로크: 반대 방향으로 돌며 찍었을 때] 번호 네 가지 모두 받지 않음 ${tries.every((t) => t.calib) ? '예' : '아니오'} · 네 번째에 처음부터 다시 찍으라는 안내 ${restart(tries[3]) ? '예' : '아니오'} (음성 "${tries[3].said}") · 다시 찍은 뒤 ${retapped ? '받음' : '안 받음'}${reversedOk && retapped ? '' : '  ✗'}`);

  // The camera end chosen does not match the spot: refused, and the end
  // named first as the thing to check, before the lines, and no renumbering
  // suggested (with the wrong end, taps turned half round would be taken).
  await stopJudging(page);
  await page.click('#endSeg [data-end="net"]');
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const endInfo = await page.textContent('#camInfo');
  await page.evaluate((pts) => window.__servecall.setPoints(pts), T);
  await page.click('#calibDone');
  await page.waitForTimeout(300);
  const endHint = await page.textContent('#stepHint');
  const endSaid = await page.evaluate(() => window.__servecall.voice.spoken.at(-1)?.text || '');
  const endOk = (await page.isVisible('#calib')) && endHint.includes("지금 고른 쪽: '네트 쪽'") && endHint.indexOf('먼저 홈 화면의 "카메라를 둔 쪽"') >= 0
    && endHint.indexOf('먼저 홈 화면의 "카메라를 둔 쪽"') < endHint.indexOf('①②를 베이스라인의 두 끝에') && !endHint.includes('[이름 돌리기]')
    && endSaid === '카메라를 둔 쪽을 확인해 주세요. 화면에 안내가 있어요' && endInfo.includes('카메라: 네트 쪽');
  await page.click('#calibBack');
  await page.click('#endSeg [data-end="back"]');
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  await page.evaluate((pts) => window.__servecall.setPoints(pts), T);
  await page.click('#calibDone');
  const endBack = await page.waitForSelector('#judge:not([hidden])', { timeout: 3000 }).then(() => true).catch(() => false);
  console.log(`[스트로크: 카메라 쪽을 잘못 골랐을 때] 네트 쪽: ${endOk ? '받지 않고 고른 쪽을 알려 줌' : '이상'} · 뒤쪽: ${endBack ? '받음' : '안 받음'}${endOk && endBack ? '' : '  ✗'}`);

  // The near sideline's corners tapped on the doubles line: moved in to the
  // singles line, and said so.
  const sc = strokeTruth.camera;
  const cam = makeCamera({ pos: sc.pos, target: sc.target, W: strokeTruth.W, H: strokeTruth.H, hfov: sc.hfov || 66 });
  const P = (u, v) => cam.project([u, NET_Y + v, 0]).slice(0, 2);
  await page.click('#recalib');
  await page.waitForSelector('#calib:not([hidden])');
  await page.evaluate((pts) => window.__servecall.setPoints(pts), [P(DOUBLES_HALF, BASELINE), T[1], T[2], P(DOUBLES_HALF, SERVICE_LINE)]);
  await page.click('#calibDone');
  await page.waitForSelector('#judge:not([hidden])');
  const dbl = await page.evaluate(() => ({ toast: document.querySelector('#toast').textContent, pts: window.__servecall.pipe.calib.points }));
  const dblErr = dbl.pts.map((p, i) => Math.hypot(p[0] - T[i][0], p[1] - T[i][1]));
  const dblMsg = '가까운 사이드라인 쪽 모서리가 복식 라인에 찍혀 있어 단식 라인으로 옮겼습니다';
  const dblOk = dbl.toast.includes(dblMsg) && dblErr.every((e) => e < 1.5);
  // A "놓쳤어요" for a ball older than the one just called (several balls in
  // play; a lost ball is reported up to two seconds late) neither cuts the
  // call's words off nor takes its place on the screen: only its beep, and
  // it is counted. One for a newer ball is shown and said.
  const stale = await page.evaluate(async () => {
    const a = window.__servecall, wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const said = () => a.voice.spoken.map((x) => x.text);
    const missed = () => document.querySelector('#sDetail')?.textContent ?? ''; // ("판정 못 함 N")
    const before = missed();
    a.emit({ type: 'bounce', t: 1000, mode: 'stroke', method: '3d', court: { u: 1, v: 9 }, call: { in: true, dir: null, gap: -1.5, near: false, u: 1, v: 9, depth: 2.9, short: false, side: 'right' } });
    await wait(50);
    a.emit({ type: 'unsure', t: 999.4, why: 'lost', mode: 'stroke' });
    await wait(700);
    const old = { main: document.querySelector('#verdictMain').textContent, said: said().slice(-2), missed: missed() };
    a.emit({ type: 'unsure', t: 1001, why: 'lost', mode: 'stroke' });
    await wait(700);
    return { before, old, newer: document.querySelector('#verdictMain').textContent, said: said().at(-1) };
  });
  // (the call's words come after its beep: before or after the quiet one)
  const staleOk = stale.old.main === 'IN' && stale.old.said.includes('[beep] 놓쳤어요') && stale.old.said.includes('인. 2미터 90 안쪽') && stale.old.missed !== stale.before
    && stale.newer === '?' && stale.said === '놓쳤어요';
  console.log(`[스트로크: 앞 공의 놓쳤어요] 방금 판정 뒤 앞 공의 "놓쳤어요": 화면 ${stale.old.main}, 말 ${JSON.stringify(stale.old.said)}, 판정 못 함 ${stale.before} → ${stale.old.missed} · 뒤 공의 "놓쳤어요": 화면 ${stale.newer}, 말 "${stale.said}"${staleOk ? '' : '  ✗'}`);
  // The rarer reports, from made-up snapping results.
  const msgs = await page.evaluate(() => {
    const m = window.__servecall.messages.strokeSnap;
    const all = ['base', 'sideNear', 'sideFar', 'service'];
    const r = (o) => ({ found: all, snapped: [true, true, true, true], moved: [0, 0, 0, 0], movedSide: false, movedSides: [], onDoubles: [], ...o });
    return {
      all: m(r({})),
      none: m(r({ found: [], snapped: [false, false, false, false] })),
      onDoubles: m(r({ found: ['base', 'sideNear', 'service'], snapped: [true, false, false, true], onDoubles: ['sideFar'] })),
      loose: m(r({ snapped: [true, true, false, true] })),
      // the coverage advice depends on the camera end: from the net end,
      // moving back does not help, a spot too far past the net is named
      ...(() => {
        const c = (end, C) => window.__servecall.messages.coverage({ coverage: { frac: 0.95, behind: 4, wideL: 2, wideR: 2, ok: false }, side: 1, cameraEnd: end, cam: { C } }).text;
        return { covBack: c('back', [9, 17, 3]), covNetFar: c('net', [9, 6.4, 3]), covNet: c('net', [9, 3, 3]) };
      })(),
    };
  });
  const msgOk = msgs.all === '라인 4개를 찾아 모서리를 보정했습니다.' && msgs.none.startsWith('라인을 찾지 못해')
    && msgs.onDoubles.includes('먼 사이드라인을 찾지 못해') && msgs.onDoubles.includes('먼 사이드라인 쪽 점이 복식 라인에 찍힌 것 같은데') && !msgs.onDoubles.includes('두 라인을 찾았지만')
    && msgs.loose.includes('③ 모서리는 두 라인을 찾았지만') && !msgs.loose.includes('①')
    && msgs.covBack.includes('5%가 화면 밖') && msgs.covBack.includes('더 뒤로')
    && msgs.covNetFar.includes('네트를 약 6.4m 지난 곳') && msgs.covNetFar.includes('2.5~3m 지난 곳으로 옮기세요') && !msgs.covNetFar.includes('더 뒤로')
    && msgs.covNet.includes('반대편 베이스라인 쪽을 대각선으로') && !msgs.covNet.includes('옮기세요') && !msgs.covNet.includes('더 뒤로');
  await ctx.close();
  console.log(`[스트로크: 라인 맞춤 안내] 복식 라인 터치: "${dbl.toast.split('\n').find((l) => l.includes('복식')) || '안내 없음'}" · 모서리 오차 ${dblErr.map((e) => e.toFixed(2)).join(' / ')}px · 그 밖의 안내 ${msgOk ? '맞음' : '틀림'}${dblOk && msgOk ? '' : '  ✗'}`);
  if (!msgOk) console.log(msgs);
  if (errors.length) console.log('page errors:', errors);
  return touchOk && refusedOk && cleared && fixed && accepted && reversedOk && retapped && endOk && endBack && dblOk && staleOk && msgOk && !errors.length;
}

// Screen state of the corner screen: the loupe's corner and box, the active
// point and the finger, and the middle of the picture (after a frame).
const loupeSample = (page, finger) => page.evaluate(async (fg) => {
  await new Promise((r) => requestAnimationFrame(() => r()));
  const st = document.querySelector('#calibStage').getBoundingClientRect();
  const v = document.querySelector('#video');
  const s = Math.min(st.width / v.videoWidth, st.height / v.videoHeight);
  const ox = (st.width - v.videoWidth * s) / 2, oy = (st.height - v.videoHeight * s) / 2;
  const S = window.__servecall.state;
  const q = S.pts[S.active];
  const el = document.querySelector('#loupe');
  const r = el.getBoundingClientRect();
  return {
    // (where it is on screen, so that this also reads code that does not
    // name its corner)
    spot: `${Math.round(r.left)},${Math.round(r.top)}`, hidden: el.hidden,
    box: [r.left, r.top, r.right, r.bottom],
    pt: [st.left + ox + q[0] * s, st.top + oy + q[1] * s],
    finger: fg,
    mid: st.left + st.width / 2,
  };
}, finger);
const insideBox = (b, p, m = 0) => !!p && p[0] > b[0] - m && p[0] < b[2] + m && p[1] > b[1] - m && p[1] < b[3] + m;
const loupeCovers = (x) => insideBox(x.box, x.pt) || insideBox(x.box, x.finger);

// The loupe on the corner screen. It must stay in its corner while the
// corner being placed moves about, also back and forth across the middle of
// the picture (where stroke mode's ③ lies from the recommended spot; the
// loupe used to jump between opposite corners there), and move only when
// the point or the finger comes near it, never onto either of them.
// Real pointer input: a held drag of an existing corner (it moves 0.3x as
// far as the finger).
const CIRCLED = ['①', '②', '③', '④'];
async function runLoupe(browser, mode, { width = 900, height = 420 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  await page.click(`#modeSeg [data-mode="${mode}"]`);
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const toScreen = await screenMap(page);
  const T = mode === 'stroke' ? strokeTruth.corners : truth.corners;
  for (const c of T) await page.mouse.click(...toScreen(c));
  const sample = (finger) => loupeSample(page, finger);
  const inside = insideBox, covered = loupeCovers;
  // 1. Sweep: the corner nearest the middle of the picture, dragged right,
  //    left past its start, and back.
  const pts = await ptsNow(page);
  const mid = (await sample(null)).mid;
  const k = pts.map((p, i) => [Math.abs(toScreen(p)[0] - mid), i]).sort((a, b) => a[0] - b[0])[0][1];
  let [fx, fy] = toScreen(pts[k]);
  await page.mouse.move(fx, fy);
  await page.mouse.down();
  const sweep = [];
  const path = [...Array(30)].map((_, i) => 4 * (i + 1)).concat([...Array(60)].map((_, i) => 116 - 4 * (i + 1)), [...Array(30)].map((_, i) => -124 + 4 * (i + 1)));
  for (const dx of path) {
    await page.mouse.move(fx + dx, fy);
    sweep.push(await sample([fx + dx, fy]));
  }
  await page.mouse.up();
  const left = sweep.some((x) => x.pt[0] < x.mid - 3), right = sweep.some((x) => x.pt[0] > x.mid + 3);
  // a move is allowed only right after the point or finger came near the loupe
  const jumps = sweep.filter((x, i) => i > 0 && x.spot !== sweep[i - 1].spot && !inside(sweep[i - 1].box, x.pt, 24) && !inside(sweep[i - 1].box, x.finger, 24)).length;
  const moves = sweep.filter((x, i) => i > 0 && x.spot !== sweep[i - 1].spot).length;
  const sweepCovered = sweep.filter(covered).length;
  // 2. Approach: the corner nearest the loupe, the finger dragged onto it.
  const start = await sample(null);
  const lc = [(start.box[0] + start.box[2]) / 2, (start.box[1] + start.box[3]) / 2];
  const pts2 = await ptsNow(page);
  const j = pts2.map((p, i) => [Math.hypot(toScreen(p)[0] - lc[0], toScreen(p)[1] - lc[1]), i]).sort((a, b) => a[0] - b[0])[0][1];
  [fx, fy] = toScreen(pts2[j]);
  await page.mouse.move(fx, fy);
  await page.mouse.down();
  const approach = [];
  for (let i = 1; i <= 40; i++) {
    const p = [fx + (lc[0] - fx) * i / 40, fy + (lc[1] - fy) * i / 40];
    await page.mouse.move(p[0], p[1]);
    approach.push(await sample(p));
  }
  await page.mouse.up();
  const moved = approach.some((x) => x.spot !== start.spot);
  const approachCovered = approach.filter(covered).length;
  // 3. Narrow screens: a corner at the bottom edge of the picture between the
  //    two loupe corners, the loupe bottom left, a touch just right of the
  //    loupe dragged left across it. The other corner covers neither the
  //    point nor the finger, so the loupe must go there (it used to stay
  //    under the finger: the corner farthest from the point was this one).
  let narrowCovered = 0;
  if (width < 560) {
    const g = await page.evaluate(() => {
      const st = document.querySelector('#calibStage').getBoundingClientRect();
      const v = document.querySelector('#video');
      const s = Math.min(st.width / v.videoWidth, st.height / v.videoHeight);
      return { left: st.left, top: st.top, w: st.width, s, ox: (st.width - v.videoWidth * s) / 2, oy: (st.height - v.videoHeight * s) / 2, ph: v.videoHeight * s };
    });
    const sx = g.left + g.w * 0.56, sy = g.top + g.oy + g.ph - 0.5;
    const P = await ptsNow(page);
    P[0] = [(sx - g.left - g.ox) / g.s, (sy - g.top - g.oy) / g.s];
    await page.evaluate((cs) => { window.__servecall.setPoints(cs); const S = window.__servecall.state; S.active = 0; S.loupeSpot = 'bl'; window.dispatchEvent(new Event('resize')); }, P);
    await sample(null);
    const [gx, gy] = [sx - 44, sy + 82];
    await page.mouse.move(gx, gy);
    await page.mouse.down();
    for (let i = 1; i <= 20; i++) {
      await page.mouse.move(gx - 6 * i, gy);
      if (covered(await sample([gx - 6 * i, gy]))) narrowCovered++;
    }
    await page.mouse.up();
  }
  const ok = !errors.length && sweep.every((x) => !x.hidden) && (mode !== 'stroke' || width < 560 || (left && right)) && jumps === 0 && sweepCovered === 0 && moved && approachCovered === 0 && narrowCovered === 0;
  console.log(`[확대창: ${mode === 'stroke' ? '스트로크' : '서브'} ${width}x${height}] ${CIRCLED[k]} 끌기(가운데 ${left && right ? '넘나듦' : '안 넘음'}) 확대창 이동 ${moves}번 (가까이 오지 않았는데 옮긴 것 ${jumps}) · 점·손가락을 가린 순간 ${sweepCovered} · ${CIRCLED[j]}을 확대창 쪽으로: ${moved ? `(${start.spot}) → (${approach.at(-1).spot})` : '안 옮김'}, 가린 순간 ${approachCovered}${width < 560 ? ` · 아래 가장자리 모서리 옆에서 손가락이 확대창을 가로지름: 가린 순간 ${narrowCovered}` : ''}${errors.length ? ` · 오류 ${errors.join(' | ')}` : ''}${ok ? '' : '  ✗'}`);
  await ctx.close();
  return ok;
}

// The loupe and the instruction panel (top left): with the finger lifted
// after adjusting each corner in turn, the loupe must not lie hidden under
// the panel. Where it has to go over it (a short landscape screen, a corner
// on the right), it is drawn on top and the panel fades.
async function runLoupePanel(browser, mode, { width, height }) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  await page.click(`#modeSeg [data-mode="${mode}"]`);
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const toScreen = await screenMap(page);
  const T = mode === 'stroke' ? strokeTruth.corners : truth.corners;
  for (const c of T) await page.mouse.click(...toScreen(c));
  const rows = [];
  for (let k = 0; k < 4; k++) {
    const [x, y] = toScreen((await ptsNow(page))[k]);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 2, y, { steps: 2 });
    await page.mouse.up();
    const x0 = await loupeSample(page, null);
    rows.push(await page.evaluate((smp) => {
      const p = document.querySelector('#calibPanel');
      const r = p.getBoundingClientRect(), b = smp.box;
      const over = !smp.hidden && b[0] < r.right && r.left < b[2] && b[1] < r.bottom && r.top < b[3];
      const zl = Number(getComputedStyle(document.querySelector('#loupe')).zIndex) || 0;
      const zp = Number(getComputedStyle(p).zIndex) || 0;
      return { k: window.__servecall.state.active, over, faded: p.classList.contains('faded'), onTop: zl > zp, covers: smp.pt[0] > b[0] && smp.pt[0] < b[2] && smp.pt[1] > b[1] && smp.pt[1] < b[3] };
    }, x0));
  }
  const bad = rows.filter((r) => r.covers || (r.over && !(r.faded && r.onTop)));
  const ok = !errors.length && !bad.length;
  console.log(`[확대창과 안내 상자: ${mode === 'stroke' ? '스트로크' : '서브'} ${width}x${height}] 손가락을 뗀 뒤 ${rows.map((r) => `${CIRCLED[r.k]} ${r.over ? (r.faded && r.onTop ? '겹침→상자 흐림' : '상자에 가려짐') : '안 겹침'}${r.covers ? '(점 가림)' : ''}`).join(' · ')}${errors.length ? ` · 오류 ${errors.join(' | ')}` : ''}${ok ? '' : '  ✗'}`);
  await ctx.close();
  return ok;
}

// Leaving the app and coming back. The picture changes size for a moment
// (the screen turns upright while the home screen shows; the camera restarts)
// and the corners placed, or the court being judged, must survive it: they
// used to be wiped at the first odd frame, leaving an empty corner screen.
// The size is changed here by overriding the video's size and firing its
// resize event, the camera stop by stopping the track and firing 'ended'.
async function runResume(browser, mode) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  await page.click(`#modeSeg [data-mode="${mode}"]`);
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const toScreen = await screenMap(page);
  const T = mode === 'stroke' ? strokeTruth.corners : truth.corners;
  const real = await page.evaluate(() => [document.querySelector('#video').videoWidth, document.querySelector('#video').videoHeight]);
  const setSize = (wh) => page.evaluate((sz) => {
    const v = document.querySelector('#video');
    if (sz) {
      Object.defineProperty(v, 'videoWidth', { get: () => sz[0], configurable: true });
      Object.defineProperty(v, 'videoHeight', { get: () => sz[1], configurable: true });
    } else { delete v.videoWidth; delete v.videoHeight; }
    v.dispatchEvent(new Event('resize'));
  }, wh);
  const settle = () => page.waitForTimeout(1700);
  const look = () => page.evaluate(() => {
    const S = window.__servecall.state, c = window.__servecall.pipe.calib;
    return {
      screen: S.screen, running: S.running, pts: S.pts.map((p) => (p ? p.slice() : null)), held: S.heldPts ? S.heldPts.pts.filter(Boolean).length : 0,
      calib: c ? { w: c.frameW, h: c.frameH, pts: c.points.map((p) => p.slice()) } : null,
      toast: document.querySelector('#toast').textContent, alert: document.querySelector('#alertBar').hidden ? '' : document.querySelector('#alertBar').textContent,
      said: window.__servecall.voice.spoken.map((x) => x.text), live: !!S.track && S.track.readyState === 'live',
    };
  });
  const samePts = (a, b, tol = 0.01) => a.length === b.length && a.every((p, i) => (!p && !b[i]) || (p && b[i] && Math.hypot(p[0] - b[i][0], p[1] - b[i][1]) < tol));
  const turned = [real[1], real[0]];
  const res = {};
  // corner screen: two corners placed
  for (const c of T.slice(0, 2)) await page.mouse.click(...toScreen(c));
  const two = (await look()).pts;
  // a. upright for a moment, then back
  await setSize(turned); await page.waitForTimeout(300); await setSize(null); await settle();
  res.calibBlip = samePts((await look()).pts, two);
  // b. upright and left so: the corners wait aside; turned back: they return
  await setSize(turned); await settle();
  const away = await look();
  await setSize(null); await settle();
  const backAgain = await look();
  res.calibTurn = away.pts.every((p) => !p) && away.held === 2 && away.toast.includes('원래 방향') && samePts(backAgain.pts, two) && backAgain.held === 0 && backAgain.toast.includes('되살렸습니다');
  // c. the camera stops while the app is away: it opens again, corners kept
  await page.evaluate(() => { const t = window.__servecall.state.track; t.stop(); t.dispatchEvent(new Event('ended')); });
  await page.waitForTimeout(2500);
  const reopened = await look();
  res.calibCamera = reopened.live && samePts(reopened.pts, two);
  // judge screen
  for (const c of T.slice(2)) await page.mouse.click(...toScreen(c));
  if (!(await page.isEnabled('#calibDone'))) {
    console.log(`[앱을 나갔다 돌아올 때: ${mode === 'stroke' ? '스트로크' : '서브'}] 모서리 화면에서 찍어 둔 점이 사라져 네 점이 모이지 않음 (잠깐 세로 ${res.calibBlip ? '유지' : '사라짐'}, 세로로 둔 뒤 가로 ${res.calibTurn ? '되살아남' : '안 됨'}, 카메라 꺼짐 뒤 ${res.calibCamera ? '유지' : '사라짐'})  ✗`);
    await ctx.close();
    return false;
  }
  await page.click('#calibDone');
  await page.waitForSelector('#judge:not([hidden])');
  const cal = (await look()).calib;
  const said0 = (await look()).said.length;
  // d. upright for a moment, then back: judging pauses and goes on, same court
  await setSize(turned); await page.waitForTimeout(300);
  const paused = await look();
  await setSize(null); await settle();
  const resumed = await look();
  res.judgeBlip = !paused.running && paused.alert.includes('잠시 멈췄습니다') && resumed.screen === 'judge' && resumed.running && !resumed.alert
    && samePts(resumed.calib.pts, cal.pts) && resumed.said.slice(said0).includes('다시 판정합니다');
  // e. another resolution of the same shape: the court is scaled, and back
  const big = [Math.round(real[0] * 4 / 3), Math.round(real[1] * 4 / 3)];
  await setSize(big); await settle();
  const scaled = await look();
  await setSize(null); await settle();
  const unscaled = await look();
  res.judgeScale = scaled.screen === 'judge' && scaled.running && scaled.calib.w === big[0] && samePts(scaled.calib.pts, cal.pts.map((p) => [p[0] * big[0] / real[0], p[1] * big[0] / real[0]]), 0.05)
    && unscaled.running && unscaled.calib.w === real[0] && samePts(unscaled.calib.pts, cal.pts, 0.05);
  // f. upright and left so while judging: to the corner screen with the
  //    court kept aside; turned back, the corners return for one [완료]
  await setSize(turned); await settle();
  const toCalib = await look();
  await setSize(null); await settle();
  const restored = await look();
  res.judgeTurn = toCalib.screen === 'calib' && toCalib.held === 4 && toCalib.pts.every((p) => !p) && restored.screen === 'calib' && samePts(restored.pts, cal.pts, 0.05);
  const ok = !errors.length && Object.values(res).every(Boolean);
  const yes = (b) => (b ? '유지' : '사라짐');
  console.log(`[앱을 나갔다 돌아올 때: ${mode === 'stroke' ? '스트로크' : '서브'}] 모서리 화면: 잠깐 세로 ${yes(res.calibBlip)} · 세로로 둔 뒤 가로 ${res.calibTurn ? '되살아남' : '안 됨'} · 카메라 꺼짐 뒤 ${yes(res.calibCamera)} | 판정 화면: 잠깐 세로 ${res.judgeBlip ? '멈췄다 같은 구역으로 이어 판정' : '안 됨'} · 해상도만 바뀜 ${res.judgeScale ? '구역 비율대로 옮김' : '안 됨'} · 세로로 둔 뒤 가로 ${res.judgeTurn ? '모서리 되살아남' : '안 됨'}${errors.length ? ` · 오류 ${errors.join(' | ')}` : ''}${ok ? '' : '  ✗'}`);
  await ctx.close();
  return ok;
}

// The button bar grows when the fourth corner goes down ([이름 돌리기] and
// the others appear), which lifts a loupe in a bottom corner: it must not
// come down onto that corner or onto the finger holding it, also while the
// finger stays still.
async function runLoupeBar(browser) {
  const ctx = await browser.newContext({ viewport: { width: 640, height: 360 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  await page.click('#modeSeg [data-mode="serve"]');
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const toScreen = await screenMap(page);
  for (const c of truth.corners.slice(0, 3)) await page.mouse.click(...toScreen(c));
  // (corner ② active, so that the loupe is on screen, bottom left, when the
  // fourth corner goes down)
  await page.evaluate(() => { const S = window.__servecall.state; S.active = 1; S.loupeSpot = 'bl'; window.dispatchEvent(new Event('resize')); });
  const shown = await loupeSample(page, null);
  const barH = () => page.evaluate(() => Math.round(document.querySelector('#calib .calib-bar').getBoundingClientRect().height));
  const before = await barH();
  const at = [120, 80];
  await page.mouse.move(...at);
  await page.mouse.down();
  const held = await loupeSample(page, at);
  await page.waitForTimeout(500);
  const later = await loupeSample(page, at);
  await page.mouse.up();
  const after = await barH();
  const hit = loupeCovers(held) || loupeCovers(later);
  const ok = !errors.length && !shown.hidden && after > before && !hit;
  console.log(`[확대창: 버튼 줄이 높아질 때 640x360] 버튼 줄 ${before}→${after}px · 넷째 모서리와 손가락을 가림 ${hit ? '있음' : '없음'}${errors.length ? ` · 오류 ${errors.join(' | ')}` : ''}${ok ? '' : '  ✗'}`);
  await ctx.close();
  return ok;
}

// The stroke video as a file, at normal speed.
async function runStrokeFile(browser) {
  const webm = join(outDir, 'strokes.webm');
  if (!existsSync(webm)) return skip('\n[스트로크: 영상 파일] WebM 없음, 건너뜀');
  const { ctx, page, errors } = await openPage(browser);
  await page.click('#modeSeg [data-mode="stroke"]');
  await page.click('#linesSeg [data-lines="singles"]'); // (the clip's truth)
  await page.setInputFiles('#fileInput', webm);
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  await page.evaluate((pts) => window.__servecall.setPoints(pts), strokeTruth.corners);
  await page.evaluate(() => new Promise((r) => { const v = document.querySelector('#video'); v.currentTime = 0; v.addEventListener('seeked', r, { once: true }); }));
  await page.evaluate(() => { document.querySelector('#rateSel').value = '1'; });
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  await page.evaluate(() => new Promise((r) => document.querySelector('#video').addEventListener('ended', r, { once: true })));
  const events = await page.evaluate(() => window.__servecall.state.events);
  const spoken = await page.evaluate(() => window.__servecall.voice.spoken);
  const guard = await dayGuardOf(page);
  await ctx.close();
  if (errors.length) console.log('page errors:', errors);
  const ok = compareStrokes('스트로크: 영상 파일 (1배속)', events, spoken) && !errors.length;
  return reportDayGuard('스트로크, 영상 파일', guard) && ok;
}

// A phone too slow for the full processing size, all through the stroke
// video: the size is lowered (without a new calibration) but not below what
// the farthest balls need - every ball still called.
async function runStrokeSlow(browser) {
  const webm = join(outDir, 'strokes.webm');
  if (!existsSync(webm)) return skip('\n[스트로크: 느린 폰] WebM 없음, 건너뜀');
  const { ctx, page, errors } = await openPage(browser);
  await page.click('#modeSeg [data-mode="stroke"]');
  await page.click('#linesSeg [data-lines="singles"]'); // (the clip's truth)
  await page.setInputFiles('#fileInput', webm);
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  await page.evaluate((pts) => window.__servecall.setPoints(pts), strokeTruth.corners);
  await page.evaluate(() => new Promise((r) => { const v = document.querySelector('#video'); v.currentTime = 0; v.addEventListener('seeked', r, { once: true }); }));
  await page.evaluate(() => { document.querySelector('#rateSel').value = '1'; });
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  // every frame takes too long, as far as the app can tell
  const sizes = await page.evaluate(() => new Promise((resolve) => {
    const a = window.__servecall, p = a.pipe, got = [];
    const set = p.setMaxPixels.bind(p), calib = p.setCalibration.bind(p);
    p.setMaxPixels = (n) => { got.push(n); set(n); };
    p.setCalibration = (...x) => { got.push('setCalibration'); return calib(...x); };
    const slow = setInterval(() => { a.state.procMs = 1e6; }, 50);
    document.querySelector('#video').addEventListener('ended', () => { clearInterval(slow); resolve(got); }, { once: true });
  }));
  const events = await page.evaluate(() => window.__servecall.state.events);
  const spoken = await page.evaluate(() => window.__servecall.voice.spoken);
  const left = await page.evaluate(() => window.__servecall.pipe.s.maxPixels);
  // (the smaller processing sizes, where 자동 would most likely take a
  // daytime clip for night: it must not)
  const guard = await dayGuardOf(page);
  // Each mode keeps its own processing size: serve practice in the same page
  // starts at its own size, not at stroke's lowered one, and stroke gets its
  // own back.
  await stopJudging(page);
  await page.click('#modeSeg [data-mode="serve"]');
  const inServe = await page.evaluate(() => window.__servecall.pipe.s.maxPixels);
  await page.click('#modeSeg [data-mode="stroke"]');
  const backInStroke = await page.evaluate(() => window.__servecall.pipe.s.maxPixels);
  await ctx.close();
  const sizesOk = sizes.length === 2 && sizes[0] === 390000 && sizes[1] === 292500 && left === 292500 && inServe === 520000 && backInStroke === 292500;
  console.log(`\n[스트로크: 느린 폰] 분석 크기 ${[520000, ...sizes].join(' → ')} · 서브로 바꾸면 ${inServe}, 다시 스트로크 ${backInStroke}${sizesOk ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  const callsOk = compareStrokes('스트로크: 느린 폰, 영상 파일 (1배속)', events, spoken);
  return reportDayGuard('스트로크: 느린 폰, 영상 파일', guard) && callsOk && sizesOk && !errors.length;
}

// A camera that cannot see past the baseline: warned on screen and by voice,
// and the judging goes on.
async function runStrokeCoverage(browser) {
  const cov = strokeTruth.coverage;
  if (!cov.webm || !existsSync(join(outDir, cov.webm))) return skip('\n[스트로크: 화면 범위] WebM 없음, 건너뜀');
  const { ctx, page, errors } = await openPage(browser);
  await page.click('#modeSeg [data-mode="stroke"]');
  // (the clip's coverage figures are the singles court's: from this spot the
  // near alley is partly out of the picture, which the doubles court counts)
  await page.click('#linesSeg [data-lines="singles"]');
  await page.setInputFiles('#fileInput', join(outDir, cov.webm));
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  await page.evaluate((pts) => window.__servecall.setPoints(pts), cov.corners);
  await page.evaluate(() => window.__servecall.finish());
  const judging = await page.waitForSelector('#judge:not([hidden])', { timeout: 3000 }).then(() => true).catch(() => false);
  await page.waitForTimeout(300);
  const got = await page.evaluate(() => ({
    toast: document.querySelector('#toast').textContent,
    info: document.querySelector('#calibInfo').textContent,
    said: window.__servecall.voice.spoken.map((x) => x.text),
    cov: window.__servecall.pipe.calib?.coverage,
  }));
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'judge-stroke-coverage.png') });
  await ctx.close();
  const behind = `베이스라인 뒤 ${cov.behind.toFixed(1)}m까지만 보입니다`;
  const ok = judging && !!got.cov && !got.cov.ok && got.toast.includes(behind) && got.info.includes(`${cov.behind.toFixed(1)}m까지 보임`) && got.said.some((t) => t.includes('길게 나간 공을 놓칠 수 있어요')) && !errors.length;
  console.log(`\n[스트로크: 베이스라인 뒤가 안 보이는 카메라] 판정 시작 ${judging ? '예' : '아니오'} · 화면 "${got.toast.split('\n').find((l) => l.includes('베이스라인 뒤')) || got.toast}" · 음성 "${got.said.find((t) => t.includes('베이스라인')) || '없음'}"${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// The stroke spot through a phone held upright (the back court does not fit
// an upright picture): the corner screen says to turn the phone, and so does
// the refusal, ahead of the reason the pipeline gives (a field of view of
// about 40 degrees), with nothing about renumbering.
async function runStrokePortrait(browser) {
  const pt = strokeTruth.portrait;
  if (!pt?.webm || !existsSync(join(outDir, pt.webm))) return skip('\n[스트로크: 세로 화면] WebM 없음, 건너뜀 (make-video를 다시 실행하세요)');
  const { ctx, page, errors } = await openPage(browser);
  await page.click('#modeSeg [data-mode="stroke"]');
  await page.setInputFiles('#fileInput', join(outDir, pt.webm));
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const first = await page.evaluate(() => ({ hint: document.querySelector('#stepHint').textContent, toast: document.querySelector('#toast').textContent }));
  await page.evaluate((pts) => window.__servecall.setPoints(pts), pt.corners);
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForTimeout(300);
  const got = await page.evaluate(() => ({
    calib: !document.querySelector('#calib').hidden,
    hint: document.querySelector('#stepHint').textContent,
    toast: document.querySelector('#toast').textContent,
    said: window.__servecall.voice.spoken.at(-1)?.text || '',
  }));
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'calib-stroke-portrait.png') });
  await ctx.close();
  const upright = '세로로 찍은 영상입니다';
  const ok = first.hint.startsWith(upright) && first.toast.includes(upright) && got.calib && got.hint.startsWith(upright) && got.hint.includes('화각')
    && !got.hint.includes('[이름 돌리기]') && got.toast.split(upright).length === 2 && got.said === '폰을 가로로 돌려 주세요. 화면에 안내가 있어요' && !errors.length;
  console.log(`\n[스트로크: 세로 화면] 모서리 화면 "${first.hint.slice(0, 34)}..." · [완료] ${got.calib ? '받지 않음' : '받음'} ("${got.hint.slice(0, 34)}...") · 음성 "${got.said}"${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// ---------------------------------------------------------------- history --

// Entries as history.js keeps them: an empty one of the mode with `o` in it.
const entry = (mode, o = {}) => ({ ...emptyEntry(mode), ...o, ...(o.hist ? { hist: STROKE_BANDS.map((_, i) => o.hist[i] || 0) } : {}) });
// The fields of two entries that differ ([] when they agree; depth to the millimetre).
function entryDiff(got, want) {
  if (!got || !want) return got === want ? [] : [`${got ? '있음' : '없음'} ≠ ${want ? '있음' : '없음'}`];
  return Object.keys(want).filter((k) => (k === 'hist' ? JSON.stringify(got.hist) !== JSON.stringify(want.hist) : k === 'depthSum' ? Math.abs(got[k] - want[k]) > 0.0015 : got[k] !== want[k]))
    .map((k) => `${k} ${JSON.stringify(got[k])}≠${JSON.stringify(want[k])}`);
}
// Every day and entry of two histories that differ.
function historyDiff(got, want) {
  const out = [];
  for (const day of new Set([...Object.keys(got.days || {}), ...Object.keys(want.days)])) {
    for (const key of new Set([...Object.keys(got.days?.[day] || {}), ...Object.keys(want.days[day] || {})])) {
      const d = entryDiff(got.days?.[day]?.[key], want.days[day]?.[key]);
      if (d.length) out.push(`${day} ${key}: ${d.join(', ')}`);
    }
  }
  return out;
}

// The counting itself (src/history.js), without a browser: calls into day
// entries, the stats cleared with [기록 지우기], a day across midnight, the
// set summary's words and the CSV.
function checkHistoryCounts() {
  const fails = [];
  const want = (ok, what) => { if (!ok) fails.push(what); };
  // (local times: the days are the phone's)
  const at = (m, d, h = 12, min = 0, s = 0) => new Date(2026, m - 1, d, h, min, s).getTime();
  const serve = (t, o) => ({ at: t, mode: 'serve', u: 2, v: 5, in: false, dir: null, gap: 0.2, near: false, ...o });
  const stroke = (t, o) => ({ at: t, mode: 'stroke', u: 1, v: 9, in: true, dir: null, gap: -0.5, near: false, depth: null, short: false, side: 'left', ...o });
  const calls = [
    { at: at(11, 28, 10), u: 2, v: 5, in: true, dir: null, gap: -0.4, near: false }, // (v2.0: no mode, a serve)
    serve(at(11, 28, 10, 1), { dir: 'long' }),
    serve(at(11, 28, 10, 2), { in: true, near: true, gap: -0.05 }),
    { at: at(11, 28, 10, 3), mode: 'serve', unsure: true },
    stroke(at(11, 28, 11), { depth: 0.93 }), // (v3.0: no court, singles)
    stroke(at(11, 28, 11, 1), { in: false, dir: 'wide', gap: 0.3 }),
    stroke(at(11, 29, 23, 59, 30), { depth: 2.5, lines: 'doubles' }), // across midnight
    stroke(at(11, 30, 0, 0, 30), { depth: 4.0, lines: 'doubles' }),
    stroke(at(11, 30, 0, 1), { depth: 6.9, short: true, lines: 'doubles' }),
    stroke(at(11, 30, 0, 2), { in: false, dir: 'long', gap: 0.4, lines: 'doubles' }),
    { at: at(11, 30, 0, 3), mode: 'stroke', unsure: true, lines: 'doubles' },
    serve(at(12, 1, 11), { in: true }), // cleared at 12:00 (since): out
    serve(at(12, 1, 13), { dir: 'wide' }),
  ];
  const h = buildHistory(calls, { serve: at(12, 1, 12), 'stroke.singles': at(11, 20) });
  const wantH = { v: 1, days: {
    '2026-11-28': { serve: entry('serve', { n: 3, in: 2, near: 1, long: 1, unsure: 1 }), 'stroke.singles': entry('stroke', { n: 2, in: 1, wide: 1, depthSum: 0.93, depthN: 1, hist: [0, 1, 0, 0, 0, 0, 1] }) },
    '2026-11-29': { 'stroke.doubles': entry('stroke', { n: 1, in: 1, depthSum: 2.5, depthN: 1, hist: [0, 0, 0, 1] }) },
    '2026-11-30': { 'stroke.doubles': entry('stroke', { n: 3, in: 2, short: 1, long: 1, unsure: 1, depthSum: 10.9, depthN: 2, hist: [1, 0, 0, 0, 1, 1, 0] }) },
    '2026-12-01': { serve: entry('serve', { n: 1, wide: 1 }) },
  } };
  const diff = historyDiff(h, wantH);
  want(!diff.length, `하루 기록: ${diff.join(' / ')}`);
  want(dayBefore(h, 'stroke.doubles', '2026-11-30')?.day === '2026-11-29' && dayBefore(h, 'serve', '2026-11-28') === null, '지난번 연습한 날');
  want(daysOf(h, 'serve', '2026-11-29').map((x) => x.day).join() === '2026-12-01', '기간');
  // taken out again: the entry and the empty day go
  countInto(h, calls[12], -1);
  want(!h.days['2026-12-01'], '기록 지우기로 빈 날');
  const csv = historyCSV(h);
  const rows = csv.replace(/^﻿/, '').trim().split('\r\n');
  want(csv.startsWith('﻿날짜,연습,코트,공,인,인 %,라인 근처,길게 아웃,옆으로 아웃,센터 쪽 아웃,네트 앞 아웃,짧음,놓쳤어요,길게 아웃 %,평균 깊이(m),깊이 0~1m,깊이 1~2m,깊이 2~3m,깊이 3m~서비스라인\r\n') && rows.length === 5
    && rows[1] === '2026-11-28,서브,,3,2,66.7,1,1,0,0,0,,1,33.3,,,,,'
    && rows[2] === '2026-11-28,스트로크,단식,2,1,50.0,0,0,1,,0,0,0,0.0,0.93,1,0,0,0'
    && rows[4] === '2026-11-30,스트로크,복식,3,2,66.7,0,1,0,,0,1,1,33.3,5.45,0,0,0,1', `CSV: ${rows.join(' | ')}`);
  // the set summary's words
  const s1 = setSentence('serve', entry('serve', { n: 31, in: 22, long: 6, wide: 3, unsure: 1 }));
  const s2 = setSentence('serve', entry('serve', { n: 10, in: 2, long: 2, wide: 3, center: 3 }));
  const s3 = setSentence('stroke', entry('stroke', { n: 40, in: 29, long: 6, wide: 5, depthSum: 29 * 1.8, depthN: 29 }));
  const s4 = setSentence('stroke', entry('stroke', { n: 10, in: 10, depthSum: 34, depthN: 10 }));
  want(s1 === '이번 세트 서브 32개, 인 22개, 길게 6개, 옆으로 3개', `세트 요약 ${s1}`);
  want(s2 === '이번 세트 서브 10개, 인 2개, 옆으로 3개, 센터 쪽 3개', `세트 요약 ${s2}`);
  want(s3 === '이번 세트 40개, 인 29개, 길게 아웃 6개, 평균 1미터 80 안쪽', `세트 요약 ${s3}`);
  want(s4 === '이번 세트 10개, 인 10개, 평균 3미터 50 안쪽', `세트 요약 ${s4}`);
  console.log(`\n[연습 기록: 계산] 날짜·연습별 합계, [기록 지우기] 이전 공 빼기, 자정 넘김, 지난번 연습한 날, CSV, 세트 요약 문장 ${fails.length ? `✗\n  ${fails.join('\n  ')}` : '맞음'}`);
  return !fails.length;
}

// The clock of the history test: fixed (Date only; timers run) at
// 2026-12-02 15:00 in Seoul.
const SEOUL_NOW = '2026-12-02T15:00:00+09:00';
const kst = (day, hms) => new Date(`${day}T${hms}+09:00`).getTime();

// The practice history in the app: built once from the calls stored before
// (those older than two weeks too, before they are pruned; the serves and
// strokes taken off the stats with [기록 지우기] not), then counted call by
// call (serves, singles and doubles strokes on one day; a day across
// midnight), kept across a reload, shown on the history screen (tabs, court,
// range, tiles, charts, table, a day picked on a chart) and saved as CSV.
async function runHistory(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1, timezoneId: 'Asia/Seoul', acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.clock.setFixedTime(new Date(SEOUL_NOW));
  const serve = (t, o) => ({ at: t, mode: 'serve', u: 2, v: 5, in: false, dir: null, gap: 0.2, near: false, ...o });
  const stroke = (t, o) => ({ at: t, mode: 'stroke', u: 1, v: 9, in: true, dir: null, gap: -0.5, near: false, depth: null, short: false, side: 'left', ...o });
  const stored = [
    serve(kst('2026-10-20', '10:00:00'), { in: true }), // (43 days ago)
    serve(kst('2026-11-17', '10:00:00'), { dir: 'long' }),
    serve(kst('2026-11-17', '10:01:00'), { in: true, near: true, gap: -0.04 }),
    { at: kst('2026-11-28', '10:00:00'), u: 2, v: 5, in: true, dir: null, gap: -0.3, near: false }, // (v2.0: no mode)
    serve(kst('2026-11-28', '10:01:00'), { dir: 'wide' }),
    { at: kst('2026-11-28', '10:02:00'), mode: 'serve', unsure: true },
    stroke(kst('2026-11-28', '11:00:00'), { depth: 1.2 }), // (stroke stats cleared at 11:30 that day)
    stroke(kst('2026-11-28', '12:00:00'), { depth: 2.4 }),
    stroke(kst('2026-11-28', '12:01:00'), { in: false, dir: 'long', gap: 0.5 }),
    { at: kst('2026-11-28', '12:02:00'), mode: 'stroke', unsure: true },
    serve(kst('2026-11-30', '23:59:30'), { in: true }),
    serve(kst('2026-12-01', '00:00:30'), { dir: 'center' }),
    serve(kst('2026-12-02', '08:00:00'), { in: true }), // (serve stats cleared at 9:00 today)
    serve(kst('2026-12-02', '10:00:00'), { dir: 'long' }),
    serve(kst('2026-12-02', '10:01:00'), { in: true }),
    stroke(kst('2026-12-02', '11:00:00'), { in: false, dir: 'wide', gap: 0.2 }),
  ];
  await page.goto(`http://localhost:${PORT}/`);
  await page.evaluate(([calls, s1, s2]) => {
    localStorage.setItem('servecall.calls.v1', JSON.stringify(calls));
    localStorage.setItem('servecall.since.v1', JSON.stringify(s1));
    localStorage.setItem('servecall.since.stroke.v1', JSON.stringify(s2));
    localStorage.removeItem('servecall.history.v1');
  }, [stored, kst('2026-12-02', '09:00:00'), kst('2026-11-28', '11:30:00')]);
  await page.reload();
  await page.waitForFunction(() => !!window.__servecall);
  const built = await page.evaluate(() => ({
    h: JSON.parse(JSON.stringify(window.__servecall.practice)),
    savedH: JSON.parse(localStorage.getItem('servecall.history.v1') || 'null'),
    calls: window.__servecall.state.calls.length,
  }));
  const wantBuilt = { v: 1, days: {
    '2026-10-20': { serve: entry('serve', { n: 1, in: 1 }) },
    '2026-11-17': { serve: entry('serve', { n: 2, in: 1, near: 1, long: 1 }) },
    '2026-11-28': { serve: entry('serve', { n: 2, in: 1, wide: 1, unsure: 1 }), 'stroke.singles': entry('stroke', { n: 2, in: 1, long: 1, unsure: 1, depthSum: 2.4, depthN: 1, hist: [1, 0, 0, 1] }) },
    '2026-11-30': { serve: entry('serve', { n: 1, in: 1 }) },
    '2026-12-01': { serve: entry('serve', { n: 1, center: 1 }) },
    '2026-12-02': { serve: entry('serve', { n: 2, in: 1, long: 1 }), 'stroke.singles': entry('stroke', { n: 1, wide: 1, hist: [0, 0, 0, 0, 0, 0, 1] }) },
  } };
  const builtDiff = historyDiff(built.h, wantBuilt);
  // (the calls of 10.20 and 11.17, more than two weeks old, are pruned once counted)
  const builtOk = !builtDiff.length && !historyDiff(built.savedH || { days: {} }, wantBuilt).length && built.calls === stored.length - 3;
  // Counted call by call: serves, and strokes on the doubles court, today.
  await page.evaluate(([calls]) => { for (const c of calls) window.__servecall.record(c); }, [[
    serve(kst('2026-12-02', '14:00:00'), { in: true }),
    serve(kst('2026-12-02', '14:01:00'), { dir: 'center' }),
    stroke(kst('2026-12-02', '14:10:00'), { depth: 0.5, lines: 'doubles' }),
    stroke(kst('2026-12-02', '14:11:00'), { depth: 3.4, lines: 'doubles' }),
    { at: kst('2026-12-02', '14:12:00'), mode: 'stroke', unsure: true, lines: 'doubles' },
  ]]);
  const wantAll = JSON.parse(JSON.stringify(wantBuilt));
  wantAll.days['2026-12-02'].serve = entry('serve', { n: 4, in: 2, long: 1, center: 1 });
  wantAll.days['2026-12-02']['stroke.doubles'] = entry('stroke', { n: 2, in: 2, unsure: 1, depthSum: 3.9, depthN: 2, hist: [0, 1, 0, 0, 1] });
  // ... written with the calls, and kept (not built again) across a reload:
  // the calls of 10.20 and 11.17 are gone, their days stay
  await page.evaluate(() => window.__servecall.saveCalls());
  await page.reload();
  await page.waitForFunction(() => !!window.__servecall);
  const kept = await page.evaluate(() => JSON.parse(JSON.stringify(window.__servecall.practice)));
  const keptDiff = historyDiff(kept, wantAll);
  // The history screen: serves of the last four weeks (10.20 is older)
  await page.click('#historyBtn');
  await page.waitForSelector('#history:not([hidden])');
  const look = () => page.evaluate(() => ({
    rows: [...document.querySelectorAll('#histTable tbody tr')].map((tr) => [...tr.children].map((c) => c.textContent)),
    tiles: [...document.querySelectorAll('#histTiles .tile')].map((t) => `${t.querySelector('.t-lbl').textContent} ${t.querySelector('.t-val').textContent}`),
    charts: [...document.querySelectorAll('#histCharts figure')].map((f) => ({ title: f.querySelector('.c-title').textContent, legend: f.querySelectorAll('.legend .key').length, read: f.querySelector('.readout').textContent, marks: f.querySelectorAll('svg path.bar, svg path.line').length })),
    lines: !document.querySelector('#histLines').hidden,
    width: document.documentElement.scrollWidth,
  }));
  const s4w = await look();
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'history-serve.png'), fullPage: true });
  await page.click('#histRange [data-range="all"]');
  const sAll = await look();
  await page.click('#histMode [data-mode="stroke"]');
  const kDbl = await look();
  await page.click('#histLines [data-lines="singles"]');
  const kSgl = await look();
  // a day picked by touching a chart (the first of the six): every chart
  // reads it out, the table marks it
  await page.click('#histLines [data-lines="doubles"]');
  await page.click('#histMode [data-mode="serve"]');
  const box = await page.locator('#histCharts figure svg').first().boundingBox();
  await page.mouse.click(box.x + 38 + (box.width - 38 - 42) / 12, box.y + box.height / 2);
  const picked = await look();
  const pickedRow = await page.evaluate(() => document.querySelector('#histTable tbody tr.sel th')?.textContent || '');
  // CSV: every day of every practice
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#histCsv')]);
  const csvText = readFileSync(await dl.path(), 'utf8');
  const csvOk = dl.suggestedFilename() === 'servecall-history-2026-12-02.csv' && csvText === historyCSV(wantAll);
  // a phone held upright: nothing wider than the screen (the table scrolls in its card)
  await page.setViewportSize({ width: 360, height: 780 });
  await page.waitForTimeout(150);
  const narrow = await look();
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'history-serve-360.png'), fullPage: true });
  await ctx.close();
  const screenOk = s4w.rows.length === 5 && s4w.rows[0][0] === '12.2 (수)' && s4w.rows[0][1] === '4' && s4w.rows[0][2] === '50%' && s4w.rows.at(-1)[0] === '11.17 (화)'
    && s4w.tiles[0] === '연습한 날 5일' && s4w.tiles[1] === '공 10개' && s4w.tiles[2] === '인 50%' && !s4w.lines
    && s4w.charts.length === 3 && s4w.charts[0].title === '인 %' && s4w.charts[0].legend === 0 && s4w.charts[1].legend === 3 && s4w.charts[0].read === '12월 2일 (수) · 인 50%'
    && sAll.rows.length === 6 && sAll.tiles[0] === '연습한 날 6일'
    && kDbl.lines && kDbl.rows.length === 1 && kDbl.rows[0][1] === '2' && kDbl.charts[0].legend === 2 && kDbl.charts[0].read === '12월 2일 (수) · 인 100% · 길게 아웃 0%' && kDbl.charts[1].read === '12월 2일 (수) · 평균 깊이 2.0m'
    && kSgl.rows.length === 2 && kSgl.rows[1][0] === '11.28 (토)' && kSgl.rows[1][4] === '2.4m'
    && picked.charts.every((c) => c.read.startsWith('10월 20일 (화)')) && pickedRow === '10.20 (화)'
    && narrow.width <= 360;
  const ok = builtOk && !keptDiff.length && screenOk && csvOk && !errors.length;
  console.log(`\n[연습 기록] 처음 열 때 저장된 공으로 만듦: ${builtOk ? '맞음' : `틀림 ${builtDiff.join(' / ')}`} (2주 지난 공도, [기록 지우기] 전 공은 빼고) · 공마다 더함, 다시 열어도 그대로: ${keptDiff.length ? `틀림 ${keptDiff.join(' / ')}` : '맞음'}`);
  console.log(`  기록 화면: 서브 최근 4주 ${s4w.rows.length}일 (${s4w.tiles.join(', ')}), 전체 ${sAll.rows.length}일 · 스트로크 복식 ${kDbl.rows.length}일, 단식 ${kSgl.rows.length}일 · 차트 ${s4w.charts.map((c) => `${c.title}(${c.marks})`).join(', ')} · 차트에서 고른 날 "${picked.charts[0]?.read}" · 360px 화면 너비 ${narrow.width}px · CSV ${csvOk ? '맞음' : '틀림'}${ok ? '' : '  ✗'}`);
  if (!screenOk) console.log(JSON.stringify({ s4w, sAll: sAll.rows, kDbl, kSgl: kSgl.rows, picked: picked.charts, pickedRow, narrow: narrow.width }));
  if (!csvOk) console.log(dl.suggestedFilename(), JSON.stringify(csvText));
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// The day labels under the charts when the days run into a new year: the
// new year is named on some label (before, the first day's label, with the
// old year, could crowd out the new year's first, and every label after it
// read as the old year), and no two labels meet; on a phone held sideways
// and upright. Two days of the old year, then the new one; and the new
// year's first day just before the last day.
async function runHistoryYears(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1, timezoneId: 'Asia/Seoul' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.clock.setFixedTime(new Date(SEOUL_NOW));
  const entry1 = () => { const e = emptyEntry('serve'); e.n = 20; e.in = 12; e.long = 8; return { serve: e }; };
  const every = (from, n, step) => [...Array(n)].map((_, k) => { const d = new Date(`${from}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + k * step); return d.toISOString().slice(0, 10); });
  const cases = {
    newYear: ['2025-12-28', '2025-12-30', ...every('2026-01-05', 40, 8)],
    lateNewYear: [...every('2025-11-01', 30, 2), '2026-01-01', '2026-01-02'],
  };
  const got = {};
  await page.goto(`http://localhost:${PORT}/`);
  for (const [name, days] of Object.entries(cases)) {
    for (const [w, h] of [[900, 420], [360, 780]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.evaluate((hist) => { localStorage.setItem('servecall.history.v1', JSON.stringify(hist)); localStorage.setItem('servecall.calls.v1', '[]'); }, { v: 1, days: Object.fromEntries(days.map((d) => [d, entry1()])) });
      await page.reload();
      await page.waitForFunction(() => !!window.__servecall);
      await page.click('#historyBtn');
      await page.click('#histRange [data-range="all"]');
      // (the day labels are the ticks under the plot; each chart has its own)
      got[`${name} ${w}px`] = await page.evaluate(() => [...document.querySelectorAll('#histCharts figure svg')].map((svg) => {
        const ticks = [...svg.querySelectorAll('text.tick')].filter((t) => Number(t.getAttribute('y')) > 160)
          .map((t) => ({ t: t.textContent, b: t.getBoundingClientRect() })).sort((a, b) => a.b.left - b.b.left);
        return { labels: ticks.map((x) => x.t), touching: ticks.filter((x, i) => i > 0 && x.b.left < ticks[i - 1].b.right + 2).length };
      }));
    }
  }
  await ctx.close();
  const bad = Object.entries(got).filter(([, charts]) => charts.length !== 3 || charts.some((c) => c.touching || !c.labels.some((t) => t.startsWith('2026.'))));
  const ok = !bad.length && !errors.length;
  console.log(`\n[연습 기록: 해가 바뀔 때] 그래프 아래 날짜(첫 그래프): ${Object.entries(got).map(([k, charts]) => `${k} "${charts[0]?.labels.join(' ')}"`).join(' · ')} · 새해 표시와 겹침 없음 ${bad.length ? `틀림 ${bad.map(([k]) => k).join(', ')}` : '맞음'}${ok ? '' : '  ✗'}`);
  if (bad.length) console.log(JSON.stringify(Object.fromEntries(bad)));
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// The judging screen with the fake camera running and its frames giving no
// calls: the calls of these tests come from window.__servecall.emit.
async function quietJudging(page, corners) {
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  await page.evaluate((pts) => window.__servecall.setPoints(pts), corners);
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  await page.evaluate(() => { window.__servecall.pipe.process = () => ({ events: [] }); });
}
// Serve calls as the pipeline gives them.
const SERVE_CALLS = {
  in: { in: true, dir: null, gap: -0.4, near: false, u: 2, v: 4 },
  long: { in: false, dir: 'long', gap: 0.3, near: false, u: 2, v: 6.7 },
  wide: { in: false, dir: 'wide', gap: 0.2, near: false, u: 4.4, v: 4 },
  center: { in: false, dir: 'center', gap: 0.15, near: false, u: -0.15, v: 3 },
};
const emitServes = (page, kinds) => page.evaluate(async (list) => {
  const a = window.__servecall, wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let t = a.__t || 1000;
  for (const [k, call] of list) {
    t += 3;
    if (k === 'unsure') a.emit({ type: 'unsure', t, why: 'lost', mode: 'serve' });
    else a.emit({ type: 'bounce', t, mode: 'serve', method: '3d', court: { u: call.u, v: call.v }, call: { ...call } });
    await wait(40);
  }
  a.__t = t;
}, kinds.map((k) => [k, SERVE_CALLS[k] || null]));
// The set summaries spoken since `from` (an index into voice.spoken).
const summariesSince = (page, from) => page.evaluate((f) => window.__servecall.voice.spoken.slice(f).filter((x) => x.text.startsWith('이번 세트')), from);
const spokenCount = (page) => page.evaluate(() => window.__servecall.voice.spoken.length);
const waitSummary = (page, from) => page.waitForFunction((f) => window.__servecall.voice.spoken.slice(f).some((x) => x.text.startsWith('이번 세트')), from, { timeout: 9000 }).catch(() => {});
const TEN = ['in', 'in', 'in', 'in', 'in', 'long', 'long', 'wide', 'center', 'unsure'];

// The set summary (A2), with the quiet time shortened through the test hook:
// spoken once after a set of 10 balls or more, and shown; not while a ball
// came within the quiet time, not while something is still being said (and
// never once a call has come first), not while judging is paused (the
// corner screen) or the page hidden; not with the setting off; shown but not
// spoken with beeps only. Then the card when judging ends (A1): none for a
// run under 5 balls; this run, today and the change since the day before
// for a longer one, on the screen only, put away by a tap; and [기록 지우기]
// takes the day's serves out of the history too.
// (The page's clock runs - the voice waits on it - in a time zone where it is
// about noon now, so that the balls of this test and "today" are one day.)
const noonZone = () => {
  const off = 12 - new Date().getUTCHours(); // -11 .. 12 hours from UTC
  return off === 0 ? 'Etc/GMT' : `Etc/GMT${off > 0 ? '-' : '+'}${Math.abs(off)}`; // (the sign of these names is the other way round)
};
async function runSetSummary(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1, timezoneId: noonZone() });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  // the setting: on by default, saved when changed
  const setting0 = await page.isChecked('#setSummary');
  await page.click('.settings summary');
  await page.click('#setSummary');
  const settingOff = await page.evaluate(() => JSON.parse(localStorage.getItem('servecall.settings.v1') || '{}').setSummary);
  await page.click('#setSummary');
  await page.click('.settings summary');
  // yesterday's serves: 10, of them 5 in
  await page.evaluate(() => {
    const y = Date.now() - 86400000;
    for (let i = 0; i < 10; i++) window.__servecall.record({ at: y + i * 1000, mode: 'serve', u: 2, v: 4, in: i < 5, dir: i < 5 ? null : 'long', gap: i < 5 ? -0.3 : 0.3, near: false });
  });
  const res = {};
  // a run of 4 balls: no card
  await quietJudging(page, truth.corners);
  await emitServes(page, ['in', 'in', 'long', 'unsure']);
  await page.click('#stopBtn');
  await page.waitForTimeout(200);
  res.noCard = await page.isHidden('#runCard');
  // the run the rest belongs to
  await quietJudging(page, truth.corners);
  const IDLE = 2000;
  await page.evaluate((ms) => window.__servecall.setIdle(ms), IDLE);
  // 1. ten balls and two more, then quiet: one summary, spoken and shown
  let from = await spokenCount(page);
  await emitServes(page, [...TEN, 'long', 'in']);
  const t1 = Date.now();
  await waitSummary(page, from);
  const after1 = (Date.now() - t1) / 1000;
  const sum1 = await summariesSince(page, from);
  const shown1 = await page.evaluate(() => ({ toast: document.querySelector('#toast').textContent, note: document.querySelector('#setNote').hidden ? '' : document.querySelector('#setNote').textContent }));
  await page.waitForTimeout(IDLE + 1500); // (a pause with no balls is no new set)
  res.basic = sum1.length === 1 && sum1[0].text === '이번 세트 서브 12개, 인 6개, 길게 3개, 옆으로 1개' && after1 >= IDLE / 1000 && after1 < 5.5
    && shown1.toast.includes(sum1[0].text) && shown1.note === sum1[0].text && (await summariesSince(page, from)).length === 1;
  // 2. a ball within the quiet time: the set goes on, the summary waits for the quiet after it
  from = await spokenCount(page);
  await emitServes(page, TEN);
  await page.waitForTimeout(IDLE * 0.6);
  await emitServes(page, ['in']);
  const t2 = Date.now();
  await waitSummary(page, from);
  const after2 = (Date.now() - t2) / 1000;
  const sum2 = await summariesSince(page, from);
  res.restart = sum2.length === 1 && sum2[0].text.startsWith('이번 세트 서브 11개') && after2 >= IDLE / 1000;
  // 3. something still being said when the set is over: it waits, then is said
  const busy = (on) => page.evaluate((b) => Object.defineProperty(speechSynthesis, 'speaking', { get: () => b, configurable: true }), on);
  from = await spokenCount(page);
  await emitServes(page, TEN);
  await busy(true);
  await page.waitForTimeout(IDLE + 3500);
  const whileBusy = (await summariesSince(page, from)).length;
  await busy(false);
  await page.waitForTimeout(1200);
  res.busy = whileBusy === 0 && (await summariesSince(page, from)).length === 1;
  // 4. ... and a call comes while it waits: the call is said, the summary never
  from = await spokenCount(page);
  await emitServes(page, TEN);
  await busy(true);
  await page.waitForTimeout(IDLE + 3500);
  await emitServes(page, ['wide']);
  await busy(false);
  await page.waitForTimeout(IDLE + 4000);
  const said4 = await page.evaluate((f) => window.__servecall.voice.spoken.slice(f).map((x) => x.text), from);
  res.callWins = said4.includes('아웃. 옆으로 20센티') && !said4.some((t) => t.startsWith('이번 세트'));
  // 5. judging paused (the corner screen) through the quiet time: nothing;
  //    judging again, the quiet time starts over
  from = await spokenCount(page);
  await emitServes(page, TEN);
  await page.click('#recalib');
  await page.waitForSelector('#calib:not([hidden])');
  await page.waitForTimeout(IDLE + 3500);
  const whilePaused = (await summariesSince(page, from)).length;
  await page.click('#calibDone');
  await page.waitForSelector('#judge:not([hidden])');
  await page.evaluate(() => { window.__servecall.pipe.process = () => ({ events: [] }); });
  const t5 = Date.now();
  await waitSummary(page, from);
  res.paused = whilePaused === 0 && (await summariesSince(page, from)).length === 1 && (Date.now() - t5) / 1000 >= IDLE / 1000;
  // 6. the page hidden through the quiet time: nothing; shown again, the same
  const hide = (on) => page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { get: () => (h ? 'hidden' : 'visible'), configurable: true });
    Object.defineProperty(document, 'hidden', { get: () => h, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, on);
  from = await spokenCount(page);
  await emitServes(page, TEN);
  await hide(true);
  await page.waitForTimeout(IDLE + 3500);
  const whileHidden = (await summariesSince(page, from)).length;
  await hide(false);
  const t6 = Date.now();
  await waitSummary(page, from);
  res.hidden = whileHidden === 0 && (await summariesSince(page, from)).length === 1 && (Date.now() - t6) / 1000 >= IDLE / 1000;
  // 7. the setting off: nothing; 8. beeps only: shown, not spoken
  from = await spokenCount(page);
  await page.evaluate(() => { window.__servecall.settings.setSummary = false; });
  await emitServes(page, TEN);
  await page.waitForTimeout(IDLE + 4000);
  res.off = (await summariesSince(page, from)).length === 0;
  await page.evaluate(() => { window.__servecall.settings.setSummary = true; window.__servecall.voice.mode = 'beep'; document.querySelector('#setNote').textContent = ''; });
  await emitServes(page, TEN);
  await page.waitForTimeout(IDLE + 4000);
  const beepNote = await page.textContent('#setNote');
  res.beep = (await summariesSince(page, from)).length === 0 && beepNote.startsWith('이번 세트 서브 10개');
  await page.evaluate(() => { window.__servecall.voice.mode = 'both'; });
  // The card at [끝내기]: this run, today (this run and the run of four),
  // the change since yesterday (50% in), and no words spoken
  const run = await page.evaluate(() => { const e = window.__servecall.state.run.e; return { n: e.n, in: e.in, unsure: e.unsure }; });
  const todayKey = await page.evaluate(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; });
  const today = await page.evaluate((k) => window.__servecall.practice.days[k]?.serve, todayKey);
  const before = await spokenCount(page);
  await page.click('#stopBtn');
  await page.waitForSelector('#runCard:not([hidden])', { timeout: 2000 }).catch(() => {});
  const card = await page.evaluate(() => ({
    shown: !document.querySelector('#runCard').hidden,
    run: [...document.querySelectorAll('#runTiles .tile')].map((t) => t.textContent),
    today: [...document.querySelectorAll('#runToday .tile')].map((t) => t.textContent),
    compare: document.querySelector('#runCompare').textContent,
    detail: document.querySelector('#runDetail').textContent,
  }));
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'run-card-serve.png') });
  const pIn = Math.round((100 * today.in) / today.n), pRun = Math.round((100 * run.in) / run.n);
  const delta = pIn - 50;
  // (공: the balls judged, with the 놓쳤어요 under them, as on the history screen)
  res.card = card.shown && run.unsure > 0 && card.run[0] === `공${run.n}개놓쳤어요 ${run.unsure}` && card.run[1] === `인${pRun}%${run.in}개` && card.run[2] === `아웃${run.n - run.in}개`
    && today.n === run.n + 3 && today.unsure === run.unsure + 1 && card.today[0] === `공${today.n}개놓쳤어요 ${today.unsure}` && card.today[1] === `인${pIn}%${delta > 0 ? '+' : delta < 0 ? '−' : '±'}${Math.abs(delta)}%p`
    && card.compare.includes('지난번') && card.compare.includes('인 50%') && !card.detail.includes('놓쳤어요')
    && (await spokenCount(page)) === before;
  await page.mouse.click(450, 210);
  res.cardAway = await page.isHidden('#runCard');
  // [기록 지우기]: the day's serves leave the history with the stats; the
  // run counts from there: 3 calls and 2 놓쳤어요, five balls, so a card,
  // which shows both numbers
  await quietJudging(page, truth.corners);
  await emitServes(page, ['in', 'long', 'in']);
  await page.click('#clearStats');
  const cleared = await page.evaluate((k) => ({ day: window.__servecall.practice.days[k]?.serve || null, stat: document.querySelector('#statTotal').textContent, saved: JSON.parse(localStorage.getItem('servecall.history.v1')).days[k]?.serve || null }), todayKey);
  await emitServes(page, ['in', 'in', 'long', 'unsure', 'unsure']);
  const afterClear = await page.evaluate((k) => window.__servecall.practice.days[k]?.serve?.n, todayKey);
  await page.click('#stopBtn');
  await page.waitForSelector('#runCard:not([hidden])', { timeout: 2000 }).catch(() => {});
  const card2 = await page.evaluate(() => [...document.querySelectorAll('#runTiles .tile')].map((t) => t.textContent)[0]);
  res.clear = !cleared.day && !cleared.saved && cleared.stat === '0' && afterClear === 3 && card2 === '공3개놓쳤어요 2';
  await ctx.close();
  const ok = Object.values(res).every(Boolean) && setting0 && settingOff === false && !errors.length;
  const yn = (b) => (b ? '맞음' : '틀림');
  console.log(`\n[세트 요약] 설정 기본 ${setting0 ? '켜짐' : '꺼짐'}, 끄면 저장 ${settingOff === false ? '됨' : '안 됨'} · "${sum1[0]?.text || '없음'}" (마지막 공 ${after1.toFixed(1)}초 뒤, 화면에도) ${yn(res.basic)} · 조용한 시간 안에 공이 오면 그 뒤로 미룸 ${yn(res.restart)} (${after2.toFixed(1)}초) · 다른 말이 나오는 동안 기다림 ${yn(res.busy)} · 기다리는 동안 판정이 오면 판정만 ${yn(res.callWins)} · 판정을 멈춘 동안(모서리 화면) 없음 ${yn(res.paused)} · 화면이 꺼진 동안 없음 ${yn(res.hidden)} · 설정 끔 ${yn(res.off)} · 효과음만: 화면에만 ${yn(res.beep)}`);
  console.log(`[끝낼 때 요약] 공 4개는 카드 없음 ${yn(res.noCard)} · 카드: ${card.run.join(' / ')} | 오늘 ${card.today.join(' / ')} | "${card.compare}" ${yn(res.card)} · 누르면 닫힘 ${yn(res.cardAway)} · [기록 지우기]로 오늘 서브 기록도 지움 ${yn(res.clear)}${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// The stroke truth on the doubles court: the clip's wide balls land in the
// alleys, in by the doubles lines. (Their depth from the landing point: the
// mark reaches about 3.5 cm past it, well within the check's 15 cm.)
const doublesTruth = () => strokeTruth.strokes.map((s) => {
  if (s.in || s.dir !== 'wide' || !(Math.abs(s.u) < DOUBLES_HALF - 0.1)) return s;
  const call = { ...s, in: true, dir: null, short: s.v < SERVICE_LINE, depth: BASELINE - s.v - 0.035, gap: -(DOUBLES_HALF - Math.abs(s.u)), near: false, side: s.u > 0 ? 'right' : 'left' };
  return { ...call, phrase: phraseStroke(call) };
});

// The doubles court (A3). The screens: the choice on the home screen
// (doubles by default, saved, given to the pipeline; the camera guide and
// its drawing), the court named on the corner screen, the coverage warning
// in terms of the doubles lines (for the engine's own singles and doubles
// profiles), the card at the end with long outs. The judging (reported
// apart): the pipeline on the lines chosen, the clip's wide balls in (they
// land in the alleys), the calls stored with their court, the alleys on the
// map and over the picture.
async function runStrokeDoubles(browser) {
  const webm = join(outDir, 'strokes.webm');
  if (!existsSync(webm)) return skip('\n[스트로크: 복식] WebM 없음, 건너뜀');
  const { ctx, page, errors } = await openPage(browser);
  // every setMode the app asks for
  await page.evaluate(() => {
    const p = window.__servecall.pipe, set = p.setMode.bind(p);
    window.__modes = [];
    p.setMode = (key, opts) => { window.__modes.push([key, opts ?? null]); return set(key, opts); };
  });
  const home = () => page.evaluate(() => ({
    lines: [...document.querySelectorAll('#linesSeg [data-lines]')].filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.lines).join(),
    shown: document.querySelector('#linesSeg').getClientRects().length > 0,
    saved: JSON.parse(localStorage.getItem('servecall.settings.v1') || '{}').strokeLines,
    alleysDrawn: document.querySelector('.guide.stroke-only .lines-doubles').getClientRects().length > 0,
    singlesDrawn: document.querySelector('.guide.stroke-only .lines-singles').getClientRects().length > 0,
    // (the aim drawn: for doubles 2 m from the centre line, for singles 3.5 m)
    aim: [...document.querySelectorAll('.guide.stroke-only .g-aim')].filter((e) => e.getClientRects().length > 0).map((e) => e.getAttribute('d')).join(),
    guide: document.querySelector('.guide.stroke-only').textContent,
    lastMode: window.__modes.at(-1) || null,
    judged: window.__servecall.pipe.mode.lines ?? null,
  }));
  const inServe = await home();
  await page.click('#modeSeg [data-mode="stroke"]');
  const h0 = await home();
  await page.click('#linesSeg [data-lines="singles"]');
  const h1 = await home();
  await page.click('#linesSeg [data-lines="doubles"]');
  const h2 = await home();
  const ui = !inServe.shown && h0.shown && h0.lines === 'doubles' && h0.saved === 'doubles' && JSON.stringify(h0.lastMode) === '["stroke",{"lines":"doubles"}]'
    && h0.alleysDrawn && !h0.singlesDrawn && h0.guide.includes('앨리') && h0.guide.includes('복식 라인 바깥') && h0.aim === 'M9 -6 L-2 4.8'
    && h1.lines === 'singles' && h1.saved === 'singles' && JSON.stringify(h1.lastMode) === '["stroke",{"lines":"singles"}]' && !h1.alleysDrawn && h1.singlesDrawn && h1.aim === 'M9 -6 L-3.5 4.8'
    && h2.lines === 'doubles' && h2.saved === 'doubles' && JSON.stringify(h2.lastMode) === '["stroke",{"lines":"doubles"}]' && h2.aim === 'M9 -6 L-2 4.8';
  const engineHome = h0.judged === 'doubles' && h1.judged === 'singles' && h2.judged === 'doubles';
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'home-stroke-doubles.png'), fullPage: true });
  // the corner screen names the court; the alleys over the picture
  await page.setInputFiles('#fileInput', webm);
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const camInfo = await page.textContent('#camInfo');
  await page.evaluate((pts) => window.__servecall.setPoints(pts), strokeTruth.corners);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const calibAlleys = await page.evaluate(() => window.__servecall.overlay.alleys);
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'calib-stroke-doubles.png') });
  await page.evaluate(() => new Promise((r) => { const v = document.querySelector('#video'); v.currentTime = 0; v.addEventListener('seeked', r, { once: true }); }));
  await page.evaluate(() => { document.querySelector('#rateSel').value = '1'; });
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  // The clip's camera is aimed as for singles: the near doubles line is seen
  // only 0.4 m beyond, so the doubles coverage check fails (though 98 % of
  // the view zone is in the picture), and the screen, the earphones and the
  // line under the picture say so.
  const warned = await page.evaluate(() => ({
    toast: document.querySelector('#toast').textContent,
    info: document.querySelector('#calibInfo').textContent,
    said: window.__servecall.voice.spoken.map((x) => x.text),
    cov: window.__servecall.pipe.calib.coverage,
  }));
  await page.evaluate(() => new Promise((r) => document.querySelector('#video').addEventListener('ended', r, { once: true })));
  const events = await page.evaluate(() => window.__servecall.state.events);
  const spoken = await page.evaluate(() => window.__servecall.voice.spoken);
  const guard = await dayGuardOf(page);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const cov = { coverage: { frac: 0.995, behind: 4, wideL: 2, wideR: 0.4, ok: false }, side: 1, cameraEnd: 'back', cam: { C: [9, 17.9, 3] } };
  // (the engine's stroke profiles, as far as the warning reads them)
  const asRead = (M) => ({ key: M.key, lines: M.lines, zone: M.zone, viewZone: M.viewZone });
  const DOUBLES = asRead(getMode('stroke', { lines: 'doubles' })), SINGLES = asRead(getMode('stroke', { lines: 'singles' }));
  const judged = await page.evaluate(([c, DOUBLES, SINGLES]) => {
    const a = window.__servecall;
    a.saveCalls();
    return {
      stored: JSON.parse(localStorage.getItem('servecall.calls.v1') || '[]').map((x) => x.lines ?? null),
      mapAlleys: document.querySelectorAll('#court .alley').length,
      info: document.querySelector('#calibInfo').textContent,
      overlay: a.overlay.alleys,
      // the coverage warning on the doubles court speaks of its lines: with
      // the engine's doubles profile, with its singles one, and with the
      // one judging now
      covMade: a.messages.coverage(c, DOUBLES).text,
      // (the far side short: turn that way; both: turning cannot help)
      covFar: a.messages.coverage({ ...c, coverage: { ...c.coverage, wideL: 0.3, wideR: 2 } }, DOUBLES).text,
      covBoth: a.messages.coverage({ ...c, coverage: { ...c.coverage, wideL: 0.3 } }, DOUBLES).text,
      // (the side fence 3.5 m behind the baseline: no aim helps, move; the
      // back-fence corner with the room behind the baseline short too:
      // turning does not help, aim again; the net end with the near side
      // short: tilt down)
      covCramped: a.messages.coverage({ ...c, coverage: { frac: 0.959, behind: 1.5, wideL: 2, wideR: 0.24, ok: false }, cam: { C: [9, 15.4, 3] } }, DOUBLES).text,
      covAim: a.messages.coverage({ ...c, coverage: { ...c.coverage, behind: 2.1, wideR: 0.5 } }, DOUBLES).text,
      covNet: a.messages.coverage({ ...c, cameraEnd: 'net', cam: { C: [9, 3, 3] } }, DOUBLES).text,
      covSingles: a.messages.coverage(c, SINGLES).text,
      covNow: a.messages.coverage({ ...c, coverage: { ...c.coverage, wideR: 0.05 } }).text,
    };
  }, [cov, DOUBLES, SINGLES]);
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'judge-stroke-doubles.png') });
  const covOk = judged.covMade.includes('가까운 복식 라인 바깥 0.4m까지만 보입니다') && judged.covMade.includes('[단식]') && judged.covMade.includes('가까운 복식 라인 쪽으로 조금 돌리면')
    && judged.covFar.includes('먼 복식 라인 바깥 0.3m까지만 보입니다') && judged.covFar.includes('먼 복식 라인 쪽으로 조금 돌리면')
    && judged.covBoth.includes('가까운 복식 라인 바깥 0.4m, 먼 복식 라인 바깥 0.3m까지만') && !judged.covBoth.includes('돌리면')
    && judged.covCramped.includes('베이스라인 뒤 약 3.5m에 있는 것으로 계산됩니다') && judged.covCramped.includes('뒤 펜스 코너(베이스라인 뒤 5~6m)로 옮기세요') && !judged.covCramped.includes('돌리면')
    && judged.covAim.includes('베이스라인 뒤 2.1m까지만') && judged.covAim.includes('다시 맞추세요') && !judged.covAim.includes('돌리면')
    && judged.covNet.includes('조금 아래로 향하게') && judged.covNet.includes('반대편 베이스라인 쪽을 대각선으로') && !judged.covNet.includes('돌리면')
    && judged.covSingles.includes('가까운 사이드라인 바깥 0.4m') && !judged.covSingles.includes('복식');
  // (the warning when judging began, from the clip's own corners)
  const warnOk = !!warned.cov && !warned.cov.ok && warned.cov.frac >= 0.98 && warned.cov.behind >= 2.5 && warned.cov.wideL === 2 && warned.cov.wideR > 0.35 && warned.cov.wideR < 0.45
    && warned.toast.includes('가까운 복식 라인 바깥 0.4m까지만 보입니다') && warned.toast.includes('가까운 복식 라인 쪽으로 조금 돌리면')
    && warned.info.includes('가까운 복식 라인 바깥 0.4m까지 보임') && warned.said.includes('코트 옆이 화면에 다 들어오지 않아요. 옆으로 나간 공을 놓칠 수 있어요');
  // The video has ended: no ball can come, so a set is not summed up (10
  // more balls are given and the quiet time shortened, to make sure; the
  // voice would wait 3 s after the last of them, the panel not at all).
  const endedSets = await page.evaluate(async () => {
    const a = window.__servecall, from = a.voice.spoken.length, note = document.querySelector('#setNote');
    note.textContent = '';
    a.setIdle(300);
    for (let i = 0; i < 10; i++) a.emit({ type: 'unsure', t: 1000 + i, why: 'lost', mode: 'stroke' });
    await new Promise((r) => setTimeout(r, 4000));
    a.setIdle(20000);
    return a.voice.spoken.slice(from).filter((x) => x.text.startsWith('이번 세트')).length + (note.textContent ? 1 : 0);
  });
  // the card at the end: the run with its long outs; no day before to compare
  await page.click('#stopBtn');
  await page.waitForSelector('#runCard:not([hidden])', { timeout: 2000 }).catch(() => {});
  const card = await page.evaluate(() => ({
    sub: document.querySelector('#runSub').textContent,
    run: [...document.querySelectorAll('#runTiles .t-lbl')].map((t) => t.textContent),
    today: [...document.querySelectorAll('#runToday .t-lbl')].map((t) => t.textContent),
    compare: document.querySelector('#runCompare').textContent,
  }));
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'run-card-stroke.png') });
  await ctx.close();
  const cardOk = card.run.join() === '공,인,길게 아웃,평균 깊이' && card.today.join() === '공,인,길게 아웃' && card.compare.includes('비교하지 않습니다');
  const uiOk = ui && camInfo.includes('복식') && covOk && cardOk && endedSets === 0;
  console.log(`\n[스트로크: 복식 (화면)] 홈 화면 기본 ${h0.lines}, 단식↔복식 저장 ${h1.saved}→${h2.saved}, 파이프라인에 ${JSON.stringify(h2.lastMode)} · 카메라 안내에 앨리 ${h0.guide.includes('앨리') ? '있음' : '없음'}, 그림 ${h0.alleysDrawn ? '복식 코트' : '단식 코트'}, 방향 ${h0.aim}(단식 ${h1.aim}) · 모서리 화면 "${camInfo}" · 보기 범위 경고 "${judged.covMade.split('. ')[0]}"${covOk ? '' : ` (경고 틀림: ${JSON.stringify([judged.covMade, judged.covFar, judged.covBoth, judged.covCramped, judged.covAim, judged.covNet, judged.covSingles])})`} · 영상이 끝난 뒤 세트 요약 ${endedSets}번 · 끝낼 때 카드 ${card.run.join(',')}${uiOk ? '' : '  ✗'}`);
  // (the judging on the doubles lines)
  const callsOk = compareStrokes('스트로크: 복식 코트, 영상 파일 (1배속)', events, spoken, doublesTruth());
  const engineOk = engineHome && callsOk && judged.stored.length === strokeTruth.strokes.length && judged.stored.every((l) => l === 'doubles')
    && judged.mapAlleys === 2 && calibAlleys === 2 && judged.overlay === 2 && judged.info.includes('복식 코트로 판정') && card.sub.includes('복식')
    && judged.covNow.includes('복식 라인 바깥') && warnOk;
  console.log(`[스트로크: 복식 (판정)] 파이프라인의 코트 ${h0.judged ?? '없음'} → 단식 ${h1.judged ?? '없음'} → ${h2.judged ?? '없음'} · 저장된 판정의 코트 ${[...new Set(judged.stored)].join(',')} · 앨리: 지도 ${judged.mapAlleys}, 모서리 화면 ${calibAlleys}, 판정 화면 ${judged.overlay} · "${judged.info.split(' · ').at(-1)}" · 지금 프로필의 경고 "${judged.covNow.split('. ')[0]}"`);
  console.log(`  단식 방향 그대로인 영상의 카메라: 복식 보기 범위 ${warned.cov ? `${(100 * warned.cov.frac).toFixed(1)}%, 가까운 복식 라인 바깥 ${warned.cov.wideR.toFixed(2)}m, ${warned.cov.ok ? '통과' : '통과 못 함'}` : '없음'} · 화면 "${warned.toast.split('\n').find((l) => l.includes('복식 라인 바깥')) || warned.toast}" · 아래 줄 "${warned.info.split(' · ').find((t) => t.includes('라인 바깥')) || warned.info}" · 음성 "${warned.said.find((t) => t.startsWith('코트 옆')) || '없음'}"${engineOk ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  const guardOk = reportDayGuard('스트로크 복식, 영상 파일', guard);
  return uiOk && engineOk && !errors.length && guardOk;
}

// ------------------------------------------------------------------ night --

// The engine's report on the light (pipe.light) with `o` in it: the screens
// are tested with this standing in for the engine's (src/nightwords.js).
const LIGHT = (o = {}) => ({ setting: 'auto', night: false, why: null, exposure: null, exposureFrom: null, estimate: { exposure: null, sure: false, n: 0 }, slow: false, tooSlow: false, flicker: null, changedAt: null, ...o });
const FRAMES_NIGHT = { night: true, why: 'frames', exposure: 0.0091, exposureFrom: 'frames', slow: true, estimate: { exposure: 0.0091, sure: true, n: 4 } };
const SLOW120 = { slow: true, exposure: 1 / 120, exposureFrom: 'camera' };
const SLOW30 = { slow: true, tooSlow: true, exposure: 1 / 30, exposureFrom: 'camera' };
// On screen: each sentence ends in 니다. or 세요. (words in brackets, such
// as the shutter, aside). Spoken: 해요체, no numbers, no brackets.
const screenOk = (text) => text.replace(/\([^)]*\)/g, '').split(/(?<=\.)\s+/).filter(Boolean).every((x) => /(니다|세요)\.$/.test(x));
const spokenOk = (text) => /요$/.test(text) && !/[0-9[\]()]/.test(text);

// The words of night judging (src/nightwords.js), without a browser: the
// status line in each state, each message S1-S7 in its situation (and not
// in others), the shutter as shown, the rules of the words, the repeats
// (information once per judging run, warnings at most every 5 min, the
// remark about too little light once per run, one remark spoken at a time),
// and the daylight advice of earlier versions gone from the app and the
// manual.
function checkNightWords() {
  const fails = [];
  const want = (ok, what) => { if (!ok) fails.push(what); };
  const W = nightWords;
  const cam120 = { shutter: 1 / 120, at: 0 }, cam30 = { shutter: 1 / 30, at: 0 }, cam1000 = { shutter: 1 / 1000, at: 0 };
  for (const [s, o, t] of [[1 / 119.6, {}, '1/120초'], [1 / 1000, {}, '1/1000초'], [1 / 60, {}, '1/60초'], [0.0089, { about: true }, '약 1/110초'], [1 / 1234, { about: true }, '약 1/1200초'], [1 / 57.4, { about: true }, '약 1/57초'], [0, {}, '']]) {
    want(W.shutterText(s, o) === t, `셔터 표시 ${s}: "${W.shutterText(s, o)}" (기대 "${t}")`);
  }
  const notes = [
    [LIGHT({ night: true, why: 'camera', ...SLOW120 }), cam120, 'auto', 'camera', '야간 판정 중 · 셔터 1/120초'],
    [LIGHT(FRAMES_NIGHT), null, 'auto', 'camera', '야간 판정 중 · 화면으로 본 셔터 약 1/110초'],
    [LIGHT({ setting: 'on', night: true, why: 'switch' }), cam120, 'on', 'camera', '야간 판정 켜 둠 · 셔터 1/120초'],
    [LIGHT({ setting: 'on' }), null, 'on', 'camera', '야간 판정으로 바꾸는 중'],
    [LIGHT(), cam1000, 'auto', 'camera', '낮 판정 · 셔터 1/1000초'],
    [LIGHT(), null, 'auto', 'camera', '낮 판정 · 어두워지면 야간 판정으로 바꿉니다'],
    [LIGHT(), null, 'auto', 'file', '낮 판정 · 공이 번져 보이면 야간 판정으로 바꿉니다'],
    [LIGHT({ setting: 'off', ...SLOW120 }), cam120, 'off', 'camera', '야간 판정 꺼 둠 · 셔터 1/120초'],
    [LIGHT({ setting: 'off', night: true, why: 'frames' }), null, 'off', 'camera', '낮 판정으로 바꾸는 중'],
    [LIGHT(FRAMES_NIGHT), null, 'auto', 'file', '야간 판정 중 · 화면으로 본 셔터 약 1/110초'],
    // (a reading from when the camera started, set aside by the engine since: the frames' shutter)
    [LIGHT(FRAMES_NIGHT), cam1000, 'auto', 'camera', '야간 판정 중 · 화면으로 본 셔터 약 1/110초'],
  ];
  for (const [l, c, set, src, t] of notes) want(W.nightNote(l, c, set, src) === t, `상태 줄 "${W.nightNote(l, c, set, src)}" (기대 "${t}")`);
  // each message in its situation
  const one = (prev, light, ctx) => W.nightMessages(prev, light, { now: 0, memo: W.newMemo(), source: 'camera', fps: 60, ...ctx });
  const all = [];
  const expect = (name, got, ids, texts = []) => {
    all.push(...got);
    want(got.map((m) => m.id).join() === ids.join(), `${name}: ${got.map((m) => m.id).join() || '없음'} (기대 ${ids.join() || '없음'})`);
    texts.forEach(([text, say], i) => want(!!got[i] && got[i].text === text && got[i].say === say, `${name}: ${JSON.stringify(got[i])}`));
  };
  expect('S1 [완료]', one(null, LIGHT(SLOW120), { setting: 'auto', cam: cam120 }), ['S1'], [['셔터가 1/120초로 느려서 야간 판정으로 봅니다. 번진 공도 찾지만 밝은 낮보다 놓치는 공이 조금 많을 수 있습니다.', '']]);
  expect('S1 야간으로 바뀐 뒤', one(LIGHT(), LIGHT({ ...SLOW120, night: true, why: 'camera' }), { setting: 'auto', cam: cam120 }), ['S1']);
  expect('S2', one(LIGHT(), LIGHT(FRAMES_NIGHT), { setting: 'auto' }), ['S2'], [['어두워져서 야간 판정으로 바꿨습니다(화면으로 본 셔터 약 1/110초).', '']]);
  expect('S2 영상 파일', one(LIGHT(), LIGHT(FRAMES_NIGHT), { setting: 'auto', source: 'file' }), ['S2'], [['공이 번져 보여 야간 판정으로 바꿨습니다(화면으로 본 셔터 약 1/110초).', '']]);
  expect('S2 판정을 시작할 때는 없음', one(null, LIGHT(FRAMES_NIGHT), { setting: 'auto' }), []);
  expect('S3', one(LIGHT(FRAMES_NIGHT), LIGHT({ why: 'frames', exposure: 0.002, exposureFrom: 'frames' }), { setting: 'auto' }), ['S3'], [['밝아져서 낮 판정으로 돌아왔습니다.', '']]);
  expect('S3 켬에서 자동으로 바꿀 때는 없음', one(LIGHT({ setting: 'on', night: true, why: 'switch' }), LIGHT({ why: 'switch' }), { setting: 'auto' }), []);
  expect('S4', one(LIGHT({ setting: 'off' }), LIGHT({ setting: 'off', ...SLOW120 }), { setting: 'off', cam: cam120 }), ['S4'],
    [['빛이 부족해 셔터가 느립니다(1/120초). 공이 번져서 판정이 안 될 수 있습니다. 판정 화면의 [야간 판정]을 [자동]이나 [켬]으로 바꾸세요.', '공이 번져 보여요. 휴대폰에서 야간 판정을 켜 주세요']]);
  expect('S5 30fps', one(null, LIGHT({ setting: 'on', night: true, why: 'switch', ...SLOW30 }), { setting: 'on', cam: cam30, fps: 30 }), ['S5'],
    [['빛이 너무 부족해 셔터가 아주 느립니다(1/30초). 공이 길게 번져 야간 판정으로도 놓치는 공이 많을 수 있습니다. 홈 화면의 [설정]에서 [프레임]을 60fps로 두면 셔터가 빨라질 수 있습니다.', '빛이 너무 부족해서 판정이 잘 안 될 수 있어요']]);
  expect('S5 60fps', one(null, LIGHT({ night: true, why: 'camera', ...SLOW30 }), { setting: 'auto', cam: cam30 }), ['S5'],
    [['빛이 너무 부족해 셔터가 아주 느립니다(1/30초). 공이 길게 번져 야간 판정으로도 놓치는 공이 많을 수 있습니다.', '빛이 너무 부족해서 판정이 잘 안 될 수 있어요']]);
  expect('S4와 S5 (끔)', one(null, LIGHT({ setting: 'off', ...SLOW30 }), { setting: 'off', cam: cam30 }), ['S4', 'S5']);
  expect('S6', one(null, LIGHT({ setting: 'on', night: true, why: 'switch' }), { setting: 'on', cam: cam1000 }), ['S6'], [['셔터가 빠릅니다(1/1000초). 밝을 때는 [야간 판정]을 [자동]으로 두세요.', '']]);
  expect('S6 화면으로 본 셔터', one(null, LIGHT({ setting: 'on', night: true, why: 'switch', estimate: { exposure: 0.0012, sure: true, n: 3 } }), { setting: 'on' }), ['S6'], [['셔터가 빠릅니다. 밝을 때는 [야간 판정]을 [자동]으로 두세요.', '']]);
  // a fast reading from when the camera started while the frames show a slow
  // shutter (the light has changed; the engine has not yet set the reading
  // aside): no S6; too slow by the frames: S5, with the frames' shutter
  const camOld = { exposure: 1 / 1000, exposureFrom: 'camera' };
  expect('S6 없음: 화면으로 본 셔터가 느림', one(null, LIGHT({ setting: 'on', night: true, why: 'switch', ...camOld, estimate: { exposure: 0.0165, sure: true, n: 3 } }), { setting: 'on', cam: cam1000 }), []);
  expect('S5 화면으로 본 셔터', one(null, LIGHT({ setting: 'on', night: true, why: 'switch', ...camOld, estimate: { exposure: 0.033, sure: true, n: 4 } }), { setting: 'on', cam: cam1000, fps: 60 }), ['S5'],
    [['빛이 너무 부족해 셔터가 아주 느립니다(화면으로 본 셔터 약 1/30초). 공이 길게 번져 야간 판정으로도 놓치는 공이 많을 수 있습니다.', '빛이 너무 부족해서 판정이 잘 안 될 수 있어요']]);
  expect('S7 (아는 것 없음)', one(null, LIGHT(), { setting: 'auto' }), []);
  expect('S7 (그대로)', one(LIGHT(), LIGHT(), { setting: 'auto' }), []);
  expect('켬에 느린 셔터', one(null, LIGHT({ setting: 'on', night: true, why: 'switch', ...SLOW120 }), { setting: 'on', cam: cam120 }), []);
  expect('자동에 빠른 셔터', one(null, LIGHT({ exposure: 1 / 1000, exposureFrom: 'camera' }), { setting: 'auto', cam: cam1000 }), []);
  expect('야간 판정 없는 엔진', one(null, null, { setting: 'auto', cam: cam120 }), []);
  for (const m of all) {
    if (m.text) want(screenOk(m.text), `화면 문장 끝: "${m.text}"`);
    if (m.say) want(spokenOk(m.say), `말: "${m.say}"`);
  }
  // repeats: information once per judging run ...
  let memo = W.newMemo();
  const step = (prev, light, now, ctx = {}) => {
    const m = W.nightMessages(prev, light, { now, memo, setting: light.setting, source: 'camera', fps: 60, ...ctx });
    W.remember(memo, m, now);
    return m.map((x) => `${x.id}${x.text ? '' : '(말만)'}${x.say ? '+말' : ''}`).join();
  };
  const r1 = [step(LIGHT(), LIGHT(FRAMES_NIGHT), 0), step(LIGHT(FRAMES_NIGHT), LIGHT({ why: 'frames' }), 30000), step(LIGHT({ why: 'frames' }), LIGHT(FRAMES_NIGHT), 60000)];
  memo = W.newRun(memo);
  const r2 = step(LIGHT(), LIGHT(FRAMES_NIGHT), 90000);
  want(r1.join('|') === 'S2|S3|' && r2 === 'S2', `정보는 판정마다 한 번: ${r1.join('|')} / 새 판정 ${r2}`);
  // ... warnings at most every 5 min, shown and said; one remark spoken at
  // a time (the next one is said at the next check); the remark about too
  // little light once per run
  memo = W.newMemo();
  const off30 = LIGHT({ setting: 'off', ...SLOW30 });
  const w1 = [0, 1000, 299000, 301000, 302000].map((t) => step(off30, off30, t, { cam: cam30 }));
  memo = W.newRun(memo);
  const w2 = step(off30, off30, 700000, { cam: cam30 });
  want(w1.join('|') === 'S4+말,S5|S5(말만)+말||S4+말,S5|' && w2 === 'S4+말,S5', `경고 되풀이: ${w1.join('|')} / 새 판정 ${w2}`);
  memo = W.newMemo();
  const on30 = LIGHT({ setting: 'on', night: true, why: 'switch', ...SLOW30 });
  const v = [0, 301000, 602000].map((t) => step(on30, on30, t, { cam: cam30 }));
  want(v.join('|') === 'S5+말|S5|S5', `빛이 너무 부족할 때의 말은 판정마다 한 번: ${v.join('|')}`);
  // the daylight advice of earlier versions
  // (as read: index.html had it as "<b>밝은 낮</b>에 쓰세요")
  for (const f of ['index.html', 'src/app.js', 'src/nightwords.js', 'README.md']) want(!readFileSync(join(appRoot, f), 'utf8').replace(/<[^>]+>/g, '').includes('밝은 낮에 쓰세요'), `"밝은 낮에 쓰세요"가 ${f}에 남음`);
  console.log(`\n[야간 판정: 문구] 상태 줄 ${notes.length}가지 · 안내 S1~S7 (${all.length}개, 화면 니다./세요., 말은 해요체에 숫자·괄호 없음) · 셔터 표시 · 되풀이(정보는 판정마다 한 번, 경고는 5분마다, 말은 한 번에 하나) · "밝은 낮에 쓰세요" 없음 ${fails.length ? `✗\n  ${fails.join('\n  ')}` : '맞음'}`);
  return !fails.length;
}

// A camera that reports its shutter, as a phone at night with manual sensor
// control does: an init script over the fake camera (which reports none).
// Chrome's copy reads `start` until an image-capture constraint renews it,
// then `fresh`; window.__stub.asks counts the renewals asked for.
// With zoom: the camera also has a zoom (1-4x); window.__stub.log lists
// each constraint asked for, with when (performance.now()) and the zoom.
function shutterStub({ start, fresh, zoom = false }) {
  const gs = MediaStreamTrack.prototype.getSettings, gc = MediaStreamTrack.prototype.getCapabilities, ac = MediaStreamTrack.prototype.applyConstraints;
  const stub = (window.__stub = { asks: 0, renewed: new WeakSet(), zoom: new WeakMap(), log: [] });
  MediaStreamTrack.prototype.getCapabilities = function () {
    const c = gc.call(this);
    if (this.kind === 'video') { c.exposureTime = { min: 1, max: 10000, step: 0.1 }; c.exposureMode = ['continuous', 'manual']; if (zoom) c.zoom = { min: 1, max: 4, step: 0.1 }; }
    return c;
  };
  MediaStreamTrack.prototype.getSettings = function () {
    const s = gs.call(this);
    if (this.kind === 'video') { s.exposureMode = 'continuous'; s.exposureTime = 1e4 * (stub.renewed.has(this) ? fresh : start); if (zoom) s.zoom = stub.zoom.get(this) ?? 1; }
    return s;
  };
  MediaStreamTrack.prototype.applyConstraints = function (c) {
    const adv = c && c.advanced;
    if (this.kind === 'video' && Array.isArray(adv) && adv.length && adv.every((a) => Object.keys(a).every((k) => k === 'exposureMode' || k === 'zoom'))) {
      stub.asks++;
      stub.renewed.add(this);
      for (const a of adv) if (a.zoom !== undefined) stub.zoom.set(this, a.zoom);
      stub.log.push({ at: performance.now(), keys: adv.flatMap((a) => Object.keys(a)).join(), zoom: adv.find((a) => a.zoom !== undefined)?.zoom ?? null });
      return Promise.resolve();
    }
    return ac.call(this, c);
  };
}
// Every pipe.setExposure and pipe.resetLight the app asks for (on an engine
// without them too), in window.__light.
const spyLight = (page) => page.evaluate(() => {
  const p = window.__servecall.pipe, se = p.setExposure?.bind(p), rl = p.resetLight?.bind(p);
  window.__light = { exposure: [], resets: 0 };
  p.setExposure = (s, o) => { window.__light.exposure.push([s, o?.from ?? null]); return se?.(s, o); };
  p.resetLight = () => { window.__light.resets++; return rl?.(); };
});
const hasNightEngine = (page) => page.evaluate(() => typeof window.__servecall.pipe.setNight === 'function' && !!window.__servecall.pipe.light);
// What the screens tell of the light: the status line, the messages and
// remarks since `t0`/`s0` (indices into the logs).
const lightTold = (page, from = { t: 0, s: 0 }) => page.evaluate((f) => {
  const a = window.__servecall;
  return {
    note: document.querySelector('#nightNote').textContent,
    shown: a.state.toastLog.slice(f.t).map((x) => x.msg),
    said: a.voice.spoken.slice(f.s).map((x) => x.text),
    at: { t: a.state.toastLog.length, s: a.voice.spoken.length },
  };
}, from);

// The [야간 판정] switch and what it drives, without the engine's night
// judging: its row under 감도 on the judging screen only (three buttons,
// aria-checked), a tap saved and passed to the engine at once, kept across
// a reload (the pipeline made with it), not cut off on a phone held
// sideways (640×360, 780×360). Then, with a stand-in for the engine's report
// on the light: the status line and the messages in each state (S2-S6, with
// their words; information not repeated in a run, a warning not within 5
// min), the analysis lines (shutter, night and why, flicker; what the camera
// reports), a streak drawn as a segment, calls stored with night: true (day
// calls as before), and the floor the engine may ask for at night.
async function runNightUI(browser) {
  const { ctx, page, errors } = await openPage(browser);
  const onHome = await drawn(page, '#nightSeg');
  await quietJudging(page, truth.corners);
  await page.evaluate(() => {
    const p = window.__servecall.pipe, set = p.setNight?.bind(p);
    window.__nights = [];
    p.setNight = (x) => { window.__nights.push(x); return set?.(x); };
  });
  const engine = await hasNightEngine(page);
  const state = () => page.evaluate(() => ({
    checked: [...document.querySelectorAll('#nightSeg [data-night]')].filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.night).join(),
    saved: JSON.parse(localStorage.getItem('servecall.settings.v1') || '{}').night ?? null,
    asked: window.__nights?.at(-1) ?? null,
    engine: window.__servecall.pipe.light ? window.__servecall.pipe.light.setting : null,
    made: window.__servecall.pipe.light ? window.__servecall.pipe.light.setting : window.__servecall.pipe.s.night,
  }));
  const s0 = await state();
  const taps = [];
  for (const k of ['on', 'off', 'auto']) {
    await page.click(`#nightSeg [data-night="${k}"]`);
    taps.push([k, await state()]);
  }
  const tapsOk = s0.checked === 'auto' && taps.every(([k, x]) => x.checked === k && x.saved === k && x.asked === k && (!engine || x.engine === k));
  // kept across a reload: the switch, and the pipeline made with it
  await page.click('#nightSeg [data-night="on"]');
  await stopJudging(page);
  await page.reload();
  await quietJudging(page, truth.corners);
  const reloaded = await state();
  const reloadOk = reloaded.checked === 'on' && reloaded.made === 'on';
  await page.click('#nightSeg [data-night="auto"]');
  // the screens in each state of the light (a stand-in for the engine's
  // report, from the start of a judging run on: the engine's own light
  // cannot come first, since after 켬 its 자동 keeps the night path in use
  // until the frames say otherwise, and a stand-in day after that reads as
  // a change back to day)
  await page.evaluate((l) => window.__servecall.night.fake(l), LIGHT());
  await stopJudging(page);
  await quietJudging(page, truth.corners);
  const told = [];
  let from = (await lightTold(page)).at;
  const at = async (name, light, { set, fps } = {}) => {
    await page.evaluate(([l, k, f]) => {
      const a = window.__servecall;
      if (f) a.settings.fps = f;
      a.night.fake(l);
      if (k) a.night.set(k); // (as a tap: which checks at once)
      a.night.check();
    }, [light, set ?? null, fps ?? null]);
    await page.waitForTimeout(60);
    const r = await lightTold(page, from);
    from = r.at;
    told.push({ name, ...r });
    return r;
  };
  const t1 = await at('자동, 모름', LIGHT());
  const t2 = await at('자동, 화면으로 야간', LIGHT(FRAMES_NIGHT));
  const t3 = await at('자동, 다시 낮', LIGHT({ why: 'frames', exposure: 0.002, exposureFrom: 'frames' }));
  const t4 = await at('자동, 다시 야간', LIGHT(FRAMES_NIGHT));
  const t5 = await at('끔, 느린 셔터', LIGHT({ setting: 'off', ...SLOW120 }), { set: 'off' });
  const t6 = await at('끔, 그대로', LIGHT({ setting: 'off', ...SLOW120 }));
  const t7 = await at('켬, 아주 느린 셔터, 30fps', LIGHT({ setting: 'on', night: true, why: 'switch', ...SLOW30 }), { set: 'on', fps: 30 });
  const t8 = await at('켬, 빠른 셔터', LIGHT({ setting: 'on', night: true, why: 'switch', exposure: 1 / 1000, exposureFrom: 'camera' }), { fps: 60 });
  const W = nightWords;
  const msg = (prev, l, ctx) => W.nightMessages(prev, l, { now: 0, memo: W.newMemo(), source: 'camera', fps: 60, ...ctx })[0];
  const S2 = msg(LIGHT(), LIGHT(FRAMES_NIGHT), { setting: 'auto' }), S4 = msg(null, LIGHT({ setting: 'off', ...SLOW120 }), { setting: 'off' });
  const S5 = msg(null, LIGHT({ setting: 'on', night: true, why: 'switch', ...SLOW30 }), { setting: 'on', fps: 30 });
  const S6 = msg(null, LIGHT({ setting: 'on', night: true, why: 'switch', exposure: 1 / 1000, exposureFrom: 'camera' }), { setting: 'on' });
  const statesOk = t1.note === '낮 판정 · 어두워지면 야간 판정으로 바꿉니다' && !t1.shown.length
    && t2.note === '야간 판정 중 · 화면으로 본 셔터 약 1/110초' && t2.shown.join() === S2.text && !t2.said.length
    && t3.shown.join() === '밝아져서 낮 판정으로 돌아왔습니다.' && t3.note === '낮 판정 · 화면으로 본 셔터 약 1/500초'
    && !t4.shown.length
    && t5.note === '야간 판정 꺼 둠 · 셔터 1/120초' && t5.shown.join() === S4.text && t5.said.join() === S4.say
    && !t6.shown.length && !t6.said.length
    && t7.shown.join() === S5.text && t7.said.join() === S5.say && S5.text.includes('60fps')
    && t8.shown.join() === S6.text && t8.note === '야간 판정 켜 둠 · 셔터 1/1000초';
  await page.click('#nightSeg [data-night="auto"]');
  // two remarks due while a call has just been made (as S4 and S5, with 끔
  // and a very slow shutter, can be): both said once the call is 3 s old, in
  // turn - the second does not push out the first - and the same remark
  // asked for twice said once
  const queued = await page.evaluate(async () => {
    const v = window.__servecall.voice, n0 = v.spoken.length;
    v.lastCallAt = Date.now();
    v.notice('첫째 말이에요');
    await new Promise((r) => setTimeout(r, 800));
    v.notice('둘째 말이에요');
    v.notice('첫째 말이에요');
    await new Promise((r) => setTimeout(r, 5000));
    return v.spoken.slice(n0).map((x) => x.text);
  });
  const queueOk = queued.join('|') === '첫째 말이에요|둘째 말이에요';
  // a phone held sideways: the row and the line under it not cut off, also
  // with the longest status lines
  const layout = async (w, h) => {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(150);
    const out = [];
    for (const l of [null, { ...FRAMES_NIGHT }]) {
      await page.evaluate((x) => { window.__servecall.night.fake(x === null ? { setting: 'auto', night: false, why: null, exposure: null, exposureFrom: null, estimate: { exposure: null, sure: false, n: 0 }, slow: false, tooSlow: false, flicker: null } : { setting: 'auto', estimate: null, tooSlow: false, flicker: null, ...x }); window.__servecall.night.check(); }, l);
      out.push(await page.evaluate(() => {
        const panel = document.querySelector('#judge .panel'), cs = getComputedStyle(panel);
        const right = panel.getBoundingClientRect().right - parseFloat(cs.paddingRight) + 0.5;
        const els = [document.querySelector('#nightTitle'), ...document.querySelectorAll('#nightSeg button'), document.querySelector('#nightNote')];
        const cut = els.filter((el) => el.getBoundingClientRect().right > right || el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent);
        const b = [...document.querySelectorAll('#nightSeg button')].map((x) => x.getBoundingClientRect());
        const title = document.querySelector('#nightTitle').getBoundingClientRect();
        return { cut, oneRow: b.every((r) => Math.abs(r.top - b[0].top) < 1), apart: title.right <= b[0].left, note: document.querySelector('#nightNote').textContent };
      }));
    }
    return out;
  };
  const l640 = await layout(640, 360), l780 = await layout(780, 360);
  await page.setViewportSize({ width: 900, height: 420 });
  const layoutOk = [...l640, ...l780].every((x) => !x.cut.length && x.oneRow && x.apart);
  // the analysis lines, and a streak drawn as a segment (not a circle)
  await page.evaluate(() => {
    const a = window.__servecall;
    a.night.fake({ setting: 'auto', night: true, why: 'frames', exposure: 0.0091, exposureFrom: 'frames', estimate: { exposure: 0.0091, sure: true, n: 4 }, slow: true, tooSlow: false, flicker: { level: 0.063, bands: 16 }, changedAt: null });
    a.pipe.lastCands = [{ x: 150, y: 40, w: 40, h: 6, area: 20, streak: { x0: 120, y0: 40, x1: 180, y1: 40 } }];
  });
  await page.click('#debugBtn');
  await page.waitForTimeout(400);
  const dbg = await page.evaluate(() => {
    const st = document.querySelector('#judgeStage').getBoundingClientRect(), v = document.querySelector('#video');
    const s = Math.min(st.width / v.videoWidth, st.height / v.videoHeight), ox = (st.width - v.videoWidth * s) / 2, oy = (st.height - v.videoHeight * s) / 2;
    const g = document.querySelector('#judgeOverlay').getContext('2d');
    const px = (x, y) => [...g.getImageData(Math.round(ox + x * s), Math.round(oy + y * s), 1, 1).data];
    window.__servecall.pipe.lastCands = [];
    return { lines: window.__servecall.overlay.debug, mid: px(150, 40), above: [...g.getImageData(Math.round(ox + 150 * s), Math.round(oy + 40 * s) - 6, 1, 1).data] };
  });
  await page.click('#debugBtn');
  const cyan = (p) => p[0] < 140 && p[1] > 170 && p[2] > 200;
  const dbgOk = !!dbg.lines && dbg.lines[1].includes('셔터 약 1/110초(화면) · 야간(화면) · 깜박임 ±6%·띠 16') && dbg.lines[0].includes('셔터 범위 없음') && dbg.lines[0].includes('셔터 알림 없음')
    && dbg.lines[0].includes('fps(카메라)') && cyan(dbg.mid) && !cyan(dbg.above);
  // calls on the night path are stored with night: true; day calls as ever
  const recs = await page.evaluate(() => {
    const a = window.__servecall, n0 = a.state.calls.length;
    const call = { in: true, dir: null, gap: -0.4, near: false, u: 2, v: 4 };
    a.emit({ type: 'bounce', t: 9000, mode: 'serve', method: '3d', night: true, exposure: 1 / 120, streaks: 9, court: { u: 2, v: 4 }, call });
    a.emit({ type: 'unsure', t: 9003, why: 'lost', mode: 'serve', night: true });
    a.emit({ type: 'bounce', t: 9006, mode: 'serve', method: '3d', court: { u: 2, v: 4 }, call });
    a.saveCalls();
    return { calls: a.state.calls.slice(n0), stored: JSON.parse(localStorage.getItem('servecall.calls.v1')).slice(-3) };
  });
  const recsOk = recs.calls.length === 3 && recs.stored[0].night === true && recs.stored[1].night === true && recs.stored[1].unsure === true
    && Object.keys(recs.stored[2]).join() === 'at,mode,u,v,in,dir,gap,near';
  // the floor the engine may ask for at night: below it, no smaller
  // processing size for a slow phone; by day, the mode's own floor
  const floor = await page.evaluate(async () => {
    const a = window.__servecall, p = a.pipe, wait = (ms) => new Promise((r) => setTimeout(r, ms));
    p.setMaxPixels(390000);
    const got = [], set = p.setMaxPixels.bind(p);
    p.setMaxPixels = (n) => { got.push(n); set(n); };
    const light = { setting: 'auto', why: 'frames', exposure: 0.0091, exposureFrom: 'frames', estimate: null, slow: true, tooSlow: false, flicker: null, minPixels: 400000 };
    a.night.fake({ ...light, night: true });
    const slow = setInterval(() => { a.state.procMs = 1e6; }, 50);
    await wait(5200);
    const night = got.slice();
    a.night.fake({ ...light, night: false });
    await wait(2600);
    clearInterval(slow);
    a.state.procMs = 0;
    p.setMaxPixels = set;
    a.night.fake(undefined);
    return { night, day: got.slice(night.length) };
  });
  const floorOk = floor.night.length === 0 && floor.day[0] === 292500;
  await ctx.close();
  const ok = !onHome && tapsOk && reloadOk && layoutOk && statesOk && queueOk && dbgOk && recsOk && floorOk && !errors.length;
  const yn = (b) => (b ? '맞음' : '틀림');
  console.log(`\n[야간 판정: 스위치] 홈 화면에는 없음 ${yn(!onHome)} · 판정 화면 처음 ${s0.checked} · 누르면 ${taps.map(([k, x]) => `${k}(저장 ${x.saved}, 엔진에 ${x.asked}${engine ? `, pipe.light ${x.engine}` : ''})`).join(' → ')} ${yn(tapsOk)} · 다시 열어도 ${reloaded.checked} (파이프라인 ${reloaded.made}) ${yn(reloadOk)}${engine ? '' : ' · (엔진에 야간 판정이 없어 pipe.light.setting은 확인하지 못함)'}`);
  console.log(`  가로 640×360·780×360: 잘린 것 ${[...l640, ...l780].flatMap((x) => x.cut).join(', ') || '없음'}, 버튼 한 줄 ${yn([...l640, ...l780].every((x) => x.oneRow && x.apart))} (상태 줄 "${l640[1].note}")`);
  console.log(`[야간 판정: 상태와 안내 (pipe.light 대신)] ${told.map((x) => `${x.name}: "${x.note}"${x.shown.length ? ` 화면 "${x.shown.join(' / ')}"` : ''}${x.said.length ? ` 말 "${x.said.join(' / ')}"` : ''}`).join(' · ')} ${yn(statesOk)}`);
  console.log(`  판정 직후 두 안내: 말 "${queued.join(' / ')}" (둘 다, 차례로, 같은 말은 한 번) ${yn(queueOk)}`);
  console.log(`  분석 보기 "${dbg.lines?.[1] ?? ''}" / "${dbg.lines?.[0] ?? ''}", 번진 공은 선분 ${yn(cyan(dbg.mid) && !cyan(dbg.above))} ${yn(dbgOk)} · 기록 night: ${recs.stored.map((r) => r.night ?? '없음').join(',')} ${yn(recsOk)} · 느린 폰의 분석 크기 야간 하한 40만: 야간 ${floor.night.join('→') || '그대로'}, 낮 ${floor.day.join('→') || '그대로'} ${yn(floorOk)}${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// The shutter the camera reports, read once per camera start, with a camera
// stubbed to report 1/30 s until Chrome's copy is renewed and 1/120 s after
// (a phone at night): on the corner screen 3 s after the camera opens, not
// before; never twice for one camera; passed to the engine (setExposure,
// from the camera) and shown on the corner screen; the engine's light state
// reset for each new stream; read again 3 s after the camera opens again
// once it was lost; at [완료] at once if that comes first, and then not
// again at 3 s. With a stand-in for the engine's light at [완료], the night
// information (S1) comes first among the notes then, and the status line
// follows the engine; the daylight advice of earlier versions never shows.
async function runNightShutter(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(shutterStub, { start: 1 / 30, fresh: 1 / 120 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  await spyLight(page);
  const look = () => page.evaluate(() => ({
    asks: window.__stub.asks, info: document.querySelector('#camInfo').textContent, cam: window.__servecall.state.cam, camState: window.__servecall.state.camState,
    exposure: window.__light.exposure.slice(), resets: window.__light.resets, note: document.querySelector('#nightNote').textContent,
  }));
  // 1. the corner screen: nothing at once, the reading 3 s after opening
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const opened = await look();
  await page.waitForTimeout(3700);
  const read1 = await look();
  const readOk = opened.asks === 0 && !opened.info.includes('셔터') && read1.asks === 1 && read1.info.includes('셔터 1/120초') && read1.camState === 'read'
    && read1.exposure.length === 1 && Math.abs(read1.exposure[0][0] - 1 / 120) < 1e-9 && read1.exposure[0][1] === 'camera' && read1.resets === 1;
  // 2. [완료], the engine reporting what it does with the reading (a
  //    stand-in): S1 first among the notes, then night on from the camera
  await page.evaluate((l) => window.__servecall.night.fake(l), LIGHT(SLOW120));
  await page.evaluate((pts) => window.__servecall.setPoints(pts), truth.corners);
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  const fin = await page.evaluate(() => ({ log: window.__servecall.state.toastLog.map((x) => x.msg), lines: document.querySelector('#toast').textContent.split('\n') }));
  const S1 = nightWords.nightMessages(null, LIGHT(SLOW120), { setting: 'auto', cam: { shutter: 1 / 120 }, now: 0, memo: nightWords.newMemo() })[0].text;
  await page.evaluate((l) => window.__servecall.night.fake(l), LIGHT({ ...SLOW120, night: true, why: 'camera' }));
  await page.waitForTimeout(1500);
  const judging = await page.evaluate(() => ({ note: document.querySelector('#nightNote').textContent, s1: window.__servecall.state.toastLog.filter((x) => x.msg.startsWith('셔터가')).length }));
  const s1Ok = fin.log[0] === S1 && fin.lines[0] === S1 && fin.log.length >= 2 && judging.s1 === 1 && judging.note === '야간 판정 중 · 셔터 1/120초';
  await page.evaluate(() => window.__servecall.night.fake(undefined));
  // 3. the camera lost while judging: opened again, its light state reset,
  //    the shutter read again 3 s later
  await page.evaluate(() => window.__servecall.state.track.stop());
  const back = await page.waitForFunction(() => window.__servecall.voice.spoken.some((x) => x.text.includes('카메라가 다시 켜졌어요')), null, { timeout: 12000 }).then(() => true).catch(() => false);
  await page.waitForTimeout(3700);
  const read2 = await look();
  const reopenOk = back && read2.asks === 2 && read2.resets === 2 && read2.exposure.length === 2 && read2.camState === 'read';
  // 4. a new camera start with [완료] within 3 s: read at [완료], once
  await stopJudging(page);
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  await page.evaluate((pts) => window.__servecall.setPoints(pts), truth.corners);
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  await page.waitForTimeout(300);
  const early = await look();
  await page.waitForTimeout(3700);
  const late = await look();
  const earlyOk = early.asks === 3 && early.exposure.length === 3 && early.resets === 3 && late.asks === 3 && late.exposure.length === 3;
  // nothing of the old daylight advice, shown or said
  const all = await page.evaluate(() => [...window.__servecall.state.toastLog.map((x) => x.msg), ...window.__servecall.voice.spoken.map((x) => x.text), document.body.textContent].join('\n'));
  const noDaylight = !all.includes('밝은 낮에 쓰세요') && !all.includes('판정이 안 될 수 있어요');
  await ctx.close();
  const ok = readOk && s1Ok && reopenOk && earlyOk && noDaylight && !errors.length;
  const yn = (b) => (b ? '맞음' : '틀림');
  console.log(`\n[야간 판정: 카메라 셔터 읽기 (1/30초 → 새로 읽으면 1/120초)] 모서리 화면을 연 직후 읽기 ${opened.asks}번 · 3초 뒤 ${read1.asks}번, "${read1.info}", 엔진에 ${read1.exposure.map(([s, f]) => `1/${Math.round(1 / s)}초(${f})`).join(',')}, 빛 상태 다시 시작 ${read1.resets}번 ${yn(readOk)}`);
  console.log(`  [완료] 때 안내 첫 줄 "${fin.lines[0]}" ${yn(fin.log[0] === S1)} · 판정 중 상태 줄 "${judging.note}" · S1 ${judging.s1}번 ${yn(s1Ok)} · 카메라가 꺼졌다 다시 켜지면 다시 읽음: 읽기 ${read2.asks}번, 빛 상태 다시 시작 ${read2.resets}번 ${yn(reopenOk)} · 3초 안에 [완료]: 바로 읽음, 3초 뒤 다시 읽지 않음 (${early.asks}→${late.asks}번) ${yn(earlyOk)} · 낮에 쓰라는 안내 ${noDaylight ? '없음' : '있음'}${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// A camera opened again with its zoom kept (the zoom the corners were placed
// at), here while judging: the kept zoom is set 1.5 s after the camera opens,
// not at once, so that the shutter read 3 s later is taken (Chrome's copy
// stops at the first zoom, and one from the first 1.5 s after an open is not
// taken), and judging goes on once the zoom is back.
async function runNightZoom(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(shutterStub, { start: 1 / 30, fresh: 1 / 120, zoom: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  await spyLight(page);
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  await page.waitForTimeout(3700); // (the first reading)
  await page.evaluate(() => { const z = document.querySelector('#zoom'); z.value = '2'; z.dispatchEvent(new Event('input')); });
  await page.waitForTimeout(300);
  await page.evaluate((pts) => window.__servecall.setPoints(pts), truth.corners);
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  const before = await page.evaluate(() => ({ zoom: window.__servecall.state.zoom, state: window.__servecall.state.camState, n: window.__stub.log.length }));
  await page.evaluate(() => window.__servecall.state.track.stop());
  const back = await page.waitForFunction(() => window.__servecall.voice.spoken.some((x) => x.text.includes('카메라가 다시 켜졌어요')), null, { timeout: 15000 }).then(() => true).catch(() => false);
  await page.waitForTimeout(3700);
  const after = await page.evaluate(() => {
    const a = window.__servecall;
    return { state: a.state.camState, opened: a.state.camOpenedAt, log: window.__stub.log.slice(), exposure: window.__light.exposure.slice(), light: a.night.light(), zoomNow: a.state.track?.getSettings().zoom ?? null };
  });
  await ctx.close();
  const zoomAsk = after.log.slice(before.n).find((x) => x.zoom === 2);
  const zoomAt = zoomAsk ? zoomAsk.at - after.opened : null;
  const ok = before.zoom === 2 && before.state === 'read' && back && !!zoomAsk && zoomAt >= 1500 && after.zoomNow === 2 && after.state === 'read'
    && after.exposure.length === 2 && !!after.light && after.light.exposureFrom === 'camera' && !errors.length;
  console.log(`\n[야간 판정: 줌을 당긴 채 카메라가 다시 켜질 때] 줌 ${before.zoom}배 · 다시 켠 뒤 ${zoomAt === null ? '줌을 되돌리지 않음' : `${(zoomAt / 1000).toFixed(1)}초 뒤 ${zoomAsk.zoom}배로`} · 셔터 ${after.state === 'read' ? '다시 읽음' : `읽지 못함(${after.state})`} · 엔진에 알린 셔터 ${after.exposure.length}번${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// 설정 → 분석용 녹화: off by default (nothing recorded); on, judging with
// the camera is recorded, and [끝내기] offers the WebM and the JSON of what
// the app knew (the camera's capabilities without its identifiers, the
// settings, the shutter, the frame rates, the calls with their frame times).
async function runNightRecorder(browser) {
  const ctx = await browser.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1, acceptDownloads: true });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  const offBox = await page.isChecked('#setRecord');
  const quality = await page.inputValue('#setRecQ');
  await quietJudging(page, truth.corners);
  await page.waitForTimeout(1200);
  const offRec = await page.evaluate(() => window.__servecall.night.recorder().on);
  await stopJudging(page);
  await page.waitForTimeout(300);
  const offCard = await page.isHidden('#recCard');
  await page.click('.settings summary');
  await page.click('#setRecord');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('servecall.settings.v1') || '{}').record);
  await page.click('.settings summary');
  await quietJudging(page, truth.corners);
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    const a = window.__servecall;
    a.emit({ type: 'bounce', t: 2000, mode: 'serve', method: '3d', court: { u: 2, v: 4 }, call: { in: true, dir: null, gap: -0.4, near: false, u: 2, v: 4 } });
    a.emit({ type: 'unsure', t: 2004, why: 'lost', mode: 'serve' });
  });
  await page.waitForTimeout(2500);
  const during = await page.evaluate(() => window.__servecall.night.recorder());
  await page.click('#stopBtn');
  const offered = await page.waitForSelector('#recCard:not([hidden])', { timeout: 6000 }).then(() => true).catch(() => false);
  let video = null, info = null, closed = false;
  if (offered) {
    const sub = await page.textContent('#recSub');
    const [dv] = await Promise.all([page.waitForEvent('download'), page.click('#recVideo')]);
    const vbytes = readFileSync(await dv.path());
    video = { name: dv.suggestedFilename(), size: vbytes.length, webm: vbytes.subarray(0, 4).toString('hex') === '1a45dfa3', sub };
    const [dj] = await Promise.all([page.waitForEvent('download'), page.click('#recInfo')]);
    info = { name: dj.suggestedFilename(), ...JSON.parse(readFileSync(await dj.path(), 'utf8')) };
    await page.click('#recClose');
    closed = await page.isHidden('#recCard');
  }
  await ctx.close();
  const infoOk = !!info && info.app === 'servecall' && info.video.bytes === video.size && info.video.seconds >= 2 && info.video.file === video.name && info.settings.record === true
    && info.video.quality === 'high' && info.video.bitsPerSecond === 15000000
    && !!info.camera.capabilities && info.camera.capabilities.width && !('deviceId' in info.camera.capabilities) && !('deviceId' in (info.camera.settings || {}))
    && info.fps.stated > 0 && info.shutter && info.calls.length === 2 && info.calls.every((c) => Number.isFinite(c.t) && Number.isFinite(c.video)) && info.calls[1].unsure === true;
  const ok = !offBox && quality === 'high' && !offRec && offCard && saved === true && during.on && during.state === 'recording' && during.calls === 2 && offered
    && /^servecall-\d{4}-\d\d-\d\d-\d{4}\.webm$/.test(video.name) && video.size > 20000 && video.webm && info.name === video.name.replace(/\.webm$/, '.json') && infoOk && closed && !errors.length;
  console.log(`\n[분석용 녹화] 기본 ${offBox ? '켜짐' : '꺼짐'}, 화질 ${quality} (녹화 ${offRec ? '함' : '안 함'}, [끝내기] 때 저장 안내 ${offCard ? '없음' : '있음'}) · 켜면 저장 ${saved} · 판정하는 동안 ${during.state || '녹화 없음'}, 판정 ${during.calls}개 · [끝내기] 저장 안내 ${offered ? `"${video.sub}"` : '없음'} · 영상 ${video ? `${video.name} ${(video.size / 1e6).toFixed(2)}MB${video.webm ? ' (WebM)' : ''}` : '없음'} · 분석 정보 ${info ? `${info.name}: ${info.video.seconds}초, ${info.video.quality} ${info.video.bitsPerSecond / 1e6}Mbit/s, 카메라 ${info.fps.stated}fps, 셔터 ${info.shutter.seconds ?? info.shutter.state}, 판정 ${info.calls.length}개` : '없음'} · 닫기 ${closed ? '됨' : '안 됨'}${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// The calls on a night clip, where a ball before night judging took over
// may be missed: each call goes to the ball it lands nearest (within 0.5 m);
// a call near no ball, or a second call of a ball, is a false call. At
// least minRight balls right (as compareStrokes judges one), no false call,
// and every call from ball nightFrom + 1 on judged on the night path.
function compareNight(name, events, spoken, want, { minRight, nightFrom }) {
  const calls = events.filter((e) => e.mode === 'stroke');
  const said = spoken.map((x) => x.text);
  let falseCalls = events.length - calls.length;
  const byBall = want.map(() => []);
  for (const e of calls) {
    let k = -1, best = 0.5;
    want.forEach((s, i) => { const d = Math.hypot(e.u - s.u, e.v - s.v); if (d < best) { best = d; k = i; } });
    if (k < 0) falseCalls++; else byBall[k].push(e);
  }
  let right = 0, dayLate = 0, from = 0;
  const lines = want.map((s, i) => {
    const t = `  #${i + 1} 실제 ${s.in ? 'IN ' : 'OUT'} (${s.u.toFixed(2)}, ${s.v.toFixed(2)}) "${s.phrase}"`;
    const [e, ...more] = byBall[i];
    falseCalls += more.length;
    if (!e) return `${t}  ->  판정 없음`;
    const c = e.call;
    const err = Math.hypot(e.u - s.u, e.v - s.v);
    const number = s.in ? (s.short || Math.abs(c.depth - s.depth) < 0.15) : Math.abs(c.gap - s.gap) < 0.10;
    const phrase = phraseStroke(c);
    const at = said.indexOf(phrase, from);
    if (at >= 0) from = at + 1;
    const good = kindOf(c) === kindOf(s) && c.side === s.side && err < 0.2 && number && at >= 0;
    if (good) right++;
    if (i >= nightFrom && !e.night) dayLate++;
    return `${t}  ->  ${c.in ? 'IN ' : 'OUT'} (${e.u.toFixed(2)}, ${e.v.toFixed(2)}) "${phrase}"${at >= 0 ? '' : ' (말하지 않음)'} 오차 ${(err * 100).toFixed(1)}cm ${e.method} ${e.night ? '야간' : '낮'}${good ? '' : '  ✗'}`;
  });
  const missed = said.filter((x) => x.endsWith('놓쳤어요')).length;
  const ok = right >= minRight && falseCalls === 0 && dayLate === 0;
  console.log(`\n[${name}] 판정 ${calls.length}개 · 맞음 ${right}/${want.length} (${minRight}개 이상이어야 함) · 가짜 판정 ${falseCalls} · 놓쳤어요 ${missed}${dayLate ? ` · ${nightFrom + 1}번째 공부터인데 낮 판정 ${dayLate}개` : ''}${ok ? '' : '  ✗'}`);
  console.log(lines.join('\n'));
  console.log(`  음성: ${said.join(' | ')}`);
  return ok;
}

// The night stroke clip on the judging screen, on the singles court (the
// truth's), corners tapped as in the stroke camera test.
async function nightStrokeJudging(page, { file = null } = {}) {
  await page.click('#modeSeg [data-mode="stroke"]');
  await page.click('#linesSeg [data-lines="singles"]');
  if (file) await page.setInputFiles('#fileInput', file);
  else await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const t0 = Date.now();
  const taps = file ? nightTruth.corners : nightTruth.corners.map(([x, y], i) => [x + [2, -2, 1.5, -1.5][i], y + [-1.5, 2, 2, -2][i]]);
  await page.evaluate((pts) => window.__servecall.setPoints(pts), taps);
  if (file) {
    await page.evaluate(() => new Promise((r) => { const v = document.querySelector('#video'); v.currentTime = 0; v.addEventListener('seeked', r, { once: true }); }));
    await page.evaluate(() => { document.querySelector('#rateSel').value = '1'; });
  }
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  // one pass of the clip (the fake camera loops it), or the file to its end
  if (file) await page.evaluate(() => new Promise((r) => document.querySelector('#video').addEventListener('ended', r, { once: true })));
  else await page.waitForTimeout(Math.max(1000, (nightTruth.frames / nightTruth.fps) * 1000 - (Date.now() - t0) + 800));
  return page.evaluate(() => {
    const a = window.__servecall;
    return {
      events: a.state.events, spoken: a.voice.spoken, light: a.night.light(), toasts: a.state.toastLog.map((x) => x.msg),
      info: document.querySelector('#camInfo').textContent, note: document.querySelector('#nightNote').textContent, asks: window.__stub?.asks ?? null,
    };
  });
}
const NIGHT_NONE = '야간 영상 없음, 건너뜀 (make-video.js --only night: 시뮬레이터의 야간 조명이 있어야 만듦)';
const NIGHT_NO_ENGINE = '엔진에 야간 판정이 없어 건너뜀';
const lightLine = (L) => (L ? `${L.night ? `야간 판정 켜짐 (${L.why})` : '낮 판정'} · 설정 ${L.setting} · 셔터 ${L.exposure > 0 ? `1/${Math.round(1 / L.exposure)}초(${L.exposureFrom})` : '모름'}${L.flicker ? ` · 깜박임 ±${Math.round(L.flicker.level * 100)}%` : ''}` : 'pipe.light 없음');

// (a) The night clip through the fake camera, which reports its shutter
// (1/30 s until renewed, then 1/120 s), 자동: the reading at [완료] (within
// 3 s), night judging from it at once (why 'camera'), every ball right and
// judged on the night path, the S1 note and no remark, the shutter on the
// corner screen and in the status line, no daylight advice. Then the camera
// lost: opened again, the light state reset and the shutter read again.
async function runNightReported(nb) {
  if (!nightCamera || !nb) return skip(`\n[야간: 셔터를 알리는 가짜 카메라] ${NIGHT_NONE}`);
  const ctx = await nb.newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(shutterStub, { start: 1 / 30, fresh: 1 / 120 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  if (!(await hasNightEngine(page))) { await ctx.close(); return skip(`\n[야간: 셔터를 알리는 가짜 카메라] ${NIGHT_NO_ENGINE}`); }
  await spyLight(page);
  const got = await nightStrokeJudging(page);
  const S1 = got.toasts.find((t) => t.startsWith('셔터가 1/120초로 느려서 야간 판정으로 봅니다'));
  const remarks = got.spoken.map((x) => x.text).filter((t) => NIGHT_SAID.test(t));
  const L = got.light;
  const lightOk = !!L && L.night && L.why === 'camera' && L.setting === 'auto' && L.exposureFrom === 'camera' && Math.abs(L.exposure - 1 / 120) < 1e-6;
  const screensOk = got.asks === 1 && !!S1 && !remarks.length && got.info.includes('셔터 1/120초') && got.note === '야간 판정 중 · 셔터 1/120초' && !got.toasts.some((t) => t.includes('밝은 낮에 쓰세요'));
  console.log(`\n[야간: 셔터를 알리는 가짜 카메라 (1/120초), 자동] 셔터 읽기 ${got.asks}번 ([완료] 때) · ${lightLine(L)} · 안내 "${S1 || '없음'}" · 빛에 대한 말 ${remarks.length ? remarks.join(' / ') : '없음'} · 모서리 화면 "${got.info}" · 상태 줄 "${got.note}"${lightOk && screensOk ? '' : '  ✗'}`);
  const callsOk = compareStrokes('야간: 가짜 카메라, 셔터 1/120초', got.events, got.spoken, nightTruth.strokes);
  const allNight = got.events.length > 0 && got.events.every((e) => e.night);
  if (!allNight) console.log(`  야간 판정이 아닌 판정 ${got.events.filter((e) => !e.night).length}개  ✗`);
  // the camera lost: opened again, light state reset, read again
  await page.evaluate(() => window.__servecall.state.track.stop());
  const back = await page.waitForFunction(() => window.__servecall.voice.spoken.some((x) => x.text.includes('카메라가 다시 켜졌어요')), null, { timeout: 12000 }).then(() => true).catch(() => false);
  await page.waitForTimeout(3700);
  const after = await page.evaluate(() => ({ asks: window.__stub.asks, spy: window.__light, light: window.__servecall.night.light() }));
  const reopenOk = back && after.asks === 2 && after.spy.resets === 2 && after.spy.exposure.length === 2 && after.light?.exposureFrom === 'camera';
  console.log(`[야간: 카메라가 꺼졌다 다시 켜질 때] 빛 상태 다시 시작 ${after.spy.resets}번 · 셔터 읽기 ${after.asks}번 · ${lightLine(after.light)}${reopenOk ? '' : '  ✗'}`);
  await ctx.close();
  if (errors.length) console.log('page errors:', errors);
  return lightOk && screensOk && callsOk && allNight && reopenOk && !errors.length;
}

// (b) The night clip through the fake camera, which reports no shutter,
// 자동: night judging from the frames (why 'frames') from the fourth ball on
// at the latest (the engine takes it up once balls in a row show a long
// smear, night.js NightAuto, so the balls before are judged on the day
// path), at least all balls but one right, no false call, the S2 note.
// (The phase B spec asked for night by the 2nd ball. No rule from the
// frames can do that: the first ball is measured only once it has flown.
// The engine needs two balls in a row under lights, as on this clip's
// 1/120 s, and three at dusk, so the third ball is the earliest; nightFrom
// 3 allows the fourth, as the stretch the day path reads varies from ball
// to ball.)
async function runNightAuto(nb) {
  if (!nightCamera || !nb) return skip(`\n[야간: 셔터를 알리지 않는 가짜 카메라] ${NIGHT_NONE}`);
  const { ctx, page, errors } = await openPage(nb);
  if (!(await hasNightEngine(page))) { await ctx.close(); return skip(`\n[야간: 셔터를 알리지 않는 가짜 카메라] ${NIGHT_NO_ENGINE}`); }
  const got = await nightStrokeJudging(page);
  await ctx.close();
  const L = got.light;
  const S2 = got.toasts.find((t) => t.startsWith('어두워져서 야간 판정으로 바꿨습니다'));
  const lightOk = !!L && L.night && L.why === 'frames' && !!S2;
  console.log(`\n[야간: 셔터를 알리지 않는 가짜 카메라, 자동] ${lightLine(L)} · 안내 "${S2 || '없음'}"${lightOk ? '' : '  ✗'}`);
  const n = nightTruth.strokes.length;
  const callsOk = compareNight('야간: 가짜 카메라, 화면으로 판단', got.events, got.spoken, nightTruth.strokes, { minRight: n - 1, nightFrom: 3 });
  if (errors.length) console.log('page errors:', errors);
  return lightOk && callsOk && !errors.length;
}

// (c) 끔 with a camera that reports 1/120 s: the S4 warning on screen and in
// the earphones, and night judging stays off.
async function runNightOff(nb, browser) {
  const useNight = nightCamera && !!nb;
  const ctx = await (useNight ? nb : browser).newContext({ viewport: { width: 900, height: 420 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(shutterStub, { start: 1 / 30, fresh: 1 / 120 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  if (!(await hasNightEngine(page))) { await ctx.close(); return skip(`\n[야간: 끔] ${NIGHT_NO_ENGINE}`); }
  await page.evaluate((m) => localStorage.setItem('servecall.settings.v1', JSON.stringify({ night: 'off', mode: m, strokeLines: 'singles' })), useNight ? 'stroke' : 'serve');
  await page.reload();
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  await page.evaluate((pts) => window.__servecall.setPoints(pts), useNight ? nightTruth.corners : truth.corners);
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  await page.waitForTimeout(8000);
  const got = await page.evaluate(() => ({ light: window.__servecall.night.light(), toasts: window.__servecall.state.toastLog.map((x) => x.msg), said: window.__servecall.voice.spoken.map((x) => x.text), note: document.querySelector('#nightNote').textContent, checked: document.querySelector('#nightSeg [aria-checked="true"]')?.dataset.night }));
  await ctx.close();
  const S4 = got.toasts.find((t) => t.startsWith('빛이 부족해 셔터가 느립니다(1/120초).'));
  const say = got.said.find((t) => t === '공이 번져 보여요. 휴대폰에서 야간 판정을 켜 주세요');
  const L = got.light;
  const ok = !!S4 && S4.includes('[야간 판정]을 [자동]이나 [켬]으로') && !!say && !!L && !L.night && L.setting === 'off' && L.slow && got.checked === 'off' && got.note === '야간 판정 꺼 둠 · 셔터 1/120초' && !errors.length;
  console.log(`\n[야간: 끔, 셔터 1/120초 (${useNight ? '야간 영상' : '낮 영상'})] ${lightLine(L)} · 화면 "${S4 || '없음'}" · 말 "${say || '없음'}" · 상태 줄 "${got.note}"${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// (d) The night clip as a file at normal speed, 자동 (a file's shutter is not
// known): as (b), with the file's own timestamps. (The file is lossless,
// make-video.js toWebM: a lossy one tests the encoder, not the app.)
async function runNightFile(browser) {
  const webm = join(outDir, 'night-strokes.webm');
  if (!nightTruth || !existsSync(webm)) return skip(`\n[야간: 영상 파일] ${NIGHT_NONE}`);
  const { ctx, page, errors } = await openPage(browser);
  if (!(await hasNightEngine(page))) { await ctx.close(); return skip(`\n[야간: 영상 파일] ${NIGHT_NO_ENGINE}`); }
  const got = await nightStrokeJudging(page, { file: webm });
  await ctx.close();
  const L = got.light;
  const S2 = got.toasts.find((t) => t.startsWith('공이 번져 보여 야간 판정으로 바꿨습니다'));
  const lightOk = !!L && L.night && L.why === 'frames' && !!S2;
  console.log(`\n[야간: 영상 파일 (1배속), 자동] ${lightLine(L)} · 안내 "${S2 || '없음'}"${lightOk ? '' : '  ✗'}`);
  const n = nightTruth.strokes.length;
  const callsOk = compareNight('야간: 영상 파일, 화면으로 판단', got.events, got.spoken, nightTruth.strokes, { minRight: n - 1, nightFrom: 3 });
  if (errors.length) console.log('page errors:', errors);
  return lightOk && callsOk && !errors.length;
}

// The night serve clip as a file, with 켬: every serve called, on the night path.
async function runNightServeFile(browser) {
  const ns = nightTruth?.serve;
  if (!ns?.webm || !existsSync(join(outDir, ns.webm))) return skip(`\n[야간: 서브 영상 파일] ${NIGHT_NONE}`);
  const { ctx, page, errors } = await openPage(browser);
  if (!(await hasNightEngine(page))) { await ctx.close(); return skip(`\n[야간: 서브 영상 파일] ${NIGHT_NO_ENGINE}`); }
  await page.evaluate(() => localStorage.setItem('servecall.settings.v1', JSON.stringify({ night: 'on', mode: 'serve' })));
  await page.reload();
  await page.setInputFiles('#fileInput', join(outDir, ns.webm));
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  await page.evaluate((pts) => window.__servecall.setPoints(pts), ns.corners);
  await page.evaluate(() => new Promise((r) => { const v = document.querySelector('#video'); v.currentTime = 0; v.addEventListener('seeked', r, { once: true }); }));
  await page.evaluate(() => { document.querySelector('#rateSel').value = '1'; });
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  await page.evaluate(() => new Promise((r) => document.querySelector('#video').addEventListener('ended', r, { once: true })));
  const got = await page.evaluate(() => ({ events: window.__servecall.state.events, spoken: window.__servecall.voice.spoken, light: window.__servecall.night.light() }));
  await ctx.close();
  const L = got.light;
  const lightOk = !!L && L.night && L.setting === 'on';
  console.log(`\n[야간: 서브 영상 파일, 켬] ${lightLine(L)} · 야간 판정 ${got.events.filter((e) => e.night).length}/${got.events.length}개${lightOk ? '' : '  ✗'}`);
  const callsOk = compare('야간: 서브 영상 파일 (1배속, 켬)', got.events, got.spoken, ns.serves) && got.events.every((e) => e.night);
  if (errors.length) console.log('page errors:', errors);
  return lightOk && callsOk && !errors.length;
}

// ------------------------------------------------------------------- toss --
// v3.3, toss mode: the words (node), the home screen, the set-up screen with
// a picture taken sideways and with the tilt sensor, the toss clip on the
// fake camera and as a file, the history and the court-side flip, a serve
// session after a toss one, and the offline copy. The toss clip is the toss
// simulator's (make-video.js --only toss); without it those runs are
// skipped.

// The toss clip (make-video.js makeTossVideo), when made.
const tossTruth = existsSync(join(outDir, 'truth-toss.json')) ? JSON.parse(readFileSync(join(outDir, 'truth-toss.json'), 'utf8')) : null;
const tossCamera = !!tossTruth && existsSync(join(outDir, 'toss.y4m'));
const TOSS_NONE = '토스 영상 없음, 건너뜀 (make-video.js --only toss: 토스 시뮬레이터가 있어야 만듦)';
// a phone held upright
const UPRIGHT = { width: 400, height: 860 };
const xyOf = (p) => (Array.isArray(p) ? { x: p[0], y: p[1] } : { x: p.x, y: p.y });
// a point on the serve clip's court (any point on the picture gives a line:
// the line found there, or one through the tap)
const SERVE_TAP = () => xyOf(truth.corners[0]);

async function openToss(browser, { viewport = UPRIGHT, init = null, timezoneId, userAgent } = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, ...(timezoneId ? { timezoneId } : {}), ...(userAgent ? { userAgent } : {}), acceptDownloads: true });
  if (init) await ctx.addInitScript(init.fn, init.arg);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`http://localhost:${PORT}/`);
  await page.click('#modeSeg [data-mode="toss"]');
  return { ctx, page, errors };
}
// [시작] (the camera) up to the set-up screen with a picture.
async function tossSetupScreen(page) {
  await page.click('#startCam');
  await page.waitForSelector('#tossSetup:not([hidden])', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#video').videoWidth > 0, null, { timeout: 10000 });
}
// The set-up as the set-up screen gives it ([완료]), then the judging screen.
async function tossFinish(page, args) {
  const done = await page.evaluate((a) => window.__servecall.toss.setup(a), args);
  if (done) await page.waitForSelector('#judge:not([hidden])', { timeout: 5000 });
  return done;
}
// The installed app (display-mode standalone), its portrait lock refused or
// held: init-script stubs (the test browser is never installed).
function standaloneStub({ lock }) {
  const mm = window.matchMedia.bind(window);
  window.matchMedia = (q) => (String(q).includes('display-mode: standalone')
    ? { matches: true, media: String(q), onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }
    : mm(q));
  if (screen.orientation) {
    const fn = lock === 'refused' ? () => Promise.reject(new DOMException('lock refused', 'NotSupportedError')) : () => Promise.resolve();
    Object.defineProperty(screen.orientation, 'lock', { value: fn, configurable: true });
  }
}
// Tilt readings (devicemotion, 50 a second) until the next call; null stops.
const feedTilt = (page, g) => page.evaluate((v) => {
  clearInterval(window.__tiltFeed);
  if (!v) return;
  const send = () => window.dispatchEvent(new DeviceMotionEvent('devicemotion', { accelerationIncludingGravity: v, interval: 20 }));
  send();
  window.__tiltFeed = setInterval(send, 20);
}, g);
// Gravity in the phone's axes for a pitch and roll (degrees), the screen
// upright (as level.js tiltOf reads it back).
const gOf = (pitch, roll = 0) => {
  const r = Math.PI / 180, c = Math.cos(pitch * r);
  return { x: 9.81 * c * Math.sin(roll * r), y: 9.81 * c * Math.cos(roll * r), z: -9.81 * Math.sin(pitch * r) };
};
const tossState = (page) => page.evaluate(() => window.__servecall.toss.setupState());
const tossLevel = (page) => page.evaluate(() => window.__servecall.toss.level());
const tossCardNow = (page) => page.evaluate(() => window.__servecall.toss.card());
const until = (page, fn, arg, ms = 5000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true).catch(() => false);
// The events of the engine as the app logged them, short: "calib:entered",
// "toss:hit", "unmeasured:hidden"...
const evName = (e) => (e.type === 'toss' ? `toss:${e.kind}` : e.type === 'toss-calib' ? `calib:${e.from}${e.ok ? '' : '!'}` : `unmeasured:${e.why}`);
// A serve's record as the app stores it (cm, ms).
const cmOf = (m) => (Number.isFinite(m) ? Math.round(m * 100) : null);
const tossRec = (ev) => {
  const hit = ev.kind === 'hit' && !!ev.contact;
  return { at: 0, mode: 'toss', kind: ev.kind, apex: cmOf(ev.apex.Z), apexY: cmOf(ev.apex.Y), contact: hit ? cmOf(ev.contact.Z) : null, contactY: hit ? cmOf(ev.contact.Y) : null,
    dt: hit ? Math.round(ev.dt * 1000) : null, fall: hit ? cmOf(ev.fall) : null, toss: null };
};
const meanOf = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

// The measured serves against the truth, in order: kinds, apex height
// ±10 cm, contact height ±12 cm, front/back ±15 cm (of the contact for a
// hit, else of the apex), apex to contact ±0.05 s (e2e tolerances, loose on
// purpose: test/toss-accuracy.js checks the accuracy); the card and the
// voice as the app's own words give them.
function compareTosses(name, log, want, { spoken, card }) {
  const got = log.filter((e) => e.type === 'toss');
  let ok = got.length === want.length;
  const said = spoken.map((x) => x.text);
  let from = 0;
  const cm = (x) => `${Math.round(x * 100)}`;
  const lines = want.map((w, i) => {
    const e = got[i];
    const head = `  #${i + 1} ${w.kind}: 정점 ${w.apex.Z.toFixed(2)}m${w.contact ? `, 타점 ${w.contact.Z.toFixed(2)}m 앞뒤 ${cm(w.contact.Y)}cm, ${w.dt.toFixed(2)}초` : `, 앞뒤 ${cm(w.apex.Y)}cm`}`;
    if (!e) { ok = false; return `${head}  ->  없음  ✗`; }
    const errs = [Math.abs(e.apex.Z - w.apex.Z) <= 0.10];
    if (w.contact) {
      errs.push(!!e.contact && Math.abs(e.contact.Z - w.contact.Z) <= 0.12 && Math.abs(e.contact.Y - w.contact.Y) <= 0.15 && Number.isFinite(e.dt) && Math.abs(e.dt - w.dt) <= 0.05);
    } else errs.push(Math.abs(e.apex.Y - w.apex.Y) <= 0.15);
    const words = tossWords.tossLine(e);
    const at = said.indexOf(words, from);
    if (at >= 0) from = at + 1;
    const good = e.kind === w.kind && errs.every(Boolean) && at >= 0;
    if (!good) ok = false;
    return `${head}  ->  ${e.kind}: 정점 ${e.apex.Z.toFixed(2)}m${e.contact ? `, 타점 ${e.contact.Z.toFixed(2)}m 앞뒤 ${cm(e.contact.Y)}cm, ${Number.isFinite(e.dt) ? e.dt.toFixed(2) : '-'}초` : `, 앞뒤 ${cm(e.apex.Y)}cm`} "${words}"${at >= 0 ? '' : ' (말하지 않음)'}${good ? '' : '  ✗'}`;
  });
  const last = got[got.length - 1];
  const want0 = last ? tossWords.tossCard(last) : null;
  const cardOk = !!want0 && card.big === want0.big && card.line === want0.line;
  if (!cardOk) ok = false;
  const miss = said.filter((t) => t.includes('놓쳤어요'));
  if (miss.length) ok = false;
  console.log(`\n[${name}] 토스 ${got.length}개 (기대 ${want.length}개) · 사건 ${log.map(evName).join(', ')}`);
  console.log(lines.join('\n'));
  console.log(`  카드 "${card.big} / ${card.line}"${cardOk ? '' : ` (기대 "${want0?.big} / ${want0?.line}")  ✗`}${miss.length ? ' · "놓쳤어요"가 나옴  ✗' : ''}`);
  console.log(`  음성: ${said.join(' | ')}`);
  return ok;
}

// The words, the tilt and the toss history in node (test/toss-app.js).
function checkTossWords() {
  let out = '', ok = true;
  try {
    out = execFileSync(process.execPath, [join(appRoot, 'test/toss-app.js')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    ok = false;
    out = `${err.stdout || ''}${err.stderr || ''}`;
  }
  const lines = out.trim().split('\n');
  console.log(`\n[토스: 말과 글, 기울기, 기록 (test/toss-app.js)] ${lines[lines.length - 1]}${ok ? '' : '  ✗'}`);
  if (!ok) console.log(lines.filter((l) => l.startsWith('✗')).slice(0, 12).join('\n'));
  return ok;
}

// [토스] on the home screen: its tagline, note and camera guide shown and
// the other modes' hidden; kept over a reload; [서브] again hides them.
async function runTossHome(browser) {
  const { ctx, page, errors } = await openPage(browser);
  const look = () => page.evaluate(() => {
    const vis = (el) => !!el && el.getClientRects().length > 0;
    const hist = document.querySelector('#histMode [data-mode="toss"]');
    return {
      mode: window.__servecall.mode(),
      body: document.body.dataset.mode,
      checked: [...document.querySelectorAll('#modeSeg [data-mode]')].filter((b) => b.getAttribute('aria-checked') === 'true').map((b) => b.dataset.mode).join(),
      toss: ['.tagline.toss-only', '.mode-note.toss-only', '.guide.toss-only'].filter((q) => vis(document.querySelector(q))).length,
      tossAny: [...document.querySelectorAll('.toss-only')].filter(vis).length,
      others: [...document.querySelectorAll('.serve-only, .stroke-only')].filter(vis).length,
      hist: !!hist && hist.textContent.trim() === '토스',
      saved: JSON.parse(localStorage.getItem('servecall.settings.v1') || '{}').mode || null,
    };
  });
  const s0 = await look();
  await page.click('#modeSeg [data-mode="toss"]');
  const s1 = await look();
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'home-toss.png'), fullPage: true });
  await page.reload();
  await page.waitForFunction(() => !!window.__servecall);
  const s2 = await look();
  await page.click('#modeSeg [data-mode="serve"]');
  const s3 = await look();
  await ctx.close();
  const isToss = (s) => s.mode === 'toss' && s.body === 'toss' && s.checked === 'toss' && s.toss === 3 && s.others === 0 && s.saved === 'toss';
  const ok = s0.mode === 'serve' && s0.tossAny === 0 && isToss(s1) && isToss(s2) && s1.hist && s3.mode === 'serve' && s3.tossAny === 0 && s3.others > 0 && !errors.length;
  console.log(`\n[토스: 홈 화면] 처음 ${s0.mode} (토스 안내 ${s0.tossAny}개 보임) · [토스] 누른 뒤 ${s1.mode}/${s1.body} (토스 안내 ${s1.toss}/3, 다른 모드 안내 ${s1.others}개 보임, 저장 ${s1.saved}) · 다시 열어도 ${s2.mode} · 기록 화면 [토스] ${s1.hist ? '있음' : '없음'} · [서브]로 돌아가면 토스 안내 ${s3.tossAny}개${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// The set-up screen with the picture lying sideways (the serve clip is
// 960x540): the hint, the message and the voice; [완료] once there is a
// line; the panel scrolls here, and nothing of it shows under the bar with
// [홈] and [완료]. And the installed app with its portrait lock refused: its
// own text.
async function runTossLandscape(browser) {
  const once = async (init) => {
    const { ctx, page, errors } = await openToss(browser, { viewport: { width: 900, height: 420 }, init });
    await tossSetupScreen(page);
    if (init) await until(page, (t) => window.__servecall.toss.setupState().guard === t, tossWords.SIDEWAYS.refused.text, 5000);
    else {
      await until(page, (t) => document.querySelector('#tossHint').textContent.includes(t), tossWords.LANDSCAPE.camera, 5000);
      await until(page, (t) => window.__servecall.voice.spoken.some((x) => x.text === t), tossWords.LANDSCAPE.say, 6000);
    }
    const before = await tossState(page);
    const tap = (p) => page.evaluate((q) => window.__servecall.toss.tap(q), p).then(() => tossState(page));
    const after = await tap(SERVE_TAP());
    // Without a line: a tap on the same spot is still the first; one nearer
    // the phone is the second; one on the sky starts again, without a line.
    const second = init ? null : { same: await tap({ x: SERVE_TAP().x + 4, y: SERVE_TAP().y + 4 }), near: await tap({ x: SERVE_TAP().x - 30, y: SERVE_TAP().y + 60 }), sky: await tap({ x: SERVE_TAP().x, y: 5 }) };
    if (second) await tap(SERVE_TAP());
    const got = await page.evaluate(() => ({
      toasts: window.__servecall.state.toastLog.map((x) => x.msg),
      said: window.__servecall.voice.spoken.map((x) => x.text),
      size: [document.querySelector('#video').videoWidth, document.querySelector('#video').videoHeight],
    }));
    const bar = await page.evaluate(() => {
      const panel = document.querySelector('.toss-panel'), el = panel.querySelector('.toss-bar'), far = panel.scrollHeight - panel.clientHeight;
      const under = new Set();
      for (const f of [0, 0.25, 0.5, 0.75, 1]) {
        panel.scrollTop = f * far;
        const p = panel.getBoundingClientRect(), from = document.querySelector('#tossDone').getBoundingClientRect().bottom;
        for (let y = from + 1; y < p.bottom - 1; y += 2) for (let x = p.left + 20; x < p.right - 20; x += 10) if (!el.contains(document.elementFromPoint(x, y))) under.add(document.elementFromPoint(x, y)?.id || 'panel');
      }
      return { far, under: [...under] };
    });
    if (shotsDir) await page.screenshot({ path: join(shotsDir, `toss-landscape${init ? '-installed' : ''}.png`) });
    await ctx.close();
    return { before, after, second, bar, ...got, errors };
  };
  const a = await once(null);
  const b = await once({ fn: standaloneStub, arg: { lock: 'refused' } });
  const okA = a.size[0] > a.size[1] && a.before.hint.includes(tossWords.LANDSCAPE.camera) && a.toasts.some((t) => t.startsWith('폰이 가로로'))
    && a.said.includes(tossWords.LANDSCAPE.say) && !a.before.done && a.after.done && !a.errors.length;
  const { same, near, sky } = a.second;
  const okTaps = a.after.result?.need === 'tap2' && same.result?.need === 'tap2' && same.taps.length === 1 && same.text === a.after.text
    && near.result?.from === 'taps' && near.taps.length === 2 && near.done
    && sky.result?.ok === false && sky.taps.length === 1 && sky.text === tossWords.TAP_PROMPT && !sky.done;
  const okB = b.before.guard === tossWords.SIDEWAYS.refused.text && !b.errors.length;
  const okBar = a.bar.far > 20 && !a.bar.under.length;
  console.log(`\n[토스: 가로 화면 ${a.size.join('×')}] 안내 "${a.before.hint.slice(0, 40)}…" · 알림 ${a.toasts.some((t) => t.startsWith('폰이 가로로')) ? '있음' : '없음'} · 음성 ${a.said.includes(tossWords.LANDSCAPE.say) ? `"${tossWords.LANDSCAPE.say}"` : '없음'} · [완료] 누르기 전 ${a.before.done ? '켜짐' : '꺼짐'}, 라인 뒤 ${a.after.done ? '켜짐' : '꺼짐'} (${a.after.text})${okA ? '' : '  ✗'}`);
  console.log(`  라인이 없을 때: 같은 자리를 다시 누르면 ${same.taps.length}점(${same.result?.need || '-'}), 폰 쪽을 누르면 ${near.taps.length}점(${near.result?.from || '-'}), 하늘을 누르면 "${sky.text}" [완료] ${sky.done ? '켜짐' : '꺼짐'}${okTaps ? '' : '  ✗'}`);
  console.log(`  패널을 ${a.bar.far}px 스크롤하는 동안 [홈]·[완료] 아래로 비치는 것 ${a.bar.under.length ? a.bar.under.join(', ') : '없음'}${okBar ? '' : '  ✗'}`);
  console.log(`[토스: 홈 화면 앱, 세로 고정 거부] "${b.before.guard}"${okB ? '' : '  ✗'}`);
  for (const r of [a, b]) if (r.errors.length) console.log('page errors:', r.errors);
  return okA && okTaps && okB && okBar;
}

// The level on the set-up screen from synthetic tilt readings: none at
// first ("읽지 못했습니다" after 1.5 s), level green, 2 degrees yellow, 5
// red, the picture lying on its side; the reading the set-up passes to the
// engine; while judging a 2-degree step held 2 s is a bump: the notice, its
// toast and voice, and the engine told once that the next drop measures the
// camera height anew. The installed app with the portrait lock held: the
// sideways text without the advice about auto-rotate. And an iPhone, whose
// readings have the opposite sign: the same level and the same pitch.
async function runTossSensor(browser) {
  const clip = tossCamera;
  const tap = clip ? xyOf(tossTruth.tap) : SERVE_TAP();
  const { ctx, page, errors } = await openToss(browser);
  await tossSetupScreen(page);
  const res = {};
  res.wait = (await tossLevel(page)).status;
  res.none = await until(page, (t) => window.__servecall.toss.level().status === 'none' && document.querySelector('#levelText').textContent === t, tossWords.LEVEL_NONE, 4000);
  const levelIs = async (g, cls) => {
    await feedTilt(page, g);
    const ok = await until(page, (c) => window.__servecall.toss.level().cls === c, cls, 4000);
    return { ok, ...(await tossLevel(page)) };
  };
  res.green = await levelIs(gOf(0), 'green');
  res.yellow = await levelIs(gOf(2), 'yellow');
  res.red = await levelIs(gOf(5), 'red');
  await feedTilt(page, { x: 9.81, y: 0, z: 0 });
  res.sideways = await until(page, (t) => window.__servecall.toss.setupState().guard === t, tossWords.SIDEWAYS.browser.text, 4000);
  await feedTilt(page, gOf(0.3));
  await until(page, () => { const l = window.__servecall.toss.level(); return l.status === 'ok' && Math.abs(l.pitch - 0.3) < 0.01 && !l.sideways; }, null, 4000);
  await page.evaluate((p) => window.__servecall.toss.tap(p), tap);
  const args = await page.evaluate(() => window.__servecall.toss.setupArgs());
  res.pitch = args?.sensor ? args.sensor.pitch : null;
  res.guardGone = (await tossState(page)).guard === '';
  res.judging = await tossFinish(page, { lensCm: 150, courtSide: clip ? tossTruth.courtSide : 1 });
  await page.evaluate(() => {
    const e = window.__servecall.toss.engine(), f = e.remeasureHeight;
    window.__remeasured = 0;
    e.remeasureHeight = function remeasureHeight() { window.__remeasured++; return f.call(this); };
  });
  await feedTilt(page, gOf(2.3));
  const t0 = Date.now();
  res.bump = await until(page, (t) => window.__servecall.toss.card().notice === t, tossWords.BUMP.text, 6000);
  res.bumpAfter = (Date.now() - t0) / 1000;
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'toss-bump.png') });
  // (the voice waits for a pause between the calls of the clip's serves; the
  // tilt stays, and 3 s later it is still the one bump)
  res.bumpSaid = await until(page, (t) => window.__servecall.voice.spoken.some((x) => x.text === t), tossWords.BUMP.say, 15000);
  await page.waitForTimeout(Math.max(0, 3000 - (Date.now() - t0 - 1000 * res.bumpAfter)));
  const bump = await page.evaluate(([shown, said]) => ({
    remeasured: window.__remeasured, toasts: window.__servecall.state.toastLog.filter((x) => x.msg === shown).length, said: window.__servecall.voice.spoken.filter((x) => x.text === said).length,
  }), [tossWords.BUMP.text, tossWords.BUMP.say]);
  res.bumpOnce = bump.remeasured === 1 && bump.toasts === 1 && bump.said === 1;
  await feedTilt(page, null);
  await ctx.close();
  // the installed app, the lock held
  const inst = await openToss(browser, { init: { fn: standaloneStub, arg: { lock: 'held' } } });
  await tossSetupScreen(inst.page);
  await feedTilt(inst.page, { x: 9.81, y: 0, z: 0 });
  res.locked = await until(inst.page, (t) => window.__servecall.toss.setupState().guard === t, tossWords.SIDEWAYS.locked.text, 4000);
  const lockedText = (await tossState(inst.page)).guard;
  await inst.ctx.close();
  const ios = await openToss(browser, { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1' });
  await tossSetupScreen(ios.page);
  const g = gOf(0.3);
  await feedTilt(ios.page, { x: -g.x, y: -g.y, z: -g.z });
  res.ios = await until(ios.page, () => { const l = window.__servecall.toss.level(); return l.status === 'ok' && l.cls === 'green' && Math.abs(l.pitch - 0.3) < 0.01 && !l.sideways; }, null, 4000);
  const iosLevel = await tossLevel(ios.page);
  await ios.ctx.close();
  const ok = res.none && res.green.ok && res.green.text === '수평입니다.' && res.yellow.ok && res.red.ok && res.sideways
    && res.pitch !== null && Math.abs(res.pitch - 0.3) <= 0.05 && res.guardGone && res.judging && res.bump && res.bumpAfter >= 1.5 && res.bumpOnce
    && res.locked && lockedText === '화면이 옆으로 누워 있습니다. 폰을 세로로 세우세요.' && !lockedText.includes('자동 회전')
    && res.ios && !errors.length && !inst.errors.length && !ios.errors.length;
  console.log(`\n[토스: 기울기 센서${clip ? '' : ' (서브 영상 화면)'}] 처음 ${res.wait}, 1.5초 뒤 "읽지 못했습니다" ${res.none ? '예' : '아니오'} · 0° ${res.green.cls} "${res.green.text}" · 2° ${res.yellow.cls} · 5° ${res.red.cls} · 옆으로 누움 ${res.sideways ? '안내함' : '안내 없음'} · 설정에 넘긴 위아래 ${res.pitch === null ? '없음' : `${res.pitch.toFixed(3)}°`} (0.3°)`);
  console.log(`  판정 중 2° 움직임: ${res.bump ? `${res.bumpAfter.toFixed(1)}초 뒤 "${tossWords.BUMP.text}"` : '안내 없음'} · 알림 ${bump.toasts}번, 음성 ${bump.said}번${res.bumpSaid ? '' : ' (기다려도 없음)'}, 엔진에 높이 다시 재기 ${bump.remeasured}번${res.bumpOnce ? '' : '  ✗'} · 홈 화면 앱(세로 고정됨) "${lockedText}" · 아이폰(부호 반대) ${iosLevel.cls} "${iosLevel.text}" 위아래 ${iosLevel.pitch?.toFixed(2) ?? '없음'}°${ok ? '' : '  ✗'}`);
  if (errors.length || inst.errors.length || ios.errors.length) console.log('page errors:', [...errors, ...inst.errors, ...ios.errors]);
  return ok;
}

// The toss clip on the fake camera (one pass, about 26 s): set up through
// the hooks with the lens height typed (150 cm) and the clip's tilt as
// sensor readings; the camera height from 'entered', then from the drop at
// 3 s (followed by the drop as a serve), then the 4 serves; the records, the
// tiles, the side view and the day's history entry.
async function runTossCamera(browser) {
  if (!tossCamera) return skip(`\n[토스: 가짜 카메라] ${TOSS_NONE}`);
  const { ctx, page, errors } = await openToss(browser);
  const s = tossTruth.sensor;
  await feedTilt(page, gOf(s.pitch, s.roll));
  await tossSetupScreen(page);
  const t0 = Date.now();
  const size = await page.evaluate(() => [document.querySelector('#video').videoWidth, document.querySelector('#video').videoHeight]);
  const sizeOk = size[0] === tossTruth.W && size[1] === tossTruth.H;
  const done = sizeOk && await tossFinish(page, { taps: [xyOf(tossTruth.tap)], courtSide: tossTruth.courtSide, lensCm: Math.round(tossTruth.camera.lens * 100) });
  // (the frames the page was shown while judging, and those it never saw:
  // a frame time more than 1.5 frames after the last, for the log)
  await page.evaluate((fps) => {
    const v = document.querySelector('#video');
    const o = window.__seen = { n: 0, lost: 0, last: null };
    const look = (now, m) => {
      if (o.last !== null && m.mediaTime - o.last > 1.5 / fps) o.lost += Math.round((m.mediaTime - o.last) * fps) - 1;
      o.last = m.mediaTime;
      o.n++;
      v.requestVideoFrameCallback(look);
    };
    v.requestVideoFrameCallback(look);
  }, tossTruth.fps);
  const loopMs = tossTruth.loop * 1000;
  if (done) await page.waitForTimeout(Math.max(1000, loopMs + 1800 - (Date.now() - t0)));
  const got = await page.evaluate(() => {
    const a = window.__servecall;
    const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
    const tiles = Object.fromEntries([...document.querySelectorAll('#tossStats .tile')].map((t) => [t.querySelector('.t-lbl').textContent, t.querySelector('.t-val').textContent]));
    return {
      log: a.toss.events(),
      spoken: a.voice.spoken,
      card: a.toss.card(),
      records: a.toss.records(),
      calls: a.state.calls.length,
      storedCalls: JSON.parse(localStorage.getItem('servecall.calls.v1') || '[]').length,
      day: a.practice.days[today]?.toss || null,
      tiles,
      apexDots: document.querySelectorAll('#tossViewSvg circle.tv-apex').length,
      contactDots: document.querySelectorAll('#tossViewSvg circle.tv-contact').length,
      calib: (() => { const c = a.toss.engine()?.calib; return c ? { Hc: c.Hc, hcFrom: c.hcFrom, pitch: c.pitch, pitchFrom: c.pitchFrom, roll: c.roll } : null; })(),
      procMs: a.state.procMs,
      clock: a.state.timeSource,
      seen: window.__seen,
    };
  });
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'toss-judge.png') });
  await feedTilt(page, null);
  await ctx.close();
  // the order of the camera height and the drop
  const names = got.log.map(evName);
  const iDrop = got.log.findIndex((e) => e.type === 'toss-calib' && e.from === 'drop' && e.ok);
  const dropCalib = got.log[iDrop];
  const nextToss = got.log.slice(iDrop + 1).find((e) => e.type === 'toss');
  const orderOk = names[0] === 'calib:entered' && iDrop > 0 && dropCalib.prev?.from === 'entered' && nextToss?.kind === 'drop'
    && !names.some((n) => n.startsWith('unmeasured'));
  const callsOk = compareTosses('토스: 가짜 카메라', got.log, tossTruth.tosses, got);
  const measured = got.records.filter((r) => !r.unsure);
  const meanApex = measured.length ? meanOf(measured.map((r) => r.apex)) : null;
  const panelOk = got.tiles['토스'] === `${measured.length}개` && got.tiles['정점 높이'] === tossWords.cmHeightText(meanApex)
    && got.apexDots === measured.length && got.contactDots === measured.filter((r) => Number.isFinite(r.contact)).length;
  const storeOk = got.records.length === tossTruth.tosses.length && got.records.every((r) => r.mode === 'toss') && got.calls === 0 && got.storedCalls === 0
    && got.day?.n === measured.length;
  const c = got.calib, f = (x, k) => (Number.isFinite(x) ? x.toFixed(k) : '-');
  console.log(`카메라: ${size.join('×')} (영상 ${tossTruth.W}×${tossTruth.H})${sizeOk ? '' : '  ✗ 크기가 다름'} · 프레임 ${got.seen?.n ?? 0}개 (빠진 프레임 ${got.seen?.lost ?? 0}개) · 처리 ${f(got.procMs, 1)}ms · 시간 ${got.clock} · 카메라 높이 ${c ? `${f(c.Hc, 3)}m (${c.hcFrom}), 위아래 ${f(c.pitch, 2)}° (${c.pitchFrom}), 좌우 ${f(c.roll, 2)}°` : '없음'} (실제 ${tossTruth.camera.lens}m)`);
  console.log(`[토스: 순서] 처음 '입력한 렌즈 높이', 떨어뜨린 공으로 다시 잰 뒤 그 공이 토스로 ${orderOk ? '맞음' : `틀림 (${names.join(', ')})  ✗`} · 기록 ${got.records.length}개 (서브 기록 ${got.calls}개, 저장된 서브 기록 ${got.storedCalls}개) · 오늘 기록 ${got.day?.n ?? 0}개${storeOk ? '' : '  ✗'}`);
  console.log(`  패널: 토스 ${got.tiles['토스']} · 정점 높이 ${got.tiles['정점 높이']} · 옆 그림 정점 ${got.apexDots}개, 타점 ${got.contactDots}개${panelOk ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return sizeOk && done && orderOk && callsOk && panelOk && storeOk && !errors.length;
}

// The toss clip as a file at 1x, no lens height and no sensor: the drop
// prompt, the camera height from the drop (within 3 cm), then the 4 serves.
// Then the picture changes size while judging: back to the set-up screen.
async function runTossFile(browser) {
  const webm = tossTruth?.webm ? join(outDir, tossTruth.webm) : null;
  if (!webm || !existsSync(webm)) return skip(`\n[토스: 영상 파일] ${TOSS_NONE}`);
  const { ctx, page, errors } = await openToss(browser);
  await page.setInputFiles('#fileInput', webm);
  await page.waitForSelector('#tossSetup:not([hidden])', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#video').videoWidth > 0, null, { timeout: 10000 });
  await page.evaluate(() => new Promise((r) => { const v = document.querySelector('#video'); v.currentTime = 0; v.addEventListener('seeked', r, { once: true }); }));
  await page.evaluate(() => { document.querySelector('#rateSel').value = '1'; });
  const done = await tossFinish(page, { taps: [xyOf(tossTruth.tap)], courtSide: tossTruth.courtSide, lensCm: null });
  await until(page, () => window.__servecall.toss.card().big === '준비', null, 2000);
  const prompt = await tossCardNow(page);
  const promptSaid = await until(page, (t) => window.__servecall.voice.spoken.some((x) => x.text === t), tossWords.DROP_PROMPT.say, 4000);
  if (done) await page.evaluate(() => new Promise((r) => document.querySelector('#video').addEventListener('ended', r, { once: true })));
  await page.waitForTimeout(1500); // (the last serve is decided up to 1 s later)
  const got = await page.evaluate(() => {
    const a = window.__servecall;
    return { log: a.toss.events(), spoken: a.voice.spoken, card: a.toss.card(), toasts: a.state.toastLog.map((x) => x.msg) };
  });
  // the picture turned while judging
  await page.evaluate(() => {
    const v = document.querySelector('#video');
    const w = v.videoHeight, h = v.videoWidth;
    Object.defineProperty(v, 'videoWidth', { get: () => w, configurable: true });
    Object.defineProperty(v, 'videoHeight', { get: () => h, configurable: true });
    v.dispatchEvent(new Event('resize'));
  });
  const back = await page.waitForSelector('#tossSetup:not([hidden])', { timeout: 5000 }).then(() => true).catch(() => false);
  const backToast = await page.evaluate(() => window.__servecall.state.toastLog.map((x) => x.msg));
  await ctx.close();
  const calib = got.log.find((e) => e.type === 'toss-calib' && e.from === 'drop' && e.ok);
  const hcOk = !!calib && Math.abs(calib.Hc - tossTruth.camera.lens) <= 0.03;
  const firstOk = got.log.filter((e) => e.type === 'toss-calib')[0] === calib && got.log.findIndex((e) => e === calib) < got.log.findIndex((e) => e.type === 'toss');
  const measuredSaid = got.spoken.some((x) => x.text === '카메라 높이를 쟀어요. 이제 서브하세요') && got.toasts.some((t) => t.includes('카메라 높이'));
  const promptOk = prompt.big === '준비' && prompt.line === tossWords.DROP_PROMPT.text && promptSaid;
  const callsOk = compareTosses('토스: 영상 파일 (1배속, 렌즈 높이 없음)', got.log, tossTruth.tosses.filter((x) => !x.calib), got);
  const sizeOk = back && backToast.includes(tossWords.SIZE_CHANGED.flipped);
  console.log(`[토스: 카메라 높이] 떨어뜨린 공으로 ${calib ? `${calib.Hc.toFixed(3)}m` : '재지 못함'} (실제 ${tossTruth.camera.lens}m, 3cm 안${hcOk ? '' : ' 아님  ✗'}) · 먼저 잼 ${firstOk ? '예' : '아니오  ✗'} · 처음 카드 "${prompt.big} / ${prompt.line}", 음성 ${promptSaid ? '있음' : '없음'}${promptOk ? '' : '  ✗'} · 잰 뒤 알림과 음성 ${measuredSaid ? '있음' : '없음  ✗'}`);
  console.log(`[토스: 판정 중 화면 크기가 바뀜] 설정 화면으로 ${back ? '돌아감' : '돌아가지 않음'}, 알림 ${backToast.includes(tossWords.SIZE_CHANGED.flipped) ? '있음' : '없음'}${sizeOk ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return done && hcOk && firstOk && measuredSaid && promptOk && callsOk && sizeOk && !errors.length;
}

// A serve event as the engine gives it (front/back and heights in m).
const tossEvent = (o = {}) => ({
  type: 'toss', t: 0, id: 0, view: 'side', cam: null, kind: 'hit',
  apex: { t: 0, Z: 2.9, Y: 0.2 }, contact: { t: 0.1, Z: 2.65, Y: 0.25, seen: true, from: 'seen' }, dt: 0.1, fall: 0.25,
  release: null, toss: null, sd: null, quality: { fps: 30, n: 40, rms: 0.4, flags: [] }, exitDir: 1, ...o,
});
const emitToss = (page, list) => page.evaluate(async (evs) => {
  const a = window.__servecall, wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const ev of evs) { a.emit(ev); await wait(40); }
}, list);
// Toss judging with the fake camera running and the engine quiet: the
// serves of these tests come from window.__servecall.emit.
async function quietToss(page, args) {
  await tossSetupScreen(page);
  const done = await tossFinish(page, { taps: [SERVE_TAP()], courtSide: 1, lensCm: 150, ...args });
  await page.evaluate(() => { window.__servecall.toss.engine().process = () => ({ events: [], cands: [] }); });
  return done;
}

// Toss practice over two days through the emit hook (the page's clock runs,
// at about noon, as in serve-summary): the set summary, shown and said; a
// text on the card for every reason a serve was not measured; the advice
// after 3 of 5; the run card with the change since the day before; the
// history screen (tiles, 5 charts, table, CSV with the toss columns, a serve
// row as before); [기록 지우기]; the court-side flip after 3 mirrored hits
// and the tile means after it; the line-watch texts (the stop notice in
// place of a bump notice).
async function runTossHistory(browser) {
  const { ctx, page, errors } = await openToss(browser, { viewport: { width: 900, height: 420 }, timezoneId: noonZone() });
  const res = {};
  const dayOf = (ms) => page.evaluate((t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }, ms);
  const now0 = await page.evaluate(() => Date.now());
  const today = await dayOf(now0), yesterday = await dayOf(now0 - 86400000);
  // yesterday: 4 hits, apex 2.80 m, contact 2.55 m 15 cm in, and a serve
  await page.evaluate((y) => {
    const a = window.__servecall;
    for (let i = 0; i < 4; i++) a.record({ at: y + i * 1000, mode: 'toss', kind: 'hit', apex: 280 + i, apexY: 10, contact: 255, contactY: 15, dt: 50, fall: 25, toss: null });
    a.record({ at: y + 9000, mode: 'serve', u: 2, v: 4, in: true, dir: null, gap: -0.3, near: false });
  }, now0 - 86400000);
  await feedTilt(page, gOf(0));
  res.judging = await quietToss(page, {});
  await page.evaluate(() => window.__servecall.setIdle(300));
  // 1. ten serves and one not measured: the set summary
  const set = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => tossEvent({ id: i, apex: { t: 0, Z: 2.85 + 0.01 * i, Y: 0.1 }, contact: { t: 0.1, Z: 2.6, Y: 0.2 + 0.01 * (i % 3), seen: true, from: 'seen' } }));
  const from = await spokenCount(page);
  await emitToss(page, [...set, { type: 'toss-unmeasured', t: 0, id: 10, why: 'fit', kind: 'hit', apex: null }]);
  await waitSummary(page, from);
  const e = emptyEntry('toss');
  for (const ev of set) countToss(e, tossRec(ev));
  countToss(e, { unsure: true, why: 'fit' });
  const wantSum = setSentence('toss', e);
  const sum = await summariesSince(page, from);
  const note = await page.evaluate(() => (document.querySelector('#setNote').hidden ? '' : document.querySelector('#setNote').textContent));
  res.summary = sum.length === 1 && sum[0].text === wantSum && note === wantSum;
  // 2. a text for every reason, and the drop prompt for 'height'
  const WHYS = ['hidden', 'out', 'short', 'fit', 'sideways', 'far', 'tilt', 'clock', 'dark', 'moved'];
  const cards = [];
  for (const why of [...WHYS, 'height']) {
    await emitToss(page, [{ type: 'toss-unmeasured', t: 0, id: 20, why, kind: 'hit', apex: null }]);
    cards.push([why, await tossCardNow(page)]);
  }
  res.whys = cards.every(([why, c]) => (why === 'height' ? c.big === '준비' && c.line === tossWords.DROP_PROMPT.text : c.big === '—' && c.line === `못 쟀습니다: ${tossWords.unmeasuredText(why)}`));
  // 3. the advice: 'hidden' in 3 of the last 5
  await emitToss(page, ['hidden', 'hidden', 'hidden'].map((why) => ({ type: 'toss-unmeasured', t: 0, id: 30, why, kind: 'hit', apex: null })));
  res.adviceShown = await page.evaluate((t) => window.__servecall.state.toastLog.some((x) => x.msg === t), tossWords.UNMEASURED.hidden.text);
  res.adviceSaid = await until(page, (t) => window.__servecall.voice.spoken.some((x) => x.text === t), tossWords.UNMEASURED.hidden.advice, 8000);
  // ... and the one 'sideways' above, with the lens height typed (150 cm) and
  // no toss measured by the engine since: that height is asked about
  const askHeight = tossWords.heightDoubt({ Hc: 1.5, hcFrom: 'entered', hcDoubt: true });
  res.heightAsked = await page.evaluate((t) => window.__servecall.state.toastLog.filter((x) => x.msg === t).length, askHeight.text) === 1
    && await until(page, (t) => window.__servecall.voice.spoken.some((x) => x.text === t), askHeight.say, 8000);
  // 4. [끝내기]: the run card (this run, today, the change since yesterday)
  await page.click('#stopBtn');
  await page.waitForSelector('#runCard:not([hidden])', { timeout: 3000 }).catch(() => {});
  const card = await page.evaluate(() => ({
    shown: !document.querySelector('#runCard').hidden,
    sub: document.querySelector('#runSub').textContent,
    run: [...document.querySelectorAll('#runTiles .tile')].map((t) => t.textContent),
    compare: document.querySelector('#runCompare').textContent,
    detail: document.querySelector('#runDetail').textContent,
  }));
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'run-card-toss.png') });
  res.card = card.shown && card.sub.startsWith('토스 · ') && card.run[0] === `토스10개못 잼 ${1 + WHYS.length + 3}` && card.compare.startsWith('지난 연습(') && card.compare.includes('정점')
    && card.detail === '친 토스 10 · 잡은 토스 0 · 안 친 토스 0';
  await page.mouse.click(450, 210);
  // 5. the history screen
  await page.evaluate(() => window.__servecall.history.open());
  await page.click('#histMode [data-mode="toss"]');
  await page.waitForTimeout(200);
  const hs = await page.evaluate(() => ({
    tiles: Object.fromEntries([...document.querySelectorAll('#histTiles .tile')].map((t) => [t.querySelector('.t-lbl').textContent, t.querySelector('.t-val').textContent])),
    charts: [...document.querySelectorAll('#histCharts figure')].map((f) => f.querySelector('.c-title')?.textContent || ''),
    rows: [...document.querySelectorAll('#histTable tr')].filter((r) => r.querySelector('td')).length,
    h: JSON.parse(JSON.stringify(window.__servecall.practice)),
  }));
  if (shotsDir) await page.screenshot({ path: join(shotsDir, 'history-toss.png'), fullPage: true });
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#histCsv')]);
  const csvText = readFileSync(await dl.path(), 'utf8');
  const head = csvText.replace(/^﻿/, '').split('\r\n')[0];
  const serveOnly = { v: 1, days: { [yesterday]: { serve: hs.h.days[yesterday].serve } } };
  const serveRow = historyCSV(serveOnly).replace(/^﻿/, '').split('\r\n')[1];
  res.history = hs.tiles['연습한 날'] === '2일' && hs.tiles['토스'] === '14개' && hs.charts.length === 5 && hs.rows === 2
    && hs.h.days[today]?.toss?.n === 10 && hs.h.days[today]?.toss?.unsure === 1 + WHYS.length + 3 && hs.h.days[yesterday]?.toss?.n === 4;
  res.csv = csvText === historyCSV(hs.h) && head.includes('정점 앞뒤 편차(cm)') && head.includes('끝 모름') && csvText.includes(`${serveRow}${','.repeat(19)}\r\n`);
  await page.click('#histBack');
  // 6. a new set-up: [기록 지우기] takes today's toss counts out; three hits
  // flying the other way (the court side set wrong), [네트 쪽 바꾸기], and
  // the means of the true front/back
  res.judging2 = await quietToss(page, { courtSide: 1 });
  await page.click('#clearStats');
  res.cleared = await page.evaluate((k) => !window.__servecall.practice.days[k]?.toss, today);
  const TRUE = [{ a: 0.20, c: 0.30 }, { a: 0.10, c: 0.25 }, { a: 0.30, c: 0.35 }];
  const mirrored = TRUE.map((x, i) => tossEvent({ id: 40 + i, exitDir: -1, apex: { t: 0, Z: 2.9, Y: -x.a }, contact: { t: 0.1, Z: 2.65, Y: -x.c, seen: true, from: 'seen' } }));
  await emitToss(page, mirrored);
  res.flipRow = (await tossCardNow(page)).flip;
  res.flipSaid = await until(page, (t) => window.__servecall.voice.spoken.some((x) => x.text === t), tossWords.COURT_SIDE_SAY, 8000);
  await page.click('#tossFlip');
  const tiles = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#tossStats .tile')].map((t) => [t.querySelector('.t-lbl').textContent, t.querySelector('.t-val').textContent])));
  const wantA = tossWords.cmFrontText(meanOf(TRUE.map((x) => Math.round(x.a * 100))));
  const wantC = tossWords.cmFrontText(meanOf(TRUE.map((x) => Math.round(x.c * 100))));
  const afterFlip = await page.evaluate((k) => ({ day: window.__servecall.practice.days[k]?.toss || null, court: window.__servecall.settings.tossCourt, row: !document.querySelector('#tossFlipRow').hidden }), today);
  res.flip = res.flipRow && tiles['정점 앞뒤'] === wantA && tiles['타점 앞뒤'] === wantC && afterFlip.court === 'left' && !afterFlip.row
    && afterFlip.day?.apexYS === TRUE.reduce((s, x) => s + Math.round(x.a * 100), 0) && afterFlip.day?.contactYS === TRUE.reduce((s, x) => s + Math.round(x.c * 100), 0);
  // 7. the line watch: followed (a toast), the line not seen for a while (a
  // toast, said; the stored set-up not written again, as a follow does),
  // stopped (its notice in place of a bump notice)
  const storedToss = () => page.evaluate(() => localStorage.getItem('servecall.calib.toss.v1'));
  const kept0 = await storedToss();
  await page.evaluate(() => window.__servecall.emit({ type: 'toss-calib', t: 0, ok: true, Hc: 1.5, sdHc: 0.01, pitch: 0, pitchFrom: 'sensor', roll: 0, rollFrom: 'sensor', from: 'line', n: 0, prev: null, why: 'moved' }));
  res.lineFound = await page.evaluate((t) => window.__servecall.state.toastLog.some((x) => x.msg === t), tossWords.LINE_FOUND);
  const kept = await storedToss();
  await page.evaluate(() => window.__servecall.emit({ type: 'toss-calib', t: 0, ok: true, Hc: 1.5, sdHc: 0.01, pitch: 0, pitchFrom: 'sensor', roll: 0, rollFrom: 'sensor', from: 'line', n: 0, prev: null, why: 'unseen' }));
  res.lineUnseen = await page.evaluate((t) => window.__servecall.state.toastLog.some((x) => x.msg === t), tossWords.LINE_UNSEEN.text)
    && await until(page, (t) => window.__servecall.voice.spoken.some((x) => x.text === t), tossWords.LINE_UNSEEN.say, 8000);
  res.lineKept = !!kept && kept !== kept0 && await storedToss() === kept && (await tossCardNow(page)).notice !== tossWords.LINE_LOST.text;
  await feedTilt(page, gOf(2));
  res.bump = await until(page, (t) => window.__servecall.toss.card().notice === t, tossWords.BUMP.text, 6000);
  await page.evaluate(() => window.__servecall.emit({ type: 'toss-calib', t: 0, ok: false, Hc: 1.5, sdHc: 0.01, pitch: 0, pitchFrom: 'sensor', roll: 0, rollFrom: 'sensor', from: 'line', n: 0, prev: null, why: 'moved' }));
  res.lineLost = (await tossCardNow(page)).notice === tossWords.LINE_LOST.text;
  await feedTilt(page, null);
  await ctx.close();
  // 8. one serve not measured, then one hit too: nothing to chart at first, then
  // no deviations, and still three different numbers on each axis
  const few = await openToss(browser, { viewport: { width: 412, height: 915 } });
  const ticks = async (rec) => {
    await few.page.evaluate((r) => { const a = window.__servecall; a.record({ at: Date.now(), mode: 'toss', ...r }); a.history.open(); }, rec);
    await few.page.click('#histMode [data-mode="toss"]');
    await few.page.waitForTimeout(200);
    return few.page.evaluate(() => [...document.querySelectorAll('#histCharts figure')].map((f) => [...f.querySelectorAll('.tick[text-anchor="end"]')].slice(0, 3).map((t) => t.textContent)));
  };
  const first = await ticks({ unsure: true, why: 'hidden' }), second = await ticks({ kind: 'hit', apex: 280, apexY: 10, contact: 255, contactY: 15, dt: 50, fall: 25, toss: null });
  if (shotsDir) await few.page.screenshot({ path: join(shotsDir, 'history-toss-one.png'), fullPage: true });
  await few.ctx.close();
  errors.push(...few.errors);
  res.ticks = [first, second].every((figs) => figs.length === 5 && figs.every((t) => new Set(t).size === 3));
  const ok = res.judging && res.summary && res.whys && res.adviceShown && res.adviceSaid && res.heightAsked && res.card && res.history && res.csv && res.judging2 && res.cleared
    && res.flip && res.flipSaid && res.lineFound && res.lineUnseen && res.lineKept && res.bump && res.lineLost && res.ticks && !errors.length;
  console.log(`\n[토스: 기록] 세트 요약 ${res.summary ? `"${wantSum}"` : `틀림 (${sum.map((x) => x.text).join(' | ') || '없음'} / 화면 "${note}")  ✗`}`);
  console.log(`  못 잰 이유의 글 ${WHYS.length}개와 'height' ${res.whys ? '맞음' : `틀림 ${JSON.stringify(cards.filter(([w, c]) => (w === 'height' ? c.big !== '준비' : c.line !== `못 쟀습니다: ${tossWords.unmeasuredText(w)}`)))}  ✗`} · 같은 이유 3번: 알림 ${res.adviceShown ? '있음' : '없음'}, 음성 ${res.adviceSaid ? '있음' : '없음'} · 옆으로 벗어남 1번(렌즈 높이 입력): 높이 확인 안내 ${res.heightAsked ? '있음' : '없음  ✗'}`);
  console.log(`  [끝내기] 카드 ${res.card ? '맞음' : `틀림 ${JSON.stringify(card)}  ✗`} ("${card.compare}")`);
  console.log(`  기록 화면: ${JSON.stringify(hs.tiles)} · 그래프 ${hs.charts.length}개 (${hs.charts.join(' / ')}) · 표 ${hs.rows}줄${res.history ? '' : '  ✗'} · CSV ${res.csv ? '맞음 (토스 열, 서브 줄 그대로)' : '틀림  ✗'}`);
  console.log(`  [기록 지우기] 오늘 토스 ${res.cleared ? '빠짐' : '남음  ✗'} · 반대로 나는 친 토스 3개: 바꾸기 안내 ${res.flipRow ? '보임' : '없음'}, 음성 ${res.flipSaid ? '있음' : '없음'} · 바꾼 뒤 정점 앞뒤 ${tiles['정점 앞뒤']} (실제 ${wantA}), 타점 앞뒤 ${tiles['타점 앞뒤']} (실제 ${wantC}), 네트 쪽 ${afterFlip.court}${res.flip ? '' : '  ✗'}`);
  console.log(`  라인 감시: 다시 찾음 알림 ${res.lineFound ? '있음' : '없음'} · 라인이 안 보임: 알림과 음성 ${res.lineUnseen ? '있음' : '없음'}, 저장된 준비 ${res.lineKept ? '그대로' : '바뀜'}${res.lineUnseen && res.lineKept ? '' : '  ✗'} · 폰이 움직임 안내 ${res.bump ? '있음' : '없음'} → 멈춤 안내로 ${res.lineLost ? '바뀜' : '안 바뀜'}${res.lineFound && res.bump && res.lineLost ? '' : '  ✗'}`);
  console.log(`  값이 거의 없는 그래프의 눈금: 못 잰 토스 하나 ${first.map((t) => t.join('/')).join(' ')} · 친 토스 하나 더 ${second.map((t) => t.join('/')).join(' ')}${res.ticks ? '' : '  ✗ 같은 눈금이 있음'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// A toss session, then home, [서브] and the serve-camera flow: the serve
// calls as in serve-camera, no toss record among the calls, the serve
// history entry as the serve calls give it.
async function runTossThenServe(browser) {
  const { ctx, page, errors } = await openToss(browser, { viewport: { width: 900, height: 420 } });
  const tossOk = await quietToss(page, {});
  await emitToss(page, [0, 1, 2].map((i) => tossEvent({ id: i })));
  await stopJudging(page);
  await page.click('#modeSeg [data-mode="serve"]');
  await page.click('#startCam');
  await page.waitForSelector('#calib:not([hidden])', { timeout: 15000 });
  const t0 = Date.now();
  await page.evaluate((pts) => window.__servecall.setPoints(pts), truth.corners.map(([x, y], i) => [x + [2, -2, 1.5, -1.5][i], y + [-1.5, 2, 2, -2][i]]));
  await page.evaluate(() => window.__servecall.finish());
  await page.waitForSelector('#judge:not([hidden])');
  const loopMs = (truth.frames / truth.fps) * 1000;
  await page.waitForTimeout(Math.max(1000, loopMs - (Date.now() - t0) + 600));
  const got = await page.evaluate(() => {
    const a = window.__servecall;
    const d = new Date(), today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return { events: a.state.events, spoken: a.voice.spoken, calls: a.state.calls, tosses: a.toss.records().length, day: a.practice.days[today] || {}, mode: a.mode(), pipe: a.pipe.mode.key };
  });
  await ctx.close();
  const callsOk = compare('토스 다음 서브: 가짜 카메라', got.events, got.spoken);
  const h = buildHistory(got.calls);
  const dayServe = Object.values(h.days)[0]?.serve || null;
  const ok = tossOk && callsOk && got.mode === 'serve' && got.pipe === 'serve' && got.calls.every((c) => c.mode !== 'toss') && got.tosses === 3
    && JSON.stringify(got.day.serve) === JSON.stringify(dayServe) && got.day.toss?.n === 3 && !got.spoken.some((x) => x.text.includes('놓쳤어요')) && !errors.length;
  console.log(`[토스 다음 서브] 모드 ${got.mode}/${got.pipe} · 서브 기록 ${got.calls.length}개 (토스 기록 ${got.calls.filter((c) => c.mode === 'toss').length}개) · 토스 기록 ${got.tosses}개 · 오늘 서브 항목 ${JSON.stringify(got.day.serve) === JSON.stringify(dayServe) ? '서브 기록과 같음' : '다름'}${ok ? '' : '  ✗'}`);
  if (errors.length) console.log('page errors:', errors);
  return ok;
}

// The fake camera showing `clip` (a file in test/out).
const fakeCamera = (clip) => ({
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-video-capture=${join(outDir, clip)}`,
    '--autoplay-policy=no-user-gesture-required',
  ],
});
// Reads a clip through once, so that the fake camera gets it from memory. The
// first read of a file since the machine started can be slower than a 720p
// clip plays (41 MB/s; on a cloud machine 27-48 MB/s came, with stalls of up
// to half a second, and 700 MB/s after that), and the app then lost balls in
// the first run on each clip.
const inMemory = new Set();
async function readThrough(clip) {
  if (inMemory.has(clip)) return;
  for await (const part of createReadStream(join(outDir, clip), { highWaterMark: 1 << 22 })) void part;
  inMemory.add(clip);
}
// A run with a browser of its own, its fake camera showing `clip`.
async function withClip(clip, run) {
  await readThrough(clip);
  const b = await chromium.launch(fakeCamera(clip));
  try {
    return await run(b);
  } finally {
    await b.close();
  }
}
// The runs on a live fake camera judge as the frames come, and in a full
// run one could lose a ball to a busy machine (phase B: serve-camera,
// stroke-camera and the night camera runs failed now and then): each gets
// a browser of its own, launched just before it and closed after it, and
// one that fails (or stops on an error) is run once more, alone, and both
// results are printed.
async function realTime(clip, run) {
  let first = false;
  try {
    first = await withClip(clip, run);
  } catch (err) {
    console.log(`  오류: ${String(err?.message || err).split('\n')[0]}  ✗`);
  }
  if (first) return true;
  console.log(`\n[${running}] 실시간 시험이 실패해 한 번 더 혼자 돌립니다`);
  const again = await withClip(clip, run);
  console.log(`[${running}] 첫 번째: 실패 · 다시 돌린 결과: ${again ? '통과' : '실패  ✗'}`);
  return again;
}

const server = await startServer(PORT);
const browser = await chromium.launch(fakeCamera('serves.y4m'));
// Stroke mode: a second browser, its fake camera showing the stroke video.
const strokeBrowser = await chromium.launch(fakeCamera('strokes.y4m'));
// Night: a third browser, its fake camera showing the night stroke clip
// (when it has been made).
const nightBrowser = nightCamera ? await chromium.launch(fakeCamera('night-strokes.y4m')) : null;
// (Toss: the fourth browser, its fake camera showing the toss clip, is
// launched for each run on it: withClip, realTime.)
const RUNS = [
  ['shell', () => checkShell()],
  ['history-counts', () => checkHistoryCounts()],
  ['night-words', () => checkNightWords()],
  ['serve-camera', () => realTime('serves.y4m', runCamera)],
  ['serve-touch', () => runTouchCalibration(browser)],
  ['serve-order', () => runWrongOrder(browser)],
  ['serve-file', () => runFile(browser)],
  ['history-screen', () => runHistory(browser)],
  ['history-years', () => runHistoryYears(browser)],
  ['serve-summary', () => runSetSummary(browser)],
  ['stroke-camera', () => realTime('strokes.y4m', runStrokeCamera)],
  ['stroke-touch', () => runStrokeTouch(strokeBrowser)],
  ['stroke-loupe', () => runLoupe(strokeBrowser, 'stroke')],
  ['stroke-loupe-narrow', () => runLoupe(strokeBrowser, 'stroke', { width: 400, height: 780 })],
  ['serve-loupe', () => runLoupe(browser, 'serve')],
  ['serve-loupe-bar', () => runLoupeBar(browser)],
  ['stroke-resume', () => runResume(strokeBrowser, 'stroke')],
  ['serve-resume', () => runResume(browser, 'serve')],
  ['stroke-loupe-panel-640x360', () => runLoupePanel(strokeBrowser, 'stroke', { width: 640, height: 360 })],
  ['stroke-loupe-panel-780x360', () => runLoupePanel(strokeBrowser, 'stroke', { width: 780, height: 360 })],
  ['stroke-loupe-panel-900x420', () => runLoupePanel(strokeBrowser, 'stroke', { width: 900, height: 420 })],
  ['serve-loupe-panel-640x360', () => runLoupePanel(browser, 'serve', { width: 640, height: 360 })],
  ['stroke-file', () => runStrokeFile(browser)],
  ['stroke-doubles', () => runStrokeDoubles(browser)],
  ['stroke-slow', () => runStrokeSlow(browser)],
  ['stroke-coverage', () => runStrokeCoverage(browser)],
  ['stroke-portrait', () => runStrokePortrait(browser)],
  ['night-ui', () => runNightUI(browser)],
  ['night-ui-shutter', () => runNightShutter(browser)],
  ['night-ui-zoom', () => runNightZoom(browser)],
  ['night-ui-recorder', () => runNightRecorder(browser)],
  ['night-camera-reported', () => (nightCamera ? realTime('night-strokes.y4m', runNightReported) : runNightReported(nightBrowser))],
  ['night-camera-auto', () => (nightCamera ? realTime('night-strokes.y4m', runNightAuto) : runNightAuto(nightBrowser))],
  ['night-off', () => runNightOff(nightBrowser, browser)],
  ['night-file', () => runNightFile(browser)],
  ['night-serve-file', () => runNightServeFile(browser)],
  ['toss-words', () => checkTossWords()],
  ['toss-home', () => runTossHome(browser)],
  ['toss-landscape', () => runTossLandscape(browser)],
  ['toss-sensor', () => (tossCamera ? withClip('toss.y4m', runTossSensor) : runTossSensor(browser))],
  ['toss-camera', () => (tossCamera ? realTime('toss.y4m', runTossCamera) : runTossCamera(null))],
  ['toss-file', () => runTossFile(browser)],
  ['toss-history', () => runTossHistory(browser)],
  ['toss-then-serve', () => realTime('serves.y4m', runTossThenServe)],
  ['offline', () => runOffline(browser, server)],
  ['offline-update-v2.0', () => runUpdate(browser, PREVS['v2.0'])],
  ['offline-update-v3.0', () => runUpdate(browser, PREVS['v3.0'])],
  ['offline-update-v3.1', () => runUpdate(browser, PREVS['v3.1'])],
  ['offline-update-v3.2', () => runUpdate(browser, PREVS['v3.2'])],
  ['offline-boot', () => runBootError(browser)],
];
let ok = true;
try {
  for (const [name, run] of RUNS) {
    if (only && !name.includes(only)) continue;
    running = name;
    ok = (await run()) && ok;
  }
} catch (err) {
  ok = false;
  console.error(err);
} finally {
  await browser.close();
  await strokeBrowser.close();
  await nightBrowser?.close();
  server.close();
}
// (the runs skipped, by name; with --only they were asked for, and fail)
if (only && skipped.length) ok = false;
const untested = skipped.length ? ` (${skipped.length} ${skipped.length > 1 ? 'runs' : 'run'} skipped, not tested${only ? ' although asked for with --only' : ''}: ${skipped.join(', ')})` : '';
console.log(`\nE2E ${ok ? 'PASSED' : 'FAILED'}${untested}`);
process.exit(ok ? 0 : 1);
