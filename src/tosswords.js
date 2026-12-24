// The words and screen texts of toss mode (v3.3): the spoken line and the
// card of each serve, why a serve was not measured, the camera-height
// messages, the set-up screen's texts and the advice. Pure: no DOM, no
// storage, no clock (the caller passes the time), so test/toss-app.js checks
// it in node.
//
// Rounding (the same integers give the words and the screen text, so they
// always agree):
//   heights     10 cm steps: "2미터 90" / "2.9m" (under 1 m "90센티")
//   front/back  of the baseline, + into the court: 5 cm steps under 1 m,
//               10 cm from 1 m: "앞으로 20센티" / "앞 20cm", "뒤로 1미터 30" /
//               "뒤 1.3m"; 0 is "라인 위"
//   apex to contact  0.05 s steps: "정점 지나 0.1초", "정점 전 0.05초"; 0 is
//               "정점에서"
//   fall        5 cm steps: "정점보다 25cm 아래"; 0 is "정점 높이"
// Means (stats, history) are in whole cm and 0.01 s.
// On screen 합니다체 (each sentence ends in 니다. or 세요.); spoken 해요체,
// without digits or brackets (the serve's line and the set summary say
// their numbers as the serve and stroke calls do).

// ------------------------------------------------------------- per serve --

const heightDm = (m) => Math.round(m * 10);
// A height (m) as said: "2미터 90", "3미터", "90센티".
export function heightWords(m) {
  const dm = heightDm(m), whole = Math.floor(dm / 10), rest = dm % 10;
  if (dm < 10) return `${dm * 10}센티`;
  return rest ? `${whole}미터 ${rest * 10}` : `${whole}미터`;
}
// ... as shown: "2.9m".
export const heightText = (m) => `${(heightDm(m) / 10).toFixed(1)}m`;

// Front/back (m, + into the court) in whole cm as said and shown.
const fbCm = (y) => {
  const a = Math.abs(y);
  return a < 1 ? Math.round((a * 100) / 5) * 5 : Math.round(a * 10) * 10;
};
// The amount of a front/back distance as said ("20센티", "1미터 30"), and its
// direction ('앞으로' / '뒤로', null on the line).
export function frontParts(y) {
  const cm = fbCm(y);
  if (cm === 0) return { dir: null, amount: '' };
  const whole = Math.floor(cm / 100), rest = (cm % 100) / 10;
  const amount = cm < 100 ? `${cm}센티` : rest ? `${whole}미터 ${rest * 10}` : `${whole}미터`;
  return { dir: y > 0 ? '앞으로' : '뒤로', amount };
}
// "앞으로 20센티", "뒤로 1미터 30", "라인 위".
export function frontWords(y) {
  const p = frontParts(y);
  return p.dir ? `${p.dir} ${p.amount}` : '라인 위';
}
// ... as shown: "앞 20cm", "뒤 1.3m", "라인 위".
export function frontText(y) {
  const cm = fbCm(y);
  if (cm === 0) return '라인 위';
  return `${y > 0 ? '앞' : '뒤'} ${cm < 100 ? `${cm}cm` : `${(cm / 100).toFixed(1)}m`}`;
}

// Apex to contact (s, + after the apex).
const dt5 = (dt) => Math.round(dt / 0.05);
const secs = (k) => (k % 2 ? (k * 0.05).toFixed(2) : (k * 0.05).toFixed(1));
// "정점 지나 0.1초", "정점 전 0.05초", "정점에서" (said and shown alike).
export function timeWords(dt) {
  const k = dt5(dt);
  if (k === 0) return '정점에서';
  return `${k > 0 ? '정점 지나' : '정점 전'} ${secs(Math.abs(k))}초`;
}

// The fall from the apex to the contact (m), 5 cm steps: "정점보다 25cm 아래".
export function fallText(fall) {
  const cm = Math.round((Math.abs(fall) * 100) / 5) * 5;
  if (cm === 0) return '정점 높이';
  return `정점보다 ${cm}cm ${fall > 0 ? '아래' : '위'}`;
}

const hasContact = (ev) => ev.kind === 'hit' && !!ev.contact && Number.isFinite(ev.contact.Y);

