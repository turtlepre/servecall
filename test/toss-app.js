// Toss mode's app parts in node (v3.3), no browser: the words and screen
// texts (src/tosswords.js), the tilt from the motion sensor (src/level.js)
// and the toss entry of the practice history (src/history.js).
//   node test/toss-app.js
// The words: the rounding table of the design, and a sweep of about 9 600
// heights, front/back distances and times plus 2 000 serves on which the
// spoken line and the card must give the same numbers; a text for every
// reason a serve, a drop or a tap can fail. The tilt: readings built from a
// pitch and a roll, and the gravity of the toss simulator's cameras, which
// must read in the engine's convention. The history: counts that come
// out exact when records are taken out again, the court-side flip (and a
// second flip, and one after [기록 지우기]), the set sentence, and the CSV,
// which without toss practice is byte for byte the file v3.2 wrote.
import {
  heightWords, heightText, frontWords, frontText, timeWords, fallText, tossLine, tossCard, UNMEASURED, unmeasuredText,
  DROP_PROMPT, newCalibMemo, calibMessages, LINE_FOUND, LINE_LOST, LINE_UNSEEN, DISAGREE, DROP_BETTER, NO_SENSOR, PITCH_FROM_DROPS,
  setupText, TAP_PROMPT, resumeText, RESUME_NO_LINE, tossAdvice, BUMP, COURT_SIDE_SAY, COURT_FLIPPED, BODY_CHECK, NOW_CLOCK,
  SIZE_CHANGED, SETUP_FLIPPED, REOPENED_SAY, LEVEL_NONE, LEVEL_WAIT, TILTED_SAY, SIDEWAYS, LANDSCAPE, ZOOM_TEXT, COVERAGE,
  YELLOW_NEAR, DIM_SHUTTER, slowText, lowFpsText, levelText, phoneGuard, courtSideText,
} from '../src/tosswords.js';
import { tiltOf, isIOS, LevelWatch, BumpWatch, NONE_MS } from '../src/level.js';
import {
  emptyEntry, countToss, count, tossMean, tossSd, sumEntries, dayKey, dayBefore, setSentence, historyCSV, buildHistory,
  countInto, emptyHistory, flipTosses, isHistory, daysOf, keyName,
} from '../src/history.js';
import { tossCamera, sensorFromCamera, gravityFromCamera } from './tosssim.js';

