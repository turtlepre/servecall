// 서브콜 — UI controller: camera, corner calibration, live calls, stats.
//
// Two practice modes (modes.js): serve (the far service box) and stroke
// (groundstrokes, judged on the far half court). The mode is picked on the
// home screen; everything that differs between the two - which corners are
// tapped, the line names, the judgement, the words, the map - comes from the
// active profile (pipe.mode).
//
// v3.3 adds a third home mode, toss (serve toss analysis with one phone
// beside the server), with its own engine (toss.js TossPipeline), set-up
// screen (#tossSetup), panel and records. It lives in the app layer only:
// the serve/stroke Pipeline never sees 'toss' (HOME_MODES, pipeModeOf), and
// every shared function takes the toss path behind an isToss() guard at its
// top or an `eng === pipe` choice, so serve and stroke run what they ran in
// v3.2 (the toss section below has the rest).

import { Pipeline, TimeSource } from './pipeline.js';
import { BOX_W, BOX_L, NEAR_BAND } from './court.js';
import { MODE_KEYS, getMode } from './modes.js';
import { CAMERA_ENDS, SINGLES_HALF, DOUBLES_HALF, BASELINE, SERVICE_LINE } from './stroke.js';
import { homography, applyH } from './geometry.js';
import { snapCorners, snapBackCourt } from './snap.js';
import { Voice } from './voice.js';
import { loadJSON, saveJSON } from './store.js';
import {
  HISTORY_KEY, LINES, COURT_NAMES, STROKE_BANDS, entryKey, keyOf, modeOfKey, keyName, dayKey, dayStart, daysBefore, dayLabel, shortDay, yearOf, rowDay,
  emptyEntry, count, sumEntries, balls, share, avgDepth, pctText, deltaPoints, deltaText, depthText, outsText,
  isHistory, countInto, buildHistory, daysOf, dayBefore, setSentence, historyCSV,
} from './history.js';
import { NIGHT_KEYS, nightNote, nightMessages, newMemo, newRun, remember, shutterText, debugLight, diagLine } from './nightwords.js';
// (toss mode: imported statically, so that the offline copy's check covers
// them; the engine is made on first use)
import { TossPipeline } from './toss.js';
import { LevelWatch, BumpWatch } from './level.js';
import { countToss, tossMean, tossSd, flipTosses } from './history.js';
import {
  tossLine, tossCard, tossAdvice, yellowAdvice, DROP_PROMPT, BUMP, LINE_LOST, newCalibMemo, calibMessages, courtSideText, COURT_SIDE_SAY,
  COURT_FLIPPED, BODY_CHECK, bodyCheck, slowText, lowFpsText, DIM_SHUTTER, NOW_CLOCK, setupText, resumeText, RESUME_NO_LINE, levelText,
  TILTED_SAY, SIDEWAYS, LANDSCAPE, phoneGuard, ZOOM_TEXT, covers, COVERAGE, aimRows, cmHeightText, sdCmText, cmFrontText, msTimeText,
  sdMsText, fallMeanText, VIEW_CAPTION, heightText, frontText, TOSS_IDLE, SIZE_CHANGED, SETUP_FLIPPED, REOPENED_SAY, LEVEL_WAIT,
  courtArrow, lensChipText, compareText, calibInfoText, analysisLine, cardDebugText,
} from './tosswords.js';

const $ = (s) => document.querySelector(s);
const setText = (sel, text) => { const el = $(sel); if (el) el.textContent = text; };
// (toss: the toss records, a store of their own: never in the calls)
const KEYS = { settings: 'servecall.settings.v1', calib: 'servecall.calib.v1', calls: 'servecall.calls.v1', history: HISTORY_KEY, toss: 'servecall.toss.v1' };
// Each mode keeps its own last corners (a serve box's corners make no sense
// as the back court's). Serve keeps the key it always had. (Toss keeps its
// set-up: the tap, the line, the camera height and the tilt.)
const CALIB_KEYS = { serve: KEYS.calib, stroke: 'servecall.calib.stroke.v1', toss: 'servecall.calib.toss.v1' };
// The point each practice's stats count from today ([기록 지우기]), by
// history entry key: stroke practice keeps one per court, as the singles and
// the doubles court judge the alleys differently. Serve and singles strokes
// (all strokes were singles before) keep the keys they always had.
const SINCE_KEYS = { serve: 'servecall.since.v1', 'stroke.singles': 'servecall.since.stroke.v1', 'stroke.doubles': 'servecall.since.stroke.doubles.v1', toss: 'servecall.since.toss.v1' };
// Calls kept (both modes together, oldest dropped first). An hour of stroke
// practice, a ball every 2-3 s, makes well over a thousand. The stats count
// today's calls only, so none older than CALLS_DAYS is kept either. (What
// they come to stays, day by day, in the practice history: history.js.)
const MAX_CALLS = 5000;
const CALLS_DAYS = 14;

// mode: 'serve' | 'stroke'; cameraEnd (stroke): which end of the far back
// court the camera stands at, 'back' (behind the baseline or at a side fence
// behind the middle of the back court) or 'net' (beside the net or the
// service line). Four taps cannot tell the two apart (stroke.js).
// strokeLines: the court strokes are judged on, 'doubles' (the alleys are
// in; most players play doubles) or 'singles'. setSummary: the set summary
// is spoken (A2 below). night: the [야간 판정] switch on the judging screen,
// 'auto' | 'on' | 'off' (the engine decides in 'auto', from the shutter the
// camera reports or from the smeared balls). record: 분석용 녹화 (the
// recorder below), recordQuality: its 녹화 화질, 'high' (1 min) or 'long'.
// Toss mode (v3.3): tossCourt, the side of the picture the court is on
// ('right': a right-hander with the phone on the chest side); tossLens, the
// lens height last typed (cm, offered on the set-up screen); tossBody, the
// player's height (cm, only for a coarse check of the camera height).
const DEFAULTS = { res: '720', fps: 60, voiceMode: 'both', keepAlive: true, rate: 1.1, snap: true, threshold: 30, mode: 'serve', cameraEnd: 'back', strokeLines: 'doubles', setSummary: true, night: 'auto', record: false, recordQuality: 'high', tossCourt: 'right', tossLens: null, tossBody: null };
const settings = { ...DEFAULTS, ...loadJSON(KEYS.settings, {}) };
// The home screen's modes: the engine's two and toss, which has an engine of
// its own (MODE_KEYS stays the serve/stroke Pipeline's: getMode('toss')
// would quietly give the serve profile).
const HOME_MODES = [...MODE_KEYS, 'toss'];
const isToss = () => settings.mode === 'toss';
// The mode the serve/stroke pipeline runs: in toss mode it keeps serve (and
// gets no frames).
const pipeModeOf = (key) => (MODE_KEYS.includes(key) ? key : 'serve');
if (!HOME_MODES.includes(settings.mode)) settings.mode = DEFAULTS.mode;
if (settings.tossCourt !== 'left') settings.tossCourt = 'right';
const cmIn = (x, lo, hi) => { const v = Math.round(Number(x)); return x !== null && x !== '' && v >= lo && v <= hi ? v : null; };
settings.tossLens = cmIn(settings.tossLens, 50, 250);
settings.tossBody = cmIn(settings.tossBody, 120, 220);
if (!CAMERA_ENDS.includes(settings.cameraEnd)) settings.cameraEnd = DEFAULTS.cameraEnd;
if (!LINES.includes(settings.strokeLines)) settings.strokeLines = DEFAULTS.strokeLines;
if (!NIGHT_KEYS.includes(settings.night)) settings.night = DEFAULTS.night;
settings.setSummary = settings.setSummary !== false;
settings.record = settings.record === true;
if (!['high', 'long'].includes(settings.recordQuality)) settings.recordQuality = DEFAULTS.recordQuality;
const saveSettings = () => saveJSON(KEYS.settings, settings);

// What the pipeline is set up with for a mode: stroke practice also takes
// the court chosen on the home screen.
const modeArgs = (key) => (key === 'stroke' ? { lines: settings.strokeLines } : undefined);

const video = $('#video');
const voice = new Voice({ mode: settings.voiceMode, rate: settings.rate, keepAlive: settings.keepAlive });
const pipe = new Pipeline({ threshold: settings.threshold, mode: pipeModeOf(settings.mode), ...modeArgs(pipeModeOf(settings.mode)), night: settings.night });
// The toss engine (toss.js), made the first time toss mode needs it.
let toss = null;
const tossEngine = () => (toss ||= new TossPipeline({ fps: settings.fps }));
// What the engine reports about the light (pipe.light: whether the night
// path is on and why, the shutter it goes by, flicker), or null from an
// engine without night judging. (The test hook can stand in for it.)
let fakeLight;
const lightNow = () => (fakeLight !== undefined ? fakeLight : pipe.light || null);
// The court strokes are judged on now ('singles' | 'doubles'), null for
// serves: as the active profile has it, which is what the calls are judged
// against. (A profile without the choice judges singles.)
const judgedLines = (M = pipe.mode) => (M.key === 'stroke' ? (M.lines === 'doubles' ? 'doubles' : 'singles') : null);
const isDoubles = (M = pipe.mode) => judgedLines(M) === 'doubles';
// The history entry (history.js) of the practice being judged now.
const activeKey = () => (isToss() ? 'toss' : entryKey(pipe.mode.key, judgedLines()));
const proc = document.createElement('canvas');
const pctx = proc.getContext('2d', { willReadFrequently: true });

const state = {
  screen: 'home',
  source: null, // 'camera' | 'file'
  stream: null,
  track: null,
  caps: {},
  pts: [null, null, null, null],
  active: 0,
  drag: null,
  loupeSpot: null, // the loupe's corner on the corner screen ('tr' | 'bl' | 'br'; placeLoupe)
  loupeOverPanel: false, // the loupe lies over the instruction panel, which then fades
  loupeFor: null, // the corner the loupe last showed
  heldPts: null, // { pts, size }: corners of a picture of another shape, kept for when it turns back
  snapResult: null,
  running: false,
  vfc: 0,
  calls: (() => { const c = loadJSON(KEYS.calls, []); return Array.isArray(c) ? c.filter((x) => x && typeof x === 'object') : []; })(), // (pruneCalls below)
  // toss mode's records (storeToss; their own store, pruned like the calls)
  tosses: (() => { const c = loadJSON(KEYS.toss, []); return Array.isArray(c) ? c.filter((x) => x && typeof x === 'object') : []; })(),
  last: null,
  lastCall: null, // { t (the call's bounce time), at (performance.now()) } of the last call
  debug: false,
  procMs: 0,
  frames: 0,
  fpsWindow: { t: 0, n: 0, fps: 0 },
  timeSource: '',
  wake: null,
  wantWake: false,
  wakeWarned: false,
  slowSince: 0,
  events: [],
  unsureEvents: [],
  // The shutter the camera reported, read once per camera start (readShutter):
  // cam = { shutter (s), at (performance.now()) } of a fresh reading, else
  // null; camFor: the track it was read (or tried) for; camState: 'wait' |
  // 'none' (not reported) | 'stale' (not refreshed: not used) | 'read';
  // camRaw: the value read; camOpenedAt: when this camera opened; camFrozeAt:
  // when an image-capture constraint (zoom) was first applied since then,
  // before the reading (see readShutter).
  cam: null,
  camFor: null,
  camState: 'wait',
  camRaw: null,
  camOpenedAt: 0,
  camFrozeAt: null,
  zoomPending: false, // a camera opened again, its kept zoom not yet set (openCamera)
  shutterAsks: 0, // refreshes asked of the camera so far (read by the browser test)
  lightMemo: newMemo(), // what the night messages have told (nightwords.js)
  lastLight: null, // pipe.light at the last check, this run
  toastLog: [], // every message shown, newest last (read by the browser test)
  since: Object.fromEntries(Object.entries(SINCE_KEYS).map(([k, sk]) => [k, Number(loadJSON(sk, 0)) || 0])), // per history entry key: stats count from here
  run: null, // { key, start, e }: this judging run, for the card when it ends
  set: null, // { key, e, quietSince }: the balls since the last pause (set summary)
  roughSince: 0,
  roughWarned: false,
  wakeSaid: false,
  deviceId: null,
  zoom: null,
  calibSize: null,
  calibError: null, // { text, pts }: why the corners were refused (stroke), while they stay as they were
  refusals: null, // { set, orders }: the numberings of these points refused so far (stroke)
  zoomWarned: false,
};
// The practice history (history.js), counted call by call as the calls are
// stored. The first start of this version builds it from the calls kept
// (before the old ones are pruned, so that they count too).
const practice = (() => {
  const h = loadJSON(KEYS.history, null);
  if (isHistory(h)) return h;
  const built = buildHistory([...state.calls, ...state.tosses], state.since);
  saveJSON(KEYS.history, built);
  return built;
})();
pruneCalls();
pruneTosses();

// ---------------------------------------------------------------- screens --

function show(name) {
  state.screen = name;
  for (const el of document.querySelectorAll('.screen')) el.hidden = el.id !== name;
  positionToast();
  const stage = name === 'calib' ? $('#calibStage') : name === 'judge' ? $('#judgeStage') : null;
  if (stage && video.parentElement !== stage) stage.insertBefore(video, stage.firstChild);
  if (name === 'tossSetup' && video.parentElement !== $('#tossStage')) $('#tossStage').insertBefore(video, $('#tossStage').firstChild);
  requestAnimationFrame(drawOverlay);
}

// Messages at the bottom of the screen. A new one is added under those still
// showing (up to three), so that a warning is not wiped out by the next note.
// first: put it before those showing, so that it is the first to go when a
// fourth comes (the night information at [완료], ahead of the corner and
// camera notes, which matter more then).
const toasts = [];
let toastTimer = 0;
function toast(msg, ms = 3200, { first = false } = {}) {
  const now = performance.now();
  const at = toasts.findIndex((x) => x.msg === msg);
  if (at >= 0) toasts.splice(at, 1);
  if (first) toasts.unshift({ msg, until: now + ms });
  else toasts.push({ msg, until: now + ms });
  while (toasts.length > 3) toasts.shift();
  state.toastLog.push({ at: Date.now(), msg });
  if (state.toastLog.length > 200) state.toastLog.shift();
  showToasts();
}
// A message taken off before its time (one that a newer message repeats).
function dropToast(msg) {
  const at = toasts.findIndex((x) => x.msg === msg);
  if (at >= 0) { toasts.splice(at, 1); showToasts(); }
}
function showToasts() {
  const now = performance.now();
  while (toasts.length && toasts[0].until <= now) toasts.shift();
  for (let i = toasts.length - 1; i >= 0; i--) if (toasts[i].until <= now) toasts.splice(i, 1);
  const el = $('#toast');
  el.textContent = toasts.map((x) => x.msg).join('\n');
  el.hidden = !toasts.length;
  positionToast();
  clearTimeout(toastTimer);
  if (toasts.length) toastTimer = setTimeout(showToasts, Math.max(50, Math.min(...toasts.map((x) => x.until)) - now));
}
// On the corner screen messages sit above its buttons, which take one to
// three rows (and change with the corners placed), and let taps through to
// the picture: a tap taken by a message there would put the next corner's
// number on this one. Elsewhere they sit at their usual place.
function positionToast() {
  const el = $('#toast');
  const bar = state.screen === 'calib' ? document.querySelector('#calib .calib-bar') : state.screen === 'tossSetup' ? document.querySelector('#tossSetup .toss-bar') : null;
  el.style.bottom = bar ? `${Math.round(bar.getBoundingClientRect().height) + 12}px` : '';
  el.style.pointerEvents = bar ? 'none' : '';
}
{
  const bar = document.querySelector('#calib .calib-bar');
  if (bar && window.ResizeObserver) new ResizeObserver(positionToast).observe(bar);
  const tossBar = document.querySelector('#tossSetup .toss-bar');
  if (tossBar && window.ResizeObserver) new ResizeObserver(positionToast).observe(tossBar);
}
// A message in the way (on the corner screen it can sit over the box): a tap
// puts it away.
$('#toast').addEventListener('click', () => {
  toasts.length = 0;
  showToasts();
});

// --------------------------------------------------------------- settings --

function bindSettings() {
  const res = $('#setRes'), fps = $('#setFps'), mode = $('#setVoice'), rate = $('#setRate');
  const keep = $('#setKeep'), snap = $('#setSnap'), summary = $('#setSummary');
  res.value = settings.res;
  fps.value = String(settings.fps);
  mode.value = settings.voiceMode;
  rate.value = String(settings.rate);
  $('#rateOut').textContent = `${Number(settings.rate).toFixed(1)}배`;
  keep.checked = settings.keepAlive;
  snap.checked = settings.snap;
  if (summary) {
    summary.checked = settings.setSummary;
    summary.onchange = () => { settings.setSummary = summary.checked; saveSettings(); };
  }
  const record = $('#setRecord');
  if (record) {
    record.checked = settings.record;
    record.onchange = () => { settings.record = record.checked; saveSettings(); };
  }
  const recQ = $('#setRecQ');
  if (recQ) {
    recQ.value = settings.recordQuality;
    recQ.onchange = () => { settings.recordQuality = recQ.value; saveSettings(); };
  }
  res.onchange = () => { settings.res = res.value; saveSettings(); };
  fps.onchange = () => { settings.fps = Number(fps.value); saveSettings(); };
  mode.onchange = () => { settings.voiceMode = mode.value; voice.mode = mode.value; saveSettings(); };
  rate.oninput = () => {
    settings.rate = Number(rate.value);
    voice.rate = settings.rate;
    $('#rateOut').textContent = `${settings.rate.toFixed(1)}배`;
    saveSettings();
  };
  keep.onchange = () => { settings.keepAlive = keep.checked; voice.setKeepAlive(keep.checked); saveSettings(); };
  snap.onchange = () => { settings.snap = snap.checked; saveSettings(); };

  const sens = $('#sens');
  // Slider reads as sensitivity: right = more sensitive = lower threshold.
  sens.value = String(75 - settings.threshold);
  const applySens = () => {
    settings.threshold = 75 - Number(sens.value);
    pipe.setThreshold(settings.threshold);
    saveSettings();
  };
  sens.oninput = applySens;
}

// ------------------------------------------------------------ night switch --
// [야간 판정] 자동 / 켬 / 끔, on the judging screen under 감도: like 감도, a
// saved setting changed while judging and applied at once (the engine swaps
// the detector between balls), for every mode and court.

// (A tap on the setting already chosen changes nothing: the engine is not
// asked again, which for 자동 would put the path back as the camera's
// reading says although the frames may have overruled it since.)
function chooseNight(key) {
  if (!NIGHT_KEYS.includes(key) || key === settings.night) return;
  settings.night = key;
  saveSettings();
  pipe.setNight?.(key);
  renderNight();
  // (what the change brings, such as the warning that 끔 now needs, at once)
  if (state.screen === 'judge' && state.running) checkLight();
}

function renderNight() {
  for (const b of document.querySelectorAll('#nightSeg [data-night]')) b.setAttribute('aria-checked', String(b.dataset.night === settings.night));
  renderNightNote(lightNow());
}

// The line under the switch: what judges now, and the shutter. (Written
// only when it changes: it is read out then. The shutter, "약 1/110초",
// stays on one line in a narrow panel.)
function renderNightNote(light) {
  const el = $('#nightNote');
  if (!el) return;
  const text = nightNote(light, state.cam, settings.night, state.source || 'camera');
  if (el.textContent === text) return;
  const m = text.match(/(약 )?(1\/\d+|[\d.]+)초/);
  if (!m) { el.textContent = text; return; }
  const value = document.createElement('span');
  value.className = 'nowrap';
  value.textContent = m[0];
  el.replaceChildren(text.slice(0, m.index), value, text.slice(m.index + m[0].length));
}

function bindNight() {
  $('#nightSeg')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-night]');
    if (b) chooseNight(b.dataset.night);
  });
  renderNight();
}

// Once a second while judging (camera or file), and when the camera's
// reading comes in: the status line, and a message when the light has
// changed (nightwords.js: information once per run, warnings at most every
// 5 min, spoken remarks never over a call).
function checkLight() {
  if (isToss()) return checkTossLight();
  const light = lightNow();
  renderNightNote(light);
  const now = performance.now();
  const msgs = nightMessages(state.lastLight, light, { setting: settings.night, cam: state.cam, source: state.source, fps: settings.fps, now, memo: state.lightMemo });
  remember(state.lightMemo, msgs, now);
  for (const m of msgs) {
    if (m.text) toast(m.text, m.kind === 'warn' ? 9000 : 7000, { first: m.id === 'S1' });
    if (m.say) voice.notice(m.say);
  }
  state.lastLight = light ? JSON.parse(JSON.stringify(light)) : null;
}

// ---------------------------------------------------------- practice mode --

const END_NAMES = { back: '뒤쪽', net: '네트 쪽' };

// What the chosen mode shows: elements marked serve-only or stroke-only, the
// two choices on the home screen, and the words that follow the mode.
// (Elements a page of the previous version, still held in a cache, lacks are
// skipped.)
function applyModeUI() {
  const key = settings.mode;
  document.body.dataset.mode = key;
  // (the attribute, not the hidden property: the corner maps are SVG, which
  // has no such property)
  for (const el of document.querySelectorAll('.serve-only')) el.toggleAttribute('hidden', key !== 'serve');
  for (const el of document.querySelectorAll('.stroke-only')) el.toggleAttribute('hidden', key !== 'stroke');
  for (const b of document.querySelectorAll('#modeSeg [data-mode]')) b.setAttribute('aria-checked', String(b.dataset.mode === key));
  for (const b of document.querySelectorAll('#endSeg [data-end]')) b.setAttribute('aria-checked', String(b.dataset.end === settings.cameraEnd));
  for (const b of document.querySelectorAll('#linesSeg [data-lines]')) b.setAttribute('aria-checked', String(b.dataset.lines === settings.strokeLines));
  // (the court drawn in the camera guide follows the choice: styles.css)
  document.body.dataset.lines = settings.strokeLines;
  setText('#endNote', `카메라: ${END_NAMES[settings.cameraEnd]} · ${COURT_NAMES[settings.strokeLines]}`);
  $('#court')?.setAttribute('aria-label', key === 'stroke' ? '최근 공이 떨어진 위치' : '최근 서브가 떨어진 위치');
}

// The processing size adaptSpeed has come down to, per mode: each mode has
// its own floor (MIN_PIXELS), and the one pipeline holds only the active
// mode's size, so a slow serve session must not leave stroke practice below
// its floor, nor the other way round.
const procPixels = { serve: pipe.s.maxPixels, stroke: pipe.s.maxPixels };

// The court the pipeline was last asked to judge strokes on (null: serve),
// as asked: the profile may not have the choice (judgedLines).
let pipeLines = modeArgs(pipe.mode.key)?.lines ?? null;

// Puts the pipeline in this mode, at this mode's processing size; stroke
// practice on the court chosen. (Like a new mode, another court drops the
// calibration: the zone, the coverage and what is watched change with it.)
function usePipeMode(key) {
  const lines = modeArgs(key)?.lines ?? null;
  if (pipe.mode.key === key && pipeLines === lines) return;
  procPixels[pipe.mode.key] = pipe.s.maxPixels;
  if (lines) pipe.setMode(key, { lines });
  else pipe.setMode(key);
  pipeLines = lines;
  pipe.setMaxPixels(procPixels[key]);
}

// The mode is chosen on the home screen only: a calibration, the stats and
// the map on the other screens all belong to one mode.
function chooseMode(key) {
  if (!HOME_MODES.includes(key) || state.screen !== 'home') return;
  settings.mode = key;
  saveSettings();
  // (toss: the serve/stroke pipeline keeps its mode and gets no frames)
  if (!isToss()) usePipeMode(key);
  state.last = null; state.lastCall = null;
  applyModeUI();
  // (the judging screen shows this mode's stats from now on)
  renderStats();
  renderCourt();
  renderVerdict(null);
}

function bindModes() {
  $('#modeSeg')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-mode]');
    if (b) chooseMode(b.dataset.mode);
  });
  $('#endSeg')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-end]');
    if (!b || !CAMERA_ENDS.includes(b.dataset.end)) return;
    settings.cameraEnd = b.dataset.end;
    saveSettings();
    applyModeUI();
  });
  // The court strokes are judged on, also chosen on the home screen only
  // (the stats and the map show one court's calls).
  $('#linesSeg')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-lines]');
    if (!b || !LINES.includes(b.dataset.lines) || state.screen !== 'home') return;
    settings.strokeLines = b.dataset.lines;
    saveSettings();
    if (settings.mode === 'stroke') usePipeMode('stroke');
    state.last = null; state.lastCall = null;
    applyModeUI();
    renderStats();
    renderCourt();
    renderVerdict(null);
  });
}

// ----------------------------------------------------------------- camera --

const RES = { 720: [1280, 720], 1080: [1920, 1080] };

// keepZoom: reopening the same view (the corners stay valid only at the same zoom).
async function openCamera(deviceId, { keepZoom = false } = {}) {
  if (!window.isSecureContext) throw Object.assign(new Error('insecure'), { name: 'InsecureContext' });
  if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('nomedia'), { name: 'NotSupported' });
  stopStream();
  const [w, h] = RES[settings.res] || RES[720];
  const video_ = {
    width: { ideal: w },
    height: { ideal: h },
    frameRate: { ideal: settings.fps },
    zoom: true, // lets Chrome expose the zoom control where the camera has one
  };
  if (deviceId) video_.deviceId = { exact: deviceId };
  else video_.facingMode = { ideal: 'environment' };
  const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: video_ });
  state.stream = stream;
  state.track = stream.getVideoTracks()[0];
  state.caps = state.track.getCapabilities?.() || {};
  video.removeAttribute('src');
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play();
  await waitForSize();
  state.source = 'camera';
  const track = state.track;
  track.addEventListener('ended', () => {
    // while judging the watchdog deals with it; on the corner screen the
    // camera opens again (now, or when the page shows again), corners kept
    if (state.track === track && (state.screen === 'calib' || state.screen === 'tossSetup') && document.visibilityState === 'visible') reopenForCalib();
  });
  state.deviceId = state.track.getSettings?.().deviceId || deviceId || null;
  // A new stream: its shutter is read anew, and the engine forgets what it
  // knew of the light of the last one (keeping the setting).
  pipe.resetLight?.();
  state.cam = null;
  state.camFor = null;
  state.camState = 'wait';
  state.camRaw = null;
  state.camOpenedAt = performance.now();
  state.camFrozeAt = null;
  if (keepZoom && state.zoom !== null) {
    // (an image-capture constraint: Chrome stops following the exposure from
    // here, so the shutter read later is this moment's. Set at once, that
    // would be before auto exposure has settled, and the reading would not
    // be taken (readShutter); so the kept zoom comes SHUTTER_FROZEN_OK_MS
    // after the camera opened. The callers judge again, and the corners
    // take touches again, only once it is set.)
    state.zoomPending = true;
    await new Promise((resolve) => setTimeout(resolve, SHUTTER_FROZEN_OK_MS));
    state.zoomPending = false;
    if (state.track === track && track.readyState !== 'ended') {
      state.camFrozeAt = performance.now();
      try { await track.applyConstraints({ advanced: [{ zoom: state.zoom }] }); } catch { /* zoom not restored */ }
    }
  } else state.zoom = null;
  await fillCameraList();
  setupZoom();
  if (isToss()) await tossZoomOne();
  scheduleShutter();
}

function stopStream() {
  if (state.stream) for (const t of state.stream.getTracks()) t.stop();
  state.stream = null;
  state.track = null;
  clearTimeout(shutterTimer);
  shutterTimer = 0;
}

// ------------------------------------------------------------- shutter --
// The shutter time the camera uses tells day from night: the ball smears
// into a streak once it is slower than about 1/240 s. Chrome reports it
// (getSettings().exposureTime, in units of 100 µs, on cameras with manual
// sensor control) as a copy taken when the camera starts - before auto
// exposure has settled - and renews the copy only when an image-capture
// constraint (zoom, exposure mode) is applied; after the first such call it
// no longer follows the auto exposure at all. So the app reads it once per
// camera start: 3 s after the camera opens (or at [완료], if that comes
// first) it applies a constraint that changes nothing, which makes Chrome
// renew the copy, and reads it. Reading it again later would only give the
// same value; a light that changes during play is seen from the frames by
// the engine. A camera that reports nothing (most budget phones, the test's
// fake camera) leaves it to the frames as well.
// (A zoom set before the reading froze the copy at that moment: a value from
// the first 1.5 s after the camera opened is not taken, as auto exposure may
// not have settled; the zoom kept when the camera opens again is set 1.5 s
// after it opens, so that the reading then is taken.)
const SHUTTER_SETTLE_MS = 3000;
const SHUTTER_FROZEN_OK_MS = 1500;
const SHUTTER_ASK_MS = 1500; // the camera answers the constraint within this, or the copy is not renewed
let shutterTimer = 0;
const withTimeout = (p, ms) => {
  let timer = 0;
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => no(new Error('timeout')), ms); })]).finally(() => clearTimeout(timer));
};

function scheduleShutter() {
  clearTimeout(shutterTimer);
  shutterTimer = state.source === 'camera' ? setTimeout(readShutter, SHUTTER_SETTLE_MS) : 0;
}