// The spoken line of a serve event ('toss' or 'toss-unmeasured').
//   hit      "토스 2미터 90, 앞으로 20센티, 정점 지나 0.1초" (where it was hit)
//   catch    "토스 2미터 60, 뒤로 10센티, 잡았어요"            (where the apex was)
//   drop     "토스 2미터 90, 앞으로 30센티, 안 쳤어요"
//   unknown  "토스 2미터 90, 앞으로 20센티"
//   not measured "못 쟀어요"
export function tossLine(ev) {
  if (!ev || ev.type !== 'toss' || !ev.apex) return '못 쟀어요';
  const head = `토스 ${heightWords(ev.apex.Z)}`;
  if (hasContact(ev)) return `${head}, ${frontWords(ev.contact.Y)}, ${timeWords(Number.isFinite(ev.dt) ? ev.dt : ev.contact.t - ev.apex.t)}`;
  const front = `${head}, ${frontWords(ev.apex.Y)}`;
  if (ev.kind === 'catch') return `${front}, 잡았어요`;
  if (ev.kind === 'drop') return `${front}, 안 쳤어요`;
  return front;
}

// The card of a serve: { big, line, small }.
//   hit   "2.9m" / "앞 20cm · 정점 지나 0.1초" / "타점 2.6m (정점보다 25cm 아래) · 토스 높이(약) 1.4m"
//   catch "2.6m" / "뒤 10cm · 잡음"; drop "앞 30cm · 안 침"; unknown "앞 20cm"
//   not measured "—" / "못 쟀습니다: <why>"
export function tossCard(ev) {
  if (ev?.why === 'height') return { big: '준비', line: DROP_PROMPT.text, small: '' };
  if (!ev || ev.type !== 'toss' || !ev.apex) {
    return { big: '—', line: `못 쟀습니다: ${unmeasuredText(ev?.why)}`, small: '' };
  }
  const big = heightText(ev.apex.Z);
  if (hasContact(ev)) {
    const dt = Number.isFinite(ev.dt) ? ev.dt : ev.contact.t - ev.apex.t;
    const fall = Number.isFinite(ev.fall) ? ev.fall : ev.apex.Z - ev.contact.Z;
    const parts = [`타점 ${heightText(ev.contact.Z)} (${fallText(fall)})`];
    if (Number.isFinite(ev.toss) && ev.release?.how === 'kink') parts.push(`토스 높이(약) ${heightText(ev.toss)}`);
    return { big, line: `${frontText(ev.contact.Y)} · ${timeWords(dt)}`, small: parts.join(' · ') };
  }
  const end = ev.kind === 'catch' ? ' · 잡음' : ev.kind === 'drop' ? ' · 안 침' : '';
  return { big, line: `${frontText(ev.apex.Y)}${end}`, small: '' };
}

// ------------------------------------------------------- not measured --

// Why a serve was not measured: the screen text, and the advice (a notice)
// when the same reason comes up again and again. ('height', before the
// camera height is known, is shown as the drop prompt and not stored.)
export const UNMEASURED = Object.freeze({
  hidden: { text: '공이 몸이나 라켓에 가려 못 쟀습니다.', advice: '공이 자주 가려져요. 폰을 내 가슴 쪽에 두세요' },
  out: { text: '공이 화면 위로 나가 못 쟀습니다. 폰을 조금 더 멀리 두세요. 옮긴 뒤 [다시 맞추기]를 누르세요.', advice: '공이 화면 위로 나가요. 폰을 더 멀리 옮기고 다시 맞춰 주세요' },
  short: { text: '공이 보인 시간이 짧아 못 쟀습니다.', advice: null },
  fit: { text: '공의 궤적이 고르지 않아 못 쟀습니다.', advice: null },
  sideways: { text: '토스가 평소보다 옆으로 벗어나 못 쟀습니다. 서는 자리를 옮겼다면 폰도 옮기고 [다시 맞추기]를 누르세요.', advice: '토스가 옆으로 자주 벗어나요' },
  far: { text: '토스가 베이스라인에서 1.5m 넘게 벗어나 못 쟀습니다.', advice: '토스가 베이스라인에서 너무 멀어요' },
  tilt: { text: '폰이나 화면이 기울어 못 쟀습니다. 수평을 맞춰 주세요.', advice: '폰이 기울었어요. 수평을 맞춰 주세요' },
  clock: { text: '이 브라우저는 프레임 촬영 시각을 알려 주지 않아 잴 수 없습니다. 안드로이드 크롬 최신 버전을 쓰세요.', advice: null },
  dark: { text: '공이 잘 보이지 않아 못 쟀습니다.', advice: '공이 잘 안 보여요. 더 밝은 곳이 좋아요' },
  moved: { text: '폰 방향이 바뀌어 못 쟀습니다. [다시 맞추기]를 누르세요.', advice: null },
  other: { text: '못 쟀습니다.', advice: null },
});
export const unmeasuredText = (why) => (UNMEASURED[why] || UNMEASURED.other).text;

