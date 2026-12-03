// The words of night judging (v3.2): the line under the [야간 판정] switch,
// the messages when the light changes, the shutter as the player reads it,
// and the analysis lines. The engine decides whether the night path is on
// and reports it (pipe.light, src/night.js); the app reads the camera's
// shutter once per camera start (app.js readShutter). These are pure
// functions of the two, so that they can be checked without a browser
// (test/e2e.js night-words).
//
// On screen in 합니다체, UI names in [대괄호], numbers with units; spoken in
// 해요체, short, with no numbers and no brackets (as everywhere in the app).
// Information is given once per judging run, warnings at most every 5 min.

import { DAY_MAX_EXPOSURE, NIGHT_MAX_EXPOSURE } from './night.js';

export const NIGHT_KEYS = Object.freeze(['auto', 'on', 'off']);
export const NIGHT_NAMES = Object.freeze({ auto: '자동', on: '켬', off: '끔' });

// A warning is not shown (or said) again within this time.
export const WARN_EVERY_MS = 300000;
// With [켬], a camera reading this short means daylight, and so does an
// estimate from the frames this short (the engine turns 자동 back to day at
// 2.5 ms): the player is told that [자동] would do.
export const FAST_CAMERA = 1 / 500;
export const FAST_FRAMES = 0.0025;

// '1/120초' (1/119.6 s is 1/120). about: an estimate, '약 1/110초', the
// denominator to two figures (the frames tell the shutter only roughly).
export function shutterText(s, { about = false } = {}) {
  if (!(s > 0) || !Number.isFinite(s)) return '';
  if (s >= 0.75) return `${about ? '약 ' : ''}${Math.round(s * 10) / 10}초`;
  let d = Math.round(1 / s);
  if (about && d >= 100) {
    const p = 10 ** (String(d).length - 2);
    d = Math.round(d / p) * p;
  }
  return `${about ? '약 ' : ''}1/${d}초`;
}

// The shutter to tell the player, and where it comes from: the camera's
// reading (once per camera start; cam = { shutter } of a fresh reading),
// else the value the engine uses, else what the frames show. When the
// engine goes by the frames although the camera gave a reading, the frames
// have contradicted it since (the light has changed; pipeline.js
// _reading): what they show is told then.
//   { s, from: 'camera' | 'frames', text } or null
export function shutterOf(light, cam) {
  const L = light || {};
  const frames = (e) => ({ s: e, from: 'frames', text: shutterText(e, { about: true }) });
  if (L.exposureFrom === 'frames' && L.exposure > 0) return frames(L.exposure);
  if (cam && cam.shutter > 0) return { s: cam.shutter, from: 'camera', text: shutterText(cam.shutter) };
  if (L.exposureFrom === 'camera' && L.exposure > 0) return { s: L.exposure, from: 'camera', text: shutterText(L.exposure) };
  const e = sureEstimate(L);
  return e ? frames(e) : null;
}

// The frames' estimate of the shutter (s) once it is sure, else null.
const sureEstimate = (L) => (L && L.estimate && L.estimate.sure && L.estimate.exposure > 0 ? L.estimate.exposure : null);

// The setting in force: the engine's, else the app's.
const settingOf = (light, setting) => (light && NIGHT_KEYS.includes(light.setting) ? light.setting : NIGHT_KEYS.includes(setting) ? setting : 'auto');

// The status line under the switch (#nightNote): what judges now, and the
// shutter. A fragment, no full stop. source: 'camera' | 'file'.
//   '야간 판정 중 · 셔터 1/120초'           (자동, from the camera's reading)
//   '야간 판정 중 · 화면으로 본 셔터 약 1/110초' (자동, from the frames)
//   '낮 판정 · 어두워지면 야간 판정으로 바꿉니다'  (자동, nothing known yet)
//   '야간 판정 켜 둠 · 셔터 1/120초', '야간 판정 꺼 둠 · 셔터 1/120초'
// The engine changes the detector only between balls: until it has, a new
// setting reads '… 바꾸는 중'.
export function nightNote(light, cam, setting, source = 'camera') {
  const L = light || {};
  const set = settingOf(light, setting);
  const sh = shutterOf(light, cam);
  const shutter = sh ? (sh.from === 'camera' ? `셔터 ${sh.text}` : `화면으로 본 셔터 ${sh.text}`) : '';
  let head;
  if (set === 'on') head = light && !L.night ? '야간 판정으로 바꾸는 중' : '야간 판정 켜 둠';
  else if (set === 'off') head = L.night ? '낮 판정으로 바꾸는 중' : '야간 판정 꺼 둠';
  else head = L.night ? '야간 판정 중' : '낮 판정';
  if (shutter) return `${head} · ${shutter}`;
  if (set === 'auto' && !L.night) return `${head} · ${source === 'file' ? '공이 번져 보이면' : '어두워지면'} 야간 판정으로 바꿉니다`;
  return head;
}