async function readShutter() {
  clearTimeout(shutterTimer);
  shutterTimer = 0;
  const track = state.track;
  if (state.source !== 'camera' || !track || state.camFor === track) return; // (once per camera start)
  state.camFor = track;
  const caps = state.caps || {};
  if (!caps.exposureTime) { state.camState = 'none'; return; }
  // the same as the camera does now: Chrome sends the camera the request it
  // already has, and renews its copy of the settings
  const ask = Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous') ? { exposureMode: 'continuous' }
    : caps.zoom && caps.zoom.max > caps.zoom.min ? { zoom: track.getSettings?.().zoom ?? caps.zoom.min } : null;
  let fresh = false;
  if (ask) {
    state.shutterAsks++;
    try { await withTimeout(track.applyConstraints({ advanced: [ask] }), SHUTTER_ASK_MS); fresh = true; } catch { /* not renewed */ }
  }
  if (track !== state.track || track.readyState === 'ended') return; // the camera changed meanwhile
  const e = Number(track.getSettings?.().exposureTime);
  const s = e > 0 ? e / 1e4 : null;
  state.camRaw = s;
  const frozenEarly = state.camFrozeAt !== null && state.camFrozeAt - state.camOpenedAt < SHUTTER_FROZEN_OK_MS;
  if (s !== null && s >= 1 / 20000 && s <= 0.25 && fresh && !frozenEarly) {
    state.cam = { shutter: s, at: performance.now() };
    state.camState = 'read';
    pipe.setExposure?.(s, { from: 'camera', at: state.cam.at });
  } else state.camState = s === null ? 'none' : 'stale';
  updateCamInfo();
  if (state.screen === 'judge' && state.running) checkLight();
}

function waitForSize() {
  return new Promise((resolve) => {
    if (video.videoWidth) return resolve();
    video.addEventListener('loadedmetadata', () => resolve(), { once: true });
  });
}

async function fillCameraList() {
  const sel = $('#camSelect');
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    sel.innerHTML = '';
    const current = state.track?.getSettings?.().deviceId;
    devs.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `카메라 ${i + 1}`;
      if (d.deviceId === current) o.selected = true;
      sel.append(o);
    });
    sel.parentElement.hidden = devs.length < 2;
  } catch {
    sel.parentElement.hidden = true;
  }
}

function setupZoom() {
  const z = state.caps.zoom;
  const row = $('#zoomRow');
  if (!z || !(z.max > z.min)) { row.hidden = true; return; }
  row.hidden = false;
  const input = $('#zoom');
  input.min = z.min; input.max = z.max; input.step = z.step || 0.1;
  input.value = state.track.getSettings().zoom ?? z.min;
  $('#zoomOut').textContent = `${Number(input.value).toFixed(1)}x`;
}

// The camera's picture size, frame rate and (once read) shutter.
function cameraInfo() {
  const s = state.track?.getSettings?.() || {};
  const fps = s.frameRate ? `${Math.round(s.frameRate)}fps` : '';
  const shutter = state.cam ? ` · 셔터 ${shutterText(state.cam.shutter)}` : '';
  return `${video.videoWidth}×${video.videoHeight}${fps ? ' · ' + fps : ''}${shutter}`;
}

// The line on the corner screen: the camera (or the file), and for strokes
// the camera end and the court chosen. (The shutter comes a few seconds
// after the camera opens: written again then.)
function updateCamInfo() {
  const el = $('#camInfo');
  if (!el) return;
  const stroke = pipe.mode.key === 'stroke';
  el.textContent = `${state.source === 'file' ? '영상 파일' : cameraInfo()}${stroke ? ` · 카메라: ${END_NAMES[settings.cameraEnd]} · ${COURT_NAMES[settings.strokeLines]}` : ''}`;
}

function cameraError(err) {
  const name = err?.name;
  if (name === 'InsecureContext') return 'HTTPS 주소에서만 카메라를 쓸 수 있습니다. https:// 로 시작하는 주소로 열어 주세요.';
  if (name === 'NotAllowedError') return '카메라 권한이 거부됐습니다. 주소창의 자물쇠 아이콘 → 권한에서 카메라를 허용한 뒤 다시 시도하세요.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return '사용할 수 있는 카메라를 찾지 못했습니다.';
  if (name === 'NotReadableError') return '다른 앱이 카메라를 쓰고 있습니다. 카메라 앱을 닫고 다시 시도하세요.';
  if (name === 'NotSupported') return '이 브라우저는 카메라를 지원하지 않습니다. 안드로이드 크롬에서 열어 주세요.';
  return `카메라를 열지 못했습니다 (${name || err}).`;
}

// ---------------------------------------------------------- calibration --

// The corners last used in the active mode, or null. (Stroke: only those
// placed for the camera end chosen now; the other end is another spot.)
function savedCalib() {
  const key = pipe.mode.key;
  const saved = loadJSON(CALIB_KEYS[key] || KEYS.calib, null);
  if (!saved || !Array.isArray(saved.pts) || saved.pts.length !== 4) return null;
  if (!saved.pts.every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))) return null;
  if (key === 'stroke' && (saved.cameraEnd || 'back') !== settings.cameraEnd) return null;
  return saved;
}

function startCalibration({ keepPoints = false, keepHeld = false } = {}) {
  if (isToss()) return startTossSetup();
  stopLoop();
  clearTimeout(sizeWatch.timer);
  sizeWatch.timer = 0;
  sizeWatch.paused = false;
  if (!keepHeld) state.heldPts = null;
  // The pipeline runs the mode chosen on the home screen; the corners mean
  // other lines in each mode, so this comes before any of them is placed.
  usePipeMode(settings.mode);
  if (!keepPoints) {
    const saved = savedCalib();
    state.pts = [null, null, null, null];
    state.active = 0;
    $('#loadPrev').hidden = !(saved && saved.vw === video.videoWidth && saved.vh === video.videoHeight);
  }
  state.snapResult = null;
  state.calibError = null;
  state.refusals = null;
  state.loupeSpot = null; // the loupe starts in its first corner (placeLoupe)
  state.loupeFor = null;
  state.calibSize = [video.videoWidth, video.videoHeight];
  document.body.classList.toggle('file-mode', state.source === 'file');
  // (stroke: also the camera end chosen, which the corners are checked
  // against - the note under the corner map is hidden on a phone held
  // sideways)
  const stroke = pipe.mode.key === 'stroke';
  updateCamInfo();
  if (stroke && isPortrait()) toast(portraitText(), 8000);
  $('#scrubRow').hidden = state.source !== 'file';
  if (state.source === 'file') {
    video.pause();
    const s = $('#scrub');
    s.max = String(video.duration || 0);
    s.value = String(video.currentTime || 0);
  }
  show('calib');
  updateCalibUI();
}

const SERVE_HINTS = [
  '네트와 센터라인(가운데 라인)이 만나는 모서리부터 찍으세요. 오른쪽 그림은 서버 쪽에서 본 모양이라, 카메라 화면에서는 방향이 다를 수 있습니다.',
  '서비스 박스의 모서리를 터치하세요(사이드는 안쪽 단식 라인). 손가락 굵기만큼 어긋나도 자동 맞춤이 라인을 찾아 보정합니다.',
  '박스 둘레의 라인 이름과 흰 점선이 실제 코트와 맞으면 잘 맞은 것입니다. 이름이 다르면 [이름 돌리기]나 [센터↔사이드]를 누르고, 점이 어긋나면 끌어서 고치세요(천천히 움직입니다).',
];
const STROKE_HINTS = [
  '카메라에 가장 가까운 베이스라인 모서리부터 찍고, 베이스라인을 따라 먼 쪽 끝, 그다음 서비스라인의 먼 쪽 끝과 가까운 쪽 끝 순서로 도세요. 사이드라인은 안쪽 단식 라인입니다.',
  '단식 사이드라인(안쪽 라인)과 베이스라인·서비스라인이 만나는 모서리를 터치하세요. 손가락 굵기만큼 어긋나도 자동 맞춤이 라인을 찾아 보정합니다.',
  // (tapped the other way round, no renumbering matches: only a new start does)
  '코트 둘레의 라인 이름과 흰 점선이 실제 코트와 맞으면 잘 맞은 것입니다. 노란 짧은 선은 베이스라인 뒤 1·2·3m로, 화면 안에 있어야 길게 나간 공을 판정합니다. 이름이 다르면 [이름 돌리기]를 누르고, 돌려도 맞지 않으면 반대 방향으로 돈 것이니 [처음부터] 다시 찍으세요. 점이 어긋나면 끌어서 고치세요(천천히 움직입니다).',
];

// Stroke: a picture taller than wide. From the stroke spots the back court
// and the room behind it only fit across a phone held sideways (an upright
// phone's 1x lens is about 40 degrees wide), and the corners are then refused
// with a field of view that seems to be about zoom or the tap order.
const portraitText = () => (state.source === 'file'
  ? '세로로 찍은 영상입니다. 스트로크 연습은 폰을 가로로 두고 찍어야 반대편 코트 뒤쪽까지 화면에 다 들어옵니다.'
  : '폰이 세로로 놓여 있습니다. 세로 화면에는 반대편 코트 뒤쪽이 다 들어오지 않으니 폰을 가로로 돌려 고정하세요.');
const isPortrait = () => video.videoHeight > video.videoWidth;

// Why the corners were refused, while they are still the ones refused.
function calibErrorText() {
  const e = state.calibError;
  return e && e.pts === JSON.stringify(state.pts) ? e.text : '';
}

function updateCalibUI() {
  const M = pipe.mode, stroke = M.key === 'stroke';
  const placed = state.pts.filter(Boolean).length;
  const i = state.active;
  $('#stepNum').textContent = `${i + 1}`;
  $('#stepText').textContent = M.corners[i].label;
  const hints = stroke ? STROKE_HINTS : SERVE_HINTS;
  const error = calibErrorText();
  // (a corner placed while others are missing: what comes next)
  const next = state.pts.findIndex((q) => !q);
  const hint = placed === 0 ? hints[0] : placed === 4 ? hints[2]
    : state.pts[i] && next >= 0 ? `${CIRCLED[i]} 모서리를 찍었습니다. 다음은 ${CIRCLED[next]} ${M.corners[next].label} 모서리입니다. 조금 어긋나도 자동 맞춤이 보정하고, 찍은 점은 끌어서 고칠 수 있습니다(천천히 움직입니다).`
    : hints[1];
  $('#stepHint').textContent = error || (stroke && isPortrait() ? `${portraitText()} ${hint}` : hint);
  $('#stepHint').classList.toggle('error', !!error);
  $('#calibDone').disabled = placed < 4;
  // (a page of the previous version, still held in a cache, lacks these)
  // The centre line exists only in the service box.
  const rotate = $('#rotateNames'), flip = $('#flipNames');
  if (rotate) rotate.hidden = placed < 4;
  if (flip) flip.hidden = placed < 4 || stroke;
  // With all four placed, camera, zoom and the last position would only
  // throw them away: their row makes room for the name buttons.
  document.querySelector('#calib .calib-bar')?.classList.toggle('all-placed', placed === 4);
  positionToast();
  for (let k = 0; k < 4; k++) {
    for (const dot of document.querySelectorAll(`.corner-map [data-corner="${k}"]`)) {
      dot.classList.toggle('active', k === i);
      dot.classList.toggle('placed', !!state.pts[k]);
      dot.classList.toggle('next', k === next && k !== i);
    }
  }
  requestAnimationFrame(drawOverlay);
}

// Video pixel <-> stage CSS pixel (video is letterboxed with object-fit: contain).
function fit(stage) {
  const r = stage.getBoundingClientRect();
  const vw = video.videoWidth || 1, vh = video.videoHeight || 1;
  const s = Math.min(r.width / vw, r.height / vh);
  return { s, ox: (r.width - vw * s) / 2, oy: (r.height - vh * s) / 2, w: r.width, h: r.height, left: r.left, top: r.top };
}

function bindCalibration() {
  const stage = $('#calibStage');
  const canvas = $('#calibOverlay');
  const local = (e) => {
    const r = stage.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (state.zoomPending) return; // (the picture is not yet at the corners' zoom: openCamera)
    if (toasts.length) { toasts.length = 0; showToasts(); } // (seen; out of the way)
    const f = fit(stage);
    const p = local(e);
    let hit = -1, best = 32;
    state.pts.forEach((q, k) => {
      if (!q) return;
      const d = Math.hypot(f.ox + q[0] * f.s - p.x, f.oy + q[1] * f.s - p.y);
      if (d < best) { best = d; hit = k; }
    });
    let fine = false;
    if (hit < 0 && state.pts.every(Boolean)) {
      // All four are placed: a touch anywhere adjusts the nearest corner
      // rather than throwing one of them across the screen.
      let bestD = Infinity;
      state.pts.forEach((q, k) => {
        const d = Math.hypot(f.ox + q[0] * f.s - p.x, f.oy + q[1] * f.s - p.y);
        if (d < bestD) { bestD = d; hit = k; }
      });
    }
    if (hit >= 0) {
      state.active = hit;
      fine = true; // existing point: move slowly for precision
    } else {
      // A new point goes to the first corner still missing, also after an
      // earlier corner was touched again to adjust it.
      const empty = state.pts.findIndex((q) => !q);
      if (state.pts[state.active] && empty >= 0) state.active = empty;
      state.pts[state.active] = clampPt([(p.x - f.ox) / f.s, (p.y - f.oy) / f.s]);
    }
    // cur: where the finger is now (stage px), which the loupe keeps clear of
    state.drag = { id: e.pointerId, start: p, cur: p, orig: [...state.pts[state.active]], fine, s: f.s };
    canvas.setPointerCapture(e.pointerId);
    updateCalibUI();
  });
  canvas.addEventListener('pointermove', (e) => {
    const d = state.drag;
    if (!d || d.id !== e.pointerId) return;
    const p = local(e);
    d.cur = p;
    const gain = d.fine ? 0.3 : 1;
    state.pts[state.active] = clampPt([d.orig[0] + (p.x - d.start.x) * gain / d.s, d.orig[1] + (p.y - d.start.y) * gain / d.s]);
    requestAnimationFrame(drawOverlay);
  });
  const end = (e) => {
    const d = state.drag;
    if (!d || d.id !== e.pointerId) return;
    state.drag = null;
    // A corner just placed stays the current one, with its name, its hint
    // and the loupe, so that it can be checked and dragged into place; the
    // next touch away from it places the next corner (pointerdown). (Going
    // on to the next corner here put the name of a corner not yet touched on
    // the panel while the player was still on the one before.)
    updateCalibUI();
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);

  $('#calibReset').onclick = () => {
    state.pts = [null, null, null, null];
    state.heldPts = null;
    state.active = 0;
    updateCalibUI();
  };
  // The names around the box do not match the court: change which point is
  // which corner, without placing the points again.
  const renumber = (map) => () => { renumberCorners(map); updateCalibUI(); };
  if ($('#rotateNames')) $('#rotateNames').onclick = renumber(ROTATE);
  if ($('#flipNames')) $('#flipNames').onclick = renumber(FLIP);
  $('#loadPrev').onclick = () => {
    const saved = savedCalib();
    if (saved) {
      state.pts = saved.pts.map((p) => [...p]);
      state.active = 0;
      updateCalibUI();
      toast(`지난번 모서리를 불러왔습니다. 카메라를 옮겼다면 다시 맞추세요. ${pipe.mode.key === 'stroke' ? '코트' : '박스'} 둘레의 라인 이름도 확인하세요.`);
    }
  };
  $('#calibDone').onclick = finishCalibration;
  // (back home from a [다시 맞추기]: the run ends here, as with [끝내기])
  $('#calibBack').onclick = () => { endRecording(); stopStream(); video.pause(); releaseWake(); state.last = null; state.lastCall = null; show('home'); endRun(); };
  $('#camSelect').onchange = async (e) => {
    try {
      await openCamera(e.target.value);
      startCalibration();
    } catch (err) {
      toast(cameraError(err), 6000);
    }
  };
  $('#zoom').oninput = async (e) => {
    const z = Number(e.target.value);
    $('#zoomOut').textContent = `${z.toFixed(1)}x`;
    try {
      await state.track?.applyConstraints({ advanced: [{ zoom: z }] });
      state.zoom = z;
      // (Chrome's copy of the shutter is frozen from here: readShutter)
      if (state.camFor !== state.track && state.camFrozeAt === null) state.camFrozeAt = performance.now();
      if (state.pts.some(Boolean)) {
        state.pts = [null, null, null, null];
        state.active = 0;
        updateCalibUI();
        toast('줌을 바꿔서 모서리를 지웠습니다. 다시 맞춰 주세요.');
      }
      // From the back-fence corner the court and the 3 m behind it fill
      // nearly all of the 1x picture: any zoom cuts some of it off.
      if (pipe.mode.key === 'stroke' && !state.zoomWarned && z > (state.caps.zoom?.min ?? 1) * 1.05) {
        state.zoomWarned = true;
        toast('스트로크 연습에서는 줌을 최소로 두세요. 줌을 당기면 베이스라인 뒤나 코트 끝이 화면 밖으로 나갑니다.', 6000);
      }
    } catch { /* zoom not applied */ }
  };
  $('#scrub').oninput = (e) => { video.currentTime = Number(e.target.value); };
  video.addEventListener('seeked', () => requestAnimationFrame(drawOverlay));
}

function clampPt([x, y]) {
  return [Math.min(video.videoWidth, Math.max(0, x)), Math.min(video.videoHeight, Math.max(0, y))];
}

function grabFrame() {
  const c = document.createElement('canvas');
  c.width = video.videoWidth;
  c.height = video.videoHeight;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(video, 0, 0);
  return g.getImageData(0, 0, c.width, c.height);
}

// Which tapped point is which corner. The points stay where they are; only
// their numbers change, and with them the line names around the box.
const ROTATE = [1, 2, 3, 0]; // (1) becomes the point that was (2): every name moves one edge on
const FLIP = [1, 0, 3, 2]; // centre line and sideline change places
function renumberCorners(map) {
  const old = state.pts;
  state.pts = map.map((k) => old[k]);
  state.active = Math.max(0, map.indexOf(state.active));
}

// A finger lands within about 18 screen pixels of where it aims: lines are
// looked for that far from the taps, in video pixels.
function snapRadius() {
  const scale = fit($('#calibStage')).s || 1;
  return Math.max(12, Math.min(40, Math.round(18 / scale)));
}

function finishCalibration() {
  const M = pipe.mode, stroke = M.key === 'stroke';
  state.heldPts = null;
  let pts = state.pts.map((p) => [...p]);
  state.snapResult = null;
  if (settings.snap) {
    try {
      // (stroke: the court coordinates of the taps tell the snapper which
      // lines meet at each corner, and on which side the camera stands)
      const res = stroke
        ? snapBackCourt(grabFrame(), pts, { uv: M.resolveCorners(pts).uv, radius: snapRadius() })
        : snapCorners(grabFrame(), pts, { radius: snapRadius() });
      state.snapResult = res;
      pts = res.pts;
    } catch (err) {
      console.warn('line snap failed', err);
    }
  }
  try {
    if (stroke) pipe.setCalibration(pts, video.videoWidth, video.videoHeight, { cameraEnd: settings.cameraEnd });
    else pipe.setCalibration(pts, video.videoWidth, video.videoHeight);
  } catch (err) {
    if (stroke) refused(err);
    else toast(err.message || '모서리 위치를 확인해 주세요.', 5000);
    return;
  }
  state.calibError = null;
  const saved = { vw: video.videoWidth, vh: video.videoHeight, pts: state.pts, at: Date.now() };
  if (stroke) saved.cameraEnd = settings.cameraEnd;
  saveJSON(CALIB_KEYS[M.key] || KEYS.calib, saved);
  const c = pipe.calib;
  // [완료] within 3 s of the camera opening: the shutter is read now (it
  // comes in a moment, and the engine takes it when it does).
  if (state.source === 'camera' && state.track && state.camFor !== state.track) readShutter();
  // What is known of the light now comes first, before the notes on the
  // corners and the camera's spot, which matter more if there are too many.
  beginRun();
  checkLight();
  if (stroke) {
    $('#calibInfo').textContent = `카메라 높이 약 ${c.cam.height.toFixed(1)}m · 백코트 가운데까지 약 ${distanceToBackCourt(c).toFixed(0)}m · ${behindText(c.coverage)} · ${wideText(c)} · ${COURT_NAMES[judgedLines()]} 코트로 판정`;
    // What snapping did, then what is wrong with the camera's spot, if
    // anything: the player may carry on either way.
    const snapMsg = settings.snap ? strokeSnapMessage(state.snapResult) : '';
    toast(snapMsg || '시작합니다.', snapMsg && snapMsg !== STROKE_SNAP_ALL ? 7000 : 3200);
    for (const warn of strokeWarnings(c)) {
      toast(warn.text, 10000);
      if (warn.say) voice.notice(warn.say);
    }
    startJudging();
    return;
  }
  const snapMsg = settings.snap ? snapMessage(state.snapResult) : '';
  $('#calibInfo').textContent = `카메라 높이 약 ${c.cam.height.toFixed(1)}m${c.cam.estimated ? '' : ' (추정값)'} · 박스까지 약 ${distanceToBox(c).toFixed(0)}m`;
  const warn = calibrationWarning(c);
  toast(warn ? warn.text : snapMsg || '시작합니다.', warn ? 9000 : 3200);
  if (warn && warn.say) voice.notice(warn.say);
  startJudging();
}

// Stroke: the pipeline refused the corners (stroke.js: no camera could have
// seen the court this way, or not from the end the player chose). The
// reason stays in the panel until the corners change, since the next touch
// puts the message away; the player is at the phone, so a short spoken line
// points to it.
//
// [이름 돌리기] puts right taps started at the wrong corner, but not taps
// that went round the other way (no numbering of those is taken), nor
// correct taps with the wrong camera end chosen. So once every numbering of
// the same points has been refused, the player is told to tap again from ①,
// and only then to check the camera end - never simply to switch it: four
// taps cannot tell the two ends apart, and with the other end chosen, taps
// turned half round are taken, and the court with them (every call wrong).
const REFUSED_SAY = {
  pastNet: '카메라가 네트 너머로 계산돼요. 화면 안내를 보세요',
  fov: '줌을 1배로 해 주세요. 화면에 안내가 있어요',
  end: '카메라를 둔 쪽을 확인해 주세요. 화면에 안내가 있어요',
};
// Refusals that are about the camera itself (a zoomed or narrow lens, a
// height no camera has), not about the numbering: renumbering cannot help,
// and the numbering that got this far says what to fix. The other codes
// are what wrong numberings give too ('pastNet' as well: the numbering
// turned half round puts a back-fence camera's twin beside the net), so
// 'pastNet' only adds its advice to the hint to tap again.
const CAMERA_CODES = new Set(['camera', 'fov', 'height']);
const NEAR_NET_TEXT = '카메라를 네트 바로 옆에 두었다면 네트를 2.5~3m 지난 곳으로 옮기세요.';
const TRY_TURNS = '라인 이름이 실제와 다르면 [이름 돌리기]로 번호를 바꾸고 [완료]를 다시 누르세요.';
const allTurnsText = (end) => `번호를 네 가지로 모두 돌려도 받지 않습니다. 모서리를 반대 방향으로 돌며 찍은 것 같으니 [처음부터]를 누르고, ①(카메라에 가장 가까운 베이스라인 모서리)에서 베이스라인을 따라 ②로 찍으세요. 그래도 같으면 홈 화면의 "카메라를 둔 쪽"(지금 '${END_NAMES[end]}')이 카메라를 실제로 둔 쪽과 맞는지 확인하세요.`;
// The tapped points as a set (renumbering does not change it).
const pointSet = (pts) => JSON.stringify(pts.map((p) => p.map((x) => Math.round(x * 10) / 10)).sort((a, b) => a[0] - b[0] || a[1] - b[1]));
function refused(err) {
  const code = err?.code;
  const set = pointSet(state.pts);
  if (state.refusals?.set !== set) state.refusals = { set, orders: new Set(), codes: new Set(), camera: null };
  state.refusals.orders.add(JSON.stringify(state.pts));
  state.refusals.codes.add(code);
  if (CAMERA_CODES.has(code)) state.refusals.camera = err;
  const allTurns = state.refusals.orders.size >= 4;
  // (every numbering refused, one of them for the camera itself: that is
  // the reason to show, not "you went round the other way")
  const cameraErr = allTurns ? state.refusals.camera : null;
  const parts = [];
  // (held upright, no numbering fits: the phone has to be turned first)
  if (isPortrait()) parts.push(portraitText(), err?.message || '모서리 위치를 확인해 주세요.');
  else if (cameraErr) parts.push(cameraErr.message);
  else if (allTurns) {
    parts.push(allTurnsText(settings.cameraEnd));
    if (state.refusals.codes.has('pastNet')) parts.push(NEAR_NET_TEXT);
  } else {
    parts.push(err?.message || '모서리 위치를 확인해 주세요.');
    // ('end': the camera end is named first, and no renumbering suggested:
    // with the wrong end chosen, the numbering turned half round is taken,
    // and the court with it; 'farSide' already says to start again)
    if (code === 'end') parts.push(`지금 고른 쪽: '${END_NAMES[settings.cameraEnd]}'.`);
    else if (code !== 'farSide') parts.push(TRY_TURNS);
  }
  const text = parts.join(' ');
  state.calibError = { text, pts: JSON.stringify(state.pts) };
  dropToast(portraitText()); // (this one says it again, first)
  toast(text, 10000);
  voice.say(isPortrait() ? '폰을 가로로 돌려 주세요. 화면에 안내가 있어요'
    : cameraErr ? REFUSED_SAY[cameraErr.code] || '카메라 위치와 줌을 확인해 주세요. 화면에 안내가 있어요'
      : allTurns ? '모서리를 처음부터 다시 찍어 주세요. 화면에 안내가 있어요'
        : REFUSED_SAY[code] || '모서리 순서나 위치를 확인해 주세요. 화면에 안내가 있어요');
  updateCalibUI();
}

// Stroke lines, as snapBackCourt names them, and the two lines that meet at
// each corner in the tap order.
const STROKE_LINE_NAMES = { base: '베이스라인', sideNear: '가까운 사이드라인', sideFar: '먼 사이드라인', service: '서비스라인' };
const STROKE_CORNER_LINES = [['base', 'sideNear'], ['base', 'sideFar'], ['service', 'sideFar'], ['service', 'sideNear']];
const CIRCLED = ['①', '②', '③', '④'];
const STROKE_SNAP_ALL = '라인 4개를 찾아 모서리를 보정했습니다.';

// What back-court snapping did, in the player's terms.
function strokeSnapMessage(res) {
  if (!res) return '라인 자동 맞춤을 하지 못해 직접 맞춘 위치를 씁니다.';
  const found = res.found || [];
  const names = (keys) => keys.map((k) => STROKE_LINE_NAMES[k] || k).join(', ');
  const missing = Object.keys(STROKE_LINE_NAMES).filter((k) => !found.includes(k));
  if (missing.length === 4) return '라인을 찾지 못해 직접 맞춘 위치를 씁니다. 흰 점선이 라인과 겹치는지 확인하세요.';
  const out = [];
  let check = false;
  if (missing.length) { out.push(`${names(missing)}을 찾지 못해 그쪽은 직접 맞춘 위치를 씁니다.`); check = true; }
  if (res.movedSides?.length) out.push(`${names(res.movedSides)} 쪽 모서리가 복식 라인에 찍혀 있어 단식 라인으로 옮겼습니다.`);
  else if (res.movedSide) out.push('사이드라인 쪽 모서리가 복식 라인에 찍혀 있어 단식 라인으로 옮겼습니다.');
  if (res.onDoubles?.length) {
    out.push(`${names(res.onDoubles)} 쪽 점이 복식 라인에 찍힌 것 같은데 단식 라인을 찾지 못해 찍은 위치를 그대로 썼습니다. 확대창을 보며 안쪽(단식) 라인에 맞추세요.`);
    check = true;
  }
  // Both lines of a corner were found, yet it stayed where it was tapped:
  // their crossing lies further from the tap than a finger misses by.
  const loose = STROKE_CORNER_LINES.map((ls, k) => (res.snapped && !res.snapped[k] && ls.every((l) => found.includes(l)) ? k : -1)).filter((k) => k >= 0);
  if (loose.length) {
    out.push(`${loose.map((k) => CIRCLED[k]).join('·')} 모서리는 두 라인을 찾았지만 찍은 점에서 멀어 옮기지 않았습니다. 그 점이 모서리에 맞는지 확대창으로 확인하세요.`);
    check = true;
  }
  if (!out.length) return STROKE_SNAP_ALL;
  if (check) out.push('흰 점선이 라인과 겹치는지 확인하세요.');
  return out.join(' ');
}

// How far past the baseline the picture reaches, for the info line.
function behindText(cov) {
  if (!cov) return '';
  return cov.behind >= 3.95 ? '베이스라인 뒤 4m 이상 보임' : `베이스라인 뒤 ${cov.behind.toFixed(1)}m까지 보임`;
}

// ... and beside the court, on the side where it reaches least (on the
// doubles court beyond the doubles lines: aimed as for singles, the camera's
// own side shows 0.25-0.4 m there).
function wideText(c, M = pipe.mode) {
  const cov = c.coverage;
  if (!cov) return '';
  const line = isDoubles(M) ? '복식 라인' : '사이드라인';
  const nearW = c.side < 0 ? cov.wideL : cov.wideR, farW = c.side < 0 ? cov.wideR : cov.wideL;
  const w = Math.min(nearW, farW);
  return w >= 1.95 ? `${line} 바깥 2m 이상 보임` : `${nearW <= farW ? '가까운' : '먼'} ${line} 바깥 ${w.toFixed(1)}m까지 보임`;
}