// A serve 'sideways' while the camera height in use was typed in or kept from
// the last set-up and no toss has borne it out yet (calib.hcDoubt): with a
// height 60 cm off that is what most serves come to, so the height is asked
// about, not the toss. null: the height is not in doubt, or a drop is asked
// for already (a bump).
export function heightDoubt(calib) {
  if (!calib?.hcDoubt || !Number.isFinite(calib.Hc)) return null;
  if (calib.hcFrom === 'entered') return { text: `입력한 렌즈 높이(${Math.round(calib.Hc * 100)}cm)가 맞는지 확인하세요. 공 하나를 떨어뜨리면 카메라 높이를 직접 잽니다.`, say: '입력한 렌즈 높이가 맞는지 확인해 주세요. 공 하나를 떨어뜨리면 직접 재요' };
  if (calib.hcFrom === 'prior') return { text: `카메라 높이가 지난번(${hcText(calib.Hc)})과 다를 수 있습니다. 공 하나를 떨어뜨리면 다시 잽니다.`, say: '카메라 높이가 지난번과 다른 것 같아요. 공 하나를 떨어뜨려 주세요' };
  return null;
}

// Advice once the same reason comes up in 3 of the last 5 serves (`recent`:
// their whys, newest last, null for a measured one), at most every 5 min
// (memo: { at }); at the first 'sideways' one when the camera height is in
// doubt (`calib`: the engine's). The 'yellowNear' advice counts the flag in 3
// of the last 5 measured serves (`flags`: their flag lists). Returns
// { id, text, say } or null.
export const ADVICE_EVERY_MS = 5 * 60 * 1000;
export const YELLOW_NEAR = Object.freeze({ text: '공과 비슷한 색의 옷이나 배경 때문에 위치가 틀릴 수 있습니다.', say: '공과 비슷한 색 옷은 피해 주세요' });
export function tossAdvice(recent, memo, now, calib = null) {
  const last = recent.slice(-5);
  const why = last.at(-1);
  if (!why || !UNMEASURED[why]?.advice) return null;
  const height = why === 'sideways' ? heightDoubt(calib) : null;
  if (!height && last.filter((w) => w === why).length < 3) return null;
  const id = height ? 'height' : why;
  if (Number.isFinite(memo[id]) && now - memo[id] < ADVICE_EVERY_MS) return null;
  memo[id] = now;
  return height ? { id, ...height } : { id, text: UNMEASURED[why].text, say: UNMEASURED[why].advice };
}
export function yellowAdvice(flags, memo, now) {
  const last = flags.slice(-5);
  if (last.filter((f) => Array.isArray(f) && f.includes('yellowNear')).length < 3) return null;
  if (Number.isFinite(memo.yellowNear) && now - memo.yellowNear < ADVICE_EVERY_MS) return null;
  memo.yellowNear = now;
  return { id: 'yellowNear', text: YELLOW_NEAR.text, say: YELLOW_NEAR.say };
}

// ------------------------------------------------------- camera height --