// What has been told: info ids this run, warnings' last times (ms), spoken
// lines' last times and those spoken this run. The app keeps one (newMemo),
// starts a new run with newRun and records what it showed with remember.
export const newMemo = () => ({ run: {}, shown: {}, said: {}, saidRun: {} });
export const newRun = (memo) => ({ ...memo, run: {}, saidRun: {} });
export function remember(memo, msgs, now) {
  for (const m of msgs) {
    if (m.text) {
      if (m.kind === 'info') memo.run[m.id] = true;
      else memo.shown[m.id] = now;
    }
    if (m.say) {
      memo.said[m.id] = now;
      memo.saidRun[m.id] = true;
    }
  }
  return memo;
}

// The messages for the light as it is now, after `prev` (the light at the
// last check, or null when this run has just begun):
//   S1  자동, night from the camera's reading (at [완료], or when the reading
//       comes): information, not spoken
//   S2  자동, night from the frames during play: information
//   S3  자동, back to day from the frames: information
//   S4  끔, and the shutter too slow for the day path: a warning, spoken
//   S5  any setting, the shutter too slow even for the night path: a
//       warning (spoken once per run)
//   S6  켬, and the light is plainly daylight: information
//   S7  자동 with nothing known: no message (the status line says so)
// ctx: { setting, cam (a fresh reading { shutter }, or null), source
// ('camera' | 'file'), fps (the frame rate asked for), now (ms), memo }.
// Returns [{ id, kind ('info' | 'warn'), text, say }]: text '' when only the
// words are due, say '' when nothing is to be said; at most one message per
// call is spoken (the next one at the next check; voice.notice says them in
// turn).
export function nightMessages(prev, light, ctx = {}) {
  if (!light) return [];
  const L = light, P = prev || null;
  const set = settingOf(light, ctx.setting);
  const memo = ctx.memo || newMemo();
  const now = ctx.now ?? 0;
  const file = ctx.source === 'file';
  const sh = shutterOf(L, ctx.cam);
  const par = sh ? `(${sh.text})` : '';
  const recent = (t) => t !== undefined && now - t < WARN_EVERY_MS;
  const out = [];
  let spoken = false;
  const add = (id, kind, text, say = '', sayOnce = false) => {
    const show = kind === 'info' ? !memo.run[id] : !recent(memo.shown[id]);
    const speak = !!say && !spoken && (sayOnce ? !memo.saidRun[id] : !recent(memo.said[id]));
    if (!show && !speak) return;
    if (speak) spoken = true;
    out.push({ id, kind, text: show ? text : '', say: speak ? say : '' });
  };
  // the warnings first: they ask the player to do something
  if (set === 'off' && L.slow) {
    add('S4', 'warn', `빛이 부족해 셔터가 느립니다${par}. 공이 번져서 판정이 안 될 수 있습니다. 판정 화면의 [야간 판정]을 [자동]이나 [켬]으로 바꾸세요.`,
      '공이 번져 보여요. 휴대폰에서 야간 판정을 켜 주세요');
  }
  // (too slow by the shutter in use, or by what the frames show while the
  // camera's reading still holds: the slower of the two)
  const est = sureEstimate(L);
  const estTooSlow = !L.tooSlow && est !== null && est > NIGHT_MAX_EXPOSURE;
  if (L.tooSlow || estTooSlow) {
    const fps = !file && Number(ctx.fps) === 30 ? ' 홈 화면의 [설정]에서 [프레임]을 60fps로 두면 셔터가 빨라질 수 있습니다.' : '';
    const p = estTooSlow ? `(화면으로 본 셔터 ${shutterText(est, { about: true })})` : par;
    add('S5', 'warn', `빛이 너무 부족해 셔터가 아주 느립니다${p}. 공이 길게 번져 야간 판정으로도 놓치는 공이 많을 수 있습니다.${fps}`,
      '빛이 너무 부족해서 판정이 잘 안 될 수 있어요', true);
  }
  if (set === 'auto' && !L.tooSlow && ((L.night && L.why === 'camera') || (L.slow && L.exposureFrom === 'camera'))) {
    const s = L.exposureFrom === 'camera' && L.exposure > 0 ? shutterText(L.exposure) : sh && sh.from === 'camera' ? sh.text : '';
    add('S1', 'info', `셔터가 ${s ? `${s}로 ` : ''}느려서 야간 판정으로 봅니다. 번진 공도 찾지만 밝은 낮보다 놓치는 공이 조금 많을 수 있습니다.`);
  }
  if (set === 'auto' && P && P.night === false && L.night && L.why === 'frames') {
    const f = sh && sh.from === 'frames' ? `(화면으로 본 셔터 ${sh.text})` : '';
    add('S2', 'info', `${file ? '공이 번져 보여' : '어두워져서'} 야간 판정으로 바꿨습니다${f}.`);
  }
  if (set === 'auto' && P && P.night === true && P.setting === 'auto' && L.night === false && L.why !== 'switch') {
    add('S3', 'info', file ? '공이 또렷해져 낮 판정으로 돌아왔습니다.' : '밝아져서 낮 판정으로 돌아왔습니다.');
  }
  // (never while the frames show a slow shutter: then a fast reading is
  // from when the camera started, and the light has changed since)
  if (set === 'on' && !(est !== null && est > DAY_MAX_EXPOSURE)) {
    const camFast = sh && sh.from === 'camera' && sh.s <= FAST_CAMERA;
    const framesDay = (!sh || sh.from !== 'camera') && est !== null && est <= FAST_FRAMES;
    if (camFast || framesDay) add('S6', 'info', `셔터가 빠릅니다${camFast ? par : ''}. 밝을 때는 [야간 판정]을 [자동]으로 두세요.`);
  }
  return out;
}