// What brings in a doubles court cut off at one side (or two), by where the
// camera was worked out to be (cam.C) and what else is cut off. In
// simulation (66 degree lens, 1.6-3 m high, 3.5 m outside the doubles line,
// aims 1 degree apart, the coverage check of the doubles lines):
// - less than 4.5 m behind the baseline (the side fence on the baseline's
//   extension, serve spot A) no aim passes - none at 3.5-4 m, at 4.5 m 0-13
//   of 450-560: only the back-fence corner helps;
// - from the back-fence corner (5-6 m behind) with one side short and room
//   enough behind the baseline, turning towards that side by at most 8
//   degrees put 53-89 % of the aims right (by 4 degrees from the singles
//   aim: 0.25-0.4 m beyond the near doubles line became 1.1-1.3 m); with the
//   room behind short as well, turning (or tilting up as well) put 1 of 418
//   right: the camera is aimed well off and is to be aimed again;
// - from the net end with the near side short and room enough behind, the
//   camera is aimed too high: tilting it down put 44-45 of 52-59 aims right,
//   turning 1-3; with the room behind short as well, turning towards the far
//   baseline (which the advice for the net end says anyway) put about half
//   right.
// With both sides short, no turn helps. Returns a sentence (with a leading
// space) or ''.
function doublesAdvice(c, nearShort, farShort) {
  const cov = c.coverage, C = c.cam && c.cam.C;
  if (c.cameraEnd === 'net') return nearShort && !farShort && cov.behind >= 2.5 ? ' 카메라를 조금 아래로 향하게 하면 가까운 복식 라인 쪽이 더 보입니다.' : '';
  const back = C ? C[1] - BASELINE : NaN;
  if (back < 4.5) {
    const where = back >= 0.5 ? `베이스라인 뒤 약 ${back.toFixed(1)}m에` : '코트 옆 베이스라인 근처에';
    return ` 카메라가 ${where} 있는 것으로 계산됩니다. 이 자리에서는 어느 쪽으로 돌려도 앨리와 그 바깥, 베이스라인 뒤가 함께 들어오지 않으니 뒤 펜스 코너(베이스라인 뒤 5~6m)로 옮기세요.`;
  }
  if (nearShort === farShort) return '';
  if (cov.behind < 2.5) return ' 베이스라인 뒤도 모자라 옆으로 돌리기만 해서는 다 들어오지 않습니다. 서비스라인 조금 뒤, 센터라인과 반대편 단식 사이드라인 사이(센터라인에서 2m쯤)를 향하게 다시 맞추세요.';
  return ` 카메라를 ${nearShort ? '가까운' : '먼'} 복식 라인 쪽으로 조금 돌리면 그쪽이 더 보입니다.`;
}

// The far half court must be in the picture, with room past the baseline
// and beside the sidelines (calib.coverage): balls landing outside it cannot
// be judged. Judging goes on either way. M: the profile the corners were
// taken in (on the doubles court the room beside it is beyond the doubles
// lines, and the alleys must be in the picture too).
function coverageWarning(c, M = pipe.mode) {
  const cov = c.coverage;
  const doubles = isDoubles(M);
  // wideL / wideR are beyond the hitter's left and right sidelines (doubles
  // lines on the doubles court); the player knows them as the far and near
  // sideline from the camera.
  const nearW = c.side < 0 ? cov.wideL : cov.wideR, farW = c.side < 0 ? cov.wideR : cov.wideL;
  // (the room the profile wants beside the court, less a few centimetres:
  // 0.95 m of the singles court's 0.985 m)
  const wantW = Math.max(0.2, M.viewZone.uMax - M.zone.uMax - 0.035);
  const line = doubles ? '복식 라인' : '사이드라인';
  // (on screen in 합니다체, spoken in 해요체, as everywhere in the app)
  const parts = [];
  let say = '';
  if (cov.behind < 2.5) {
    parts.push(cov.behind < 0.05 ? '베이스라인 뒤가 화면에 보이지 않습니다. 길게 나간 공을 놓칠 수 있습니다.' : `베이스라인 뒤 ${cov.behind.toFixed(1)}m까지만 보입니다. 길게 나간 공을 놓칠 수 있습니다.`);
    say = '베이스라인 뒤가 화면에 다 들어오지 않아요. 길게 나간 공을 놓칠 수 있어요';
  }
  const sides = [];
  if (nearW < wantW) sides.push(`가까운 ${line} 바깥 ${nearW.toFixed(1)}m`);
  if (farW < wantW) sides.push(`먼 ${line} 바깥 ${farW.toFixed(1)}m`);
  if (sides.length) {
    parts.push(`${sides.join(', ')}까지만 보입니다. 옆으로 나간 공을 놓칠 수 있습니다.`);
    // (A doubles player who does not need the alleys has the singles court.)
    if (doubles) parts.push(`복식은 양쪽 앨리와 복식 라인 바깥까지 화면에 들어와야 합니다.${doublesAdvice(c, nearW < wantW, farW < wantW)} 앨리를 판정하지 않아도 되면 홈 화면에서 [단식]을 고르세요.`);
    say = say || '코트 옆이 화면에 다 들어오지 않아요. 옆으로 나간 공을 놓칠 수 있어요';
  }
  if (!parts.length) {
    parts.push(`공이 떨어질 곳의 ${Math.max(1, Math.round((1 - cov.frac) * 100))}%가 화면 밖입니다.`);
    say = '코트가 화면에 다 들어오지 않아요';
  }
  if (c.cameraEnd === 'net') {
    // From the net end, moving back does not help: the farther past the net
    // the camera stands, the fewer aims show the whole zone (1x lens, 2.5-3 m
    // high, 3.5 m outside the doubles line: of 442 aims 110-120 pass at
    // 2.5 m past the net, 70-80 at 4 m, 30-45 at 5 m, 0-10 at the service
    // line).
    const past = c.cam && c.cam.C ? c.cam.C[1] : NaN;
    if (past > 3.5) parts.push(`카메라가 네트를 약 ${past.toFixed(1)}m 지난 곳에 있는 것으로 계산됩니다. 네트를 2.5~3m 지난 곳으로 옮기세요.`);
    parts.push('반대편 베이스라인 쪽을 대각선으로 향하게 방향을 고치고, 줌은 최소로 두세요. 이대로 계속해도 됩니다.');
  } else parts.push('카메라를 더 뒤로, 더 높이 옮기거나 방향을 고치고, 줌은 최소로 두세요. 이대로 계속해도 됩니다.');
  return { text: parts.join(' '), say };
}

// Stroke: the camera's spot (the corners themselves were checked by the
// pipeline). Each { text } for the screen, { say } (or '') for the earphones.
function strokeWarnings(c) {
  const out = [];
  if (c.coverage && !c.coverage.ok) out.push(coverageWarning(c));
  if (c.cam.height < 1.8) out.push({ text: `카메라 높이가 약 ${c.cam.height.toFixed(1)}m로 낮습니다. 라인 근처와 깊이 판정이 부정확할 수 있으니 가능하면 펜스 클램프로 2.5~3m에 올리세요.`, say: '' });
  return out;
}

function distanceToBackCourt(c) {
  const [u, v] = c.cam.C;
  return Math.hypot(u, v - (SERVICE_LINE + BASELINE) / 2);
}

const LINE_NAMES = { center: '센터라인', side: '사이드라인', service: '서비스라인' };

// What line snapping did, in the player's terms.
function snapMessage(res) {
  if (!res) return '라인 자동 맞춤을 하지 못해 직접 맞춘 위치를 씁니다.';
  const missing = ['center', 'side', 'service'].filter((k) => !res.found.includes(k)).map((k) => LINE_NAMES[k]);
  if (missing.length === 3) return '라인을 찾지 못해 직접 맞춘 위치를 씁니다. 흰 점선이 라인과 겹치는지 확인하세요.';
  if (missing.length) return `${missing.join(', ')}을 찾지 못해 그쪽은 직접 맞춘 위치를 씁니다. 흰 점선이 라인과 겹치는지 확인하세요.`;
  if (res.movedSide) return '사이드라인 쪽 모서리가 복식 라인에 찍혀 있어 단식 라인으로 옮겼습니다.';
  return '라인 3개를 찾아 모서리를 보정했습니다.';
}

// Signs that the corners were not placed as labelled, or that the camera
// stands badly. In/out still follows the quadrilateral, but distances and
// directions would be off. { text } for the screen, { say } (or '') for the
// player's earphones.
function calibrationWarning(c) {
  const [cu, cv, ch] = c.cam.C;
  const NAMES = '[다시 맞추기]를 누르고 박스 둘레의 라인 이름이 실제와 맞는지 보세요. 다르면 [이름 돌리기]나 [센터↔사이드]로 맞추고, 이름이 맞다면 확대창을 보며 점을 모서리에 정확히 맞추세요.';
  // (from beside the court, net and service line swapped put the camera on
  // the net line, so this starts at 1 m, not at the net)
  if (cv < 1) return { text: `카메라가 네트 쪽이나 그 너머에 있는 것으로 계산됩니다. 모서리 순서나 위치가 틀린 것 같습니다. ${NAMES} 카메라를 정말 네트 옆에 두었다면 이 안내는 무시하세요.`, say: '모서리를 확인해 주세요. 화면에 안내가 있어요' };
  if (!c.cam.estimated || ch < 0.4 || ch > 8 || distanceToBox(c) > 40) return { text: `모서리 위치가 코트 모양과 잘 맞지 않습니다. ${NAMES}`, say: '모서리를 확인해 주세요. 화면에 안내가 있어요' };
  if (cu > BOX_W + 3) return { text: `카메라가 사이드라인 바깥쪽 멀리 있는 것으로 계산됩니다. 카메라를 그쪽에 두지 않았다면 센터라인과 사이드라인 이름이 바뀐 것입니다. ${NAMES}`, say: '' };
  if (ch < 1.2) return { text: `카메라 높이가 약 ${ch.toFixed(1)}m로 낮습니다. 라인 근처 판정이 부정확할 수 있으니 가능하면 더 높이 올리세요.`, say: '' };
  return null;
}

function distanceToBox(c) {
  const [u, v] = c.cam.C;
  return Math.hypot(u - BOX_W / 2, v - BOX_L / 2);
}

// ------------------------------------------------------------- judging --

function startJudging() {
  show('judge');
  beginRun();
  renderStats();
  renderCourt();
  renderVerdict(state.last);
  keepAwake();
  if (state.source === 'file') {
    video.playbackRate = Number($('#rateSel').value || 0.5);
    video.play().catch(() => {});
  }
  startLoop();
  startRecording(); // (분석용 녹화, if asked for: the camera only)
}

function startLoop() {
  stopLoop();
  state.running = true;
  pipe.resetState();
  toss?.resetState();
  timeSource.reset();
  // The camera's stated frame rate tells the clock how long one frame is,
  // also when this phone only manages every other frame.
  const rate = state.source === 'camera' ? Number(state.track?.getSettings?.().frameRate) : 0;
  pipe.clock.nominal = rate > 0 ? 1 / rate : 0;
  if (toss) toss.clock.nominal = pipe.clock.nominal;
  state.slowSince = 0;
  state.fpsWindow = { t: 0, n: 0, fps: 0 };
  startWatch();
  if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
    const tick = (now, meta) => {
      if (!state.running) return;
      try { processFrame(now, meta); } catch (err) { console.error(err); }
      state.vfc = video.requestVideoFrameCallback(tick);
    };
    state.vfc = video.requestVideoFrameCallback(tick);
  } else {
    let lastT = -1;
    const tick = (now) => {
      if (!state.running) return;
      if (video.currentTime !== lastT) {
        lastT = video.currentTime;
        try { processFrame(now, null); } catch (err) { console.error(err); }
      }
      state.vfc = requestAnimationFrame(tick);
    };
    state.vfc = requestAnimationFrame(tick);
  }
}

function stopLoop() {
  state.running = false;
  flushCalls(); // (written now that no frames are waiting)
  stopWatch();
  if (state.vfc) {
    try { video.cancelVideoFrameCallback?.(state.vfc); } catch { /* ignore */ }
    try { cancelAnimationFrame(state.vfc); } catch { /* ignore */ }
  }
  state.vfc = 0;
}

const timeSource = new TimeSource();
const CLOCK_NAMES = { capture: '촬영 시각', media: '프레임 시각', now: '화면 시각(부정확)' };

// Picks the timestamp for a frame. Returns { t (seconds), trusted, skip }.
function frameTime(now, meta) {
  if (state.source === 'file') {
    // A file's own timestamps are exact, also when its frame rate varies.
    state.timeSource = '영상 시각';
    return { t: meta?.mediaTime ?? video.currentTime, trusted: true };
  }
  // mediaTime is the frame's own timestamp (microseconds); captureTime is
  // rounded by the browser; the callback time follows the display, not the
  // camera, and is the last resort.
  const p = timeSource.pick([
    ['media', meta && meta.mediaTime > 0 ? meta.mediaTime : undefined],
    ['capture', meta && meta.captureTime > 0 ? meta.captureTime / 1000 : undefined],
    ['now', now / 1000],
  ]);
  if (p.switched) { pipe.resetState(); toss?.resetState(); } // times before and after are not comparable
  state.timeSource = `${CLOCK_NAMES[p.source]}${p.trusted ? '' : ' · 보정'}`;
  // No camera clock on this phone or browser: frame times follow the
  // display and calls near the lines get worse. Say so once.
  if (p.source !== 'now') state.roughSince = 0;
  else if (!state.roughSince) state.roughSince = now;
  else if (!state.roughWarned && now - state.roughSince > 5000) {
    state.roughWarned = true;
    // (toss mode refuses this clock: 2 ms of jitter cost 10 cm of height)
    if (isToss()) tossClockRefused();
    else {
      toast('이 브라우저는 프레임 촬영 시각을 알려 주지 않아 라인 근처 판정이 부정확할 수 있습니다. 안드로이드 크롬 최신 버전을 쓰세요.', 9000);
      voice.notice('이 폰에서는 프레임 시각이 부정확해서 라인 근처 판정이 틀릴 수 있어요');
    }
  }
  return p;
}

function processFrame(now, meta) {
  watch.lastFrame = performance.now();
  // (toss mode: the toss engine gets the frames; the serve/stroke pipeline none)
  const eng = isToss() ? toss : pipe;
  const c = eng?.calib;
  if (!c || !video.videoWidth) return;
  const ft = frameTime(now, meta);
  if (ft.skip) return; // no usable timestamp for this frame
  if (recorder.mr && recorder.t0 === null) recorder.t0 = ft.t; // (where the recording's calls count from)
  const roi = c.roi;
  if (proc.width !== roi.outW || proc.height !== roi.outH) {
    proc.width = roi.outW;
    proc.height = roi.outH;
  }
  const t0 = performance.now();
  pctx.drawImage(video, roi.x, roi.y, roi.w, roi.h, 0, 0, roi.outW, roi.outH);
  const img = pctx.getImageData(0, 0, roi.outW, roi.outH);
  const res = eng === pipe
    ? pipe.process(ft.t, img.data, roi.outW, roi.outH, { trusted: ft.trusted })
    : toss.process(ft.t, img.data, roi.outW, roi.outH, { trusted: ft.trusted, clock: ft.source || 'file' });
  const ms = performance.now() - t0;
  state.procMs = state.procMs ? state.procMs * 0.92 + ms * 0.08 : ms;
  state.frames++;
  const w = state.fpsWindow;
  if (!w.t) w.t = now;
  w.n++;
  if (now - w.t > 1000) {
    w.fps = (w.n * 1000) / (now - w.t);
    w.t = now;
    w.n = 0;
    adaptSpeed();
    checkLight();
  }
  for (const ev of res.events) {
    if (eng === toss) onTossEvent(ev);
    else if (ev.type === 'unsure') onUnsure(ev);
    else onCall(ev);
  }
  if (eng === toss) tossFrameDone(res, ms);
  if (state.debug || res.events.length) requestAnimationFrame(drawOverlay);
}

// The processing size (pixels) is lowered for a slow phone while it is
// above this. A stroke ball lands 10-25 m from the camera, 3-5 px across in
// the picture, and the smaller it is processed the less exactly it is
// found: from the recommended spot (test/stroke-accuracy.js FENCE30, 30 fps,
// 59 balls in view) 58 are called, with a 90 % landing error of 2.6 cm, at
// 292 500 pixels (where this stops), but 57 with 5.6 cm at 219 375 (where
// serve stops). Every ball of the e2e stroke clip is called at 292 500.
// (With the court filling the picture, the ball's processed size hardly
// depends on the camera's resolution: a larger picture is scaled down more.)
const MIN_PIXELS = { serve: 220000, stroke: 300000 };

// Phones that cannot keep up get a smaller processing region. (At night
// the engine may ask for a higher floor: a streak is thinner and fainter
// than a ball, pipe.light.minPixels.)
function adaptSpeed() {
  if (isToss()) return tossSpeed();
  const period = 1000 / Math.max(15, Math.min(60, state.track?.getSettings?.().frameRate || 30));
  const slow = state.procMs > period * 0.85;
  const now = performance.now();
  if (!slow) { state.slowSince = 0; return; }
  if (!state.slowSince) { state.slowSince = now; return; }
  const light = lightNow();
  const floor = Math.max(MIN_PIXELS[pipe.mode.key] ?? MIN_PIXELS.serve, light?.night ? (light.minPixels || 0) : 0);
  if (now - state.slowSince > 3000 && pipe.s.maxPixels > floor) {
    // (not a new calibration: that would drop the ball in flight and the
    // memory of the last call, and in stroke practice a ball is always in play)
    pipe.setMaxPixels(Math.round(pipe.s.maxPixels * 0.75));
    state.slowSince = 0;
    toast('처리가 밀려서 분석 해상도를 낮췄습니다.');
  }
}

// The calls are kept in storage. Each write serialises all of them on the
// thread that processes the frames (5000 stroke calls: 0.7 MB, 20 ms on a
// slow phone, a dropped frame at 60 fps), so during practice they are
// written at most every CALLS_SAVE_MS (a burst of calls costs one write),
// and at once when judging stops or the page is hidden.
const CALLS_SAVE_MS = 10000;
let callsTimer = 0;
// (the history with the calls it was counted from: one is never written
// without the other)
function saveCalls() {
  clearTimeout(callsTimer);
  callsTimer = 0;
  saveJSON(KEYS.calls, state.calls);
  if (tossDirty) { tossDirty = false; saveJSON(KEYS.toss, state.tosses); }
  saveJSON(KEYS.history, practice);
}
function flushCalls() {
  if (callsTimer) saveCalls();
}
// Drops the calls older than CALLS_DAYS, and the oldest beyond MAX_CALLS.
// (They are kept in time order; one without a time counts as old.)
function pruneCalls() {
  const c = state.calls, from = Date.now() - CALLS_DAYS * 86400000;
  let k = 0;
  while (k < c.length && !(c[k].at >= from)) k++;
  k = Math.max(k, c.length - MAX_CALLS);
  if (k > 0) c.splice(0, k);
}
// Stores a call (and counts it into the day's history).
function storeCall(rec) {
  state.calls.push(rec);
  pruneCalls();
  countInto(practice, rec);
  if (!callsTimer) callsTimer = setTimeout(saveCalls, CALLS_SAVE_MS);
}
// A ball judged now: stored, and counted into this judging run and the set.
function addCall(rec) {
  storeCall(rec);
  const key = keyOf(rec);
  if (state.run && state.run.key === key) count(state.run.e, rec);
  if (state.set && state.set.key === key) {
    count(state.set.e, rec);
    state.set.quietSince = performance.now();
  }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushCalls(); });
window.addEventListener('pagehide', flushCalls);

function onCall(ev) {
  const call = ev.call;
  // (the profile that judged it: the active one, with its court)
  const M = !ev.mode || ev.mode === pipe.mode.key ? pipe.mode : getMode(ev.mode);
  const rec = { at: Date.now(), mode: M.key, u: +ev.court.u.toFixed(3), v: +ev.court.v.toFixed(3), in: call.in, dir: call.dir, gap: +call.gap.toFixed(3), near: call.near };
  if (M.key === 'stroke') Object.assign(rec, { depth: call.depth === null ? null : +call.depth.toFixed(3), short: call.short, side: call.side, lines: eventLines(ev, M) });
  // (judged on the night path: marked, so that day and night can be told
  // apart later; a day call is stored as it always was)
  if (ev.night) rec.night = true;
  addCall(rec);
  recordCall(ev, rec);
  state.last = { ...rec, img: pipe.courtToImage(ev.court.u, ev.court.v), shownAt: performance.now() };
  // (stroke: on screen the depth and distance as judged, not as rounded for
  // storage, so that the label says what the voice says)
  if (M.key === 'stroke') Object.assign(state.last, { gap: call.gap, depth: call.depth });
  state.events.push({ t: ev.t, u: ev.court.u, v: ev.court.v, in: call.in, method: ev.method, mode: M.key, call: { ...call }, ...(ev.night ? { night: true } : {}) });
  state.lastCall = { t: ev.t, at: performance.now() };
  voice.announce(call, M.phrase(call));
  renderVerdict(state.last);
  renderStats();
  renderCourt();
}

// A "not judged" for a ball that bounced or was lost before the ball just
// called (stroke: several balls in play, and a lost ball is reported up to
// a second or two late), arriving within this many ms of that call, must
// not cut its words off nor take its place on the screen: the player would
// hear and see "not judged" for the ball just hit.
const STALE_UNSURE_MS = 2000;

// The court a stroke event's ball was judged on: as the event says (the
// pipeline tags stroke events with it), else as the profile M judges.
const eventLines = (ev, M = pipe.mode) => (LINES.includes(ev.lines) ? ev.lines : judgedLines(M) || 'singles');

// The ball was followed over the net but its bounce could not be judged.
function onUnsure(ev) {
  const mode = ev.mode || pipe.mode.key;
  const rec = mode === 'stroke' ? { at: Date.now(), mode, unsure: true, lines: eventLines(ev) } : { at: Date.now(), mode, unsure: true };
  if (ev.night) rec.night = true;
  addCall(rec);
  recordCall(ev, rec);
  state.unsureEvents.push(ev.night ? { t: ev.t, night: true } : { t: ev.t });
  const lc = state.lastCall;
  const stale = !!lc && ev.t < lc.t && performance.now() - lc.at < STALE_UNSURE_MS;
  // (an older ball's: counted, and only its beep while the call is said)
  voice.announceUnsure({ quiet: stale });
  if (!stale) {
    state.last = { unsure: true, shownAt: performance.now() };
    renderVerdict(state.last);
  }
  renderStats();
}

function renderVerdict(rec) {
  if (isToss()) return renderTossCard();
  const el = $('#verdict');
  if (!rec) {
    el.dataset.state = 'idle';
    $('#verdictMain').textContent = '대기 중';
    $('#verdictSub').textContent = pipe.mode.key === 'stroke' ? `공을 치면 바로 알려 드립니다 (${COURT_NAMES[judgedLines()]} 코트)` : '서브를 넣으면 바로 알려 드립니다';
    return;
  }
  if (rec.unsure) {
    el.dataset.state = 'unsure';
    $('#verdictMain').textContent = '?';
    $('#verdictSub').textContent = '공은 봤지만 판정하지 못했습니다';
    el.classList.remove('pop');
    void el.offsetWidth;
    el.classList.add('pop');
    return;
  }
  const l = getMode(rec.mode).label(rec);
  el.dataset.state = rec.in ? 'in' : 'out';
  $('#verdictMain').textContent = l.main;
  $('#verdictSub').textContent = l.sub || (rec.in ? '박스 안' : '');
  el.classList.remove('pop');
  void el.offsetWidth;
  el.classList.add('pop');
}

function renderStats() {
  if (isToss()) return renderTossStats();
  if (pipe.mode.key === 'stroke') { renderStrokeStats(); return; }
  const all = sessionCalls('serve');
  const calls = all.filter((c) => !c.unsure);
  const missed = all.length - calls.length;
  const n = calls.length;
  const ins = calls.filter((c) => c.in).length;
  const outs = calls.filter((c) => !c.in);
  $('#statTotal').textContent = String(n);
  $('#statIn').textContent = n ? `${ins} · ${Math.round((ins / n) * 100)}%` : '0';
  const by = (d) => outs.filter((c) => c.dir === d).length;
  $('#statOut').textContent = `${outs.length}`;
  const parts = [];
  if (outs.length) parts.push(`길게 ${by('long')} · 옆 ${by('wide')} · 센터 ${by('center')}`);
  if (missed) parts.push(`판정 못 함 ${missed}`);
  $('#statOutDetail').textContent = parts.join(' / ');
}

// Today's calls of one practice (history entry key: the mode, and for
// strokes the court) since its stats were last cleared. (Calls kept from
// before there were modes are serves, strokes from before there was a
// choice of court singles.)
function sessionCalls(key = activeKey()) {
  const since = Math.max(state.since[key] || 0, dayStart(Date.now()));
  return state.calls.filter((c) => c.at >= since && keyOf(c) === key);
}

// Stroke stats, by where the balls landed: one band per row, far to near
// (history.js STROKE_BANDS, which the history counts too).
function renderStrokeStats() {
  const all = sessionCalls();
  const calls = all.filter((c) => !c.unsure);
  const missed = all.length - calls.length;
  const n = calls.length;
  const pct = (k) => `${n ? Math.round((k / n) * 100) : 0}%`;
  const ins = calls.filter((c) => c.in);
  setText('#sTotal', String(n));
  setText('#sIn', n ? `${ins.length} · ${pct(ins.length)}` : '0');
  const depths = ins.map((c) => c.depth).filter(Number.isFinite);
  setText('#sDepth', depths.length ? `${(depths.reduce((a, b) => a + b, 0) / depths.length).toFixed(1)}m` : '-');
  setText('#sDetail', missed ? `판정 못 함 ${missed}` : '');
  const hist = $('#depthHist');
  if (!hist) return;
  const counts = STROKE_BANDS.map((b) => calls.filter(b.test).length);
  const most = Math.max(1, ...counts);
  hist.innerHTML = STROKE_BANDS.map((b, i) => `<div class="hist-row ${b.cls}"><span class="h-lbl">${b.label}</span><span class="h-bar"><i style="width:${((counts[i] / most) * 100).toFixed(1)}%"></i></span><span class="h-val">${counts[i]} · ${pct(counts[i])}</span></div>`).join('');
  hist.setAttribute('aria-label', `깊이별 공 수: ${STROKE_BANDS.map((b, i) => `${b.label} ${counts[i]}`).join(', ')}`);
}

// Box from the server's point of view: net at the bottom. For a deuce-side
// setup the centre line is on the right; mirrored for the ad side.
function courtXY(u, v, mirror) {
  return [mirror ? u : BOX_W - u, BOX_L - v];
}

function boxIsAdSide() {
  const p = pipe.calib?.points;
  if (!p) return false;
  const cross = (p[1][0] - p[0][0]) * (p[3][1] - p[0][1]) - (p[1][1] - p[0][1]) * (p[3][0] - p[0][0]);
  return cross < 0;
}

function renderCourt() {
  if (isToss()) return; // (no court map in toss mode: the side view instead)
  if (pipe.mode.key === 'stroke') { renderStrokeCourt(); return; }
  const svg = $('#court');
  svg.classList.remove('stroke');
  const ad = boxIsAdSide();
  const m = 0.9;
  svg.setAttribute('viewBox', `${-m} ${-m} ${BOX_W + 2 * m} ${BOX_L + 2 * m}`);
  const [cx0] = courtXY(0, 0, ad);
  const sideX = courtXY(BOX_W, 0, ad)[0];
  const calls = sessionCalls().filter((c) => !c.unsure).slice(-40);
  const dots = calls.map((c, i) => {
    const [x, y] = courtXY(c.u, c.v, ad);
    const cx = Math.max(-m + 0.1, Math.min(BOX_W + m - 0.1, x));
    const cy = Math.max(-m + 0.1, Math.min(BOX_L + m - 0.1, y));
    const last = i === calls.length - 1;
    const cls = `dot ${c.in ? 'in' : 'out'}${c.near ? ' near' : ''}${last ? ' last' : ''}`;
    return `<circle class="${cls}" cx="${cx.toFixed(3)}" cy="${cy.toFixed(3)}" r="${last ? 0.2 : 0.13}"/>`;
  }).join('');
  const band = NEAR_BAND;
  svg.innerHTML = `
    <rect class="surface" x="${-m}" y="${-m}" width="${BOX_W + 2 * m}" height="${BOX_L + 2 * m}"/>
    <rect class="nearband" x="${-band}" y="${-band}" width="${BOX_W + 2 * band}" height="${BOX_L + 2 * band}"/>
    <rect class="boxline" x="0" y="0" width="${BOX_W}" height="${BOX_L}"/>
    <line class="net" x1="${-m}" y1="${BOX_L}" x2="${BOX_W + m}" y2="${BOX_L}"/>
    <text class="lbl" x="${BOX_W / 2}" y="${BOX_L + 0.62}">네트</text>
    <text class="lbl" x="${BOX_W / 2}" y="${-0.3}">서비스라인</text>
    <text class="lbl side" x="${cx0 + (ad ? -0.42 : 0.42)}" y="${BOX_L / 2}" transform="rotate(-90 ${cx0 + (ad ? -0.42 : 0.42)} ${BOX_L / 2})">센터</text>
    <text class="lbl side" x="${sideX + (ad ? 0.42 : -0.42)}" y="${BOX_L / 2}" transform="rotate(-90 ${sideX + (ad ? 0.42 : -0.42)} ${BOX_L / 2})">사이드</text>
    ${dots}`;
}