export const hcText = (m) => `${m.toFixed(2)}m`;
export const DROP_PROMPT = Object.freeze({ text: '공 하나를 서브처럼 토스한 뒤 치지 말고 바닥에 떨어뜨리세요.', say: '공 하나를 토스만 하고 치지 말고 떨어뜨려 주세요' });
// With a lens height typed in or the last set-up's height, once on the card.
export const DROP_BETTER = '공 하나를 떨어뜨리면 카메라 높이를 직접 재서 더 정확해집니다.';
export const BUMP = Object.freeze({ text: '폰이 움직였습니다. 공을 하나 떨어뜨리거나 [다시 맞추기]를 누르세요.', say: '폰이 움직였어요. 공을 하나 떨어뜨려 주세요' });
export const LINE_FOUND = '폰이 조금 움직여서 베이스라인을 다시 찾았습니다.';
export const LINE_LOST = Object.freeze({ text: '폰 방향이 바뀌었습니다. [다시 맞추기]를 누르세요.', say: '폰이 돌아갔어요. 다시 맞춰 주세요' });
export const LINE_UNSEEN = Object.freeze({ text: '베이스라인이 보이지 않아 폰이 움직였는지 알 수 없습니다. 폰을 건드렸으면 [다시 맞추기]를 누르세요.', say: '베이스라인이 안 보여요. 폰을 건드렸으면 다시 맞춰 주세요' });
const FROM_WORD = { drop: '떨어뜨린 공', dribble: '서브 전에 튀긴 공' };
const CALIB_FAIL = {
  far: { text: '공이 베이스라인에서 1.5m 넘게 벗어났습니다. 앞발 자리에서 떨어뜨려 주세요.', say: '앞발 자리에서 다시 떨어뜨려 주세요' },
  fit: { text: '공이 튀는 모습을 잘 보지 못했습니다. 한 번 더 떨어뜨려 주세요.', say: '카메라 높이를 못 쟀어요. 한 번 더 떨어뜨려 주세요' },
  tilt: { text: '폰이 기울어 공이 떨어지는 방향이 맞지 않습니다. 폰을 수평으로 맞추고 [다시 맞추기]를 누르세요.', say: '폰을 수평으로 맞춰 주세요' },
};
export const NO_SENSOR = Object.freeze({
  camera: { text: '기울기 센서가 없어 폰이 수평이라고 보고 잽니다. 폰에서 1.5m쯤(큰 걸음 두 번) 멀어져 공을 하나 더 떨어뜨리면 더 정확해집니다.', say: '더 정확하게 재려면 폰에서 큰 걸음 두 번 멀어져서 공을 하나 더 떨어뜨려 주세요' },
  file: { text: '영상에는 기울기 정보가 없어 폰이 수평이라고 보고 잽니다. 처음에 거리를 달리해 공을 두 번 떨어뜨린 영상이면 더 정확합니다.', say: null },
});
export const PITCH_FROM_DROPS = Object.freeze({ text: '두 번째 공으로 폰 기울기도 쟀습니다.', say: '폰 기울기도 쟀어요' });
export const DISAGREE = '기울기 센서 값이 맞지 않아 떨어뜨린 공으로 잽니다.';

export const newCalibMemo = () => ({ card: false, assumed: false, drops: false });
// What a toss-calib event shows and says, in order: [{ id, text, say, how }]
// (how: 'say' at once, 'notice' between calls, 'card' on the card without a
// toast, 'stop' for the line watch's stop notice that stays up).
//   ctx.waiting  the app waits for a drop: Hc unknown, or it asked for one
//                (remeasureHeight) and no drop has measured since
//   ctx.asked    it asked for this drop (remeasureHeight)
//   ctx.file     a video file (no sensor: the file text, no voice)
// Rules (spec U6): nothing for 'entered' or 'prior' but the card line once;
// the first measured value (n === 1) gets the measured-height toast and voice
// (or the texts for a typed or the last set-up's height that differs, or the
// re-measured text); later values are silent unless Hc moved by more than
// 3 cm; 'disagree' its toast whatever n is; the no-sensor advice once, until
// a drop measured the pitch; a failed drop its reason, said only while the
// app waits for a drop; events from 'line' only the line-watch texts.
export function calibMessages(ev, memo, ctx = {}) {
  const out = [];
  if (!ev || ev.type !== 'toss-calib') return out;
  if (ev.from === 'line') {
    if (ev.why === 'moved') out.push(ev.ok ? { id: 'lineFound', text: LINE_FOUND, say: null, how: 'toast' } : { id: 'lineLost', text: LINE_LOST.text, say: LINE_LOST.say, how: 'stop' });
    else if (ev.ok && ev.why === 'unseen') out.push({ id: 'lineUnseen', text: LINE_UNSEEN.text, say: LINE_UNSEEN.say, how: 'notice' });
    return out;
  }
  if (!ev.ok) {
    const f = ev.from === 'drop' && CALIB_FAIL[ev.why];
    if (f) out.push({ id: `fail.${ev.why}`, text: f.text, say: ctx.waiting ? f.say : null, how: 'say' });
    return out;
  }
  if (ev.from === 'entered' || ev.from === 'prior') {
    if (!memo.card) {
      memo.card = true;
      out.push({ id: 'dropBetter', text: DROP_BETTER, say: null, how: 'card' });
    }
    return out;
  }
  if (ev.from !== 'drop' && ev.from !== 'dribble' || !Number.isFinite(ev.Hc)) return out;
  const prev = ev.prev || null;
  const moved = prev && Number.isFinite(prev.Hc) ? Math.abs(ev.Hc - prev.Hc) : Infinity;
  if (ev.n === 1) {
    if (!prev || prev.from === 'entered' || prev.from === 'prior') {
      let text = `카메라 높이 ${hcText(ev.Hc)}를 쟀습니다(${FROM_WORD[ev.from]}). 이제 서브하세요.`;
      if (prev?.from === 'entered' && moved > 0.05) text = `입력한 렌즈 높이(${Math.round(prev.Hc * 100)}cm)와 잰 카메라 높이(${hcText(ev.Hc)})가 다릅니다. 잰 값을 씁니다.`;
      else if (prev?.from === 'prior' && moved > 0.03) text = `카메라 높이가 지난번과 달라 새로 잰 값(${hcText(ev.Hc)})을 씁니다.`;
      out.push({ id: 'measured', text, say: '카메라 높이를 쟀어요. 이제 서브하세요', how: 'say' });
    } else {
      out.push({ id: 'remeasured', text: `카메라 높이를 다시 쟀습니다(${hcText(ev.Hc)}).`, say: ctx.asked ? '카메라 높이를 다시 쟀어요' : null, how: 'say' });
    }
  } else if (ev.why !== 'disagree' && moved > 0.03) {
    out.push({ id: 'remeasured', text: `카메라 높이를 다시 쟀습니다(${hcText(ev.Hc)}).`, say: null, how: 'toast' });
  }
  if (ev.why === 'disagree') out.push({ id: 'disagree', text: DISAGREE, say: null, how: 'toast' });
  if (ev.pitchFrom === 'drops' && !memo.drops) {
    memo.drops = true;
    if (memo.assumed) out.push({ id: 'pitchFromDrops', text: PITCH_FROM_DROPS.text, say: PITCH_FROM_DROPS.say, how: 'notice' });
  } else if (ev.pitchFrom === 'assumed' && !memo.assumed && !memo.drops) {
    memo.assumed = true;
    const t = ctx.file ? NO_SENSOR.file : NO_SENSOR.camera;
    out.push({ id: 'noSensor', text: t.text, say: t.say, how: 'notice' });
  }
  return out;
}