// For the analysis line (분석 보기): ' · 셔터 1/120초(카메라·시작 때) ·
// 야간(카메라) · 깜박임 ±6%·띠 16'. Empty when nothing is known.
const WHY = { camera: '카메라', frames: '화면', switch: '켬' };
export function debugLight(light, cam) {
  const parts = [];
  const sh = shutterOf(light, cam);
  if (sh) parts.push(sh.from === 'camera' ? `셔터 ${sh.text}(카메라·시작 때)` : `셔터 ${sh.text}(화면)`);
  if (light) {
    parts.push(light.night ? `야간(${WHY[light.why] || '켬'})` : '낮');
    const fl = light.flicker;
    if (fl && fl.level > 0) parts.push(`깜박임 ±${Math.round(fl.level * 100)}%${fl.bands ? `·띠 ${fl.bands}` : ''}`);
  }
  return parts.map((p) => ` · ${p}`).join('');
}

// The diagnostics line (분석 보기, camera only), so that one screenshot of
// the player's phone tells what the camera offers: the shutter range it
// reports (in 100 µs units), its exposure modes, its ISO range, the frame
// rate it states and the one processed, and how old the shutter reading is.
// o: { caps, stated, measured, cam ({ shutter, at }), raw (s, a value read
// but not used), state ('wait' | 'none' | 'stale' | 'read'), now (ms) }
export function diagLine({ caps = {}, stated = 0, measured = 0, cam = null, raw = null, state = 'wait', now = 0 } = {}) {
  const parts = [];
  const et = caps.exposureTime;
  parts.push(et && et.max > 0 ? `셔터 범위 ${shutterText(Math.max(et.min, 0.01) / 1e4)}~${shutterText(et.max / 1e4)}` : '셔터 범위 없음');
  if (Array.isArray(caps.exposureMode) && caps.exposureMode.length) parts.push(`노출 ${caps.exposureMode.join('·')}`);
  if (caps.iso && caps.iso.max > 0) parts.push(`ISO ${Math.round(caps.iso.min)}~${Math.round(caps.iso.max)}`);
  parts.push(`${stated > 0 ? Math.round(stated) : '-'}fps(카메라)·${measured > 0 ? Math.round(measured) : '-'}fps(처리)`);
  if (cam && cam.shutter > 0) parts.push(`셔터 읽은 지 ${Math.max(0, Math.round((now - cam.at) / 1000))}초`);
  else if (state === 'stale') parts.push(`셔터 ${raw > 0 ? shutterText(raw) : '-'} 새로 읽지 못해 안 씀`);
  else if (state === 'none') parts.push('셔터 알림 없음');
  else parts.push('셔터 읽기 전');
  return parts.join(' · ');
}