let failed = 0, passed = 0;
function check(name, cond, detail = '') {
  if (cond) passed++;
  else { failed++; console.error(`✗ ${name} ${detail}`); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ------------------------------------------------------------ the words --

// The rounding table (app-report §3.3, probe B).
{
  const table = [
    [heightWords, 2.05, '2미터 10'], [heightWords, 2.149, '2미터 10'], [heightWords, 2.15, '2미터 20'],
    [heightWords, 3.04, '3미터'], [heightWords, 3.05, '3미터 10'], [heightWords, 0.9, '90센티'],
    [heightText, 2.149, '2.1m'], [heightText, 3.04, '3.0m'],
    [frontWords, 0.024, '라인 위'], [frontWords, -0.024, '라인 위'], [frontWords, 0.025, '앞으로 5센티'],
    [frontWords, 0.974, '앞으로 95센티'], [frontWords, 0.976, '앞으로 1미터'], [frontWords, 0.995, '앞으로 1미터'],
    [frontWords, 1.26, '앞으로 1미터 30'], [frontWords, -0.12, '뒤로 10센티'],
    [frontText, 0.2, '앞 20cm'], [frontText, -0.1, '뒤 10cm'], [frontText, 1.26, '앞 1.3m'], [frontText, 0.995, '앞 1.0m'], [frontText, 0.01, '라인 위'],
    [timeWords, 0.024, '정점에서'], [timeWords, -0.024, '정점에서'], [timeWords, 0.025, '정점 지나 0.05초'],
    [timeWords, 0.1, '정점 지나 0.1초'], [timeWords, 0.125, '정점 지나 0.15초'], [timeWords, -0.08, '정점 전 0.1초'],
    [fallText, 0.25, '정점보다 25cm 아래'], [fallText, 0.024, '정점 높이'], [fallText, 0.026, '정점보다 5cm 아래'], [fallText, -0.05, '정점보다 5cm 위'],
  ];
  for (const [f, x, want] of table) check(`${f.name}(${x})`, f(x) === want, `"${f(x)}" (expected "${want}")`);
  const hit = { type: 'toss', kind: 'hit', apex: { t: 1, Z: 2.9, Y: 0.1 }, contact: { t: 1.1, Z: 2.65, Y: 0.2 }, dt: 0.1, fall: 0.25, toss: 1.4, release: { how: 'kink' } };
  check('hit line', tossLine(hit) === '토스 2미터 90, 앞으로 20센티, 정점 지나 0.1초', tossLine(hit));
  check('hit card', same(tossCard(hit), { big: '2.9m', line: '앞 20cm · 정점 지나 0.1초', small: '타점 2.7m (정점보다 25cm 아래) · 토스 높이(약) 1.4m' }), JSON.stringify(tossCard(hit)));
  check('hit card without a kink release says no toss height', !tossCard({ ...hit, release: { how: 'hand' } }).small.includes('토스 높이'));
  const caught = { type: 'toss', kind: 'catch', apex: { t: 1, Z: 2.6, Y: -0.1 }, contact: null };
  check('catch line', tossLine(caught) === '토스 2미터 60, 뒤로 10센티, 잡았어요', tossLine(caught));
  check('catch card', same(tossCard(caught), { big: '2.6m', line: '뒤 10cm · 잡음', small: '' }), JSON.stringify(tossCard(caught)));
  check('drop line', tossLine({ ...caught, kind: 'drop', apex: { t: 1, Z: 2.9, Y: 0.3 } }) === '토스 2미터 90, 앞으로 30센티, 안 쳤어요');
  check('unknown end line', tossLine({ ...caught, kind: 'unknown', apex: { t: 1, Z: 2.9, Y: 0.2 } }) === '토스 2미터 90, 앞으로 20센티');
  check('a hit without a contact is said where the apex was', tossLine({ ...hit, contact: null }) === '토스 2미터 90, 앞으로 10센티');
  check('unmeasured line', tossLine({ type: 'toss-unmeasured', why: 'hidden' }) === '못 쟀어요');
}

// The same numbers on the screen and in the voice. Words and texts are read
// back into whole decimetres (heights) and signed centimetres (front/back);
// a sweep over the values and over whole serves.
const dmOfWords = (s) => {
  let m = s.match(/^(\d+)센티$/);
  if (m) return Number(m[1]) / 10;
  m = s.match(/^(\d+)미터(?: (\d+))?$/);
  return m ? Number(m[1]) * 10 + (m[2] ? Number(m[2]) / 10 : 0) : NaN;
};
const dmOfText = (s) => { const m = s.match(/^(\d+\.\d)m$/); return m ? Math.round(Number(m[1]) * 10) : NaN; };
const cmOfWords = (s) => {
  if (s === '라인 위') return 0;
  const m = s.match(/^(앞으로|뒤로) (?:(\d+)센티|(\d+)미터(?: (\d+))?)$/);
  if (!m) return NaN;
  const cm = m[2] ? Number(m[2]) : Number(m[3]) * 100 + (m[4] ? Number(m[4]) : 0);
  return m[1] === '앞으로' ? cm : -cm;
};
const cmOfText = (s) => {
  if (s === '라인 위') return 0;
  const m = s.match(/^(앞|뒤) (\d+(?:\.\d)?)(cm|m)$/);
  if (!m) return NaN;
  const cm = m[3] === 'm' ? Math.round(Number(m[2]) * 100) : Number(m[2]);
  return m[1] === '앞' ? cm : -cm;
};
{
  let values = 0, off = 0;
  const bad = [];
  const disagree = (what) => { off++; if (bad.length < 5) bad.push(what); };
  for (let i = 500; i <= 4500; i++) {
    const m = i / 1000;
    values++;
    if (!(dmOfWords(heightWords(m)) === dmOfText(heightText(m)))) disagree(`height ${m}: ${heightWords(m)} / ${heightText(m)}`);
  }
  for (let i = -2000; i <= 2000; i++) {
    const y = i / 1000;
    values++;
    const w = cmOfWords(frontWords(y)), t = cmOfText(frontText(y));
    if (!(w === t) || !Number.isFinite(w)) disagree(`front ${y}: ${frontWords(y)} / ${frontText(y)}`);
  }
  for (let i = -800; i <= 800; i++) {
    const dt = i / 2000;
    values++;
    const card = tossCard({ type: 'toss', kind: 'hit', apex: { t: 0, Z: 3, Y: 0 }, contact: { t: dt, Z: 2.8, Y: 0 }, dt, fall: 0.2 });
    if (!card.line.endsWith(` · ${timeWords(dt)}`) || !/^정점(에서| 지나 \d\.\d\d?초| 전 \d\.\d\d?초)$/.test(timeWords(dt))) disagree(`time ${dt}: ${timeWords(dt)} / ${card.line}`);
  }
  // whole serves (seeded)
  let s = 12345;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  for (let i = 0; i < 2000; i++) {
    const Z = 1.5 + 3 * rnd(), Y = -1.6 + 3.2 * rnd(), cY = -1.6 + 3.2 * rnd(), dt = -0.3 + 0.6 * rnd(), kind = ['hit', 'catch', 'drop', 'unknown'][i % 4];
    const ev = { type: 'toss', kind, apex: { t: 1, Z, Y }, contact: kind === 'hit' ? { t: 1 + dt, Z: Z - 0.3, Y: cY } : null, dt: kind === 'hit' ? dt : null };
    values++;
    const line = tossLine(ev), card = tossCard(ev);
    const parts = line.replace(/^토스 /, '').split(', ');
    const front = kind === 'hit' ? card.line.split(' · ')[0] : card.line.replace(/ · (잡음|안 침)$/, '');
    if (dmOfWords(parts[0]) !== dmOfText(card.big) || cmOfWords(parts[1]) !== cmOfText(front)) disagree(`serve ${line} / ${card.big} ${card.line}`);
    if (kind === 'hit' && parts[2] !== card.line.split(' · ')[1]) disagree(`serve time ${line} / ${card.line}`);
  }
  check(`screen and voice agree on ${values} values`, off === 0, `${off} disagree: ${bad.join(' | ')}`);
  check('the sweep covers at least 9 363 values', values >= 9363, String(values));
}

// --------------------------------------------------------- why it failed --

const SENTENCE = /(니다|세요)\.$/;
const SAID = /^[^0-9()[\]]+$/;
// A serve not measured: a text for every reason of the engine's contract
// (E6) but 'height' (the drop prompt, not stored), and its card.
{
  const WHYS = ['hidden', 'out', 'short', 'fit', 'sideways', 'far', 'tilt', 'clock', 'dark', 'moved'];
  for (const why of WHYS) {
    const own = Object.prototype.hasOwnProperty.call(UNMEASURED, why);
    check(`unmeasured '${why}' has its own text`, own && unmeasuredText(why) !== UNMEASURED.other.text && SENTENCE.test(unmeasuredText(why)), unmeasuredText(why));
    const card = tossCard({ type: 'toss-unmeasured', why });
    check(`unmeasured '${why}' card`, card.big === '—' && card.line === `못 쟀습니다: ${unmeasuredText(why)}`, JSON.stringify(card));
    const adv = UNMEASURED[why]?.advice;
    if (adv) check(`advice for '${why}' is said without digits`, SAID.test(adv), adv);
  }
  check('unmeasured "height" shows the drop prompt', same(tossCard({ type: 'toss-unmeasured', why: 'height' }), { big: '준비', line: DROP_PROMPT.text, small: '' }));
  check('an unknown reason still has a text', tossCard({ type: 'toss-unmeasured', why: 'zzz' }).line === `못 쟀습니다: ${UNMEASURED.other.text}`);
  // advice after 3 of the last 5, then not again for 5 minutes
  const memo = {};
  check('no advice after 2 of 5', tossAdvice(['hidden', 'fit', 'hidden'], memo, 0) === null);
  const a = tossAdvice(['hidden', 'fit', 'hidden', 'short', 'hidden'], memo, 1000);
  check('advice after 3 of 5', !!a && a.id === 'hidden' && a.say === UNMEASURED.hidden.advice, JSON.stringify(a));
  check('advice not repeated within 5 minutes', tossAdvice(['hidden', 'hidden', 'hidden'], memo, 1000 + 60000) === null);
  check('advice again after 5 minutes', !!tossAdvice(['hidden', 'hidden', 'hidden'], memo, 1000 + 300001));
  // a serve to the side while the camera height is in doubt: the height is
  // asked about at once, then not again for 5 minutes (nor the toss)
  const typed = { Hc: 0.9, hcFrom: 'entered', hcDoubt: true }, m = {};
  const h = tossAdvice(['sideways'], m, 1000, typed);
  check('sideways with a typed height in doubt: that height', !!h && h.id === 'height' && h.text === '입력한 렌즈 높이(90cm)가 맞는지 확인하세요. 공 하나를 떨어뜨리면 카메라 높이를 직접 잽니다.', JSON.stringify(h));
  check('... not repeated within 5 minutes, nor is the toss blamed', tossAdvice(['sideways', 'sideways', 'sideways'], m, 1000 + 60000, typed) === null && tossAdvice(['sideways'], m, 1000 + 300001, typed)?.id === 'height');
  const p = tossAdvice(['sideways'], {}, 0, { Hc: 1.5, hcFrom: 'prior', hcDoubt: true });
  check('sideways with the last set-up\'s height in doubt', p?.text === '카메라 높이가 지난번(1.50m)과 다를 수 있습니다. 공 하나를 떨어뜨리면 다시 잽니다.', JSON.stringify(p));
  for (const x of [h, p]) check('the height advice is said without digits', !!x && SAID.test(x.say) && SENTENCE.test(x.text), x?.say);
  const side = ['sideways', 'sideways', 'sideways'];
  check('a height that a toss bore out, or a measured one: the usual advice', [{ ...typed, hcDoubt: false }, { Hc: 1.5, hcFrom: 'drop', hcDoubt: true }, null].every((c) => tossAdvice(['sideways'], {}, 0, c) === null && tossAdvice(side, {}, 0, c)?.id === 'sideways'));
  check('other reasons do not ask about the height', tossAdvice(['hidden'], {}, 0, typed) === null && tossAdvice(['hidden', 'hidden', 'hidden'], {}, 0, typed)?.id === 'hidden');
}

// The camera-height messages: every toss-calib `why` (E6: far, fit, tilt for
// a drop that could not calibrate; disagree; moved for the line watch).
{
  const calib = (ev, memo = newCalibMemo(), ctx = {}) => calibMessages({ type: 'toss-calib', t: 5, ok: true, Hc: 1.52, sdHc: 0.01, pitch: 0, pitchFrom: 'sensor', roll: 0, rollFrom: 'sensor', from: 'drop', n: 1, prev: null, why: null, ...ev }, memo, ctx);
  for (const why of ['far', 'fit', 'tilt']) {
    const said = calib({ ok: false, why, Hc: null }, newCalibMemo(), { waiting: true });
    check(`drop failed '${why}': its text, said while waiting`, said.length === 1 && said[0].id === `fail.${why}` && SENTENCE.test(said[0].text) && SAID.test(said[0].say || ''), JSON.stringify(said));
    const quiet = calib({ ok: false, why, Hc: null }, newCalibMemo(), { waiting: false });
    check(`drop failed '${why}': shown, not said, when not waiting`, quiet.length === 1 && quiet[0].say === null);
  }
  const dis = calib({ n: 2, why: 'disagree', prev: { Hc: 1.52, from: 'drop' } });
  check('disagree: its toast', dis.some((m) => m.id === 'disagree' && m.text === DISAGREE && m.how === 'toast'), JSON.stringify(dis));
  const found = calib({ from: 'line', why: 'moved' });
  check('line watch followed: the toast', found.length === 1 && found[0].text === LINE_FOUND && found[0].how === 'toast');
  const lost = calib({ from: 'line', ok: false, why: 'moved' });
  check('line watch stopped: the stop notice', lost.length === 1 && lost[0].text === LINE_LOST.text && lost[0].how === 'stop' && SAID.test(lost[0].say));
  const unseen = calib({ from: 'line', why: 'unseen' });
  check('line not seen for a while: a toast, said between calls', same(unseen, [{ id: 'lineUnseen', text: '베이스라인이 보이지 않아 폰이 움직였는지 알 수 없습니다. 폰을 건드렸으면 [다시 맞추기]를 누르세요.',
    say: '베이스라인이 안 보여요. 폰을 건드렸으면 다시 맞춰 주세요', how: 'notice' }]), JSON.stringify(unseen));
  const first = calib({});
  check('first measured height: toast and voice', first.length === 1 && first[0].text === '카메라 높이 1.52m를 쟀습니다(떨어뜨린 공). 이제 서브하세요.' && first[0].say === '카메라 높이를 쟀어요. 이제 서브하세요', JSON.stringify(first));
  const memo = newCalibMemo();
  check('entered: the card line once', same(calib({ from: 'entered', Hc: 1.5 }, memo).map((m) => m.text), [DROP_BETTER]) && calib({ from: 'entered', Hc: 1.5 }, memo).length === 0);
  check('entered then a drop 6 cm off', calib({ Hc: 1.56, prev: { Hc: 1.5, from: 'entered' } })[0].text === '입력한 렌즈 높이(150cm)와 잰 카메라 높이(1.56m)가 다릅니다. 잰 값을 씁니다.');
  check('entered then a drop 4 cm off: the measured text', calib({ Hc: 1.54, prev: { Hc: 1.5, from: 'entered' } })[0].text.startsWith('카메라 높이 1.54m를 쟀습니다'));
  check('prior then a drop 4 cm off', calib({ Hc: 1.54, prev: { Hc: 1.5, from: 'prior' } })[0].text === '카메라 높이가 지난번과 달라 새로 잰 값(1.54m)을 씁니다.');
  check('a later drop that moved Hc by 2 cm says nothing', calib({ n: 3, Hc: 1.54, prev: { Hc: 1.52, from: 'drop' } }).length === 0);
  check('a later drop that moved Hc by 4 cm: a toast, not said', same(calib({ n: 3, Hc: 1.56, prev: { Hc: 1.52, from: 'drop' } }).map((m) => [m.how, m.say]), [['toast', null]]));
  const m2 = newCalibMemo();
  const noSensor = calib({ pitchFrom: 'assumed' }, m2);
  check('no sensor: the camera advice once', noSensor.some((m) => m.text === NO_SENSOR.camera.text && m.how === 'notice') && !calib({ n: 2, pitchFrom: 'assumed' }, m2).some((m) => m.id === 'noSensor'));
  check('then the pitch from two drops', calib({ n: 2, pitchFrom: 'drops', prev: { Hc: 1.52, from: 'drop' } }, m2).some((m) => m.text === PITCH_FROM_DROPS.text));
  check('no sensor in a file: the file text, not said', calib({ pitchFrom: 'assumed' }, newCalibMemo(), { file: true }).some((m) => m.text === NO_SENSOR.file.text && m.say === null));
}

// The set-up screen: a text for every result of setup() (E6: why null,
// noLine, offPicture, size).
{
  const texts = {
    none: setupText(null),
    offPicture: setupText({ ok: false, line: null, from: null, need: null, why: 'offPicture' }),
    size: setupText({ ok: false, line: null, from: null, need: null, why: 'size' }),
    noLine: setupText({ ok: true, line: [], from: 'one-tap', need: 'tap2', why: 'noLine' }),
    taps: setupText({ ok: true, line: [], from: 'taps', need: null, why: null }),
    snap: setupText({ ok: true, line: [], from: 'snap', need: null, why: null }),
  };
  check('set-up texts: one for each result', new Set(Object.values(texts)).size === 6 && texts.none === TAP_PROMPT, JSON.stringify(texts));
  for (const [k, t] of Object.entries(texts)) check(`set-up text '${k}' is a sentence`, SENTENCE.test(t), t);
  check('resume text names the height', resumeText(1.5).includes('1.50m') && SENTENCE.test(resumeText(1.5)) && SENTENCE.test(RESUME_NO_LINE));
}

// Screen sentences end in 니다. or 세요.; what is said has no digits or brackets.
{
  const shown = [BUMP.text, LINE_LOST.text, LINE_UNSEEN.text, LINE_FOUND, DISAGREE, DROP_BETTER, DROP_PROMPT.text, PITCH_FROM_DROPS.text, NO_SENSOR.camera.text,
    NO_SENSOR.file.text, COURT_FLIPPED, BODY_CHECK.text, NOW_CLOCK.text, SIZE_CHANGED.kept, SIZE_CHANGED.flipped, SETUP_FLIPPED, LEVEL_NONE,
    LEVEL_WAIT, SIDEWAYS.browser.text, SIDEWAYS.locked.text, SIDEWAYS.refused.text, LANDSCAPE.camera, LANDSCAPE.file, ZOOM_TEXT,
    COVERAGE.judge(), COVERAGE.setup(), YELLOW_NEAR.text, DIM_SHUTTER, slowText(20), lowFpsText(24), courtSideText(1), courtSideText(-1),
    levelText({ pitch: 0.5, roll: 0 }).text, levelText({ pitch: 2, roll: 0 }).text, levelText({ pitch: 0, roll: -5 }).text];
  const notSentence = shown.filter((t) => !SENTENCE.test(t));
  check('screen texts are sentences', !notSentence.length, notSentence.join(' | '));
  const said = [BUMP.say, LINE_LOST.say, LINE_UNSEEN.say, DROP_PROMPT.say, PITCH_FROM_DROPS.say, NO_SENSOR.camera.say, COURT_SIDE_SAY, BODY_CHECK.say,
    NOW_CLOCK.say, SIZE_CHANGED.say, REOPENED_SAY, TILTED_SAY, SIDEWAYS.browser.say, SIDEWAYS.locked.say, SIDEWAYS.refused.say,
    LANDSCAPE.say, COVERAGE.say, YELLOW_NEAR.say];
  const withDigits = said.filter((t) => !SAID.test(t));
  check('spoken texts have no digits or brackets', !withDigits.length, withDigits.join(' | '));
  // the coverage texts name a lens height that was typed, and no other
  const typed = { Hc: 1.1, hcFrom: 'entered' };
  check('coverage texts: a typed lens height is asked about first', COVERAGE.setup(typed) === '토스 꼭대기가 화면 위로 나갈 수 있습니다. 입력한 렌즈 높이(110cm)가 맞는지 먼저 확인하세요. 맞으면 폰을 수평 그대로 두고 조금 더 멀리 옮기세요. 옮긴 뒤 베이스라인을 다시 누르세요.'
    && COVERAGE.judge(typed).includes('입력한 렌즈 높이(110cm)') && SENTENCE.test(COVERAGE.judge(typed)) && COVERAGE.judge(typed).endsWith('[다시 맞추기]를 누르세요.'), COVERAGE.setup(typed));
  check('coverage texts: without one the phone is to move', COVERAGE.setup({ Hc: 1.1, hcFrom: 'prior' }) === COVERAGE.setup() && COVERAGE.judge({ Hc: 1.1, hcFrom: 'drop' }) === COVERAGE.judge()
    && COVERAGE.setup() === '토스 꼭대기가 화면 위로 나갈 수 있습니다. 폰을 수평 그대로 두고 조금 더 멀리 옮기세요. 옮긴 뒤 베이스라인을 다시 누르세요.');
  check('the sideways text with the lock held', SIDEWAYS.locked.text === '화면이 옆으로 누워 있습니다. 폰을 세로로 세우세요.');
  check('phone guard order', phoneGuard({ standalone: true, lock: 'refused', landscape: true }) === 'refused' && phoneGuard({ sideways: true }) === 'browser'
    && phoneGuard({ standalone: true, lock: 'held', sideways: true }) === 'locked' && phoneGuard({ landscape: true }) === 'landscape' && phoneGuard({}) === null);
}

// ------------------------------------------------------------ the level --

// tiltOf (app-report §5.6, probe C cases). A reading built from a pitch and
// roll at a screen angle must give them back.
{
  const G = 9.81, rad = Math.PI / 180;
  const reading = (pitch, roll, angle) => {
    const th = angle * rad, V = [Math.sin(th), Math.cos(th)], R = [Math.cos(th), -Math.sin(th)];
    const c = Math.cos(pitch * rad), cr = Math.cos(roll * rad), sr = Math.sin(roll * rad);
    return { x: G * c * (cr * V[0] + sr * R[0]), y: G * c * (cr * V[1] + sr * R[1]), z: -G * Math.sin(pitch * rad) };
  };
  const level = tiltOf({ x: 0, y: G, z: 0 }, 0);
  check('level portrait is 0/0', !!level && Math.abs(level.pitch) < 1e-12 && Math.abs(level.roll) < 1e-12 && level.sideways === false, JSON.stringify(level));
  for (const [p, r, a] of [[0.2, 2, 0], [-0.2, 2, 0], [0.2, 2, 90], [-0.2, 2, 90], [0.5, -0.3, 90], [3, 1, 270]]) {
    const t = tiltOf(reading(p, r, a), a);
    check(`pitch ${p} roll ${r} at angle ${a} is exact`, !!t && Math.abs(t.pitch - p) < 1e-9 && Math.abs(t.roll - r) < 1e-9 && !t.sideways, JSON.stringify(t));
  }
  check('back tilted up gives + pitch', tiltOf({ x: 0, y: G * Math.cos(rad), z: -G * Math.sin(rad) }, 0).pitch > 0.99);
  // The engine takes the reading in the convention its simulator's cameras are
  // checked with: the gravity a phone in such a pose reads, upright and lying
  // at both screen angles, must come out of tiltOf as that camera's reading.
  let worst = 0, poses = 0, flagged = 0;
  for (const [preset, angle] of [['REC', 0], ['LEFTY', 0], ['LAND', 90], ['LAND', 270]]) {
    for (const [pitch, roll] of [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2], [2, -2], [-2, 2]]) {
      const cam = tossCamera({ preset, pitch, roll }), want = sensorFromCamera(cam), t = tiltOf(gravityFromCamera(cam, angle), angle);
      poses++;
      if (!t || t.sideways) { flagged++; continue; }
      worst = Math.max(worst, Math.abs(t.pitch - want.pitch), Math.abs(t.roll - want.roll));
    }
  }
  check(`the simulator's cameras (${poses} poses) read as sensorFromCamera within 0.01 degree`, poses === 28 && flagged === 0 && worst <= 0.01, `worst ${worst}, ${flagged} null or sideways`);
  // ... and the reading is what the picture shows: a pole seen at the picture's
  // middle leans by roll, + to the right, and the horizon lies pitch below it.
  const shown = [[2, 2], [-2, 2], [2, -2]].map(([pitch, roll]) => {
    const cam = tossCamera({ preset: 'REC', pitch, roll }), up = tossCamera({ preset: 'REC', pitch }), want = sensorFromCamera(cam);
    const foot = cam.C.map((v, i) => v + 4.5 * cam.fwd[i]), a = cam.project(foot), b = cam.project([foot[0], foot[1], foot[2] + 0.01]);
    const far = up.project([up.C[0] + 1e6 * up.fwd[0], up.C[1] + 1e6 * up.fwd[1], up.C[2]]);
    return Math.max(Math.abs(Math.atan2(b[0] - a[0], a[1] - b[1]) / rad - want.roll), Math.abs(Math.atan((far[1] - up.cy) / up.f) / rad - want.pitch));
  });
  check('sensorFromCamera is what the picture shows, within 0.01 degree', shown.every((v) => v <= 0.01), shown.join(', '));
  check('a phone lying at angle 90 in a page held upright is sideways', tiltOf(gravityFromCamera(tossCamera({ preset: 'LAND' }), 90), 0)?.sideways === true);
  const side = tiltOf({ x: G, y: 0, z: 0 }, 0);
  check('sideways is flagged', !!side && side.sideways === true, JSON.stringify(side));
  // An iPhone reports the opposite sign (flat, screen up: z = -9.81). Told that
  // it is one, the same poses come out the same; on Android a phone standing on
  // its head stays upside down (the level is red and no tap is taken).
  const neg = (g) => ({ x: -g.x, y: -g.y, z: -g.z });
  const iosOff = [[0.4, 0.6, 0], [3, -2, 0], [-2, 1, 90], [2, 2, 270]].filter(([p, r, a]) => [neg(reading(p, r, a)), reading(p, r, a)].some((g) => {
    const t = tiltOf(g, a, true);
    return !t || t.sideways || Math.abs(t.pitch - p) > 1e-9 || Math.abs(t.roll - r) > 1e-9;
  }));
  check('an iPhone\'s readings (the opposite sign) give the same tilt', !iosOff.length, JSON.stringify(iosOff));
  check('an iPhone on its side is sideways', tiltOf(neg({ x: G, y: 0, z: 0 }), 0, true)?.sideways === true);
  check('elsewhere such a reading is a phone upside down', Math.abs(tiltOf(neg(reading(0.4, 0.6, 0)), 0).roll) > 179);
  const UA = { iPhone: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1', platform: 'iPhone', maxTouchPoints: 5 },
    iPad: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 5 },
    Mac: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15', platform: 'MacIntel', maxTouchPoints: 0 },
    Android: { userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36', platform: 'Linux armv81', maxTouchPoints: 5 } };
  check('iPhone and iPad are told from a Mac and an Android phone', isIOS(UA.iPhone) && isIOS(UA.iPad) && !isIOS(UA.Mac) && !isIOS(UA.Android) && !isIOS({}) && !isIOS(null), Object.entries(UA).map(([k, v]) => `${k} ${isIOS(v)}`).join(', '));
  const wi = new LevelWatch({ now: () => 0, wall: () => 1e12, angle: () => 0, ios: true });
  wi.start(null);
  wi.onMotion({ accelerationIncludingGravity: neg(reading(0.4, 0.6, 0)) });
  check('the watch on an iPhone', Math.abs(wi.mean().pitch - 0.4) < 1e-9 && Math.abs(wi.mean().roll - 0.6) < 1e-9, JSON.stringify(wi.mean()));
  check('landscape at angle 90 is not sideways', tiltOf({ x: G, y: 0, z: 0 }, 90)?.sideways === false);
  check('null fields give null', tiltOf({ x: null, y: G, z: 0 }) === null && tiltOf(null) === null && tiltOf({ x: 0, y: G }) === null);
  check('|g| out of range gives null', tiltOf({ x: 0, y: 6.9, z: 0 }) === null && tiltOf({ x: 0, y: 12.6, z: 0 }) === null && !!tiltOf({ x: 0, y: 7.1, z: 0 }));
  // the watch: the mean of the last second, 'none' after 1.5 s without one
  let now = 0;
  const w = new LevelWatch({ now: () => now, wall: () => 1e12 + now, angle: () => 0 });
  w.start(null);
  check('level waits at first', w.state().status === 'wait');
  now = NONE_MS;
  check("no reading for 1.5 s: 'none'", w.state().status === 'none');
  for (let i = 0; i < 30; i++) { now += 20; w.push(reading(i % 2 ? 0.4 : 0.6, 0, 0), 0); }
  const st = w.state();
  check('level mean of the readings', st.status === 'ok' && Math.abs(st.pitch - 0.5) < 1e-9 && st.n === 30, JSON.stringify(st));
  now += 2000;
  check('old readings drop out of the mean', w.mean() === null);
  w.stop();
  check('stopped', w.state().status === 'off');
  // a bump: more than 1 degree, held 2 s, once
  const b = new BumpWatch({ pitch: 0, roll: 0 });
  check('bump: 0.9 degree is not one', !b.step({ pitch: 0.9, roll: 0 }, 0) && !b.step({ pitch: 0.9, roll: 0 }, 5000));
  check('bump: held 1.9 s is not one', !b.step({ pitch: 1.5, roll: 0 }, 6000) && !b.step({ pitch: 1.5, roll: 0 }, 7900));
  check('bump: held 2 s is one, once', b.step({ pitch: 1.5, roll: 0 }, 8000) && !b.step({ pitch: 1.5, roll: 0 }, 12000));
}

// ---------------------------------------------------------- the history --

const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();
const tossRec = (t, kind, apex, apexY, hit = null) => ({
  at: t, mode: 'toss', kind, apex, apexY,
  contact: hit ? hit.contact : null, contactY: hit ? hit.contactY : null, dt: hit ? hit.dt : null, fall: hit ? apex - hit.contact : null, toss: hit ? hit.toss ?? null : null,
});
const RECS = [
  tossRec(at(8, 9), 'hit', 293, 21, { contact: 266, contactY: 25, dt: 100, toss: 140 }),
  tossRec(at(8, 9, 1), 'hit', 301, -4, { contact: 270, contactY: 12, dt: 150 }),
  tossRec(at(8, 9, 2), 'catch', 270, -10),
  { at: at(8, 9, 3), mode: 'toss', unsure: true, why: 'hidden' },
  tossRec(at(9, 18), 'drop', 300, 20),
  tossRec(at(9, 18, 1), 'hit', 280, 5, { contact: 262, contactY: 5, dt: 0 }),
  tossRec(at(9, 18, 2), 'hit', 288, 30, { contact: 259, contactY: 33, dt: -50, toss: 150 }),
  tossRec(at(9, 18, 3), 'unknown', 290, 15),
];
const clone = (x) => JSON.parse(JSON.stringify(x));

{
  // countToss: in and out again, exactly
  const e = emptyEntry('toss');
  for (const r of RECS) countToss(e, r);
  check('toss entry counts', e.n === 7 && e.unsure === 1 && e.hits === 4 && e.catches === 1 && e.drops === 1 && e.contactN === 4 && e.tossN === 2, JSON.stringify(e));
  check('toss mean apex (cm)', tossMean(e, 'apex') === (293 + 301 + 270 + 300 + 280 + 288 + 290) / 7);
  check('toss mean dt (ms)', tossMean(e, 'dt') === (100 + 150 + 0 - 50) / 4);
  const ys = [25, 12, 5, 33], m = ys.reduce((a, b) => a + b) / 4;
  check('toss sd contactY (n - 1)', Math.abs(tossSd(e, 'contactY') - Math.sqrt(ys.reduce((a, y) => a + (y - m) ** 2, 0) / 3)) < 1e-9);
  check('sd needs two', tossSd({ ...emptyEntry('toss'), n: 1, apexS: 290, apexQ: 290 * 290 }, 'apex') === null);
  for (const r of RECS.slice().reverse()) count(e, r, -1);
  check('records taken out again leave an empty entry', same(e, emptyEntry('toss')), JSON.stringify(e));
  // sumEntries
  const a = emptyEntry('toss'), b = emptyEntry('toss'), all = emptyEntry('toss');
  RECS.slice(0, 4).forEach((r) => countToss(a, r));
  RECS.slice(4).forEach((r) => countToss(b, r));
  RECS.forEach((r) => countToss(all, r));
  check('sumEntries adds toss entries up', same(sumEntries([a, b], 'toss'), all));
  // the history: a day per record, dayBefore
  const h = buildHistory(RECS);
  check('toss entries by day', h.days[dayKey(at(8, 9))].toss.n === 3 && h.days[dayKey(at(9, 18))].toss.n === 4 && keyName('toss') === '토스');
  check('dayBefore for toss', dayBefore(h, 'toss', dayKey(at(9, 18)))?.day === dayKey(at(8, 9)) && dayBefore(h, 'toss', dayKey(at(8, 9))) === null);
  check('daysOf toss', same(daysOf(h, 'toss').map((x) => x.day), [dayKey(at(8, 9)), dayKey(at(9, 18))]));
  // a toss record never counts as a serve
  check('toss records stay out of the serve entry', !h.days[dayKey(at(8, 9))].serve);
}

// The court-side flip: the history after a flip is the one the flipped
// records give; a second flip gives back the first; after [기록 지우기]
// the records it took out stay out.
{
  const recs = clone(RECS);
  const h = buildHistory(recs);
  const before = clone(h);
  const since = RECS[5].at; // [완료] before the second day's records
  const turned = recs.filter((r) => r.at >= since);
  const run = emptyEntry('toss');
  turned.forEach((r) => countToss(run, r));
  flipTosses(h, turned, 0, (r, sign) => count(run, r, sign));
  check('flip: history equals the flipped records\'', same(h, buildHistory(recs)), JSON.stringify(h.days));
  check('flip: front/back turned round', recs[5].apexY === -5 && recs[6].contactY === -33 && recs[0].apexY === 21);
  check('flip: the run entry too', tossMean(run, 'contactY') === (-5 - 33) / 2 && run.n === 3, JSON.stringify(run));
  flipTosses(h, turned, 0, (r, sign) => count(run, r, sign));
  check('second flip: back to the first', same(h, before) && same(recs, RECS), JSON.stringify(h.days));
  // [기록 지우기] on the second day after its first two records
  const cleared = clone(RECS);
  const clearAt = cleared[6].at - 1;
  const hc = buildHistory(cleared, { toss: clearAt });
  const later = cleared.filter((r) => r.at >= cleared[4].at);
  flipTosses(hc, later, clearAt);
  check('flip after [기록 지우기]: cleared records stay out', same(hc, buildHistory(cleared, { toss: clearAt })) && hc.days[dayKey(clearAt)].toss.n === 2, JSON.stringify(hc.days[dayKey(clearAt)]));
  check('flip after [기록 지우기]: the cleared records are turned in the store', cleared[4].apexY === -20 && cleared[5].apexY === -5);
  const zero = { at: at(9, 20), mode: 'toss', kind: 'catch', apex: 280, apexY: 0, contact: null, contactY: null, dt: null, fall: null, toss: null };
  flipTosses(emptyHistory(), [zero]);
  check('flip: a zero stays +0', Object.is(zero.apexY, 0) && zero.contactY === null);
}

// The set sentence.
{
  const e = emptyEntry('toss');
  check('set sentence, n = 0', setSentence('toss', e) === '이번 세트 토스 0개', setSentence('toss', e));
  countToss(e, { unsure: true, why: 'fit' });
  check('set sentence, only unmeasured', setSentence('toss', e) === '이번 세트 토스 1개, 못 잰 것 1개', setSentence('toss', e));
  const one = emptyEntry('toss');
  countToss(one, RECS[2]);
  check('set sentence, n = 1 (no sd), no hit', setSentence('toss', one) === '이번 세트 토스 1개, 평균 2미터 70, 정점 뒤로 평균 10센티', setSentence('toss', one));
  const hits = emptyEntry('toss');
  RECS.forEach((r) => countToss(hits, r));
  const sd = Math.round(tossSd(hits, 'apex'));
  check('set sentence with hits', setSentence('toss', hits) === `이번 세트 토스 8개, 못 잰 것 1개, 평균 2미터 90, 편차 ${sd}센티, 앞으로 평균 20센티`, setSentence('toss', hits));
  const noHit = emptyEntry('toss');
  [RECS[2], RECS[4], RECS[7]].forEach((r) => countToss(noHit, r));
  check('set sentence without hits', setSentence('toss', noHit) === `이번 세트 토스 3개, 평균 2미터 90, 편차 ${Math.round(tossSd(noHit, 'apex'))}센티, 정점 앞으로 평균 10센티`, setSentence('toss', noHit));
  check('set sentence has no brackets', !/[()[\]]/.test(setSentence('toss', hits)));
}

// The CSV: without toss practice byte for byte as v3.2 wrote it (the file
// below is v3.2's historyCSV on these calls, from 947994c); with it, the
// toss columns after the 19.
const V32_CALLS = [
  { at: at(8, 9), mode: 'serve', in: true, near: true },
  { at: at(8, 9, 1), mode: 'serve', in: false, dir: 'long' },
  { at: at(8, 9, 2), mode: 'serve', in: false, dir: 'wide' },
  { at: at(8, 9, 3), mode: 'serve', unsure: true },
  { at: at(8, 10), mode: 'stroke', lines: 'singles', in: true, depth: 2.4 },
  { at: at(8, 10, 1), mode: 'stroke', lines: 'singles', in: true, short: true, depth: 0.6 },
  { at: at(8, 10, 2), mode: 'stroke', lines: 'singles', in: false, dir: 'long' },
  { at: at(9, 18), mode: 'stroke', lines: 'doubles', in: true, near: true, depth: 3.75 },
  { at: at(9, 18, 1), mode: 'stroke', lines: 'doubles', in: false, dir: 'net' },
  { at: at(9, 18, 2), mode: 'serve', in: false, dir: 'center' },
  { at: at(9, 18, 3), mode: 'serve', in: true },
  { at: at(9, 18, 4), mode: 'serve', in: false, dir: 'net' },
];
const V32_SINCE = { serve: at(9, 18, 3) - 1 };
const V32_ROWS = [
  '날짜,연습,코트,공,인,인 %,라인 근처,길게 아웃,옆으로 아웃,센터 쪽 아웃,네트 앞 아웃,짧음,놓쳤어요,길게 아웃 %,평균 깊이(m),깊이 0~1m,깊이 1~2m,깊이 2~3m,깊이 3m~서비스라인',
  '2026-12-08,서브,,3,1,33.3,1,1,1,0,0,,1,33.3,,,,,',
  '2026-12-08,스트로크,단식,3,2,66.7,0,1,0,,0,1,0,33.3,1.50,0,0,1,0',
  '2026-12-09,서브,,2,1,50.0,0,0,0,0,1,,0,0.0,,,,,',
  '2026-12-09,스트로크,복식,2,1,50.0,1,0,0,,1,0,0,0.0,3.75,0,0,0,1',
];
{
  const v32 = `\uFEFF${V32_ROWS.join('\r\n')}\r\n`;
  const h = buildHistory(V32_CALLS, V32_SINCE);
  check('CSV without toss: byte-identical to v3.2', historyCSV(h) === v32, JSON.stringify(historyCSV(h)));
  // v3.2-shaped data (stored history, no toss) loads and reads as before
  const stored = JSON.parse(JSON.stringify(h));
  check('v3.2-shaped history loads', isHistory(stored) && historyCSV(stored) === v32 && same(sumEntries(daysOf(stored, 'serve').map((x) => x.e), 'serve'), sumEntries(daysOf(h, 'serve').map((x) => x.e), 'serve')));
  const both = buildHistory([...V32_CALLS, ...RECS], V32_SINCE);
  // (a cell with a comma in it is quoted)
  const cells = (r) => [...r.matchAll(/("(?:[^"]|"")*"|[^,]*)(,|$)/g)].slice(0, -1).map((m) => m[1].replace(/^"|"$/g, '').replace(/""/g, '"'));
  const rows = historyCSV(both).replace(/^\uFEFF/, '').split('\r\n').filter(Boolean).map(cells);
  const head = rows[0];
  check('CSV with toss: the 19 columns, then the toss columns', head.length === 38 && head[37] === '토스 높이 평균(m, 약)' && same(head.slice(0, 19), V32_ROWS[0].split(',')) && head.includes('정점 앞뒤 편차(cm)') && head.includes('끝 모름'), head.join(','));
  const other = rows.filter((r) => r[1] !== '토스');
  check('CSV with toss: the other rows as before, toss cells empty', same(other.slice(1).map((r) => r.slice(0, 19).join(',')), V32_ROWS.slice(1)) && other.slice(1).every((r) => r.slice(19).every((c) => c === '')));
  const toss = rows.filter((r) => r[1] === '토스');
  const col = (r, name) => r[head.indexOf(name)];
  check('CSV toss rows: one a day', toss.length === 2 && toss[0][0] === '2026-12-08' && toss.every((r) => r.slice(2, 19).every((c) => c === '')));
  check('CSV toss row values', col(toss[0], '잰 토스') === '3' && col(toss[0], '못 잼') === '1' && col(toss[0], '친 토스') === '2' && col(toss[0], '잡은 토스') === '1'
    && col(toss[0], '정점 평균(m)') === (((293 + 301 + 270) / 3) / 100).toFixed(2) && col(toss[1], '끝 모름') === '1' && col(toss[1], '안 친 토스') === '1'
    && col(toss[0], '정점→타점 평균(초)') === '0.125' && col(toss[0], '토스 높이 평균(m, 약)') === '1.40', toss.map((r) => r.join(',')).join(' | '));
  // Every toss column by its name, on a day whose 19 cells all differ, so that
  // no two columns can change places unseen: the values worked out here from
  // the records (cm and ms; the deviation over n - 1).
  const day = [
    ...[[310, 12, 262, 41, 120, 151], [296, -6, 268, 9, 80, null], [302, 25, 255, 38, 160, 143], [288, 3, 271, -2, 30, 139], [305, 18, 259, 27, 140, null]]
      .map(([apex, apexY, contact, contactY, dt, toss], i) => tossRec(at(10, 9, i), 'hit', apex, apexY, { contact, contactY, dt, toss })),
    tossRec(at(10, 9, 5), 'hit', 299, 8), // (its contact not measured)
    ...[270, 281, 276].map((z, i) => tossRec(at(10, 9, 10 + i), 'catch', z, -4 - i)),
    ...[300, 292, 285, 307].map((z, i) => tossRec(at(10, 9, 20 + i), 'drop', z, 14 + 5 * i)),
    ...[290, 295].map((z, i) => tossRec(at(10, 9, 30 + i), 'unknown', z, 33 - i)),
    ...[0, 1, 2, 3, 4, 5, 6].map((i) => ({ at: at(10, 9, 40 + i), mode: 'toss', unsure: true, why: 'hidden' })),
  ];
  const meas = day.filter((r) => !r.unsure), kinds = (k) => meas.filter((r) => r.kind === k).length;
  const v = (f) => meas.map((r) => r[f]).filter((x) => x !== null);
  const avg = (l) => l.reduce((t, x) => t + x, 0) / l.length, sdOf = (l) => Math.sqrt(l.reduce((t, x) => t + (x - avg(l)) ** 2, 0) / (l.length - 1));
  const wantCells = {
    '잰 토스': meas.length, '못 잼': day.length - meas.length, '친 토스': kinds('hit'), '잡은 토스': kinds('catch'), '안 친 토스': kinds('drop'), '끝 모름': kinds('unknown'),
    '정점 평균(m)': (avg(v('apex')) / 100).toFixed(2), '정점 편차(cm)': sdOf(v('apex')).toFixed(1), '정점 앞뒤 평균(cm)': avg(v('apexY')).toFixed(1), '정점 앞뒤 편차(cm)': sdOf(v('apexY')).toFixed(1),
    '타점 수': v('contact').length, '타점 평균(m)': (avg(v('contact')) / 100).toFixed(2), '타점 편차(cm)': sdOf(v('contact')).toFixed(1),
    '타점 앞뒤 평균(cm)': avg(v('contactY')).toFixed(1), '타점 앞뒤 편차(cm)': sdOf(v('contactY')).toFixed(1),
    '정점→타점 평균(초)': (avg(v('dt')) / 1000).toFixed(3), '정점→타점 편차(초)': (sdOf(v('dt')) / 1000).toFixed(3),
    '떨어진 거리 평균(cm)': avg(v('fall')).toFixed(1), '토스 높이 평균(m, 약)': (avg(v('toss')) / 100).toFixed(2),
  };
  const [head2, row2] = historyCSV(buildHistory(day)).replace(/^\uFEFF/, '').split('\r\n').filter(Boolean).map(cells);
  const gotCells = Object.fromEntries(head2.slice(19).map((name, i) => [name, row2[19 + i]]));
  const off = Object.entries(wantCells).filter(([name, x]) => gotCells[name] !== String(x));
  check('CSV toss row: every column by its name', !off.length && head2.length === 38 && new Set(Object.values(wantCells).map(String)).size === 19 && row2[0] === '2026-12-10' && row2[1] === '토스',
    `${off.map(([name, x]) => `${name} ${gotCells[name]} (want ${x})`).join(', ')} | ${Object.values(wantCells).join(' ')}`);
  // the history keeps counting the same with toss entries in it
  const h2 = emptyHistory();
  for (const c of [...V32_CALLS, ...RECS]) countInto(h2, c);
  check('countInto with toss records', same(h2, buildHistory([...V32_CALLS, ...RECS])));
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