// --------------------------------------------------- checks while judging --

// Hits flying the other way than the court side set (3 in a row).
export function courtSideText(courtSide) {
  return `공이 화면 ${courtSide > 0 ? '왼쪽' : '오른쪽'}으로 날아갑니다. 네트 쪽이 반대로 되어 있으면 눌러 바꾸세요.`;
}
export const COURT_SIDE_SAY = '네트 쪽이 반대로 되어 있는 것 같아요. 화면을 확인해 주세요';
export const COURT_FLIPPED = '네트 쪽을 바꾸고, 지금까지 잰 앞뒤 값도 바로잡았습니다.';
export const BODY_CHECK = Object.freeze({ text: '타점이 키에 비해 너무 높거나 낮게 잡힙니다. 카메라 높이가 틀렸을 수 있습니다. 공 하나를 떨어뜨려 다시 재 주세요.', say: '카메라 높이를 다시 재야 해요. 공 하나를 떨어뜨려 주세요' });
// The player's height check: the median contact of at least 5 measured hits
// within 1.10-1.75 times the height. (contacts in m, body in cm)
export function bodyCheck(contacts, bodyCm) {
  if (!(bodyCm >= 120 && bodyCm <= 220) || contacts.length < 5) return null;
  const s = contacts.slice().sort((a, b) => a - b), m = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  const r = m / (bodyCm / 100);
  return r >= 1.1 && r <= 1.75 ? 'ok' : 'off';
}
export const slowText = (fps) => `처리가 밀려 ${Math.round(fps)}fps로 잽니다. 오차가 조금 커집니다.`;
export const lowFpsText = (fps) => `카메라가 ${Math.round(fps)}fps로 찍고 있습니다. 오차가 조금 커집니다.`;
export const DIM_SHUTTER = '셔터가 1/30초보다 느려 공이 길게 번집니다. 더 밝은 곳에서 쓰세요.';
export const NOW_CLOCK = Object.freeze({ text: '이 브라우저는 프레임 촬영 시각을 알려 주지 않아 토스를 잴 수 없습니다. 안드로이드 크롬 최신 버전을 쓰세요.', say: '이 폰에서는 프레임 시각을 몰라서 토스를 잴 수 없어요' });
// The card before the first serve (Hc known), and while judging pauses.
export const TOSS_IDLE = Object.freeze({ big: '대기 중', line: '서브하면 바로 알려 드립니다.' });
// The picture changed size while judging: back to the set-up screen.
export const SIZE_CHANGED = Object.freeze({
  kept: '카메라 화면 크기가 바뀌어 판정을 멈췄습니다. 베이스라인을 확인하고 [완료]를 누르세요.',
  flipped: '화면 방향이 바뀌어 판정을 멈췄습니다. 앞발이 놓일 베이스라인 위를 다시 누르세요.',
  say: '카메라 화면이 바뀌어서 판정이 멈췄어요. 휴대폰을 확인해 주세요',
});
// ... on the set-up screen (the tap is dropped).
export const SETUP_FLIPPED = '화면 방향이 바뀌었습니다. 앞발이 놓일 베이스라인 위를 다시 누르세요.';
// The camera came back while judging (no word of corners: toss has none).
export const REOPENED_SAY = '카메라가 다시 켜졌어요. 폰이 움직였으면 다시 맞춰 주세요';