// Stroke: the far half court from the hitter's side, net at the bottom and
// baseline at the top, the hitter's right on the right (stroke u). Faint
// bands mark 1, 2 and 3 m inside the baseline; long outs up to 3 m and wide
// outs into the alley stay on the map. On the doubles court the alleys are
// part of the court: its outer lines are the doubles lines, and the bands
// run across the alleys.
function renderStrokeCourt() {
  const svg = $('#court');
  if (!svg) return;
  svg.classList.add('stroke');
  const dbl = isDoubles();
  svg.classList.toggle('doubles', dbl);
  svg.setAttribute('aria-label', `최근 공이 떨어진 위치 (${dbl ? '복식 코트, 앨리 포함' : '단식 코트'})`);
  const S = SINGLES_HALF, D = DOUBLES_HALF, B = BASELINE, L = SERVICE_LINE;
  const m = 0.45, top = B + 3.3, bottom = 1.1;
  const x0 = -D - m, w = 2 * (D + m), h = top + bottom;
  svg.setAttribute('viewBox', `${x0} ${-top} ${w} ${h}`);
  const calls = sessionCalls().filter((c) => !c.unsure).slice(-60);
  const dots = calls.map((c, i) => {
    const cx = Math.max(x0 + 0.2, Math.min(x0 + w - 0.2, c.u));
    const cy = Math.max(-top + 0.2, Math.min(bottom - 0.2, -c.v));
    const last = i === calls.length - 1;
    const cls = `dot ${c.in ? 'in' : 'out'}${c.near ? ' near' : ''}${last ? ' last' : ''}`;
    return `<circle class="${cls}" cx="${cx.toFixed(3)}" cy="${cy.toFixed(3)}" r="${last ? 0.4 : 0.26}"/>`;
  }).join('');
  // band d: from d - 1 to d metres inside the baseline, across the court judged
  const J = dbl ? D : S;
  const bands = [1, 2, 3].map((d) => `<rect class="band${d % 2 ? ' alt' : ''}" x="${-J}" y="${-(B - d + 1)}" width="${2 * J}" height="1"/>`).join('');
  const marks = [1, 2, 3].map((d) => `<text class="lbl small" x="${-S - (D - S) / 2}" y="${-(B - d) + 0.22}">${d}m</text>`).join('');
  const lines = dbl
    ? `<rect class="alley" x="${-D}" y="${-B}" width="${D - S}" height="${B}"/><rect class="alley" x="${S}" y="${-B}" width="${D - S}" height="${B}"/>
    <path class="cline faint" d="M${-S} 0V${-B}M${S} 0V${-B}"/>
    <path class="cline" d="M${-D} 0V${-B}H${D}V0M${-S} ${-L}H${S}M0 0V${-L}"/>`
    : `<path class="cline faint" d="M${-D} 0V${-B}M${D} 0V${-B}M${-D} ${-B}H${-S}M${S} ${-B}H${D}"/>
    <path class="cline" d="M${-S} 0V${-B}H${S}V0M${-S} ${-L}H${S}M0 0V${-L}"/>`;
  svg.innerHTML = `
    <rect class="surface" x="${x0}" y="${-top}" width="${w}" height="${h}"/>
    ${bands}
    ${lines}
    <line class="net" x1="${x0}" y1="0" x2="${x0 + w}" y2="0"/>
    <text class="lbl" x="0" y="${bottom - 0.25}">네트</text>
    ${marks}
    ${dots}`;
}

// ---------------------------------------------------------------- overlay --

function sizeCanvas(canvas, stage) {
  const r = stage.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
  if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, r.width, r.height);
  return g;
}

// The names of the edges of the tapped quadrilateral (the profile's
// edgeNames: edge k runs from corner k to corner k + 1), written just
// outside each edge, so that a corner order that does not match the court
// shows at a glance.
function drawEdgeNames(g, corners, names) {
  const cx = corners.reduce((a, p) => a + p[0], 0) / 4, cy = corners.reduce((a, p) => a + p[1], 0) / 4;
  g.save();
  g.font = '600 12px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.lineJoin = 'round';
  corners.forEach((p, k) => {
    const q = corners[(k + 1) % 4];
    let mx = (p[0] + q[0]) / 2, my = (p[1] + q[1]) / 2;
    const d = Math.hypot(mx - cx, my - cy) || 1;
    mx += (mx - cx) / d * 14; my += (my - cy) / d * 14;
    g.lineWidth = 3;
    g.strokeStyle = 'rgba(0,0,0,0.75)';
    g.strokeText(names[k], mx, my);
    g.fillStyle = '#ffffff';
    g.fillText(names[k], mx, my);
  });
  g.restore();
}

// Dashed outlines of the other painted lines (the profile's guideLines),
// predicted from the tapped corners. If they sit on the real lines, the
// corners are right.
function drawGuideLines(g, toStage, map, lines) {
  g.save();
  // keep them inside the picture (the stage is wider than the video)
  const [x0, y0] = toStage(0, 0), [x1, y1] = toStage(video.videoWidth, video.videoHeight);
  g.beginPath();
  g.rect(x0, y0, x1 - x0, y1 - y0);
  g.clip();
  g.lineWidth = 1.5;
  g.setLineDash([7, 6]);
  g.strokeStyle = 'rgba(255,255,255,0.7)';
  g.beginPath();
  for (const [a, b] of lines) {
    const N = 8;
    let pen = false;
    for (let i = 0; i <= N; i++) {
      const q = map(a[0] + (b[0] - a[0]) * i / N, a[1] + (b[1] - a[1]) * i / N);
      if (!q || !Number.isFinite(q[0]) || !Number.isFinite(q[1]) || Math.abs(q[0]) > 1e5 || Math.abs(q[1]) > 1e5) { pen = false; continue; }
      const [x, y] = toStage(q[0], q[1]);
      if (pen) g.lineTo(x, y); else { g.moveTo(x, y); pen = true; }
    }
  }
  g.stroke();
  g.restore();
}

// Stroke: short marks 1, 2 and 3 m past the baseline (the profile's
// depthMarks), solid and labelled: if they are in the picture, so are long
// balls that far out.
function drawDepthMarks(g, toStage, map, marks, baseline) {
  if (!marks.length) return;
  g.save();
  const [x0, y0] = toStage(0, 0), [x1, y1] = toStage(video.videoWidth, video.videoHeight);
  g.beginPath();
  g.rect(x0, y0, x1 - x0, y1 - y0);
  g.clip();
  g.lineWidth = 2.5;
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(214,240,0,0.9)';
  g.font = '600 11px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'bottom';
  g.lineJoin = 'round';
  for (const [a, b] of marks) {
    const p = map(a[0], a[1]), q = map(b[0], b[1]);
    if (!p || !q || ![...p, ...q].every((x) => Number.isFinite(x) && Math.abs(x) < 1e5)) continue;
    const [px, py] = toStage(p[0], p[1]), [qx, qy] = toStage(q[0], q[1]);
    g.beginPath(); g.moveTo(px, py); g.lineTo(qx, qy); g.stroke();
    // the one in the middle of each row carries its distance
    if (Math.abs(a[0] + b[0]) < 0.01) {
      const label = `${Math.round((a[1] - baseline) * 10) / 10}m`;
      g.lineWidth = 3;
      g.strokeStyle = 'rgba(0,0,0,0.75)';
      g.strokeText(label, (px + qx) / 2, Math.min(py, qy) - 3);
      g.fillStyle = 'rgba(214,240,0,0.95)';
      g.fillText(label, (px + qx) / 2, Math.min(py, qy) - 3);
      g.lineWidth = 2.5;
      g.strokeStyle = 'rgba(214,240,0,0.9)';
    }
  }
  g.restore();
}

// Doubles court: the alleys, judged as part of the court, washed yellow from
// the net to the baseline, with their outer lines (the doubles lines and the
// baseline across them) solid - so that the player sees at a glance whether
// both alleys are in the picture. Points the camera cannot see (behind it)
// leave the wash out and keep only the parts of the lines it can.
const ALLEY_WASH = 'rgba(214,240,0,0.16)', ALLEY_LINE = 'rgba(214,240,0,0.85)';
function drawAlleys(g, toStage, map, M) {
  if (!isDoubles(M)) return;
  const S = SINGLES_HALF, D = M.zone.uMax, B = M.zone.vMax;
  const ok = (q) => !!q && Number.isFinite(q[0]) && Number.isFinite(q[1]) && Math.abs(q[0]) < 1e5 && Math.abs(q[1]) < 1e5;
  // points along a polyline in court metres, on the stage (null where unseen)
  const trace = (pts, N = 10) => {
    const out = [];
    for (let k = 0; k + 1 < pts.length; k++) {
      for (let i = k ? 1 : 0; i <= N; i++) {
        const a = pts[k], b = pts[k + 1];
        const q = map(a[0] + (b[0] - a[0]) * i / N, a[1] + (b[1] - a[1]) * i / N);
        out.push(ok(q) ? toStage(q[0], q[1]) : null);
      }
    }
    return out;
  };
  g.save();
  const [x0, y0] = toStage(0, 0), [x1, y1] = toStage(video.videoWidth, video.videoHeight);
  g.beginPath();
  g.rect(x0, y0, x1 - x0, y1 - y0);
  g.clip();
  let drawn = 0;
  for (const s of [-1, 1]) {
    const ring = trace([[s * S, 0], [s * D, 0], [s * D, B], [s * S, B], [s * S, 0]]);
    if (ring.every(Boolean)) {
      g.beginPath();
      ring.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
      g.closePath();
      g.fillStyle = ALLEY_WASH;
      g.fill();
      drawn++;
    }
    const edge = trace([[s * D, 0], [s * D, B], [s * S, B]]);
    g.lineWidth = 2;
    g.strokeStyle = ALLEY_LINE;
    g.beginPath();
    let pen = false;
    for (const p of edge) {
      if (!p) { pen = false; continue; }
      if (pen) g.lineTo(p[0], p[1]); else { g.moveTo(p[0], p[1]); pen = true; }
    }
    g.stroke();
  }
  g.restore();
  overlayInfo.alleys = drawn; // (for the browser test)
}
// What the last overlay drew (read by the automated browser test).
const overlayInfo = { alleys: 0, debug: null };

// A line of ' · '-separated parts as rows no wider than maxW.
function wrapParts(g, text, maxW) {
  const rows = [];
  let row = '';
  for (const part of text.split(' · ')) {
    const next = row ? `${row} · ${part}` : part;
    if (row && g.measureText(next).width > maxW) { rows.push(row); row = part; } else row = next;
  }
  if (row) rows.push(row);
  return rows;
}

// A candidate's streak (night path) as its two ends in frame pixels, or
// null for a ball found as a blob. (The engine gives the ends; else they
// are the centre plus and minus half the length along the axis. The night
// path describes every blob by its moments, a round one too: one not
// longer than 1.2 times its width is a ball seen round, drawn as one.)
function streakEnds(cd) {
  const st = cd && cd.streak;
  if (!st) return null;
  if (st.len > 0 && st.wid > 0 && st.len <= 1.2 * st.wid) return null;
  if ([st.x0, st.y0, st.x1, st.y1].every(Number.isFinite)) return [[st.x0, st.y0], [st.x1, st.y1]];
  if (!(st.len > 0) || !Number.isFinite(st.ax) || !Number.isFinite(st.ay)) return null;
  const h = st.len / 2;
  return [[cd.x - st.ax * h, cd.y - st.ay * h], [cd.x + st.ax * h, cd.y + st.ay * h]];
}

function drawOverlay() {
  overlayInfo.alleys = 0;
  if (state.screen === 'calib') drawCalib();
  else if (state.screen === 'judge') drawJudge();
  else if (state.screen === 'tossSetup') drawTossSetup();
}

function drawCalib() {
  const stage = $('#calibStage');
  const g = sizeCanvas($('#calibOverlay'), stage);
  const f = fit(stage);
  const P = (q) => [f.ox + q[0] * f.s, f.oy + q[1] * f.s];
  const pts = state.pts;
  g.lineWidth = 2;
  g.strokeStyle = 'rgba(214,240,0,0.95)';
  g.beginPath();
  let started = false;
  for (let k = 0; k <= 4; k++) {
    const q = pts[k % 4];
    if (!q) { started = false; continue; }
    const [x, y] = P(q);
    if (!started) { g.moveTo(x, y); started = true; } else g.lineTo(x, y);
  }
  g.stroke();
  if (pts.every(Boolean)) {
    // (the court coordinates of the taps as the pipeline will take them:
    // stroke mode mirrors them for a camera on the other side)
    const M = pipe.mode;
    const H = homography(M.resolveCorners(pts).uv, pts);
    if (H) {
      // Points behind the camera map to nonsense; keep those in front.
      const map = (u, v) => (H[6] * u + H[7] * v + H[8] > 1e-6 ? applyH(H, u, v) : null);
      const toStage = (x, y) => [f.ox + x * f.s, f.oy + y * f.s];
      drawAlleys(g, toStage, map, M);
      drawGuideLines(g, toStage, map, M.guideLines);
      drawDepthMarks(g, toStage, map, M.depthMarks, M.zone.vMax);
    }
    drawEdgeNames(g, pts.map((q) => P(q)), M.edgeNames);
  }
  // The instruction panel lies over the picture: fade it while a corner is
  // being moved, sits underneath it, or has the loupe over it (below).
  const panel = $('#calibPanel');
  let under = false;
  {
    const q = pts[state.active];
    if (q) {
      const r = panel.getBoundingClientRect();
      const x = f.left + f.ox + q[0] * f.s, y = f.top + f.oy + q[1] * f.s;
      under = x > r.left - 28 && x < r.right + 28 && y > r.top - 28 && y < r.bottom + 28;
    }
  }
  pts.forEach((q, k) => {
    if (!q) return;
    const [x, y] = P(q);
    const active = k === state.active;
    g.beginPath();
    g.arc(x, y, active ? 13 : 10, 0, Math.PI * 2);
    g.fillStyle = active ? 'rgba(214,240,0,0.28)' : 'rgba(0,0,0,0.35)';
    g.fill();
    g.lineWidth = 2;
    g.strokeStyle = active ? '#d6f000' : '#ffffff';
    g.stroke();
    g.beginPath();
    g.moveTo(x - 4, y); g.lineTo(x + 4, y); g.moveTo(x, y - 4); g.lineTo(x, y + 4);
    g.stroke();
    g.font = '600 13px system-ui, sans-serif';
    g.fillStyle = '#ffffff';
    g.fillText(String(k + 1), x + 14, y - 12);
  });
  drawLoupe(f);
  panel.classList.toggle('faded', !!state.drag || under || state.loupeOverPanel);
}

function drawLoupe(f) {
  const loupe = $('#loupe');
  const q = state.pts[state.active];
  if (!q || !video.videoWidth) { loupe.hidden = true; state.loupeOverPanel = false; return; }
  loupe.hidden = false;
  state.loupeOverPanel = placeLoupe(loupe, [f.ox + q[0] * f.s, f.oy + q[1] * f.s]);
  const size = loupe.clientWidth || 168;
  const dpr = window.devicePixelRatio || 1;
  if (loupe.width !== size * dpr) { loupe.width = size * dpr; loupe.height = size * dpr; }
  const g = loupe.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const span = 36; // video pixels across the loupe
  const k = size / span;
  g.imageSmoothingEnabled = false;
  g.fillStyle = '#000';
  g.fillRect(0, 0, size, size);
  g.drawImage(video, q[0] - span / 2, q[1] - span / 2, span, span, 0, 0, size, size);
  // neighbouring edges of the box
  g.strokeStyle = 'rgba(214,240,0,0.9)';
  g.lineWidth = 1.5;
  const L = (p) => [(p[0] - q[0]) * k + size / 2, (p[1] - q[1]) * k + size / 2];
  for (const nb of [(state.active + 1) % 4, (state.active + 3) % 4]) {
    const o = state.pts[nb];
    if (!o) continue;
    const a = L(q), b = L(o);
    g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
  }
  g.strokeStyle = '#ff3b6b';
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(size / 2, 0); g.lineTo(size / 2, size);
  g.moveTo(0, size / 2); g.lineTo(size, size / 2);
  g.stroke();
}

// The loupe sits in a corner of the picture and stays there until the point
// being placed, or the finger moving it, comes near it; then it moves to the
// first other corner that is well clear of both, preferring one that leaves
// the instruction panel free. Where none does (a short landscape screen
// with the point on the right: bottom left is the only corner left), the
// loupe is drawn over the panel and the panel fades, as it does while a
// corner is dragged. Returns whether the loupe is over the panel. (Choosing the corner by
// which half of the picture the point is in made the loupe jump between
// opposite corners whenever a corner lay near the middle, as stroke mode's
// ③ does from the recommended camera spot.)
const LOUPE_NEAR = 24; // px between the loupe and the point or finger before it moves
function placeLoupe(loupe, pt) {
  const stage = $('#calibStage').getBoundingClientRect();
  const bar = document.querySelector('#calib .calib-bar');
  // (above the buttons, which can take two rows)
  const barH = bar ? Math.round(bar.getBoundingClientRect().height) : 0;
  // A narrow screen has the instruction panel across the top.
  const narrow = window.matchMedia('(max-width: 560px)').matches;
  const spots = narrow ? ['br', 'bl'] : ['tr', 'bl', 'br'];
  const size = loupe.offsetWidth || (narrow ? 140 : 168);
  // the loupe's CSS offsets, max(10px, env(safe-area-inset-*)): the same as
  // the bar's side paddings and the panel's top
  const bs = bar ? getComputedStyle(bar) : null;
  const inL = bs ? parseFloat(bs.paddingLeft) || 10 : 10, inR = bs ? parseFloat(bs.paddingRight) || 10 : 10;
  const panel = $('#calibPanel');
  const inT = parseFloat(getComputedStyle(panel).top) || 10;
  const rect = (spot) => {
    const x = spot === 'bl' ? inL : stage.width - inR - size;
    const y = spot === 'tr' ? inT : stage.height - barH - 10 - size;
    return [x, y, x + size, y + size];
  };
  const cur = state.drag && state.drag.cur;
  const finger = cur ? [cur.x, cur.y] : null;
  const near = (R, m, p) => !!p && p[0] > R[0] - m && p[0] < R[2] + m && p[1] > R[1] - m && p[1] < R[3] + m;
  const clear = (spot, m) => !near(rect(spot), m, pt) && !near(rect(spot), m, finger);
  const pr = panel.getBoundingClientRect();
  const P = [pr.left - stage.left, pr.top - stage.top, pr.right - stage.left, pr.bottom - stage.top];
  const overPanel = (s) => { const R = rect(s); return pr.width > 0 && R[0] < P[2] && P[0] < R[2] && R[1] < P[3] && P[1] < R[3]; };
  let spot = spots.includes(state.loupeSpot) ? state.loupeSpot : spots[0];
  // A corner newly taken up, while the loupe is over the panel or near the
  // point: it goes back to the first corner (in order) that is well clear
  // and leaves the panel free, if there is one. (Never during a drag of the
  // same corner, so it cannot jump about while one is moved.)
  if (state.loupeFor !== state.active) {
    state.loupeFor = state.active;
    if (overPanel(spot) || !clear(spot, LOUPE_NEAR)) spot = spots.find((s) => !overPanel(s) && clear(s, 2 * LOUPE_NEAR)) || spot;
  }
  // Where it is now, as drawn (screen insets such as a camera cutout can put
  // it further in than rect() assumes); the other corners are reckoned.
  const here = rect(spot);
  if (near(here, LOUPE_NEAR, pt) || near(here, LOUPE_NEAR, finger)) {
    // Twice the margin for the new corner, so that it does not come straight
    // back; failing that, the corner farthest from the point.
    const far = (s) => { const R = rect(s); return Math.hypot((R[0] + R[2]) / 2 - pt[0], (R[1] + R[3]) / 2 - pt[1]); };
    const others = spots.filter((s) => s !== spot);
    // (then one merely clear of them; else it stays unless it is over one
    // of them and another corner is not)
    // (a corner that leaves the panel free first)
    const free = (s) => !overPanel(s);
    spot = others.find((s) => free(s) && clear(s, 2 * LOUPE_NEAR)) || others.find((s) => free(s) && clear(s, LOUPE_NEAR))
      || others.find((s) => clear(s, 2 * LOUPE_NEAR)) || others.find((s) => clear(s, LOUPE_NEAR))
      || (clear(spot, 0) ? spot : others.find((s) => clear(s, 0))) || [...spots].sort((a, b) => far(b) - far(a))[0];
  }
  state.loupeSpot = spot;
  loupe.dataset.spot = spot;
  loupe.classList.toggle('at-bl', spot === 'bl');
  loupe.classList.toggle('at-br', spot === 'br');
  loupe.style.bottom = spot === 'tr' ? '' : `${barH + 10}px`;
  return overPanel(spot);
}

function drawJudge() {
  if (isToss()) return drawTossOverlay();
  const stage = $('#judgeStage');
  const g = sizeCanvas($('#judgeOverlay'), stage);
  const c = pipe.calib;
  if (!c) return;
  const f = fit(stage);
  const P = (x, y) => [f.ox + x * f.s, f.oy + y * f.s];
  const M = pipe.mode;
  // outline of the tapped corners from the court model (after line
  // snapping), at the court coordinates the calibration used
  const uv = c.uv || M.corners.map((cn) => cn.uv);
  const corners = uv.map((q) => P(...pipe.courtToImage(q[0], q[1])));
  g.lineWidth = 2;
  g.strokeStyle = 'rgba(214,240,0,0.9)';
  g.beginPath();
  corners.forEach(([x, y], k) => { if (k === 0) g.moveTo(x, y); else g.lineTo(x, y); });
  g.closePath();
  g.stroke();
  {
    const H = c.H;
    const map = (u, v) => (H[6] * u + H[7] * v + H[8] > 1e-6 ? applyH(H, u, v) : null);
    drawAlleys(g, P, map, M);
    drawGuideLines(g, P, map, M.guideLines);
    drawDepthMarks(g, P, map, M.depthMarks, M.zone.vMax);
    drawEdgeNames(g, corners, M.edgeNames);
  }
  if (state.debug) {
    const roi = c.roi;
    const [x0, y0] = P(roi.x, roi.y);
    g.setLineDash([6, 5]);
    g.strokeStyle = 'rgba(255,255,255,0.7)';
    g.strokeRect(x0, y0, roi.w * f.s, roi.h * f.s);
    g.setLineDash([]);
    g.strokeStyle = '#4fd8ff';
    for (const cd of pipe.lastCands) {
      // (a streak found on the night path: its two ends, as a segment)
      const ends = streakEnds(cd);
      if (ends) {
        const [a, b] = ends.map((q) => P(q[0], q[1]));
        g.lineWidth = 3;
        g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
        g.lineWidth = 2;
        continue;
      }
      const [x, y] = P(cd.x, cd.y);
      g.beginPath(); g.arc(x, y, 6, 0, Math.PI * 2); g.stroke();
    }
    g.strokeStyle = '#ff5fd2';
    for (const tr of pipe.tracker.tracks) {
      if (tr.pts.length < 2) continue;
      g.beginPath();
      tr.pts.forEach((p, k) => { const [x, y] = P(p.x, p.y); if (k) g.lineTo(x, y); else g.moveTo(x, y); });
      g.stroke();
    }
    g.font = '12px ui-monospace, monospace';
    g.fillStyle = '#ffffff';
    const s = pipe.stats;
    // the shutter and where it comes from, day or night and why, flicker
    const lt = debugLight(lightNow(), state.cam);
    const main = `처리 ${state.procMs.toFixed(1)}ms · ${state.fpsWindow.fps.toFixed(0)}fps · ${state.timeSource}${lt} · 후보 ${pipe.lastCands.length} · 흔들림 건너뜀 ${s.skipped}`;
    // what the camera offers, for one screenshot from the player's phone
    const diag = state.source === 'camera' ? diagLine({
      caps: state.caps, stated: Number(state.track?.getSettings?.().frameRate) || 0, measured: state.fpsWindow.fps,
      cam: state.cam, raw: state.camRaw, state: state.camState, now: performance.now(),
    }) : '';
    // (from the bottom up, each wrapped at its separators to the picture's width)
    const rows = [...wrapParts(g, main, f.w - 20)];
    if (diag) rows.unshift(...wrapParts(g, diag, f.w - 20));
    rows.forEach((r, k) => g.fillText(r, 10, f.h - 12 - 17 * (rows.length - 1 - k)));
    overlayInfo.debug = [diag, main];
  }
  const last = state.last;
  if (last && last.img) {
    const age = (performance.now() - last.shownAt) / 1000;
    if (age < 4) {
      const [x, y] = P(last.img[0], last.img[1]);
      g.globalAlpha = Math.max(0, 1 - age / 4);
      g.lineWidth = 3;
      g.strokeStyle = last.in ? '#2fd27a' : '#ff5a4a';
      g.beginPath(); g.arc(x, y, 16, 0, Math.PI * 2); g.stroke();
      g.globalAlpha = 1;
      requestAnimationFrame(drawOverlay);
    }
  }
}

// -------------------------------------------------------------- sound test --

const soundTest = { timer: 0, sayTimer: 0, n: 0 };
function startSoundTest() {
  voice.unlock();
  keepAwake(); // the player walks away from the phone; the screen must not sleep
  $('#soundtest').hidden = false;
  soundTest.n = 0;
  const step = () => {
    soundTest.n++;
    $('#soundCount').textContent = String(soundTest.n);
    voice.beep('test');
    soundTest.sayTimer = setTimeout(() => voice.say(voice.countWord(soundTest.n)), 120);
    if (soundTest.n >= 60) { soundTest.timer = setTimeout(stopSoundTest, 1500); return; }
    soundTest.timer = setTimeout(step, 2000);
  };
  step();
}
function stopSoundTest() {
  clearTimeout(soundTest.timer);
  clearTimeout(soundTest.sayTimer);
  voice.hush();
  $('#soundtest').hidden = true;
  if (state.screen !== 'judge') releaseWake();
}

// ------------------------------------------------------------ wake lock --

async function keepAwake() {
  state.wantWake = true;
  try {
    if (!('wakeLock' in navigator)) throw new Error('unsupported');
    if (state.wake) return;
    const lock = await navigator.wakeLock.request('screen');
    // the request takes a moment; the screen may have been left meanwhile
    if (!state.wantWake || state.wake) { lock.release().catch(() => {}); return; }
    state.wake = lock;
    lock.addEventListener?.('release', () => { if (state.wake === lock) state.wake = null; });
  } catch {
    // Refused (battery saver, or the page is not showing) or not supported:
    // the screen will switch off by itself and the judging stops with it.
    // (Not when a video file is being played back: the player is at the phone.)
    const away = !(state.source === 'file' && state.screen === 'judge');
    if (!away || !state.wantWake || document.visibilityState !== 'visible') return;
    if (!state.wakeWarned) {
      state.wakeWarned = true;
      toast('화면 꺼짐 방지를 켜지 못했습니다. 화면이 꺼지면 판정도 멈추니, 휴대폰 설정에서 화면 자동 꺼짐 시간을 길게(10분 이상) 바꿔 주세요.', 10000);
    }
    // Spoken when judging starts (during the sound test the counting would cut it off).
    if (!state.wakeSaid && state.screen === 'judge') {
      state.wakeSaid = true;
      voice.notice('화면 꺼짐 방지를 켜지 못했어요. 화면 자동 꺼짐 시간을 길게 바꿔 주세요');
    }
  }
}

function releaseWake() {
  state.wantWake = false;
  state.wake?.release?.().catch?.(() => {});
  state.wake = null;
}

document.addEventListener('visibilitychange', () => {
  // Say at once that the judging has stopped, or resumed. Coming back, the
  // camera gets a moment before a missing picture counts as frozen.
  if (document.visibilityState === 'visible') watch.lastFrame = performance.now();
  if (state.running) checkWatch();
  if (document.visibilityState !== 'visible') return;
  // The lock is dropped whenever the page is hidden; take it again.
  if (state.screen === 'judge' || !$('#soundtest').hidden) keepAwake();
  // (the corner screen: a camera stopped meanwhile opens again, corners kept;
  // a size that changed meanwhile settles now)
  if ((state.screen === 'calib' || state.screen === 'tossSetup') && state.source === 'camera' && (!state.track || state.track.readyState === 'ended')) reopenForCalib();
  else if (sizeWatch.timer || sizeWatch.paused) scheduleSizeSettle();
});