// ------------------------------------------------------ set-up and phone --

export const TAP_PROMPT = '앞발이 놓일 베이스라인 위를 누르세요.';
// The text of a setup() result (one per result).
export function setupText(r) {
  if (!r) return TAP_PROMPT;
  if (!r.ok) {
    if (r.why === 'offPicture') return '화면 안의 베이스라인을 눌러 주세요.';
    if (r.why === 'size') return '화면 크기가 바뀌었습니다. 베이스라인을 다시 눌러 주세요.';
    return TAP_PROMPT;
  }
  if (r.need === 'tap2') return '라인을 찾지 못했습니다. 발 자리보다 폰 쪽으로 1~2m(화면 아래쪽) 베이스라인 위를 한 번 더 누르세요.';
  if (r.from === 'taps') return '누른 두 점을 이은 선을 베이스라인으로 씁니다. 다르면 다시 누르세요.';
  return '베이스라인을 찾았습니다(초록 선). 다르면 다시 누르세요.';
}
export const resumeText = (hc) => (Number.isFinite(hc)
  ? `지난번 설정(카메라 높이 ${hcText(hc)})을 씁니다. 폰을 옮겼으면 베이스라인을 다시 누르고, 높이를 바꿨으면 공을 하나 떨어뜨리세요.`
  : '[완료] 뒤 공을 하나 떨어뜨려 카메라 높이를 다시 재 주세요. 폰을 옮겼으면 베이스라인을 다시 누르세요.');
export const RESUME_NO_LINE = '지난번 베이스라인을 찾지 못했습니다. 앞발이 놓일 베이스라인 위를 다시 누르세요.';

// The level: { cls, text } from a reading (null: none yet), or 'none'.
export const LEVEL_NONE = '기울기 센서를 읽지 못했습니다. 눈으로 수평을 맞춰 주세요.';
export const LEVEL_WAIT = '기울기 센서를 읽는 중입니다.';
export const levelClass = (m) => { const a = Math.max(Math.abs(m.pitch), Math.abs(m.roll)); return a <= 1 ? 'green' : a <= 3 ? 'yellow' : 'red'; };
const deg1 = (x) => `${Math.abs(x).toFixed(1)}°`;
export function levelText(m) {
  if (!m) return { cls: 'none', text: LEVEL_NONE, line: '' };
  const cls = levelClass(m);
  const text = cls === 'green' ? '수평입니다.' : cls === 'yellow' ? '거의 수평입니다. 더 맞추면 더 정확합니다.'
    : '폰이 3° 넘게 기울었습니다. 받침대를 맞춰 주세요. 그대로 두면 높이가 덜 정확합니다.';
  return { cls, text, line: `수평: 위아래 ${deg1(m.pitch)} · 좌우 ${deg1(m.roll)}` };
}
export const TILTED_SAY = '폰이 기울었어요. 수평을 맞춰 주세요';

// A picture lying on its side, a landscape picture, the installed app.
export const SIDEWAYS = Object.freeze({
  browser: { text: '화면이 옆으로 누워 있습니다. 폰의 화면 자동 회전을 켜거나 폰을 세로로 세우세요.', say: '화면이 옆으로 누웠어요. 폰을 세로로 세워 주세요' },
  locked: { text: '화면이 옆으로 누워 있습니다. 폰을 세로로 세우세요.', say: '화면이 옆으로 누웠어요. 폰을 세로로 세워 주세요' },
  refused: { text: '홈 화면 앱이 가로로 고정되어 카메라 화면이 옆으로 누웠습니다. 크롬 앱에서 주소로 열어 토스 모드를 쓰세요.', say: '홈 화면 앱에서는 토스를 잴 수 없어요. 크롬에서 열어 주세요' },
});
export const LANDSCAPE = Object.freeze({
  camera: '폰이 가로로 놓여 있습니다. 토스는 세로로 세워야 발부터 토스 꼭대기(3.6m)까지 화면에 들어옵니다. 4.5m에서 가로로는 땅 위 약 3.2m까지만 보입니다.',
  file: '가로로 찍은 영상입니다. 토스 꼭대기가 화면 위로 나가면 재지 못합니다.',
  say: '폰을 세로로 세워 주세요. 화면에 안내가 있어요',
});
// Which phone text applies: 'refused' | 'locked' | 'browser' (sideways) |
// 'landscape' | null. standalone: the installed app; lock: 'held' |
// 'refused' | null (not asked); sideways: the sensor's flag; landscape: the
// picture is wider than tall.
export function phoneGuard({ standalone = false, lock = null, sideways = false, landscape = false } = {}) {
  if (standalone && lock === 'refused' && (landscape || sideways)) return 'refused';
  if (sideways) return standalone && lock === 'held' ? 'locked' : 'browser';
  if (landscape) return 'landscape';
  return null;
}
export const ZOOM_TEXT = '줌을 1배로 두세요. 토스 모드는 1배 렌즈에서만 정확합니다.';
// The overlay's arrow toward the court, and the chip under the lens field.
export const courtArrow = (courtSide) => (courtSide < 0 ? '← 코트 쪽' : '코트 쪽 →');
export const lensChipText = (cm) => `지난번 값 ${cm}cm 쓰기`;

// The coverage check: the 3.6 m point at least 2.5 % of the picture height
// below its top.
export const covers = (top36, H) => Number.isFinite(top36) && top36 >= 0.025 * H;
// The texts, for the calib in use: a lens height typed too low puts the
// point too high (12 cm are enough at the recommended spot), so one that was
// typed is asked about before the phone is moved.
const coverText = (then) => (calib = null) => {
  const typed = calib?.hcFrom === 'entered' && Number.isFinite(calib.Hc) ? `입력한 렌즈 높이(${Math.round(calib.Hc * 100)}cm)가 맞는지 먼저 확인하세요. 맞으면 ` : '';
  return `토스 꼭대기가 화면 위로 나갈 수 있습니다. ${typed}폰을 수평 그대로 두고 조금 더 멀리 옮기세요. 옮긴 뒤 ${then}`;
};
export const COVERAGE = Object.freeze({
  judge: coverText('[다시 맞추기]를 누르세요.'),
  setup: coverText('베이스라인을 다시 누르세요.'),
  say: '토스가 화면 위로 나갈 수 있어요. 폰을 조금 더 멀리 두세요',
});

// The aim lines of the set-up screen before the tap: the rows (fractions of
// the picture height) of the ground ("발") and of 3.6 m at the serving spot,
// for a level phone with 67 degrees across the long side of an upright
// picture. Without a lens height they are for a lens of 1.4-1.6 m at 4.5 m;
// with one, for that height at the distance the guide gives (4.5 m, 5 m for
// 1.0-1.3 m, 5.5 m below 1.0 m).
export const aimDistance = (lensM) => (lensM < 1.0 ? 5.5 : lensM <= 1.3 ? 5 : 4.5);
export function aimRows(lensM = null) {
  if (!Number.isFinite(lensM)) return { foot: 0.75, top: 0.15, dist: 4.5 };
  const f = 0.5 / Math.tan((33.5 * Math.PI) / 180), d = aimDistance(lensM);
  return { foot: 0.5 + (f * lensM) / d, top: 0.5 - (f * (3.6 - lensM)) / d, dist: d };
}

// ------------------------------------------------------------- statistics --