// ----------------------------------------------------------- picture size --
// The picture can change size for a moment: leaving the app and coming back
// turns the screen upright while the home screen shows and restarts the
// camera, and its first frames can come at another size. The corners placed,
// or the court being judged, are never thrown away for that (they used to
// be, at the first odd frame): judging pauses, and once the size has held
// for a moment the corners are carried over - as they were if the picture is
// back to its size, scaled if only the resolution changed. A picture of
// another shape (the phone turned upright and left so) cannot take them:
// they are kept aside and come back when the picture turns back.
const SIZE_SETTLE_MS = 1200;
const sizeWatch = { timer: 0, paused: false };
const PAUSED_TEXT = '카메라 화면 크기가 바뀌어 판정을 잠시 멈췄습니다. 그대로 두면 곧 이어서 판정합니다.';

// Points placed on a picture of size `from`, on one of size `to`; null when
// the shape differs.
function mapPoints(pts, from, to) {
  if (!pts || !from || !to) return null;
  if (from[0] === to[0] && from[1] === to[1]) return pts.map((p) => (p ? [...p] : null));
  const a = from[0] / from[1], b = to[0] / to[1];
  if (!(Math.abs(a - b) <= 0.01 * b)) return null;
  const k = to[0] / from[0];
  return pts.map((p) => (p ? [p[0] * k, p[1] * k] : null));
}

function onVideoSize() {
  if (isToss()) return tossVideoSize();
  if (!video.videoWidth) return;
  const size = [video.videoWidth, video.videoHeight];
  if (state.screen === 'judge' && pipe.calib) {
    const same = size[0] === pipe.calib.frameW && size[1] === pipe.calib.frameH;
    if (!same && state.running) {
      stopLoop();
      sizeWatch.paused = true;
      showAlert(PAUSED_TEXT);
    }
    if (!same || sizeWatch.paused) scheduleSizeSettle();
  } else if (state.screen === 'calib' && state.calibSize) {
    if (size[0] !== state.calibSize[0] || size[1] !== state.calibSize[1]) scheduleSizeSettle();
  }
}

function scheduleSizeSettle() {
  clearTimeout(sizeWatch.timer);
  sizeWatch.timer = setTimeout(settleSize, SIZE_SETTLE_MS);
}

function settleSize() {
  if (isToss()) return settleTossSize();
  sizeWatch.timer = 0;
  if (!video.videoWidth) return;
  // (hidden: the picture is not settled until the page shows again)
  if (document.visibilityState !== 'visible') { scheduleSizeSettle(); return; }
  const size = [video.videoWidth, video.videoHeight];
  if (state.screen === 'judge' && pipe.calib) {
    const c = pipe.calib, from = [c.frameW, c.frameH];
    const mapped = mapPoints(c.points, from, size);
    if (mapped) {
      if (size[0] !== from[0] || size[1] !== from[1]) {
        try {
          if (pipe.mode.key === 'stroke') pipe.setCalibration(mapped, size[0], size[1], { cameraEnd: c.cameraEnd || settings.cameraEnd });
          else pipe.setCalibration(mapped, size[0], size[1]);
        } catch {
          sizeWatch.paused = false;
          state.heldPts = { pts: c.points.map((p) => [...p]), size: from };
          startCalibration({ keepHeld: true });
          state.pts = mapped;
          updateCalibUI();
          callForAttention('카메라 화면이 바뀌어서 판정이 멈췄어요. 휴대폰에서 모서리를 확인해 주세요');
          return;
        }
      }
      if (sizeWatch.paused || !state.running) {
        sizeWatch.paused = false;
        showAlert('');
        startLoop();
        voice.hush();
        voice.say('다시 판정합니다');
      }
      return;
    }
    // another shape: to the corner screen, the corners kept aside
    sizeWatch.paused = false;
    state.heldPts = { pts: c.points.map((p) => [...p]), size: from };
    startCalibration({ keepHeld: true });
    toast('화면 방향이 바뀌어 판정을 멈췄습니다. 폰을 원래 방향으로 돌리면 찍어 둔 모서리가 돌아옵니다.', 8000);
    callForAttention('카메라 화면이 바뀌어서 판정이 멈췄어요. 휴대폰을 확인해 주세요');
    return;
  }
  if (state.screen === 'calib' && state.calibSize) {
    const from = state.calibSize;
    const now = mapPoints(state.pts, from, size);
    if (now) {
      state.pts = now;
      state.calibSize = size;
      updateCalibUI();
      return;
    }
    // another shape: these corners wait aside, and those kept from the shape
    // the picture has now come back
    const aside = state.pts.some(Boolean) ? { pts: state.pts.map((p) => (p ? [...p] : null)), size: [...from] } : null;
    const back = state.heldPts ? mapPoints(state.heldPts.pts, state.heldPts.size, size) : null;
    state.pts = back || [null, null, null, null];
    state.heldPts = aside || (back ? null : state.heldPts);
    state.calibSize = size;
    const missing = state.pts.findIndex((q) => !q);
    state.active = back ? (missing >= 0 ? Math.max(0, missing - 1) : 3) : 0;
    updateCalibUI();
    if (back) toast('찍어 두었던 모서리를 되살렸습니다.', 4000);
    else if (aside) toast('화면 방향이 바뀌었습니다. 폰을 원래 방향으로 돌리면 찍어 둔 모서리가 돌아옵니다.', 6000);
  }
}

// The camera stopped while the corner screen was in the background: open
// it again with the same view, keeping the corners placed.
async function reopenForCalib() {
  if (watch.reopening) return;
  watch.reopening = true;
  try {
    await openCamera(state.deviceId, { keepZoom: true });
    if (state.screen === 'home') { stopStream(); video.pause(); return; }
    onVideoSize();
    if (isToss()) updateTossSetupUI();
    else updateCalibUI();
  } catch {
    toast('카메라를 다시 켜지 못했습니다. [뒤로]를 누르고 다시 시작해 주세요.', 8000);
  } finally {
    watch.reopening = false;
  }
}

// ------------------------------------------------------------- attention --
// Judging has stopped and only the player can put it right, but the player
// is not at the phone: keep saying so until the phone is touched.

const attention = { timer: 0 };
function callForAttention(text) {
  stopAttention();
  voice.alert(text);
  attention.timer = setInterval(() => voice.alert(text), 20000);
}
function stopAttention() {
  if (!attention.timer) return;
  clearInterval(attention.timer);
  attention.timer = 0;
  voice.hush();
}
document.addEventListener('pointerdown', stopAttention, true);

// --------------------------------------------------------------- watchdog --
// The player stands at the far end of the court and cannot see the phone.
// When the judging stops (screen off, another app in front, camera lost or
// frozen) they must hear about it, or they would take silence for "net".

const watch = { timer: 0, lastFrame: 0, problem: '', saidAt: 0, reopening: false };
const PROBLEMS = {
  hidden: { text: '화면이 꺼졌거나 다른 앱이 떠 있어 판정이 멈췄습니다.', say: '화면이 꺼져서 판정이 멈췄어요' },
  ended: { text: '카메라가 꺼졌습니다. 다시 켜는 중입니다. 계속 이 상태면 [끝내기] 후 다시 시작하세요.', say: '카메라가 꺼졌어요. 휴대폰을 확인하세요' },
  stalled: { text: '카메라 화면이 멈췄습니다. 휴대폰을 확인하세요.', say: '카메라 화면이 멈췄어요. 휴대폰을 확인하세요' },
};

function startWatch() {
  stopWatch();
  if (state.source !== 'camera') return;
  watch.lastFrame = performance.now();
  watch.timer = setInterval(checkWatch, 1000);
}

function stopWatch() {
  clearInterval(watch.timer);
  watch.timer = 0;
  watch.problem = '';
  showAlert('');
}

function showAlert(text) {
  const el = $('#alertBar');
  el.textContent = text;
  el.hidden = !text;
}

function checkWatch() {
  if (!state.running || state.source !== 'camera') return;
  const now = performance.now();
  let problem = '';
  if (document.visibilityState !== 'visible') problem = 'hidden';
  else if (!state.track || state.track.readyState === 'ended') problem = 'ended';
  else if (state.track.muted || now - watch.lastFrame > 2500) problem = 'stalled';
  if (problem === 'ended') reopenCamera();
  if (problem === watch.problem) {
    // still wrong: say it again now and then
    if (problem && now - watch.saidAt > 20000) { watch.saidAt = now; voice.alert(PROBLEMS[problem].say, problem === 'hidden'); }
    return;
  }
  watch.problem = problem;
  if (problem) {
    watch.saidAt = now;
    showAlert(PROBLEMS[problem].text);
    voice.alert(PROBLEMS[problem].say, problem === 'hidden');
  } else {
    showAlert('');
    pipe.resetState();
    toss?.resetState();
    timeSource.reset();
    voice.hush();
    voice.say('다시 판정합니다');
  }
}

// The camera was taken away (another app used it, or the system closed it):
// open it again with the same view and carry on.
async function reopenCamera() {
  if (watch.reopening) return;
  watch.reopening = true;
  try {
    await openCamera(state.deviceId, { keepZoom: true });
    // the player may have left meanwhile: no camera on the home screen
    if (state.screen === 'home') { stopStream(); video.pause(); return; }
    if (state.screen !== 'judge') return;
    if (isToss()) { reopenTossJudging(); return; }
    if (pipe.calib && video.videoWidth === pipe.calib.frameW && video.videoHeight === pipe.calib.frameH) {
      startLoop();
      showAlert('');
      voice.hush(); // the warning may not have been spoken yet; the news is better now
      voice.say('카메라가 다시 켜졌어요. 카메라가 움직였으면 모서리를 다시 맞추세요');
    } else {
      // another size, perhaps only while the screen turns back: judging waits
      // for it to settle and carries the corners over (settleSize)
      stopLoop();
      sizeWatch.paused = true;
      showAlert(PAUSED_TEXT);
      scheduleSizeSettle();
    }
  } catch { /* still not available; the next check tries again */ } finally {
    watch.reopening = false;
  }
}

// -------------------------------------------------------------- summaries --
// A judging run lasts from the start of judging to [끝내기] (a [다시 맞추기]
// in between goes on with it): when it ends, a card on the screen sums it up.
// A set is the balls between two pauses in the practice: when one is over,
// a short sentence sums it up in the earphones.

const RUN_CARD_MIN = 5; // balls (calls and 놓쳤어요) in a run before it is summed up
const SET_MIN = 10; // ... in a set
const SET_IDLE_MS = 20000; // no ball this long while judging: the set is over
const setTiming = { idleMs: SET_IDLE_MS }; // (the test hook shortens it)

const newSet = (key) => ({ key, e: emptyEntry(modeOfKey(key)), quietSince: 0 });

// Judging has started (again): a run begins, unless one is going on.
function beginRun() {
  if (state.run) return;
  const key = activeKey();
  state.run = { key, start: Date.now(), e: emptyEntry(modeOfKey(key)) };
  state.set = newSet(key);
  // (the night information may be given again in this run)
  state.lightMemo = newRun(state.lightMemo);
  state.lastLight = null;
  const note = $('#setNote');
  if (note) { note.textContent = ''; note.hidden = true; }
  startSetWatch();
}

// The run is over (the player is back on the home screen).
function endRun() {
  const run = state.run;
  state.run = null;
  state.set = null;
  stopSetWatch();
  if (run && balls(run.e) >= RUN_CARD_MIN) showRunCard(run);
}

let setTimer = 0;
function startSetWatch() {
  stopSetWatch();
  setTimer = setInterval(checkSet, Math.max(50, Math.min(500, setTiming.idleMs / 4)));
}
function stopSetWatch() {
  clearInterval(setTimer);
  setTimer = 0;
}

// Judging is going on and could see a ball come: frames are processed (not
// paused for a new picture size or the corner screen), the page shows, the
// camera has no problem (watchdog), and a video file is still playing.
const judgingLive = () => state.running && state.screen === 'judge' && !sizeWatch.paused && !watch.problem && document.visibilityState === 'visible'
  && !(state.source === 'file' && (video.paused || video.ended));

function checkSet() {
  const s = state.set;
  if (!s) return;
  const now = performance.now();
  // (time while judging is not going on does not count: the quiet time
  // starts again when it is)
  if (!judgingLive()) { s.quietSince = 0; return; }
  if (!s.quietSince) { s.quietSince = now; return; }
  if (now - s.quietSince < setTiming.idleMs) return;
  state.set = newSet(s.key); // a pause: the next ball starts a new set
  if (balls(s.e) >= SET_MIN && settings.setSummary) sumUpSet(s);
}

// Said only from the idle check, so never in the middle of a call; the
// voice also waits while anything is still being said, drops it when a call
// comes first, and the next call cuts it off as calls cut off anything.
// (Not spoken when the calls are beeps only: shown.)
function sumUpSet(s) {
  const text = setSentence(modeOfKey(s.key), s.e);
  toast(text, 10000);
  const note = $('#setNote');
  if (note) { note.textContent = text; note.hidden = false; }
  voice.aside(text);
}

const hm = (ms) => { const d = new Date(ms); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };

// Tiles (label, value, an optional line under it, an optional change) into
// an element. (Text nodes only.)
function fillTiles(el, tiles) {
  if (!el) return;
  el.replaceChildren(...tiles.map((t) => {
    const d = document.createElement('div');
    d.className = 'tile';
    const l = document.createElement('span');
    l.className = 't-lbl';
    l.textContent = t.label;
    const v = document.createElement('b');
    v.className = 't-val';
    v.textContent = t.value;
    d.append(l, v);
    for (const [cls, text] of [['t-sub', t.sub], [`t-delta ${t.delta?.cls || ''}`, t.delta?.text]]) {
      if (!text) continue;
      const s = document.createElement('span');
      s.className = cls;
      s.textContent = text;
      d.append(s);
    }
    return d;
  }));
}

// A change in percentage points as a tile shows it: good or bad by which
// way is better (more in, fewer long), and the sign says which way it went.
function change(now, before, upIsGood) {
  const d = deltaPoints(now, before);
  if (d === null) return null;
  return { text: deltaText(d), cls: d === 0 ? 'flat' : (d > 0) === upIsGood ? 'good' : 'bad' };
}

// The card when a run ends: this run, today's total of this practice, and
// the change in 인 % (and for strokes in long outs) since the last day it
// was practised. On the screen only - the player is at the phone. A tap
// anywhere puts it away.
function showRunCard(run) {
  const card = $('#runCard');
  if (!card) return;
  if (run.key === 'toss') return showTossRunCard(run, card);
  const key = run.key, mode = modeOfKey(key), stroke = mode === 'stroke';
  const now = Date.now(), today = dayKey(now);
  const r = run.e;
  const day = practice.days[today]?.[key] || emptyEntry(mode);
  const prev = dayBefore(practice, key, today);
  setText('#runSub', `${keyName(key)} · ${hm(run.start)}~${hm(now)}`);
  const pIn = (e) => share(e.in, e.n), pLong = (e) => share(e.long, e.n);
  // (공 is the balls judged and 놓쳤어요 is counted beside it, as on the
  // history screen; the card itself is for runs of 5 balls counting both,
  // so a run of 3 calls and 2 놓쳤어요 shows both numbers)
  const ballsTile = (e) => ({ label: '공', value: `${e.n}개`, sub: e.unsure ? `놓쳤어요 ${e.unsure}` : '' });
  fillTiles($('#runTiles'), [
    ballsTile(r),
    { label: '인', value: pctText(pIn(r)), sub: `${r.in}개` },
    ...(stroke
      ? [{ label: '길게 아웃', value: pctText(pLong(r)), sub: `${r.long}개` }, { label: '평균 깊이', value: depthText(avgDepth(r)) }]
      : [{ label: '아웃', value: `${r.n - r.in}개` }]),
  ]);
  const detail = [];
  if (stroke && r.short) detail.push(`짧음 ${r.short}`);
  if (outsText(r)) detail.push(`아웃: ${outsText(r)}`);
  if (r.near) detail.push(`라인 근처 ${r.near}`);
  setText('#runDetail', detail.join(' · '));
  fillTiles($('#runToday'), [
    ballsTile(day),
    { label: '인', value: pctText(pIn(day)), delta: prev && change(pIn(day), pIn(prev.e), true) },
    ...(stroke ? [{ label: '길게 아웃', value: pctText(pLong(day)), delta: prev && change(pLong(day), pLong(prev.e), false) }] : []),
  ]);
  setText('#runCompare', prev
    ? `비교한 날: 지난번 연습한 ${dayLabel(prev.day)} · 인 ${pctText(pIn(prev.e))}${stroke ? ` · 길게 아웃 ${pctText(pLong(prev.e))}` : ''} · 공 ${prev.e.n}개`
    : '이 연습을 기록한 다른 날이 없어 비교하지 않습니다.');
  // (messages from the judging, such as the last set summary, would lie over it)
  toasts.length = 0;
  showToasts();
  card.hidden = false;
  card.focus({ preventScroll: true }); // (read out first; Escape puts it away too)
}

// --------------------------------------------------------------- recorder --
// 설정 → 분석용 녹화 (off by default). While judging with the camera, the
// stream the app judges is recorded, so that footage for tuning the night
// judging is what the app saw: the phone's own camera app records with
// another exposure, stabilisation, HDR and denoising. WebM, held in memory
// (about 110 MB either way): by default 1 minute at about 15 Mbps (녹화
// 화질 고화질), or 3 minutes at about 5 Mbps (보통). The tuning needs the
// camera's own noise and faint streaks: the blotches compression leaves
// change from frame to frame and the night detector takes them for balls
// (README, 압축한 영상), so the fewer of them the better. At [끝내기] the
// video can be saved, with a JSON file of what the app knew: the camera's
// capabilities and settings, the shutter reading and its age, the frame
// rates, the light as the engine saw it, and the calls with their frame
// times. All made in the page: no connection needed.

const REC_QUALITY = { high: { ms: 60000, bps: 15000000 }, long: { ms: 180000, bps: 5000000 } };
const recorder = { mr: null, chunks: [], bytes: 0, start: 0, wall: 0, timer: 0, t0: null, calls: [], meta: null, done: null, blob: null, info: null, maxMs: 0 };
const REC_DROP = new Set(['deviceId', 'groupId']); // (identifiers of this phone's camera: not needed)
const plain = (o) => (o ? Object.fromEntries(Object.entries(o).filter(([k]) => !REC_DROP.has(k))) : null);

function startRecording() {
  if (!settings.record || state.source !== 'camera' || !state.stream || recorder.mr || typeof MediaRecorder === 'undefined') return;
  const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
  const q = REC_QUALITY[settings.recordQuality] || REC_QUALITY.high;
  let mr;
  try { mr = new MediaRecorder(state.stream, { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: q.bps }); } catch { return; }
  Object.assign(recorder, { mr, chunks: [], bytes: 0, start: performance.now(), wall: Date.now(), t0: null, calls: [], blob: null, info: null, maxMs: q.ms });
  const stated = Number(state.track?.getSettings?.().frameRate) || null;
  recorder.meta = {
    mime: mr.mimeType || mime, stated, quality: settings.recordQuality, bitsPerSecond: q.bps,
    camera: { label: state.track?.label || '', capabilities: plain(state.caps), settings: plain(state.track?.getSettings?.()) },
    shutter: state.cam ? { seconds: state.cam.shutter, ageAtStart: +((performance.now() - state.cam.at) / 1000).toFixed(1) } : { seconds: null, state: state.camState, raw: state.camRaw },
  };
  recorder.done = new Promise((resolve) => {
    mr.ondataavailable = (e) => { if (e.data && e.data.size) { recorder.chunks.push(e.data); recorder.bytes += e.data.size; } };
    // (also when the camera stops: the recorder ends with its stream)
    mr.onstop = () => { clearTimeout(recorder.timer); resolve(); };
  });
  try { mr.start(1000); } catch { recorder.mr = null; return; }
  recorder.timer = setTimeout(() => { if (recorder.mr?.state === 'recording') recorder.mr.stop(); }, q.ms);
}

// A call or 놓쳤어요 while recording, with its frame time (and roughly where
// it is in the video: frame times count from the first frame judged after
// the recording began).
function recordCall(ev, r) {
  if (recorder.mr?.state !== 'recording') return;
  recorder.calls.push({ t: ev.t, video: recorder.t0 === null ? null : +(ev.t - recorder.t0).toFixed(3), ...r });
}

// Stops the recording (at [끝내기]); resolves when the video is complete,
// with whether there is one.
async function stopRecording() {
  const mr = recorder.mr;
  if (!mr) return false;
  const light = lightNow();
  recorder.mr = null;
  if (mr.state !== 'inactive') { try { mr.stop(); } catch { /* already stopped */ } }
  await recorder.done;
  const seconds = +((performance.now() - recorder.start) / 1000).toFixed(1);
  recorder.blob = new Blob(recorder.chunks, { type: (recorder.meta.mime || 'video/webm').split(';')[0] });
  recorder.chunks = [];
  const { mime, stated, quality, bitsPerSecond, camera, shutter } = recorder.meta;
  recorder.info = {
    app: 'servecall', made: new Date().toISOString(),
    video: { mime, quality, bitsPerSecond, start: new Date(recorder.wall).toISOString(), seconds: Math.min(seconds, recorder.maxMs / 1000), bytes: recorder.blob.size, firstFrameTime: recorder.t0 },
    mode: isToss() ? 'toss' : pipe.mode.key, lines: judgedLines(), settings: { ...settings },
    camera, shutter, fps: { stated, measured: +state.fpsWindow.fps.toFixed(1) },
    light: light ? JSON.parse(JSON.stringify(light)) : null,
    calls: recorder.calls,
  };
  return recorder.blob.size > 0;
}