// Means and sds as the stats, the run card and the history show them
// (cm and ms integers in; null shows '-').
export const cmHeightText = (cm) => (cm === null ? '-' : `${(cm / 100).toFixed(2)}m`);
export const sdCmText = (sd) => (sd === null ? '-' : `±${Math.round(sd)}cm`);
export function cmFrontText(cm) {
  if (cm === null) return '-';
  const r = Math.round(cm);
  return r === 0 ? '라인 위' : `${r > 0 ? '앞' : '뒤'} ${Math.abs(r)}cm`;
}
export function msTimeText(ms) {
  if (ms === null) return '-';
  const k = Math.round(ms / 10);
  return k === 0 ? '정점에서' : `${k > 0 ? '정점 지나' : '정점 전'} ${(Math.abs(k) / 100).toFixed(2)}초`;
}
export const sdMsText = (sd) => (sd === null ? '-' : `±${(sd / 1000).toFixed(2)}초`);
export const fallMeanText = (cm) => (cm === null ? '' : `평균 ${Math.round(cm)}cm 떨어짐`);
// A signed change in cm: "+4cm", "−2cm", "±0cm".
export const deltaCm = (d) => `${d > 0 ? '+' : d < 0 ? '−' : '±'}${Math.abs(d)}cm`;
export const VIEW_CAPTION = '옆에서 본 최근 20개 (○ 정점 · ● 타점 · 세로선 베이스라인)';

// The run card's comparison with the last day practised (dayText "12.7";
// the changes in whole cm of the apex mean, the apex sd and the front/back
// mean): "지난 연습(12.7)보다 정점 +4cm, 편차 −2cm, 앞뒤 +6cm".
export function compareText(dayText, d) {
  const parts = [];
  if (Number.isFinite(d.apex)) parts.push(`정점 ${deltaCm(d.apex)}`);
  if (Number.isFinite(d.sd)) parts.push(`편차 ${deltaCm(d.sd)}`);
  if (Number.isFinite(d.front)) parts.push(`앞뒤 ${deltaCm(d.front)}`);
  return parts.length ? `지난 연습(${dayText})보다 ${parts.join(', ')}` : `지난 연습(${dayText})과 비교할 값이 없습니다.`;
}

// ------------------------------------------------------- analysis view --

export const HC_FROM = Object.freeze({ entered: '입력한 렌즈 높이', prior: '지난번 설정', drop: '떨어뜨린 공', dribble: '튀긴 공' });
export const PITCH_FROM = Object.freeze({ sensor: '센서', drops: '떨어뜨린 공', assumed: '수평으로 봄' });
const deg = (x) => `${(Math.round(x * 10) / 10).toFixed(1)}°`;
// The line under the judging panel: the camera height and the tilt in use.
export function calibInfoText(c) {
  if (!c) return '';
  const hc = c.ready && Number.isFinite(c.Hc) ? `카메라 높이 ${hcText(c.Hc)}(${HC_FROM[c.hcFrom] || '잰 값'})` : '카메라 높이: 공 하나를 떨어뜨리면 잽니다';
  const pitch = Number.isFinite(c.pitch) ? ` · 위아래 기울기 ${deg(c.pitch)}(${PITCH_FROM[c.pitchFrom] || c.pitchFrom})` : '';
  return `${hc}${pitch}`;
}
// The analysis view's line on the picture: "Hc 1.52m · 피치 0.4° (센서) · 60fps · 1.6ms".
export function analysisLine(c, fps, ms) {
  const hc = c && c.ready && Number.isFinite(c.Hc) ? `Hc ${hcText(c.Hc)}` : 'Hc -';
  const pitch = c && Number.isFinite(c.pitch) ? ` · 피치 ${deg(c.pitch)} (${PITCH_FROM[c.pitchFrom] || c.pitchFrom})` : '';
  return `${hc}${pitch} · ${Math.round(fps || 0)}fps · ${(ms || 0).toFixed(1)}ms`;
}
// The analysis view's details of a serve on the card: its sds, the frames
// it used and the engine's flags.
export function cardDebugText(ev) {
  if (!ev || ev.type !== 'toss') return '';
  const sd = ev.sd || {}, q = ev.quality || {};
  const cm = (x) => (Number.isFinite(x) ? `±${Math.round(x * 100)}cm` : '-');
  const parts = [`정점 ${cm(sd.apexZ)}`, `앞뒤 ${cm(sd.apexY)}`];
  if (hasContact(ev)) parts.push(`타점 ${cm(sd.contactZ)}`);
  if (Number.isFinite(sd.dt)) parts.push(`시간 ±${sd.dt.toFixed(3)}초`);
  if (Number.isFinite(q.fps)) parts.push(`${Math.round(q.fps)}fps`);
  if (Number.isFinite(q.n)) parts.push(`점 ${q.n}개`);
  if (Array.isArray(q.flags) && q.flags.length) parts.push(q.flags.join(', '));
  return parts.join(' · ');
}