// [끝내기] with a recording: offer to save it, as two files (a second
// download that the page starts by itself could be held back by the browser).
function offerRecording() {
  const card = $('#recCard');
  if (!card || !recorder.blob || !recorder.blob.size) return;
  const d = new Date(recorder.wall);
  const name = `servecall-${dayKey(recorder.wall)}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  setText('#recSub', `${Math.round(recorder.info.video.seconds)}초를 녹화했습니다(${(recorder.blob.size / 1e6).toFixed(1)}MB). 영상과 분석 정보(JSON)를 저장하면 판정을 조정하는 데 쓸 수 있습니다.`);
  const save = (blob, file) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = file;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };
  $('#recVideo').onclick = () => save(recorder.blob, `${name}.webm`);
  $('#recInfo').onclick = () => save(new Blob([JSON.stringify({ ...recorder.info, video: { ...recorder.info.video, file: `${name}.webm` } }, null, 2)], { type: 'application/json' }), `${name}.json`);
  $('#recClose').onclick = () => { card.hidden = true; recorder.blob = null; recorder.info = null; };
  card.hidden = false;
}

// Judging is over (back to the home screen): the recording, if any, is
// offered once it is complete.
function endRecording() {
  if (recorder.mr) stopRecording().then((ok) => { if (ok) offerRecording(); }).catch(() => {});
}

// -------------------------------------------------------- history screen --
// The practice history (history.js) day by day: one practice at a time
// (serve, or strokes on one court), over the last four weeks or all of it.
// Charts are inline SVG drawn at the size they are shown, so that their
// text stays as large as the rest of the page; the table below them holds
// every figure the charts show (and the CSV every day of every practice).

const histView = { mode: 'serve', lines: 'doubles', range: '4w', sel: null, list: [], specs: [] };
const RANGE_DAYS = 28; // 최근 4주: today and the 27 days before

function openHistory() {
  flushCalls();
  histView.mode = settings.mode;
  histView.lines = settings.strokeLines;
  histView.sel = null;
  show('history');
  renderHistory();
}

// The charts of a practice: { title, kind ('line' | 'stack'), unit, max,
// series: [{ name, cls (its colour, styles.css), get(entry) -> value }] }.
function chartSpecs(mode, list) {
  const volume = {
    title: '하루 공 수', kind: 'stack', unit: '개',
    series: [{ name: '판정', cls: 'c-volume', get: (e) => e.n }, { name: '놓쳤어요', cls: 'c-unsure', get: (e) => e.unsure }],
  };
  if (mode === 'stroke') {
    return [
      { title: '인 % · 길게 아웃 %', kind: 'line', unit: '%', max: 100, series: [
        { name: '인', cls: 'c-in', get: (e) => share(e.in, e.n) },
        { name: '길게 아웃', cls: 'c-long', get: (e) => share(e.long, e.n) },
      ] },
      { title: '인 공의 평균 깊이 (베이스라인 안쪽, 작을수록 깊음)', kind: 'line', unit: 'm', series: [{ name: '평균 깊이', cls: 'c-depth', get: avgDepth }] },
      volume,
    ];
  }
  const net = list.some((x) => x.e.net > 0);
  return [
    { title: '인 %', kind: 'line', unit: '%', max: 100, series: [{ name: '인', cls: 'c-in', get: (e) => share(e.in, e.n) }] },
    { title: '아웃 방향 (판정한 공 중 %)', kind: 'stack', unit: '%', series: [
      { name: '길게', cls: 'c-long', get: (e) => share(e.long, e.n) },
      { name: '옆으로', cls: 'c-wide', get: (e) => share(e.wide, e.n) },
      { name: '센터 쪽', cls: 'c-center', get: (e) => share(e.center, e.n) },
      ...(net ? [{ name: '네트 앞', cls: 'c-net', get: (e) => share(e.net, e.n) }] : []),
    ] },
    volume,
  ];
}

// (toss: 'm2' heights and 's2' times with two decimals)
const fmtValue = (y, unit) => (y === null ? '-' : unit === '%' ? `${Math.round(y)}%` : unit === 'm' ? `${(Math.round(y * 10) / 10).toFixed(1)}m`
  : unit === 'm2' ? `${y.toFixed(2)}m` : unit === 's2' ? `${y.toFixed(2)}초` : `${Math.round(y)}${unit}`);

function renderHistory() {
  if (state.screen !== 'history') return;
  const v = histView, stroke = v.mode === 'stroke';
  for (const b of document.querySelectorAll('#histMode [data-mode]')) b.setAttribute('aria-checked', String(b.dataset.mode === v.mode));
  for (const b of document.querySelectorAll('#histLines [data-lines]')) b.setAttribute('aria-checked', String(b.dataset.lines === v.lines));
  for (const b of document.querySelectorAll('#histRange [data-range]')) b.setAttribute('aria-checked', String(b.dataset.range === v.range));
  $('#histLines').hidden = !stroke;
  const key = entryKey(v.mode, v.lines);
  const today = dayKey(Date.now());
  const list = daysOf(practice, key, v.range === 'all' ? '' : daysBefore(today, RANGE_DAYS - 1));
  v.list = list;
  if (v.sel !== null && !(v.sel < list.length)) v.sel = null;
  $('#histCsv').disabled = !Object.keys(practice.days).length;
  if (v.mode === 'toss') return renderTossHistory(list);
  const empty = $('#histEmpty');
  empty.hidden = list.length > 0;
  empty.textContent = `${v.range === 'all' ? '아직' : '최근 4주 동안'} ${keyName(key)} 기록이 없습니다. 판정한 공은 날마다 여기에 쌓입니다.`;
  $('#histDays').hidden = !list.length;
  const charts = $('#histCharts');
  if (!list.length) {
    fillTiles($('#histTiles'), []);
    charts.replaceChildren();
    $('#histTable').replaceChildren();
    return;
  }
  const t = sumEntries(list.map((x) => x.e), v.mode);
  const p = (k) => pctText(share(k, t.n));
  fillTiles($('#histTiles'), [
    { label: '연습한 날', value: `${list.length}일` },
    { label: '공', value: `${t.n}개`, sub: t.unsure ? `놓쳤어요 ${t.unsure}` : '' },
    { label: '인', value: p(t.in) },
    ...(stroke
      ? [{ label: '길게 아웃', value: p(t.long) }, { label: '옆으로 아웃', value: p(t.wide) }, { label: '평균 깊이', value: depthText(avgDepth(t)) }]
      : [{ label: '길게', value: p(t.long) }, { label: '옆으로', value: p(t.wide) }, { label: '센터 쪽', value: p(t.center) }]),
  ]);
  // the charts: a figure each, drawn once it has its width
  v.specs = chartSpecs(v.mode, list);
  charts.replaceChildren(...v.specs.map((spec) => chartFigure(spec)));
  drawCharts();
  renderHistTable(list, stroke);
}

const SVG_NS = 'http://www.w3.org/2000/svg';
// Each chart's layout as last drawn (to tell which day a touch is on).
const chartGeom = new WeakMap();
function chartFigure(spec) {
  const fig = document.createElement('figure');
  fig.className = 'card chart';
  const cap = document.createElement('figcaption');
  const title = document.createElement('span');
  title.className = 'c-title';
  title.textContent = spec.title;
  cap.append(title);
  // (a legend for two series or more; one series is named by the title)
  if (spec.series.length > 1) {
    const legend = document.createElement('span');
    legend.className = 'legend';
    for (const s of spec.series) {
      const item = document.createElement('span');
      item.className = 'key';
      const sw = document.createElement('i');
      sw.className = `sw ${spec.kind} ${s.cls}`;
      item.append(sw, document.createTextNode(s.name));
      legend.append(item);
    }
    cap.append(legend);
  }
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'chart-svg');
  svg.setAttribute('tabindex', '0');
  svg.setAttribute('role', 'img');
  const read = document.createElement('p');
  read.className = 'readout';
  fig.append(cap, svg, read);
  // A touch or the pointer picks the day nearest it (every chart and the
  // table follow); arrow keys move it.
  const pick = (e) => {
    const g = chartGeom.get(svg);
    if (!g) return;
    const r = svg.getBoundingClientRect();
    const x = (e.clientX - r.left) * (g.W / (r.width || g.W));
    selectDay(Math.max(0, Math.min(g.N - 1, Math.floor((x - g.left) / g.sw))));
  };
  svg.addEventListener('pointerdown', pick);
  svg.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' || e.buttons) pick(e); });
  svg.addEventListener('keydown', (e) => {
    const n = histView.list.length, at = histView.sel ?? n - 1;
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: n - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    selectDay(Math.max(0, Math.min(n - 1, to)));
  });
  return fig;
}

function selectDay(i) {
  if (histView.sel === i) return;
  histView.sel = i;
  drawCharts();
  for (const tr of document.querySelectorAll('#histTable tbody tr')) tr.classList.toggle('sel', Number(tr.dataset.i) === i);
}

function drawCharts() {
  if (state.screen !== 'history') return;
  const figs = document.querySelectorAll('#histCharts figure');
  histView.specs.forEach((spec, k) => { if (figs[k]) drawChart(figs[k], spec, histView.list); });
}

// A top for the value axis: the peak rounded up to 1, 2, 3, 4, 5, 6 or 8
// times a power of ten (so that half of it is a round number too).
function niceTop(x) {
  if (!(x > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(x));
  for (const m of [1, 2, 3, 4, 5, 6, 8, 10]) if (m * p >= x - 1e-9) return m * p;
  return 10 * p;
}
// A bar with a rounded data end at the top, square at the baseline.
const barPath = (x, y, w, h, r) => (r > 0.5
  ? `M${x.toFixed(1)} ${(y + h).toFixed(1)}V${(y + r).toFixed(1)}Q${x.toFixed(1)} ${y.toFixed(1)} ${(x + r).toFixed(1)} ${y.toFixed(1)}H${(x + w - r).toFixed(1)}Q${(x + w).toFixed(1)} ${y.toFixed(1)} ${(x + w).toFixed(1)} ${(y + r).toFixed(1)}V${(y + h).toFixed(1)}Z`
  : `M${x.toFixed(1)} ${y.toFixed(1)}h${w.toFixed(1)}v${h.toFixed(1)}h${(-w).toFixed(1)}Z`);

// One chart: days across (one slot per day practised), values up; lines
// (2 px, a dot per day where there is room, the last value written at the
// end) or stacked bars (at most 24 px wide, 2 px of the surface between the
// parts); hairline grid; a hairline across the day picked, whose values the
// line under the chart reads out.
function drawChart(fig, spec, list) {
  const svg = fig.querySelector('svg');
  // (the width it is shown at: styles.css sets it to that of the card)
  const W = Math.max(220, Math.round(svg.getBoundingClientRect().width || 300));
  const H = 172;
  const left = 38, right = spec.kind === 'line' ? 42 : 12, topPad = 12, bottom = 24;
  const pw = W - left - right, ph = H - topPad - bottom;
  const N = list.length, sw = pw / N;
  const xs = (i) => left + sw * (i + 0.5);
  const vals = spec.series.map((s) => list.map((x) => { const y = s.get(x.e); return Number.isFinite(y) ? y : null; }));
  const peak = spec.kind === 'stack'
    ? Math.max(0, ...list.map((_, i) => vals.reduce((a, v) => a + (v[i] || 0), 0)))
    : Math.max(0, ...vals.flat().filter((y) => y !== null));
  let top = spec.max || niceTop(peak);
  // (whole numbers at the grid lines: an even top for a count, at least 10%)
  if (spec.unit === '개') top = Math.max(2, top % 2 ? top + 1 : top);
  if (spec.unit === '%') top = Math.max(10, top);
  // (a bottom other than 0: toss heights and front/back; spec.min is
  // undefined for serve and stroke, and with lo 0 every number below is
  // the one it always was)
  const lo = spec.min ?? 0;
  const ys = (y) => topPad + ph - ((y - lo) / (top - lo)) * ph;
  const f1 = (x) => x.toFixed(1);
  let out = '';
  for (const t of [lo, (lo + top) / 2, top]) {
    out += `<line class="${t !== lo ? 'grid' : 'axis'}" x1="${left}" x2="${left + pw}" y1="${f1(ys(t))}" y2="${f1(ys(t))}"/>`;
    out += `<text class="tick" x="${left - 6}" y="${f1(ys(t) + 4)}" text-anchor="end">${fmtValue(t, spec.unit === '개' ? '' : spec.unit)}</text>`;
  }
  if (lo < 0 && top > 0) out += `<line class="axis" x1="${left}" x2="${left + pw}" y1="${f1(ys(0))}" y2="${f1(ys(0))}"/>`;
  // Day labels, as many as fit without running into one another (an 11 px
  // digit is about 6.3 px wide): the last day's, then (days across a new
  // year) the first day of each year, with its year, then the first day's
  // (with its year too), then every other day that still fits, from the
  // last back. Where the first day's label and a year's first would meet,
  // the year that begins wins: the labels after it carry no year, and
  // without it they would read as the first day's year. When the first day
  // of the last day's year finds no room (it is the day before, say), the
  // last day's label takes the year if it can, so the newest year is named.
  const years = new Set(list.map((x) => yearOf(x.day))).size > 1;
  const yearStart = (i) => years && (i === 0 || yearOf(list[i].day) !== yearOf(list[i - 1].day));
  const textOf = (i, withYear) => (withYear ? `${yearOf(list[i].day)}.${shortDay(list[i].day)}` : shortDay(list[i].day));
  const labels = [];
  const place = (i, text) => {
    const anchor = N > 1 && i === 0 ? 'start' : N > 1 && i === N - 1 ? 'end' : 'middle';
    const x = anchor === 'start' ? Math.max(2, xs(i) - 6) : anchor === 'end' ? Math.min(W - 2, xs(i) + 6) : xs(i);
    const w = text.length * 6.3;
    const l = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2;
    return { i, text, anchor, x, l, r: l + w };
  };
  const fits = (p) => labels.every((q) => q.i === p.i || p.r + 10 <= q.l || q.r + 10 <= p.l);
  const tryLabel = (i) => {
    const p = place(i, textOf(i, yearStart(i)));
    if (!labels.some((q) => q.i === i) && fits(p)) labels.push(p);
  };
  tryLabel(N - 1);
  for (let i = 1; i < N - 1; i++) if (yearStart(i)) tryLabel(i);
  tryLabel(0);
  const lastAt = labels.findIndex((q) => q.i === N - 1);
  const lastYear = yearOf(list[N - 1].day);
  if (lastAt >= 0 && years && !labels.some((q) => yearStart(q.i) && yearOf(list[q.i].day) === lastYear)) {
    const p = place(N - 1, textOf(N - 1, true));
    if (fits(p)) labels[lastAt] = p;
  }
  for (let i = N - 2; i > 0; i--) tryLabel(i);
  for (const p of labels) out += `<text class="tick" x="${f1(p.x)}" y="${topPad + ph + 17}" text-anchor="${p.anchor}">${p.text}</text>`;
  const sel = histView.sel ?? N - 1;
  if (histView.sel !== null) out += `<line class="cross" x1="${f1(xs(sel))}" x2="${f1(xs(sel))}" y1="${topPad}" y2="${topPad + ph}"/>`;
  if (spec.kind === 'stack') {
    const bw = Math.min(24, Math.max(1, sw * 0.62));
    list.forEach((_, i) => {
      let base = 0;
      const parts = spec.series.map((s, k) => [s, vals[k][i] || 0]).filter(([, y]) => y > 0);
      parts.forEach(([s, y], k) => {
        const y0 = ys(base), y1 = ys(base + y);
        base += y;
        const gap = k && y0 - y1 > 3 ? 2 : 0; // (the surface between parts)
        const h = y0 - y1 - gap;
        if (h <= 0) return;
        const r = k === parts.length - 1 ? Math.min(4, bw / 2, h) : 0;
        out += `<path class="bar ${s.cls}${i === sel && histView.sel !== null ? ' on' : ''}" d="${barPath(xs(i) - bw / 2, y1, bw, h, r)}"/>`;
      });
    });
  } else {
    const ends = [];
    spec.series.forEach((s, k) => {
      let d = '', pen = false, last = -1;
      vals[k].forEach((y, i) => {
        if (y === null) { pen = false; return; }
        d += `${pen ? 'L' : 'M'}${f1(xs(i))} ${f1(ys(y))}`;
        pen = true;
        last = i;
      });
      if (d) out += `<path class="line ${s.cls}" d="${d}"/>`;
      vals[k].forEach((y, i) => {
        if (y === null || (sw < 9 && i !== last && i !== sel)) return;
        out += `<circle class="dot ${s.cls}" cx="${f1(xs(i))}" cy="${f1(ys(y))}" r="4"/>`;
      });
      if (last >= 0) ends.push({ y: ys(vals[k][last]), x: xs(last), text: fmtValue(vals[k][last], spec.unit) });
    });
    // the last value at the end of each line, unless two would meet
    // (then the legend and the read-out carry them)
    const apart = ends.every((a, i) => ends.every((b, j) => i === j || Math.abs(a.y - b.y) >= 13));
    if (apart) for (const e of ends) out += `<text class="end" x="${f1(e.x + 8)}" y="${f1(e.y + 4)}">${e.text}</text>`;
  }
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('width', String(W));
  svg.setAttribute('height', String(H));
  svg.innerHTML = out;
  chartGeom.set(svg, { W, left, sw, N });
  // what the chart shows, for a screen reader (the table holds every day)
  const day = list[sel].day;
  const readout = `${dayLabel(day)} · ${spec.series.map((s, k) => `${s.name} ${fmtValue(vals[k][sel], spec.unit)}`).join(' · ')}`;
  svg.setAttribute('aria-label', `${spec.title}, ${N}일. ${readout}`);
  fig.querySelector('.readout').textContent = readout;
}

function renderHistTable(list, stroke) {
  const pc = (k, n) => pctText(share(k, n));
  const thisYear = new Date().getFullYear();
  const cols = [
    ['날짜', (x) => rowDay(x.day, thisYear)],
    ['공', (x) => x.e.n],
    ['인', (x) => pc(x.e.in, x.e.n)],
    ...(stroke
      ? [['길게 아웃', (x) => pc(x.e.long, x.e.n)], ['평균 깊이', (x) => depthText(avgDepth(x.e))], ['짧음', (x) => x.e.short], ['옆으로 아웃', (x) => x.e.wide]]
      : [['길게', (x) => x.e.long], ['옆으로', (x) => x.e.wide], ['센터 쪽', (x) => x.e.center], ['라인 근처', (x) => x.e.near]]),
    ['놓쳤어요', (x) => x.e.unsure],
  ];
  const table = $('#histTable');
  const head = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const [name] of cols) { const th = document.createElement('th'); th.scope = 'col'; th.textContent = name; hr.append(th); }
  head.append(hr);
  const body = document.createElement('tbody');
  // newest first; a row picks its day in the charts
  for (let i = list.length - 1; i >= 0; i--) {
    const tr = document.createElement('tr');
    tr.dataset.i = String(i);
    if (i === histView.sel) tr.classList.add('sel');
    cols.forEach(([, get], k) => {
      const td = document.createElement(k ? 'td' : 'th');
      if (!k) td.scope = 'row';
      td.textContent = String(get(list[i]));
      tr.append(td);
    });
    tr.addEventListener('click', () => selectDay(i));
    body.append(tr);
  }
  table.replaceChildren(head, body);
}

// The whole history as a CSV file (a download made in the page: no
// connection needed).
function saveHistoryCSV() {
  flushCalls();
  const blob = new Blob([historyCSV(practice)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `servecall-history-${dayKey(Date.now())}.csv`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function bindHistory() {
  $('#historyBtn')?.addEventListener('click', openHistory);
  $('#histBack')?.addEventListener('click', () => show('home'));
  const seg = (sel, attr, apply) => $(sel)?.addEventListener('click', (e) => {
    const b = e.target.closest(`[data-${attr}]`);
    if (!b) return;
    apply(b.dataset[attr]);
    histView.sel = null;
    renderHistory();
  });
  seg('#histMode', 'mode', (x) => { if (HOME_MODES.includes(x)) histView.mode = x; });
  seg('#histLines', 'lines', (x) => { if (LINES.includes(x)) histView.lines = x; });
  seg('#histRange', 'range', (x) => { if (x === '4w' || x === 'all') histView.range = x; });
  $('#histCsv')?.addEventListener('click', saveHistoryCSV);
  $('#runCard')?.addEventListener('click', () => { $('#runCard').hidden = true; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#runCard') && !$('#runCard').hidden) $('#runCard').hidden = true; });
}

// -------------------------------------------------------------- toss mode --
// v3.3: serve toss analysis with one phone standing upright beside the
// server (src/toss.js TossPipeline; every text in src/tosswords.js). The
// set-up screen (#tossSetup: the level, one tap on the baseline under the
// front foot, the court side, an optional lens height and player height),
// the judging panel (#tossCard, #tossStats, #tossView), the toss records
// (a store of their own, KEYS.toss) and toss practice on the history screen.
// Everything here runs in toss mode only: the shared functions above call
// in behind isToss() guards or `eng === toss` choices.

let tossDirty = false; // toss records not yet written (saveCalls writes them with the calls)
const level = new LevelWatch(); // the phone's tilt (src/level.js)
const bump = new BumpWatch(); // a tilt of more than 1 degree held 2 s while judging
const courtSign = () => (settings.tossCourt === 'left' ? -1 : 1);
const sameSize = (a, b) => !!a && !!b && a[0] === b[0] && a[1] === b[1];
// The 'now' (display) clock, which toss refuses (2 ms of jitter cost 10 cm of
// height, with 5 ms hardly a toss is measured): it has been the only clock for
// more than 5 s (frameTime) and still is.
const clockRefused = () => state.source === 'camera' && state.roughWarned && state.roughSince > 0;
const lensCm = () => cmIn($('#tossLens')?.value ?? '', 50, 250);

// The set-up screen.
const ts = {
  size: null, // [W, H]: the picture the taps were made on
  taps: [], // [{ x, y }] in its pixels
  frame: null, // { rgba, w, h }: the picture when last tapped (setup() gets it on every call)
  sensor: null, // level.mean() when that picture was taken (null: no reading yet)
  sensorWait: false, // ... and the first reading after it takes its place
  result: null, // what setup() last answered
  need2: false, // it asked for a second tap: the next tap is that one
  saved: null, // the stored set-up (CALIB_KEYS.toss) of a picture this size (resume)
  prior: null, // the prior setup() was last given (the resume test passed)
  resumed: false, // the taps are the stored set-up's
  note: '', // a text in place of the step text, until the next tap
  guard: null, // the phone guard shown (tossPhoneGuard)
  lastArgs: null, // what setup() was last given, its frame as a size (the test hook)
  timer: 0, // the 250 ms tick (tossTick)
  clockBad: false, // the camera's frames carry no camera time (the 'now' clock)
  zoomBad: false, // the zoom could not be set to 1x
  lock: null, // the installed app's portrait lock: 'held' | 'refused' | null (not asked)
  standalone: false, // the installed app (display-mode: standalone)
};

// Judging in toss mode.
const jt = {
  cands: [], // this frame's candidates (analysis view)
  cost: [0, 0], // the cost of a frame (ms), odd and even frames apart (tossSpeed)
  log: [], // the toss events of this page, newest last, without their debug part (test hook)
  memo: newCalibMemo(), // what the camera-height messages have told (tosswords.js)
  waiting: false, // a drop is wanted: Hc unknown, or the app asked for one
  asked: false, // the app asked for a drop (remeasureHeight) and none has measured since
  stopped: false, // the line watch stopped measuring (until [다시 맞추기])
  notice: '', // the notice under the card: 'stop' | 'bump' | ''
  whys: [], // the last serves' whys (null: measured), for the advice
  flags: [], // the last measured serves' quality flags
  advice: {}, // when each advice was last given
  wrong: 0, // hits in a row that flew away from the court side set
  flip: false, // the [네트 쪽 바꾸기] row is up
  contacts: [], // contact heights (m) since [완료], for the player-height check
  lastEv: null, // the event on the card
  shownAt: 0, // when it came (performance.now())
  cardNote: '', // a line on the card while waiting for the first serve
  promptAt: 0, // when the drop prompt was last said
  coverage: false, // the coverage check was made for this set-up
  sensorAt: 0, // when the engine last got the level
  once: new Set(), // the messages given once per session
  stride: 1, slowSince: 0, fastSince: 0, // tossSpeed
  doneAt: 0, // Date.now() at [완료]: the records a court-side flip re-signs
  taps: null, lensCm: null, // the set-up at [완료] (stored with what the engine measures later)
};
// A voice line given once per session.
function sayOnce(id, text) {
  if (!text || jt.once.has(`say.${id}`)) return;
  jt.once.add(`say.${id}`);
  voice.notice(text);
}

// ------------------------------------------------------------ toss records --
// One record per serve (spec U7): { at, mode: 'toss', kind, apex, apexY,
// contact, contactY, dt, fall, toss, sd, fps } in whole cm and ms (null where
// not measured), or { at, mode: 'toss', unsure: true, why }. Kept as the
// calls are (CALLS_DAYS, MAX_CALLS) in their own store, written with them.

// (Also called while the app starts, before the rest of this section is
// set up: it touches only `state` and the two numbers.)
function pruneTosses() {
  const c = state.tosses, from = Date.now() - CALLS_DAYS * 86400000;
  let k = 0;
  while (k < c.length && !(c[k].at >= from)) k++;
  k = Math.max(k, c.length - MAX_CALLS);
  if (k > 0) c.splice(0, k);
}
// Stores a record (and counts it into the day's history).
function storeToss(rec) {
  state.tosses.push(rec);
  pruneTosses();
  countInto(practice, rec);
  tossDirty = true;
  if (!callsTimer) callsTimer = setTimeout(saveCalls, CALLS_SAVE_MS);
}
// The records counted into an open run or set entry (for a court-side flip,
// which re-counts only those).
const heldIn = new WeakMap();
// A serve measured now: stored, and counted into this run and this set.
function addToss(rec) {
  storeToss(rec);
  for (const x of [state.run, state.set]) {
    if (!x || x.key !== 'toss') continue;
    count(x.e, rec);
    const list = heldIn.get(x.e);
    if (list) list.push(rec);
    else heldIn.set(x.e, [rec]);
  }
  if (state.set && state.set.key === 'toss') state.set.quietSince = performance.now();
}
const KINDS = ['hit', 'catch', 'drop', 'unknown'];
const cmOf = (m) => (Number.isFinite(m) ? Math.round(m * 100) : null);
const msOf = (s) => (Number.isFinite(s) ? Math.round(s * 1000) : null);
const tossHit = (ev) => ev.kind === 'hit' && !!ev.contact && Number.isFinite(ev.contact.Z) && Number.isFinite(ev.contact.Y);
function tossRecord(ev) {
  const at = Date.now();
  if (ev.type !== 'toss' || !ev.apex) return { at, mode: 'toss', unsure: true, why: String(ev.why || 'other') };
  const hit = tossHit(ev);
  const dt = hit ? (Number.isFinite(ev.dt) ? ev.dt : ev.contact.t - ev.apex.t) : null;
  const fall = hit ? (Number.isFinite(ev.fall) ? ev.fall : ev.apex.Z - ev.contact.Z) : null;
  return {
    at, mode: 'toss', kind: KINDS.includes(ev.kind) ? ev.kind : 'unknown',
    apex: cmOf(ev.apex.Z), apexY: cmOf(ev.apex.Y),
    contact: hit ? cmOf(ev.contact.Z) : null, contactY: hit ? cmOf(ev.contact.Y) : null,
    dt: msOf(dt), fall: cmOf(fall),
    toss: ev.release?.how === 'kink' ? cmOf(ev.toss) : null,
    sd: cmOf(ev.sd?.apexZ), fps: Number.isFinite(ev.quality?.fps) ? Math.round(ev.quality.fps) : null,
  };
}
// [기록 지우기]: today's toss records since the last clearing leave the
// history (they stay in the store, as calls do).
function clearTosses(from, now) {
  for (const r of state.tosses) if (r.at >= from && r.at < now) countInto(practice, r, -1);
  jt.lastEv = null;
}
// Today's records since the stats were last cleared.
function sessionTosses() {
  const since = Math.max(state.since.toss || 0, dayStart(Date.now()));
  return state.tosses.filter((r) => r.at >= since);
}

// --------------------------------------------------------- toss set-up --

// The stored set-up, or null.
function savedTossCalib() {
  const s = loadJSON(CALIB_KEYS.toss, null);
  if (!s || s.v !== 1 || !Array.isArray(s.taps) || !s.taps.length || s.taps.length > 2) return null;
  if (!s.taps.every((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))) return null;
  return s;
}
// The stored camera height as setup()'s prior, when the resume test passes:
// a stored height, and the phone's pitch within 0.5 degrees of the stored one.
function resumePrior(saved, sensor) {
  const hc = saved && saved.hc;
  if (!hc || !Number.isFinite(hc.m) || !sensor || !Number.isFinite(saved.pitch?.deg)) return null;
  if (Math.abs(sensor.pitch - saved.pitch.deg) > 0.5) return null;
  return { Hc: hc.m, sdHc: Number.isFinite(hc.sd) ? hc.sd : null, pitch: saved.pitch.deg, roll: Number.isFinite(saved.roll) ? saved.roll : 0, at: hc.at || saved.at || null };
}
// The set-up as it stands now (after [완료] and after each toss-calib ok).
function saveTossCalib() {
  const c = toss?.calib;
  if (!c || !jt.taps) return;
  const prev = loadJSON(CALIB_KEYS.toss, null), now = Date.now();
  const m = c.ready && Number.isFinite(c.Hc) ? Math.round(c.Hc * 1e4) / 1e4 : null;
  const same = m !== null && prev?.hc && prev.hc.m === m && prev.hc.from === c.hcFrom;
  saveJSON(CALIB_KEYS.toss, {
    v: 1, vw: c.W, vh: c.H, taps: jt.taps, line: c.line, from: c.from, court: c.courtSide, lensCm: jt.lensCm,
    hc: m === null ? null : { m, sd: Number.isFinite(c.sdHc) ? Math.round(c.sdHc * 1e4) / 1e4 : null, from: c.hcFrom, at: same ? prev.hc.at : now },
    pitch: { deg: c.pitch, from: c.pitchFrom }, roll: c.roll, sensorAt: ts.sensor?.at ?? null, at: now,
  });
}
// The picture now, for setup().
function tossFrame() {
  const img = grabFrame();
  return { rgba: img.data, w: img.width, h: img.height };
}
// setup() with the taps, their picture and reading, and the values on the
// screen now (spec U3): a lens height when one is typed, else the stored
// height when the resume test passes; never both.
function callTossSetup() {
  if (!ts.taps.length || !ts.size) return null;
  const lens = lensCm();
  const prior = lens === null ? resumePrior(ts.saved, ts.sensor) : null;
  const args = {
    W: ts.size[0], H: ts.size[1], frame: ts.frame, taps: ts.taps.map((p) => ({ x: p.x, y: p.y })), courtSide: courtSign(),
    lensHeight: lens === null ? null : lens / 100, sensor: ts.sensor, hfov: null, prior,
  };
  ts.lastArgs = { ...args, frame: ts.frame ? { w: ts.frame.w, h: ts.frame.h } : null };
  let r;
  try { r = tossEngine().setup(args); } catch (err) {
    console.error(err);
    r = { ok: false, line: null, from: null, need: null, why: 'noLine' };
  }
  ts.result = r;
  ts.prior = prior;
  return r;
}
// A tap on the picture (video pixels). Only right after a 'tap2' is a tap
// the second one; any other tap starts the taps again. So does one on the
// spot of the first (within 2 % of the picture's long side, 0.3 m along the
// baseline at 4.5 m): two points that near give the line no direction.
function tossTap(p) {
  if (!video.videoWidth || !Number.isFinite(p?.x) || !Number.isFinite(p?.y)) return;
  const size = [video.videoWidth, video.videoHeight];
  const second = ts.need2 && ts.taps.length === 1 && sameSize(size, ts.size)
    && Math.hypot(p.x - ts.taps[0].x, p.y - ts.taps[0].y) >= 0.02 * Math.max(...size);
  ts.taps = second ? [ts.taps[0], { x: p.x, y: p.y }] : [{ x: p.x, y: p.y }];
  ts.size = size;
  ts.frame = tossFrame();
  ts.sensor = state.source === 'camera' ? level.mean() : null;
  ts.sensorWait = !ts.sensor && state.source === 'camera' && level.on;
  ts.resumed = false;
  ts.note = '';
  const r = callTossSetup();
  ts.need2 = !!(r && r.ok && r.need === 'tap2');
  updateTossSetupUI();
}

// The set-up screen (in place of the corner screen: startCalibration).
// carry: { taps, size } kept from judging when the picture changed size (the
// taps scaled), or { taps: null } when they could not be kept.
function startTossSetup({ carry = null } = {}) {
  stopLoop();
  clearTimeout(sizeWatch.timer);
  sizeWatch.timer = 0;
  sizeWatch.paused = false;
  tossEngine();
  document.body.classList.toggle('file-mode', state.source === 'file');
  // (a new session: the messages given once may come again)
  if (!state.run) jt.once.clear();
  Object.assign(ts, { size: null, taps: [], frame: null, sensor: null, sensorWait: false, result: null, need2: false, saved: null, prior: null, resumed: false, note: '', guard: null });
  // the lens height starts empty (the last value typed is offered on the chip)
  const lens = $('#tossLens');
  if (lens) lens.value = '';
  const chip = $('#tossLensChip');
  if (chip) {
    chip.hidden = !Number.isFinite(settings.tossLens);
    chip.textContent = Number.isFinite(settings.tossLens) ? lensChipText(settings.tossLens) : '';
  }
  const body = $('#tossBody');
  if (body) body.value = Number.isFinite(settings.tossBody) ? String(settings.tossBody) : '';
  $('#tossScrubRow').hidden = state.source !== 'file';
  if (state.source === 'file') {
    video.pause();
    const s = $('#tossScrub');
    s.max = String(video.duration || 0);
    s.value = String(video.currentTime || 0);
    level.stop(); // (a file has no tilt reading: the phone that recorded it is not this one)
  } else level.start(window);
  show('tossSetup');
  clearInterval(ts.timer);
  ts.timer = setInterval(tossTick, 250);
  probeTossClock();
  const size = [video.videoWidth, video.videoHeight];
  const saved = savedTossCalib();
  ts.saved = saved && saved.vw === size[0] && saved.vh === size[1] ? saved : null;
  const taps = carry ? carry.taps : ts.saved ? ts.saved.taps : null;
  if (taps && taps.length && video.videoWidth) {
    ts.taps = taps.map((p) => ({ x: p.x, y: p.y }));
    ts.size = size;
    ts.frame = tossFrame();
    ts.sensor = state.source === 'camera' ? level.mean() : null;
    ts.sensorWait = !ts.sensor && state.source === 'camera' && level.on;
    ts.resumed = !carry;
    const r = callTossSetup();
    if (r && r.ok && r.need === 'tap2' && !carry) {
      // the stored tap finds no line on this picture: a new tap is wanted
      ts.taps = [];
      ts.result = null;
      ts.resumed = false;
      ts.note = RESUME_NO_LINE;
    } else ts.need2 = !!(r && r.ok && r.need === 'tap2');
  } else if (carry) ts.note = SETUP_FLIPPED;
  updateTossSetupUI();
}

// Whether the camera's frames carry a camera time (the 'now' clock is
// refused): a look at the first frames of the set-up screen.
function probeTossClock() {
  ts.clockBad = false;
  if (state.source !== 'camera') return;
  if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) { ts.clockBad = true; return; }
  let n = 0;
  const look = (now, meta) => {
    if (state.screen !== 'tossSetup') return;
    if (meta && (meta.mediaTime > 0 || meta.captureTime > 0)) return;
    if (++n < 3) video.requestVideoFrameCallback(look);
    else { ts.clockBad = true; updateTossSetupUI(); }
  };
  video.requestVideoFrameCallback(look);
}

// The step text: the resume texts, else what setup() answered.
function tossStepText() {
  if (ts.note) return ts.note;
  if (ts.resumed && ts.result?.ok && !ts.need2 && lensCm() === null) return resumeText(ts.prior ? ts.prior.Hc : null);
  return setupText(ts.result);
}
function updateTossSetupUI() {
  if (state.screen !== 'tossSetup') return;
  setText('#tossStep', tossStepText());
  const hints = [];
  if (ts.guard === 'landscape') hints.push(LANDSCAPE[state.source === 'file' ? 'file' : 'camera']);
  if (ts.zoomBad) hints.push(ZOOM_TEXT);
  const c = toss?.calib;
  const covered = !(ts.result?.ok && c?.ready && c.marks) || covers(c.marks.top36, c.H);
  if (!covered) {
    hints.push(COVERAGE.setup(c));
    sayOnce('coverage', COVERAGE.say);
  }
  const hint = $('#tossHint');
  hint.textContent = hints.join(' ');
  hint.hidden = !hints.length;
  renderPhoneGuard();
  $('#tossDone').disabled = !(ts.result && ts.result.ok && ts.result.line);
  for (const b of document.querySelectorAll('#tossCourtSeg [data-court]')) b.setAttribute('aria-checked', String(b.dataset.court === settings.tossCourt));
  requestAnimationFrame(drawOverlay);
}

// The phone texts (spec U5): the installed app locked to landscape, a
// picture lying on its side, a landscape picture.
function tossPhoneGuard() {
  const camera = state.source === 'camera';
  return phoneGuard({
    standalone: camera && ts.standalone, lock: ts.lock, sideways: camera && level.state().sideways,
    landscape: !!video.videoWidth && video.videoWidth > video.videoHeight,
  });
}
function renderPhoneGuard() {
  const g = tossPhoneGuard();
  const changed = g !== ts.guard;
  ts.guard = g;
  const s = g && g !== 'landscape' ? SIDEWAYS[g] : null;
  // (the set-up screen: the clock refusal too; written only when changed,
  // as this runs 4 times a second)
  const put = (el, text) => {
    if (!el) return;
    if (el.textContent !== text) el.textContent = text;
    if (el.hidden !== !text) el.hidden = !text;
  };
  put($('#tossGuard'), [s?.text, ts.clockBad && state.source === 'camera' ? NOW_CLOCK.text : ''].filter(Boolean).join(' '));
  put($('#tossJudgeGuard'), s ? s.text : '');
  if (s) sayOnce(`guard.${g}`, s.say);
  if (g === 'landscape' && state.screen === 'tossSetup' && !jt.once.has('landscape')) {
    jt.once.add('landscape');
    toast(LANDSCAPE[state.source === 'file' ? 'file' : 'camera'], 8000);
    if (state.source === 'camera') sayOnce('landscape', LANDSCAPE.say);
  }
  if (changed && state.screen === 'tossSetup') updateTossSetupUI();
}

// The level on the set-up screen: the bubble (10 px a degree, rings at 1
// and 3 degrees), the colour and the line.
function renderLevel() {
  const row = $('#levelRow');
  if (!row) return;
  row.hidden = state.source !== 'camera';
  if (row.hidden) return;
  const s = level.state();
  const v = s.status === 'ok' ? levelText({ pitch: s.pitch, roll: s.roll })
    : s.status === 'none' || s.status === 'off' ? levelText(null) : { cls: 'wait', text: LEVEL_WAIT, line: '' };
  row.dataset.level = v.cls;
  setText('#levelText', v.text);
  setText('#levelLine', v.line);
  const dot = $('#levelDot');
  if (dot) {
    let dx = s.status === 'ok' ? s.roll * 10 : 0, dy = s.status === 'ok' ? -s.pitch * 10 : 0;
    const d = Math.hypot(dx, dy);
    if (d > 32) { dx *= 32 / d; dy *= 32 / d; }
    dot.setAttribute('cx', dx.toFixed(1));
    dot.setAttribute('cy', dy.toFixed(1));
  }
}

// [완료] (and the test hook, with { taps, courtSide, lensCm, bodyCm } as
// the screen would set them): setup() once more and judging starts when a
// line results. Returns whether it started.
function finishTossSetup(args = null) {
  if (args && typeof args === 'object') {
    if (args.courtSide !== undefined) { settings.tossCourt = args.courtSide === -1 || args.courtSide === 'left' ? 'left' : 'right'; saveSettings(); }
    if (args.lensCm !== undefined && $('#tossLens')) $('#tossLens').value = args.lensCm === null ? '' : String(args.lensCm);
    if (args.bodyCm !== undefined) {
      if ($('#tossBody')) $('#tossBody').value = args.bodyCm === null ? '' : String(args.bodyCm);
      settings.tossBody = cmIn(args.bodyCm, 120, 220);
      saveSettings();
    }
    if (Array.isArray(args.taps) && args.taps.length && video.videoWidth) {
      ts.taps = args.taps.slice(0, 2).map((p) => ({ x: Number(p.x), y: Number(p.y) }));
      ts.size = [video.videoWidth, video.videoHeight];
      ts.frame = tossFrame();
      ts.sensor = state.source === 'camera' ? level.mean() : null;
      ts.sensorWait = false;
      ts.resumed = false;
      ts.note = '';
    }
  }
  if (!ts.taps.length || !video.videoWidth) return false;
  const r = callTossSetup();
  ts.need2 = !!(r && r.ok && r.need === 'tap2');
  if (!r || !r.ok || !r.line) { updateTossSetupUI(); return false; }
  const lens = lensCm();
  if (lens !== null) { settings.tossLens = lens; saveSettings(); }
  const c = toss.calib;
  Object.assign(jt, {
    memo: newCalibMemo(), waiting: !(c && c.ready), asked: false, stopped: false, notice: '', whys: [], flags: [], wrong: 0, flip: false,
    contacts: [], lastEv: null, cardNote: '', promptAt: 0, coverage: false, doneAt: Date.now(), taps: ts.taps.map((p) => ({ ...p })), lensCm: lens,
  });
  bump.reset(state.source === 'camera' ? ts.sensor : null);
  saveTossCalib();
  setText('#calibInfo', calibInfoText(c));
  $('#tossFlipRow').hidden = true;
  renderTossNotice();
  // [완료] within 3 s of the camera opening: the shutter is read now
  if (state.source === 'camera' && state.track && state.camFor !== state.track) readShutter();
  beginRun();
  checkLight();
  startJudging();
  if (c && !c.ready && !clockRefused()) {
    jt.promptAt = performance.now();
    voice.notice(DROP_PROMPT.say);
  }
  const lv = level.state();
  if (state.source === 'camera' && lv.status === 'ok' && levelText(lv).cls === 'red') voice.notice(TILTED_SAY);
  return true;
}

// The start tap in toss mode (a user gesture): the motion sensor, and the
// portrait lock of the installed app, before the camera opens.
async function tossStartTap() {
  // (asked without waiting: Chrome answers 'prompt' with or without a
  // gesture and sends the events anyway; the listener is always added)
  try { const p = globalThis.DeviceMotionEvent?.requestPermission?.(); p?.catch?.(() => {}); } catch { /* ignore */ }
  level.start(window);
  ts.standalone = !!window.matchMedia?.('(display-mode: standalone)')?.matches;
  ts.lock = null;
  if (ts.standalone && screen.orientation?.lock) {
    let p;
    try { p = screen.orientation.lock('portrait'); } catch (err) { p = Promise.reject(err); }
    const kept = Promise.resolve(p).then(() => { ts.lock = 'held'; }, () => { ts.lock = 'refused'; });
    await Promise.race([kept, new Promise((r) => setTimeout(r, 1500))]);
  }
}
// Leaving toss mode's screens (home): the sensor, the tick and the lock go.
function leaveToss() {
  level.stop();
  clearInterval(ts.timer);
  ts.timer = 0;
  if (ts.standalone) { try { screen.orientation?.unlock?.(); } catch { /* not locked */ } }
  ts.lock = null;
}

// The 250 ms tick of the set-up and judging screens: the level, the phone
// texts, the level for the engine (about once a second), the bump check,
// and the card fading.
function tossTick() {
  if (!isToss() || (state.screen !== 'tossSetup' && state.screen !== 'judge')) return;
  const now = performance.now();
  if (state.screen === 'tossSetup') {
    renderLevel();
    if (ts.sensorWait) {
      const m = level.mean();
      if (m) {
        // the first reading after the tap's picture: setup() again with it
        ts.sensor = m;
        ts.sensorWait = false;
        if (ts.taps.length) callTossSetup();
        updateTossSetupUI();
      }
    }
    const info = $('#tossCamInfo'), text = state.source === 'file' ? '영상 파일' : cameraInfo();
    if (info && info.textContent !== text) info.textContent = text;
  }
  renderPhoneGuard();
  if (state.screen === 'judge' && state.running && state.source === 'camera') {
    const m = level.mean();
    if (now - jt.sensorAt >= 1000) {
      jt.sensorAt = now;
      toss?.setSensor(m);
    }
    // (while the line watch has stopped measuring, a bump is not news)
    if (!jt.stopped && bump.step(m, now)) onBump();
  }
  if (state.screen === 'judge') {
    $('#tossCard')?.classList.toggle('stale', !!jt.lastEv && now - jt.shownAt > 8000);
    renderTossDebug();
  }
}

// The phone moved (more than 1 degree, held 2 s): one drop measures the
// camera height again.
function onBump() {
  toss?.remeasureHeight();
  jt.asked = true;
  jt.waiting = true;
  jt.notice = 'bump';
  renderTossNotice();
  toast(BUMP.text, 10000);
  voice.notice(BUMP.say);
}

// --------------------------------------------------------- toss events --

function onTossEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  const { debug: _debug, ...rest } = ev; // (the points of the track: kept on the card's event only)
  jt.log.push(rest);
  if (jt.log.length > 200) jt.log.shift();
  if (ev.type === 'toss-calib') onTossCalib(ev);
  else if (ev.type === 'toss') onToss(ev);
  else if (ev.type === 'toss-unmeasured') onTossUnmeasured(ev);
  requestAnimationFrame(drawOverlay);
}

// A measured serve.
function onToss(ev) {
  const rec = tossRecord(ev);
  addToss(rec);
  recordCall(ev, rec);
  showTossEvent(ev);
  jt.whys.push(null);
  jt.flags.push(Array.isArray(ev.quality?.flags) ? ev.quality.flags.slice() : []);
  if (jt.whys.length > 5) jt.whys.shift();
  if (jt.flags.length > 5) jt.flags.shift();
  voice.announceToss(tossLine(ev), true);
  renderTossStats();
  checkCourtSide(ev);
  if (tossHit(ev)) {
    jt.contacts.push(ev.contact.Z);
    checkBody();
  }
  checkTossFps(ev);
  const y = yellowAdvice(jt.flags, jt.advice, performance.now());
  if (y) {
    toast(y.text, 8000);
    voice.notice(y.say);
  }
}

// A serve not measured. Before the camera height is known (why 'height')
// it is not stored: the card asks for the drop again, and so does the
// voice, at most every 20 s.
function onTossUnmeasured(ev) {
  if (ev.why === 'height') {
    recordCall(ev, { mode: 'toss', unsure: true, why: 'height' });
    showTossEvent(ev);
    const now = performance.now();
    if (!clockRefused() && !jt.stopped && now - jt.promptAt >= 20000) {
      jt.promptAt = now;
      voice.notice(DROP_PROMPT.say);
    }
    return;
  }
  const rec = tossRecord(ev);
  addToss(rec);
  recordCall(ev, rec);
  showTossEvent(ev);
  jt.whys.push(rec.why);
  if (jt.whys.length > 5) jt.whys.shift();
  voice.announceToss('못 쟀어요', false);
  renderTossStats();
  const a = tossAdvice(jt.whys, jt.advice, performance.now(), toss?.calib);
  if (a) {
    toast(a.text, 8000);
    voice.notice(a.say);
  }
}

// The camera height and the line watch (toss-calib): the texts of
// tosswords.js calibMessages, in their order.
function onTossCalib(ev) {
  recordCall(ev, { mode: 'toss', calib: true, ok: !!ev.ok, from: ev.from, Hc: Number.isFinite(ev.Hc) ? +ev.Hc.toFixed(3) : null, n: ev.n ?? null, why: ev.why || null });
  const msgs = calibMessages(ev, jt.memo, { waiting: jt.waiting, asked: jt.asked, file: state.source === 'file' });
  if (ev.ok && (ev.from === 'drop' || ev.from === 'dribble')) {
    // what the app waited for: the card and the notice stop asking
    jt.waiting = false;
    jt.asked = false;
    jt.cardNote = '';
    if (jt.notice === 'bump') jt.notice = '';
    if (jt.lastEv?.why === 'height') jt.lastEv = null;
  }
  for (const m of msgs) {
    if (m.how === 'card') { jt.cardNote = m.text; continue; }
    if (m.how === 'stop') {
      // the line watch stopped measuring: its notice replaces a bump notice
      jt.stopped = true;
      jt.notice = 'stop';
      if (jt.lastEv?.why === 'height') jt.lastEv = null;
      if (m.say) voice.notice(m.say);
      continue;
    }
    toast(m.text, 9000);
    if (m.say) voice.notice(m.say);
  }
  const c = toss?.calib;
  // (the line not seen changes nothing. Storing the set-up again would keep the
  // tilt of now with it, and a phone that was knocked would resume its height)
  if (ev.ok && ev.why !== 'unseen') {
    saveTossCalib();
    setText('#calibInfo', calibInfoText(c));
    // the coverage check, once the camera height is known
    if (!jt.coverage && c?.ready && c.marks) {
      jt.coverage = true;
      if (!covers(c.marks.top36, c.H)) {
        toast(COVERAGE.judge(c), 10000);
        sayOnce('coverage', COVERAGE.say);
      }
    }
  }
  renderTossNotice();
  renderTossCard();
}

// A serve on the card (and its marks on the picture for 5 s).
function showTossEvent(ev) {
  jt.lastEv = ev;
  jt.shownAt = performance.now();
  renderTossCard();
  const el = $('#tossCard');
  if (el) {
    el.classList.remove('pop');
    void el.offsetWidth;
    el.classList.add('pop');
  }
}

// 3 hits in a row flying toward the other side of the picture than the
// court side set: the court side is probably the wrong way round.
function checkCourtSide(ev) {
  if (ev.kind !== 'hit' || !(ev.exitDir === 1 || ev.exitDir === -1)) return;
  if (ev.exitDir === courtSign()) {
    jt.wrong = 0;
    if (jt.flip) { jt.flip = false; $('#tossFlipRow').hidden = true; }
    return;
  }
  jt.wrong++;
  if (jt.wrong < 3 || jt.flip) return;
  jt.flip = true;
  setText('#tossFlipText', courtSideText(courtSign()));
  $('#tossFlipRow').hidden = false;
  voice.notice(COURT_SIDE_SAY);
}
const mirrorY = (p) => (p && Number.isFinite(p.Y) ? { ...p, Y: -p.Y } : p);
// [네트 쪽 바꾸기]: the engine's court side, and the front/back of every
// record since [완료] (a second flip turns them back): in the store, in the
// history (each record on its own day; one taken out by [기록 지우기] is
// changed in the store only), and in the open run and set (only the records
// they hold).
function flipCourtSide() {
  settings.tossCourt = settings.tossCourt === 'left' ? 'right' : 'left';
  saveSettings();
  toss?.setCourtSide(courtSign());
  const entries = [state.run, state.set].filter((x) => x && x.key === 'toss').map((x) => x.e);
  const recs = state.tosses.filter((r) => r.at >= jt.doneAt && !r.unsure);
  flipTosses(practice, recs, state.since.toss || 0, (rec, sign) => {
    for (const e of entries) if (heldIn.get(e)?.includes(rec)) count(e, rec, sign);
  });
  tossDirty = true;
  saveCalls();
  if (jt.lastEv?.type === 'toss') jt.lastEv = { ...jt.lastEv, apex: mirrorY(jt.lastEv.apex), contact: mirrorY(jt.lastEv.contact), release: mirrorY(jt.lastEv.release) };
  jt.wrong = 0;
  jt.flip = false;
  $('#tossFlipRow').hidden = true;
  renderTossStats();
  renderTossCard();
  toast(COURT_FLIPPED, 6000);
}

// The player's height (Decision 4): after 5 measured hits, the median
// contact height within 1.10-1.75 times it, or one drop is asked for (once).
function checkBody() {
  if (jt.once.has('body') || bodyCheck(jt.contacts, settings.tossBody) !== 'off') return;
  jt.once.add('body');
  toss?.remeasureHeight();
  jt.asked = true;
  jt.waiting = true;
  toast(BODY_CHECK.text, 10000);
  voice.notice(BODY_CHECK.say);
}
// The frame rate the engine measured at (once a session each).
function checkTossFps(ev) {
  const q = ev.quality || {};
  if (!Number.isFinite(q.fps)) return;
  if (Array.isArray(q.flags) && q.flags.includes('slow')) {
    if (!jt.once.has('slow')) { jt.once.add('slow'); toast(slowText(q.fps), 8000); }
  } else if (q.fps < 45 && !jt.once.has('lowFps')) {
    jt.once.add('lowFps');
    toast(lowFpsText(q.fps), 8000);
  }
}
// An exposure slower than 1/30 s smears the ball (once a session).
function checkTossLight() {
  const s = state.cam?.shutter;
  if (!(s > 1 / 30 + 1e-6) || jt.once.has('dim')) return;
  jt.once.add('dim');
  toast(DIM_SHUTTER, 10000);
}
// No camera clock (frameTime, once): toss cannot measure on the display's.
function tossClockRefused() {
  toast(NOW_CLOCK.text, 10000);
  voice.alert(NOW_CLOCK.say);
  renderTossCard();
}
// A slow phone (spec U1): every other frame when a frame costs more than
// 70 % of the frame period for 2 s, back when it stays under 40 % for 5 s.
// (The cost is kept for odd and even frames apart: with every other frame
// skipped, the frames processed are the dearer of the two.)
function tossFrameDone(res, ms) {
  jt.cands = res.cands || [];
  const k = state.frames % 2;
  jt.cost[k] = jt.cost[k] ? jt.cost[k] * 0.85 + ms * 0.15 : ms;
}
function tossSpeed() {
  if (!toss) return;
  const period = 1000 / Math.max(15, Math.min(60, state.track?.getSettings?.().frameRate || 30));
  const cost = Math.max(jt.cost[0], jt.cost[1]), now = performance.now();
  if (jt.stride === 1) {
    jt.fastSince = 0;
    if (cost <= 0.7 * period) { jt.slowSince = 0; return; }
    if (!jt.slowSince) { jt.slowSince = now; return; }
    if (now - jt.slowSince < 2000) return;
    jt.stride = 2;
    jt.slowSince = 0;
    toss.setStride(2);
  } else {
    jt.slowSince = 0;
    if (cost >= 0.4 * period) { jt.fastSince = 0; return; }
    if (!jt.fastSince) { jt.fastSince = now; return; }
    if (now - jt.fastSince < 5000) return;
    jt.stride = 1;
    jt.fastSince = 0;
    toss.setStride(1);
  }
}

// ---------------------------------------------------------- toss panel --

function renderTossNotice() {
  const el = $('#tossNotice');
  if (!el) return;
  const text = jt.notice === 'stop' ? LINE_LOST.text : jt.notice === 'bump' ? BUMP.text : '';
  el.textContent = text;
  el.hidden = !text;
}
// The card: the last serve, or what judging waits for.
function renderTossCard() {
  const el = $('#tossCard');
  if (!el) return;
  const c = toss?.calib;
  let v;
  if (clockRefused()) v = { big: '—', line: NOW_CLOCK.text, small: '', state: 'unsure' };
  else if (jt.lastEv) {
    const k = tossCard(jt.lastEv);
    v = { ...k, state: jt.lastEv.why === 'height' ? 'ready' : jt.lastEv.type === 'toss' ? 'ok' : 'unsure' };
  } else if (c && !c.ready && !jt.stopped) v = { big: '준비', line: DROP_PROMPT.text, small: '', state: 'ready' };
  else v = { big: TOSS_IDLE.big, line: TOSS_IDLE.line, small: jt.cardNote, state: 'idle' };
  el.dataset.state = v.state;
  setText('#tossBig', v.big);
  setText('#tossLine', v.line);
  setText('#tossSmall', v.small);
  $('#tossSmall').hidden = !v.small;
  el.classList.toggle('stale', !!jt.lastEv && performance.now() - jt.shownAt > 8000);
  renderTossDebug();
}
// The analysis view's line on the card: the serve's sds, frames and flags,
// and the camera height and tilt in use.
function renderTossDebug() {
  const el = $('#tossDebug');
  if (!el) return;
  const c = toss?.calib;
  const parts = state.debug ? [jt.lastEv ? cardDebugText(jt.lastEv) : '', c ? calibInfoText(c) : ''].filter(Boolean) : [];
  const text = parts.join(' · ');
  if (el.textContent !== text) el.textContent = text;
  el.hidden = !text;
}

// Today's stats (since the last clearing), from the records through the
// history's own counting.
function renderTossStats() {
  const el = $('#tossStats');
  if (!el) return;
  const recs = sessionTosses();
  const e = emptyEntry('toss');
  for (const r of recs) countToss(e, r);
  const m = (k) => tossMean(e, k), sd = (k) => tossSd(e, k);
  fillTiles(el, [
    { label: '토스', value: `${e.n}개`, sub: e.unsure ? `못 잼 ${e.unsure}` : '' },
    { label: '정점 높이', value: cmHeightText(m('apex')), sub: e.n ? sdCmText(sd('apex')) : '' },
    { label: '정점 앞뒤', value: cmFrontText(m('apexY')), sub: e.n ? sdCmText(sd('apexY')) : '' },
    { label: '타점 높이', value: cmHeightText(m('contact')), sub: e.contactN ? sdCmText(sd('contact')) : '' },
    { label: '타점 앞뒤', value: cmFrontText(m('contactY')), sub: e.contactN ? sdCmText(sd('contactY')) : '' },
    { label: '정점→타점', value: msTimeText(m('dt')), sub: e.contactN ? [sdMsText(sd('dt')), fallMeanText(m('fall'))].filter(Boolean).join(' · ') : '' },
  ]);
  for (const t of el.children) t.classList.add('wrap');
  renderTossView(recs, e);
}

// The side view (#tossView): the last 20 serves seen from the side, front
// and back across (the court always to the right: the records' front/back
// is + into the court whichever side the court is in the picture), height
// up; apex ○, contact ●, the newest stronger, the means with ±sd.
function renderTossView(recs, e) {
  const svg = $('#tossViewSvg');
  if (!svg) return;
  const last = recs.filter((r) => !r.unsure && Number.isFinite(r.apex) && Number.isFinite(r.apexY)).slice(-20);
  let x0 = -60, x1 = 120, y0 = 150, y1 = 380; // cm
  for (const r of last) {
    for (const [x, y] of [[r.apexY, r.apex], [r.contactY, r.contact]]) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      x0 = Math.min(x0, Math.floor((x - 10) / 10) * 10);
      x1 = Math.max(x1, Math.ceil((x + 10) / 10) * 10);
      y0 = Math.min(y0, Math.floor((y - 10) / 10) * 10);
      y1 = Math.max(y1, Math.ceil((y + 10) / 10) * 10);
    }
  }
  const W = 300, H = 120, L = 26, R = 8, T = 6, B = 14;
  const X = (cm) => L + ((cm - x0) / (x1 - x0)) * (W - L - R);
  const Y = (cm) => T + (1 - (cm - y0) / (y1 - y0)) * (H - T - B);
  const f1 = (v) => v.toFixed(1);
  let out = '';
  for (const h of [200, 300]) {
    if (h <= y0 || h >= y1) continue;
    out += `<line class="tv-grid" x1="${L}" x2="${W - R}" y1="${f1(Y(h))}" y2="${f1(Y(h))}"/>`;
    out += `<text class="tv-lbl" x="${L - 4}" y="${f1(Y(h) + 3.5)}" text-anchor="end">${h / 100}m</text>`;
  }
  out += `<line class="tv-base" x1="${f1(X(0))}" x2="${f1(X(0))}" y1="${T}" y2="${H - B}"/>`;
  out += `<text class="tv-lbl" x="${W - R}" y="${H - 3}" text-anchor="end">네트 쪽 →</text>`;
  last.forEach((r, i) => {
    const newest = i === last.length - 1;
    const a = [X(r.apexY), Y(r.apex)];
    const cls = newest ? ' new' : '';
    if (Number.isFinite(r.contact) && Number.isFinite(r.contactY)) {
      const c = [X(r.contactY), Y(r.contact)];
      out += `<line class="tv-seg${cls}" x1="${f1(a[0])}" y1="${f1(a[1])}" x2="${f1(c[0])}" y2="${f1(c[1])}"/>`;
      out += `<circle class="tv-contact${cls}" cx="${f1(c[0])}" cy="${f1(c[1])}" r="${newest ? 3.6 : 2.6}"/>`;
    }
    out += `<circle class="tv-apex${cls}" cx="${f1(a[0])}" cy="${f1(a[1])}" r="${newest ? 4.2 : 3.2}"/>`;
  });
  // the means, with their sds as whiskers
  const cross = (kx, ky, cls) => {
    const mx = tossMean(e, kx), my = tossMean(e, ky);
    if (mx === null || my === null) return;
    const sx = tossSd(e, kx) || 0, sy = tossSd(e, ky) || 0;
    out += `<path class="tv-mean ${cls}" d="M${f1(X(mx - sx))} ${f1(Y(my))}H${f1(X(mx + sx))}M${f1(X(mx))} ${f1(Y(my - sy))}V${f1(Y(my + sy))}"/>`;
  };
  cross('apexY', 'apex', 'apex');
  cross('contactY', 'contact', 'contact');
  svg.innerHTML = out;
  const r = last[last.length - 1];
  svg.setAttribute('aria-label', r
    ? `${VIEW_CAPTION}. 가장 최근: 정점 ${heightText(r.apex / 100)}, ${frontText((Number.isFinite(r.contactY) ? r.contactY : r.apexY) / 100)}`
    : `${VIEW_CAPTION}. 아직 잰 토스가 없습니다.`);
}

// ------------------------------------------------------- toss overlays --

const ptOf = (p) => (Array.isArray(p) ? { x: p[0], y: p[1] } : p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null);
// The line through p and q lengthened by a share of its length at each end,
// kept inside the picture.
function lineAcross(p, q, W, H, more = 0.4) {
  const dx = q.x - p.x, dy = q.y - p.y;
  let a = -more, b = 1 + more;
  const clip = (d, v0, lo, hi) => {
    if (Math.abs(d) < 1e-9) return;
    const t0 = (lo - v0) / d, t1 = (hi - v0) / d;
    a = Math.max(a, Math.min(t0, t1));
    b = Math.min(b, Math.max(t0, t1));
  };
  clip(dx, p.x, 0, W);
  clip(dy, p.y, 0, H);
  if (!(b > a)) return [p, q];
  return [{ x: p.x + a * dx, y: p.y + a * dy }, { x: p.x + b * dx, y: p.y + b * dy }];
}
// The marks the engine gives once it knows the camera height: the ground
// at the serving spot, the 1/2/3 m ticks at the left edge, the 3.6 m line.
function drawTossMarks(g, P, c, { top = false } = {}) {
  const m = c && c.marks;
  if (!m) return;
  const ground = m.ground && m.ground.map(ptOf);
  if (ground && ground[0] && ground[1]) {
    g.strokeStyle = 'rgba(214,240,0,0.9)';
    g.lineWidth = 2;
    const [a, b] = [P(ground[0].x, ground[0].y), P(ground[1].x, ground[1].y)];
    g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
  }
  g.font = '12px system-ui, sans-serif';
  g.fillStyle = 'rgba(255,255,255,0.9)';
  g.strokeStyle = 'rgba(255,255,255,0.9)';
  g.lineWidth = 2;
  for (const t of m.ticks || []) {
    if (!Number.isFinite(t.y)) continue;
    const [x, y] = P(0, t.y);
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + 14, y); g.stroke();
    g.fillText(`${t.h}m`, x + 17, y + 4);
  }
  if (top && Number.isFinite(m.top36)) {
    const [xa, y] = P(0, m.top36), [xb] = P(c.W, m.top36);
    g.setLineDash([6, 5]);
    g.beginPath(); g.moveTo(xa, y); g.lineTo(xb, y); g.stroke();
    g.setLineDash([]);
    g.fillText('3.6m', xa + 17, y - 4);
  }
}

function drawTossSetup() {
  const stage = $('#tossStage');
  const g = sizeCanvas($('#tossOverlay'), stage);
  if (!video.videoWidth) return;
  const f = fit(stage);
  const P = (x, y) => [f.ox + x * f.s, f.oy + y * f.s];
  const W = video.videoWidth, H = video.videoHeight;
  g.font = '13px system-ui, sans-serif';
  g.lineWidth = 2;
  if (!ts.taps.length) {
    // where the foot and the top of the toss should be (a level phone at
    // the guide's distance; for the lens height typed, when there is one)
    const lens = lensCm();
    const a = aimRows(lens === null ? null : lens / 100);
    g.strokeStyle = 'rgba(255,255,255,0.85)';
    g.fillStyle = 'rgba(255,255,255,0.95)';
    g.setLineDash([8, 6]);
    for (const [row, label] of [[a.foot, '발'], [a.top, '3.6m']]) {
      if (!(row > 0 && row < 1)) continue;
      const [xa, y] = P(0, row * H), [xb] = P(W, row * H);
      g.beginPath(); g.moveTo(xa, y); g.lineTo(xb, y); g.stroke();
      g.fillText(label, xa + 8, y - 6);
    }
    g.setLineDash([]);
    return;
  }
  const r = ts.result;
  const c = r && r.ok ? toss?.calib : null;
  if (r && r.ok && r.line && r.line[0] && r.line[1]) {
    const [p, q] = lineAcross(ptOf(r.line[0]), ptOf(r.line[1]), W, H);
    g.strokeStyle = r.from === 'snap' ? '#2fd27a' : 'rgba(214,240,0,0.95)';
    g.lineWidth = 3;
    const [a, b] = [P(p.x, p.y), P(q.x, q.y)];
    g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
  }
  g.lineWidth = 2;
  g.strokeStyle = '#ffffff';
  for (const t of ts.taps) {
    const [x, y] = P(t.x, t.y);
    g.beginPath(); g.arc(x, y, 9, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.moveTo(x - 14, y); g.lineTo(x + 14, y); g.moveTo(x, y - 14); g.lineTo(x, y + 14); g.stroke();
  }
  // which side the court is
  const t0 = ts.taps[0], [tx, ty] = P(t0.x, t0.y);
  const label = courtArrow(courtSign());
  g.font = 'bold 14px system-ui, sans-serif';
  const w = g.measureText(label).width;
  const lx = courtSign() > 0 ? Math.min(f.w - w - 6, tx + 18) : Math.max(6, tx - 18 - w);
  g.fillStyle = 'rgba(0,0,0,0.55)';
  g.fillRect(lx - 4, ty - 44, w + 8, 22);
  g.fillStyle = '#d6f000';
  g.fillText(label, lx, ty - 28);
  if (c && c.ready) drawTossMarks(g, P, c, { top: true });
}

// (the tracker's phases: in the hand, free flight, after the contact, a
// drop's fall and what left the picture)
const PHASE_COLOURS = { carry: '#ffd34f', free: '#4fd8ff', post: '#ff9f43', fall: '#ff5fd2', out: '#9aa5a0' };
function drawTossOverlay() {
  const stage = $('#judgeStage');
  const g = sizeCanvas($('#judgeOverlay'), stage);
  const c = toss?.calib;
  if (!c || !video.videoWidth) return;
  const f = fit(stage);
  const P = (x, y) => [f.ox + x * f.s, f.oy + y * f.s];
  const base = c.marks?.base?.map(ptOf);
  if (base && base[0] && base[1]) {
    const [p, q] = lineAcross(base[0], base[1], c.W, c.H, 0);
    g.strokeStyle = 'rgba(255,255,255,0.8)';
    g.lineWidth = 1.5;
    g.setLineDash([7, 6]);
    const [a, b] = [P(p.x, p.y), P(q.x, q.y)];
    g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
    g.setLineDash([]);
  }
  if (c.ready) drawTossMarks(g, P, c, { top: state.debug });
  const ev = jt.lastEv;
  const dbg = ev && ev.debug;
  // the last serve's apex and contact, for 5 s
  if (ev && ev.type === 'toss' && dbg) {
    const age = (performance.now() - jt.shownAt) / 1000;
    if (age < 5) {
      g.globalAlpha = Math.max(0, 1 - age / 5);
      g.font = 'bold 14px system-ui, sans-serif';
      const apex = ptOf(dbg.apexPx), contact = ptOf(dbg.contactPx);
      if (apex) {
        const [x, y] = P(apex.x, apex.y);
        g.strokeStyle = '#d6f000';
        g.lineWidth = 3;
        g.beginPath(); g.arc(x, y, 10, 0, Math.PI * 2); g.stroke();
        g.fillStyle = '#d6f000';
        g.fillText(heightText(ev.apex.Z), x + 14, y + 5);
      }
      if (contact && tossHit(ev)) {
        const [x, y] = P(contact.x, contact.y);
        g.fillStyle = '#ff9f43';
        g.beginPath(); g.arc(x, y, 7, 0, Math.PI * 2); g.fill();
        g.fillText(heightText(ev.contact.Z), x + 12, y + 5);
      }
      g.globalAlpha = 1;
      requestAnimationFrame(drawOverlay);
    }
  }
  if (!state.debug) return;
  // the analysis view: candidates, the track by phase, the fitted curve,
  // the release (approximate), and the numbers in use
  g.strokeStyle = '#4fd8ff';
  g.lineWidth = 2;
  for (const cd of jt.cands) {
    const p = ptOf(cd);
    if (!p) continue;
    const [x, y] = P(p.x, p.y);
    g.beginPath(); g.arc(x, y, 6, 0, Math.PI * 2); g.stroke();
  }
  if (dbg) {
    for (const p of dbg.pts || []) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      const [x, y] = P(p.x, p.y);
      g.fillStyle = PHASE_COLOURS[p.phase] || '#ffffff';
      g.beginPath(); g.arc(x, y, 3, 0, Math.PI * 2); g.fill();
    }
    const curve = (dbg.curve || []).map(ptOf).filter(Boolean);
    if (curve.length > 1) {
      g.strokeStyle = 'rgba(255,255,255,0.85)';
      g.lineWidth = 1.5;
      g.beginPath();
      curve.forEach((p, k) => { const [x, y] = P(p.x, p.y); if (k) g.lineTo(x, y); else g.moveTo(x, y); });
      g.stroke();
    }
    const rel = ptOf(dbg.releasePx);
    if (rel) {
      const [x, y] = P(rel.x, rel.y);
      g.strokeStyle = '#ffd34f';
      g.lineWidth = 2;
      g.beginPath(); g.arc(x, y, 7, 0, Math.PI * 2); g.stroke();
      g.fillStyle = '#ffd34f';
      g.font = '12px system-ui, sans-serif';
      g.fillText('(약)', x + 10, y + 4);
    }
  }
  g.font = '12px ui-monospace, monospace';
  g.fillStyle = '#ffffff';
  const main = analysisLine(c, state.fpsWindow.fps, state.procMs);
  const more = `${state.timeSource} · 후보 ${jt.cands.length}${jt.stride === 2 ? ' · 한 프레임 건너 처리' : ''}`;
  const rows = [...wrapParts(g, main, f.w - 20), ...wrapParts(g, more, f.w - 20)];
  rows.forEach((r, k) => g.fillText(r, 10, f.h - 12 - 17 * (rows.length - 1 - k)));
  overlayInfo.debug = [main, more];
}

// ------------------------------------------------- toss camera changes --

// The picture changed size (onVideoSize): judging pauses, and once the size
// has held for a moment it goes on, or goes back to the set-up screen.
function tossVideoSize() {
  if (!video.videoWidth) return;
  const size = [video.videoWidth, video.videoHeight];
  const c = toss?.calib;
  if (state.screen === 'judge' && c) {
    const same = sameSize(size, [c.W, c.H]);
    if (!same && state.running) {
      stopLoop();
      sizeWatch.paused = true;
      showAlert(PAUSED_TEXT);
    }
    if (!same || sizeWatch.paused) scheduleSizeSettle();
  } else if (state.screen === 'tossSetup' && ts.size && !sameSize(size, ts.size)) scheduleSizeSettle();
}
function settleTossSize() {
  sizeWatch.timer = 0;
  if (!video.videoWidth) return;
  if (document.visibilityState !== 'visible') { scheduleSizeSettle(); return; }
  const size = [video.videoWidth, video.videoHeight];
  const c = toss?.calib;
  if (state.screen === 'judge' && c) {
    const from = [c.W, c.H];
    if (sameSize(size, from)) {
      if (sizeWatch.paused || !state.running) {
        sizeWatch.paused = false;
        showAlert('');
        startLoop();
        voice.hush();
        voice.say('다시 판정합니다');
      }
      return;
    }
    // another size: back to the set-up screen, with the taps when only the
    // resolution changed (a turned picture drops them)
    sizeWatch.paused = false;
    showAlert('');
    const moved = mapPoints((jt.taps || []).map((p) => [p.x, p.y]), from, size);
    startTossSetup({ carry: { taps: moved ? moved.map(([x, y]) => ({ x, y })) : null } });
    toast(moved ? SIZE_CHANGED.kept : SIZE_CHANGED.flipped, 8000);
    callForAttention(SIZE_CHANGED.say);
    return;
  }
  if (state.screen === 'tossSetup' && ts.size && !sameSize(size, ts.size)) {
    const moved = mapPoints(ts.taps.map((p) => [p.x, p.y]), ts.size, size);
    const saved = savedTossCalib();
    ts.saved = saved && saved.vw === size[0] && saved.vh === size[1] ? saved : null;
    if (moved && moved.length) {
      ts.taps = moved.map(([x, y]) => ({ x, y }));
      ts.size = size;
      ts.frame = tossFrame();
      const r = callTossSetup();
      ts.need2 = !!(r && r.ok && r.need === 'tap2');
    } else {
      Object.assign(ts, { taps: [], size, frame: null, result: null, need2: false, resumed: false, note: SETUP_FLIPPED });
      toast(SETUP_FLIPPED, 6000);
    }
    updateTossSetupUI();
  }
}
// The camera opened again while judging (reopenCamera): judging goes on
// when the picture is the size judged, else it waits for the size to settle.
function reopenTossJudging() {
  const c = toss?.calib;
  if (c && video.videoWidth === c.W && video.videoHeight === c.H) {
    startLoop();
    showAlert('');
    voice.hush();
    voice.say(REOPENED_SAY);
  } else {
    stopLoop();
    sizeWatch.paused = true;
    showAlert(PAUSED_TEXT);
    scheduleSizeSettle();
  }
}
// Toss measures at the 1x lens: where the camera has a zoom, it is set to
// 1x when the camera opens (not touched when it is 1x already: a constraint
// freezes the shutter reading, readShutter).
async function tossZoomOne() {
  ts.zoomBad = false;
  const z = state.caps.zoom, track = state.track;
  if (!z || !track) return;
  const now = Number(track.getSettings?.().zoom);
  if (now === 1) { state.zoom = 1; return; }
  if (!(z.min <= 1 && z.max >= 1)) { ts.zoomBad = true; return; }
  try {
    await withTimeout(track.applyConstraints({ advanced: [{ zoom: 1 }] }), SHUTTER_ASK_MS);
    state.zoom = 1;
    if (state.camFor !== track && state.camFrozeAt === null) state.camFrozeAt = performance.now();
  } catch { ts.zoomBad = true; }
}

// ------------------------------------------------- toss run card, history --

// The card when a toss run ends (showRunCard).
function showTossRunCard(run, card) {
  const now = Date.now(), today = dayKey(now);
  const r = run.e;
  const day = practice.days[today]?.toss || emptyEntry('toss');
  const prev = dayBefore(practice, 'toss', today);
  setText('#runSub', `${keyName('toss')} · ${hm(run.start)}~${hm(now)}`);
  const m = (e, k) => tossMean(e, k), sd = (e, k) => tossSd(e, k);
  const withSd = (text, s) => (text === '-' || s === null ? text : `${text} ${sdCmText(s)}`);
  fillTiles($('#runTiles'), [
    { label: '토스', value: `${r.n}개`, sub: r.unsure ? `못 잼 ${r.unsure}` : '' },
    { label: '정점', value: withSd(cmHeightText(m(r, 'apex')), sd(r, 'apex')) },
    { label: '정점 앞뒤', value: withSd(cmFrontText(m(r, 'apexY')), sd(r, 'apexY')) },
    { label: '타점 앞뒤', value: withSd(cmFrontText(m(r, 'contactY')), sd(r, 'contactY')) },
    { label: '정점→타점', value: msTimeText(m(r, 'dt')), sub: fallMeanText(m(r, 'fall')) },
  ]);
  setText('#runDetail', `친 토스 ${r.hits} · 잡은 토스 ${r.catches} · 안 친 토스 ${r.drops}`);
  fillTiles($('#runToday'), [
    { label: '토스', value: `${day.n}개`, sub: day.unsure ? `못 잼 ${day.unsure}` : '' },
    { label: '정점', value: withSd(cmHeightText(m(day, 'apex')), sd(day, 'apex')) },
    { label: '타점 앞뒤', value: withSd(cmFrontText(m(day, 'contactY')), sd(day, 'contactY')) },
  ]);
  for (const t of [...$('#runTiles').children, ...$('#runToday').children]) t.classList.add('wrap');
  // the change since the last day practised: the apex mean and sd, and the
  // front/back (of the contact when both days have hits, else of the apex)
  let compare = '이 연습을 기록한 다른 날이 없어 비교하지 않습니다.';
  if (prev) {
    const d = (a, b) => (a === null || b === null ? null : Math.round(a) - Math.round(b));
    const k = day.contactN > 0 && prev.e.contactN > 0 ? 'contactY' : 'apexY';
    compare = compareText(shortDay(prev.day), { apex: d(m(day, 'apex'), m(prev.e, 'apex')), sd: d(sd(day, 'apex'), sd(prev.e, 'apex')), front: d(m(day, k), m(prev.e, k)) });
  }
  setText('#runCompare', compare);
  // (messages from the judging would lie over it)
  toasts.length = 0;
  showToasts();
  card.hidden = false;
  card.focus({ preventScroll: true });
}

// The history screen's toss practice (renderHistory): the tiles, the five
// charts and the table.
function renderTossHistory(list) {
  const v = histView;
  const empty = $('#histEmpty');
  empty.hidden = list.length > 0;
  empty.textContent = `${v.range === 'all' ? '아직' : '최근 4주 동안'} 토스 기록이 없습니다. 잰 토스는 날마다 여기에 쌓입니다.`;
  $('#histDays').hidden = !list.length;
  const charts = $('#histCharts');
  if (!list.length) {
    fillTiles($('#histTiles'), []);
    charts.replaceChildren();
    $('#histTable').replaceChildren();
    return;
  }
  const t = sumEntries(list.map((x) => x.e), 'toss');
  const m = (k) => tossMean(t, k), sd = (k) => tossSd(t, k);
  fillTiles($('#histTiles'), [
    { label: '연습한 날', value: `${list.length}일` },
    { label: '토스', value: `${t.n}개`, sub: t.unsure ? `못 잼 ${t.unsure}` : '' },
    { label: '정점 평균', value: cmHeightText(m('apex')), sub: t.n ? sdCmText(sd('apex')) : '' },
    { label: '정점 앞뒤', value: cmFrontText(m('apexY')), sub: t.n ? sdCmText(sd('apexY')) : '' },
    { label: '타점 평균', value: cmHeightText(m('contact')), sub: t.contactN ? sdCmText(sd('contact')) : '' },
    { label: '타점 앞뒤', value: cmFrontText(m('contactY')), sub: t.contactN ? sdCmText(sd('contactY')) : '' },
    { label: '정점→타점', value: msTimeText(m('dt')), sub: t.contactN ? sdMsText(sd('dt')) : '' },
  ]);
  for (const x of $('#histTiles').children) x.classList.add('wrap');
  v.specs = tossChartSpecs(list);
  charts.replaceChildren(...v.specs.map((spec) => chartFigure(spec)));
  drawCharts();
  renderTossTable(list);
}
// The charts (chartFigure, drawChart): heights and front/back on an axis
// that starts where the data do (spec.min: 5 cm must show), rounded out to
// 0.5 m, 10 cm (0 included: the baseline) and 0.05 s, over an even number of
// steps (the middle grid line falls on a step too). The deviations start at 0,
// over an even number of cm: 0, 0.5 and 1 would read 0cm, 1cm, 1cm.
function tossChartSpecs(list) {
  const mean = (k, unit = 1) => (e) => { const x = tossMean(e, k); return x === null ? null : x / unit; };
  const sdOf = (k) => (e) => tossSd(e, k);
  const valuesOf = (gets) => list.flatMap((x) => gets.map((g) => g(x.e))).filter(Number.isFinite);
  const range = (gets, step, zero = false) => {
    const ys = valuesOf(gets);
    if (!ys.length) return zero ? { min: 0, max: 2 * step } : {};
    let lo = Math.floor(Math.min(...ys) / step + 1e-9), hi = Math.ceil(Math.max(...ys) / step - 1e-9); // (in steps)
    // (with 0 on the axis the top stays above it: drawChart takes a top of 0 for none)
    if (zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 1); }
    if (hi - lo < 2) hi = lo + 2;
    if ((hi - lo) % 2) hi += 1;
    return { min: lo * step, max: hi * step };
  };
  const heights = [mean('apex', 100), mean('contact', 100)];
  const fronts = [mean('contactY'), mean('apexY')];
  const dt = mean('dt', 1000);
  const spreads = [sdOf('apex'), sdOf('apexY'), sdOf('contactY')];
  const spreadTop = niceTop(Math.max(1, ...valuesOf(spreads)));
  return [
    { title: '정점·타점 높이 (평균)', kind: 'line', unit: 'm2', ...range(heights, 0.5), series: [
      { name: '정점', cls: 'c-in', get: heights[0] },
      { name: '타점', cls: 'c-long', get: heights[1] },
    ] },
    { title: '타점 앞뒤 (베이스라인 기준, + 코트 쪽)', kind: 'line', unit: 'cm', ...range(fronts, 10, true), series: [
      { name: '타점 앞뒤', cls: 'c-wide', get: fronts[0] },
      { name: '정점 앞뒤', cls: 'c-center', get: fronts[1] },
    ] },
    { title: '고른 정도 (편차, 작을수록 고름)', kind: 'line', unit: 'cm', max: spreadTop + (spreadTop % 2), series: [
      { name: '정점 편차', cls: 'c-in', get: spreads[0] },
      { name: '정점 앞뒤 편차', cls: 'c-center', get: spreads[1] },
      { name: '타점 앞뒤 편차', cls: 'c-wide', get: spreads[2] },
    ] },
    { title: '정점→타점 시간', kind: 'line', unit: 's2', ...range([dt], 0.05, true), series: [{ name: '평균', cls: 'c-depth', get: dt }] },
    { title: '하루 토스 수', kind: 'stack', unit: '개', series: [
      { name: '잰 토스', cls: 'c-volume', get: (e) => e.n },
      { name: '못 잼', cls: 'c-unsure', get: (e) => e.unsure },
    ] },
  ];
}
// The table under the charts (as renderHistTable, with the toss columns).
function renderTossTable(list) {
  const thisYear = new Date().getFullYear();
  const m = (e, k) => tossMean(e, k), sd = (e, k) => tossSd(e, k);
  const cols = [
    ['날짜', (x) => rowDay(x.day, thisYear)],
    ['토스', (x) => x.e.n],
    ['못 잼', (x) => x.e.unsure],
    ['정점', (x) => cmHeightText(m(x.e, 'apex'))],
    ['±', (x) => sdCmText(sd(x.e, 'apex'))],
    ['타점', (x) => cmHeightText(m(x.e, 'contact'))],
    ['앞뒤', (x) => cmFrontText(m(x.e, 'contactY'))],
    ['±', (x) => sdCmText(sd(x.e, 'contactY'))],
    ['정점→타점', (x) => msTimeText(m(x.e, 'dt'))],
  ];
  const table = $('#histTable');
  const head = document.createElement('thead');
  const hr = document.createElement('tr');
  for (const [name] of cols) { const th = document.createElement('th'); th.scope = 'col'; th.textContent = name; hr.append(th); }
  head.append(hr);
  const body = document.createElement('tbody');
  for (let i = list.length - 1; i >= 0; i--) {
    const tr = document.createElement('tr');
    tr.dataset.i = String(i);
    if (i === histView.sel) tr.classList.add('sel');
    cols.forEach(([, get], k) => {
      const td = document.createElement(k ? 'td' : 'th');
      if (!k) td.scope = 'row';
      td.textContent = String(get(list[i]));
      tr.append(td);
    });
    tr.addEventListener('click', () => selectDay(i));
    body.append(tr);
  }
  table.replaceChildren(head, body);
}

// ------------------------------------------------------- toss controls --

function bindToss() {
  const stage = $('#tossStage'), canvas = $('#tossOverlay');
  if (!stage || !canvas) return;
  canvas.addEventListener('pointerdown', (e) => {
    if (state.zoomPending) return; // (the picture is not yet at its zoom: openCamera)
    if (toasts.length) { toasts.length = 0; showToasts(); } // (seen; out of the way)
    const f = fit(stage);
    tossTap({ x: (e.clientX - f.left - f.ox) / f.s, y: (e.clientY - f.top - f.oy) / f.s });
  });
  $('#tossCourtSeg')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-court]');
    if (!b || !['right', 'left'].includes(b.dataset.court) || b.dataset.court === settings.tossCourt) return;
    settings.tossCourt = b.dataset.court;
    saveSettings();
    if (ts.taps.length) callTossSetup();
    updateTossSetupUI();
  });
  // (the lens height is read when it is changed, not at each key: a value
  // outside 50-250 cm counts as none, so clearing the field is a change too)
  const lensChanged = () => {
    const v = lensCm();
    if (v !== null) { settings.tossLens = v; saveSettings(); }
    if (ts.taps.length) callTossSetup();
    updateTossSetupUI();
  };
  $('#tossLens')?.addEventListener('change', lensChanged);
  $('#tossLensChip')?.addEventListener('click', () => {
    if (!Number.isFinite(settings.tossLens)) return;
    $('#tossLens').value = String(settings.tossLens);
    lensChanged();
  });
  $('#tossBody')?.addEventListener('change', () => {
    settings.tossBody = cmIn($('#tossBody').value, 120, 220);
    saveSettings();
  });
  // (back home: the run ends here, as with [끝내기])
  $('#tossHome')?.addEventListener('click', () => {
    endRecording();
    stopStream();
    video.pause();
    releaseWake();
    state.last = null;
    state.lastCall = null;
    show('home');
    endRun();
    leaveToss();
  });
  $('#tossDone')?.addEventListener('click', () => finishTossSetup());
  $('#tossScrub')?.addEventListener('input', (e) => { video.currentTime = Number(e.target.value); });
  $('#tossFlip')?.addEventListener('click', () => flipCourtSide());
}

// ------------------------------------------------------------------ wiring --

function bindHome() {
  $('#startCam').onclick = async () => {
    voice.unlock();
    $('#startCam').disabled = true;
    // (toss: the motion sensor and the portrait lock need this tap)
    if (isToss()) await tossStartTap();
    try {
      await openCamera(null);
      startCalibration();
      if (!voice.hasSpeech) toast('이 브라우저는 음성 합성을 지원하지 않아 효과음만 냅니다.', 5000);
      else {
        // Voices load asynchronously; only warn when a list exists without Korean.
        setTimeout(() => {
          if (voice.voiceCount > 0 && !voice.hasKoreanVoice) toast('한국어 음성이 없어 기본 음성으로 읽습니다. 휴대폰 설정 → 텍스트 음성 변환에서 한국어를 추가하세요.', 6000);
        }, 2000);
      }
    } catch (err) {
      toast(cameraError(err), 7000);
      if (isToss()) leaveToss();
    } finally {
      $('#startCam').disabled = false;
    }
  };
  $('#fileInput').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    voice.unlock();
    stopStream();
    video.srcObject = null;
    video.src = URL.createObjectURL(file);
    video.muted = true;
    video.playsInline = true;
    state.source = 'file';
    // (a file's shutter is not known: the engine goes by what the frames
    // show, starting afresh)
    pipe.resetLight?.();
    state.cam = null;
    state.camState = 'none';
    e.target.value = '';
    const opened = await new Promise((resolve) => {
      const done = (ok) => { video.removeEventListener('loadedmetadata', onOk); video.removeEventListener('error', onErr); resolve(ok); };
      const onOk = () => done(true), onErr = () => done(false);
      video.addEventListener('loadedmetadata', onOk);
      video.addEventListener('error', onErr);
    });
    if (!opened || !video.videoWidth) {
      toast('이 영상은 열 수 없습니다. 폰으로 찍은 MP4나 WebM 영상을 골라 주세요.', 6000);
      state.source = null;
      return;
    }
    await new Promise((r) => { video.currentTime = Math.min(0.5, (video.duration || 1) / 2); video.addEventListener('seeked', r, { once: true }); });
    startCalibration();
  };
  $('#soundTestBtn').onclick = startSoundTest;
  $('#soundStop').onclick = stopSoundTest;
}

function bindJudge() {
  $('#recalib').onclick = () => {
    stopLoop();
    if (state.source === 'file') video.pause();
    state.pts = pipe.calib ? pipe.calib.points.map((p) => [...p]) : [null, null, null, null];
    state.active = 0;
    startCalibration({ keepPoints: true });
  };
  $('#clearStats').onclick = () => {
    const key = activeKey(), now = Date.now(); // (each practice's stats are cleared on their own)
    // The day's history loses the calls the stats lose: those counted since
    // midnight or since the clearing before. (So "today" is the same number
    // on this screen, on the card at the end and in the history.)
    const from = Math.max(state.since[key] || 0, dayStart(now));
    if (key === 'toss') clearTosses(from, now);
    else for (const c of state.calls) if (c.at >= from && c.at < now && keyOf(c) === key) countInto(practice, c, -1);
    state.since[key] = now; // kept in memory too: storage can be unavailable
    saveJSON(SINCE_KEYS[key], now);
    saveCalls();
    // (this run and this set count from here too)
    if (state.run?.key === key) state.run = { key, start: now, e: emptyEntry(modeOfKey(key)) };
    if (state.set?.key === key) state.set = newSet(key);
    state.last = null; state.lastCall = null;
    renderStats();
    renderCourt();
    renderVerdict(null);
    toast(`오늘 ${keyName(key)} 기록을 지웠습니다.`);
  };
  $('#debugBtn').onclick = () => {
    state.debug = !state.debug;
    $('#debugBtn').setAttribute('aria-pressed', String(state.debug));
    requestAnimationFrame(drawOverlay);
  };
  $('#judgeSound').onclick = () => { voice.unlock(); voice.say('소리 확인'); };
  $('#stopBtn').onclick = () => {
    stopLoop();
    endRecording(); // (then offered for saving, once complete)
    stopStream();
    video.pause();
    releaseWake();
    voice.hush();
    state.last = null; state.lastCall = null; // the next session starts from "waiting", not from the last call
    show('home');
    endRun(); // (its card, over the home screen)
    if (isToss()) leaveToss();
  };
  $('#dimBtn').onclick = () => { $('#dim').hidden = false; };
  $('#dim').onclick = () => { $('#dim').hidden = true; };
  $('#rateSel').onchange = (e) => { video.playbackRate = Number(e.target.value); };
  video.addEventListener('seeking', () => { pipe.resetState(); toss?.resetState(); });
  video.addEventListener('ended', () => { if (state.source === 'file') toast('영상이 끝났습니다.'); });
  video.addEventListener('resize', onVideoSize);
  window.addEventListener('resize', () => requestAnimationFrame(() => { drawOverlay(); drawCharts(); }));
}

applyModeUI();
bindSettings();
bindModes();
bindHome();
bindCalibration();
bindJudge();
bindNight();
bindHistory();
bindToss();
renderStats();

// Offline support: keep a copy of the app for courts without reception.
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* optional */ });
}

// Test hook (used by the automated browser test).
window.__servecall = {
  pipe,
  voice,
  state,
  watch,
  settings,
  messages: { strokeSnap: strokeSnapMessage, coverage: coverageWarning },
  setPoints(pts) {
    state.pts = pts.map((p) => [...p]);
    updateCalibUI();
  },
  finish: () => finishCalibration(),
  saveCalls: () => flushCalls(),
  // (an event as the pipeline gives it; toss mode's events to the toss path)
  emit: (ev) => (ev.type === 'unsure' ? onUnsure(ev) : String(ev.type).startsWith('toss') ? onTossEvent(ev) : onCall(ev)),
  // The practice history, and a call record (with its own time) stored and
  // counted as a judged call is - but not into a run or a set.
  practice,
  record(rec) {
    (rec.mode === 'toss' ? storeToss : storeCall)({ ...rec });
    if (state.screen === 'history') renderHistory();
  },
  history: { view: histView, open: () => openHistory() },
  // Night judging: the light as the app reads it (fake: a stand-in for
  // pipe.light, for testing the screens without the engine's; undefined puts
  // the engine's back), the check made once a second, the camera's shutter
  // reading, the switch as a tap sets it, and the recorder.
  night: {
    light: () => { const l = lightNow(); return l ? JSON.parse(JSON.stringify(l)) : null; },
    fake(light) { fakeLight = light; },
    check: () => checkLight(),
    readShutter: () => readShutter(),
    set: (key) => chooseNight(key),
    recorder: () => ({ on: !!recorder.mr, state: recorder.mr?.state || null, calls: recorder.calls.length, blob: recorder.blob?.size || 0, info: recorder.info }),
  },
  // The quiet time that ends a set (ms; normally SET_IDLE_MS).
  setIdle(ms) {
    setTiming.idleMs = ms;
    if (setTimer) startSetWatch();
  },
  overlay: overlayInfo,
  // The home screen's mode, and toss mode: its engine (null until first
  // used), the set-up as the set-up screen would make it ({ taps, courtSide,
  // lensCm, bodyCm }: [완료] when a line results; a tap; what setup() was
  // last given), the level as shown, the records, and what the panel shows.
  mode: () => settings.mode,
  toss: {
    engine: () => toss,
    setup: (args) => finishTossSetup(args),
    tap: (p) => tossTap(p),
    setupArgs: () => (ts.lastArgs ? JSON.parse(JSON.stringify(ts.lastArgs)) : null),
    setupState: () => ({ taps: ts.taps.map((p) => ({ ...p })), result: ts.result ? JSON.parse(JSON.stringify(ts.result)) : null, text: $('#tossStep')?.textContent || '', hint: $('#tossHint')?.textContent || '', guard: $('#tossGuard')?.hidden ? '' : $('#tossGuard')?.textContent || '', done: !$('#tossDone')?.disabled }),
    level: () => ({ ...level.state(), text: $('#levelText')?.textContent || '', line: $('#levelLine')?.textContent || '', cls: $('#levelRow')?.dataset.level || '' }),
    records: () => state.tosses.slice(),
    card: () => ({ big: $('#tossBig')?.textContent || '', line: $('#tossLine')?.textContent || '', small: $('#tossSmall')?.textContent || '', notice: $('#tossNotice')?.hidden ? '' : $('#tossNotice')?.textContent || '', guard: $('#tossJudgeGuard')?.hidden ? '' : $('#tossJudgeGuard')?.textContent || '', flip: !$('#tossFlipRow')?.hidden }),
    events: () => jt.log.slice(),
    flip: () => flipCourtSide(),
  },
};
