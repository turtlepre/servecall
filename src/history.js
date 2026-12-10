// Practice history: what the calls came to, day by day, kept for good.
//
// The calls themselves are kept for two weeks only (app.js), too short to
// see a trend. So every call is also counted into a small entry for its
// calendar day (the phone's local time) and its practice - serve, or stroke
// practice on the singles or on the doubles court - and those entries stay:
// a few hundred bytes a day. Serves and then strokes on one day simply fill
// two entries of that day.
//
// v3.3: toss practice (the toss records, toss mode) has an entry of its own,
// 'toss', with the sums of its measurements (countToss).
//
// Stored (HISTORY_KEY) as { v: 1, days: { 'YYYY-MM-DD': { [entry key]: entry } } }.
// The history screen draws the entries, the summary at the end of judging
// compares the day with the one before, and the set summary and the
// summary of a judging run are counted the same way (count).

import { depthWords } from './stroke.js';
import { heightWords, frontParts } from './tosswords.js';

export const HISTORY_KEY = 'servecall.history.v1';

// Stroke practice is judged on the doubles court (the alleys count as in)
// or on the singles court. Calls kept from before there was a choice were
// judged on the singles court.
export const LINES = Object.freeze(['doubles', 'singles']);
export const COURT_NAMES = Object.freeze({ doubles: '복식', singles: '단식' });

// The entry a call belongs to: 'serve', 'stroke.singles' or 'stroke.doubles'
// (v3.3: a toss record's is 'toss').
export const entryKey = (mode, lines) => (mode === 'toss' ? 'toss' : mode === 'stroke' ? `stroke.${lines === 'doubles' ? 'doubles' : 'singles'}` : 'serve');
// ... of a stored call (one from before there were modes is a serve)
export const keyOf = (rec) => (rec && rec.mode === 'toss' ? 'toss' : entryKey(rec && rec.mode === 'stroke' ? 'stroke' : 'serve', rec && rec.lines));
export const modeOfKey = (key) => (key === 'toss' ? 'toss' : String(key).startsWith('stroke') ? 'stroke' : 'serve');
export const linesOfKey = (key) => (key === 'stroke.doubles' ? 'doubles' : key === 'stroke.singles' ? 'singles' : null);
export const keyName = (key) => (key === 'toss' ? '토스' : modeOfKey(key) === 'stroke' ? `스트로크 · ${COURT_NAMES[linesOfKey(key)]}` : '서브');

// ------------------------------------------------------------------ days --

const pad = (n) => String(n).padStart(2, '0');
// The calendar day of a time (ms since 1970), in local time, as 'YYYY-MM-DD'
// (which sorts as the days do).
export function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
// Local midnight at the start of the day of `ms`.
export const dayStart = (ms) => new Date(ms).setHours(0, 0, 0, 0);
const dateOf = (day) => {
  const [y, m, d] = String(day).split('-').map(Number);
  return new Date(y, m - 1, d);
};
// `n` calendar days before `day` (a day key).
export function daysBefore(day, n) {
  const t = dateOf(day);
  t.setDate(t.getDate() - n);
  return dayKey(t.getTime());
}
const WEEKDAYS = '일월화수목금토';
export const dayLabel = (day) => { const t = dateOf(day); return `${t.getMonth() + 1}월 ${t.getDate()}일 (${WEEKDAYS[t.getDay()]})`; };
export const shortDay = (day) => { const t = dateOf(day); return `${t.getMonth() + 1}.${t.getDate()}`; };
export const yearOf = (day) => Number(String(day).slice(0, 4));
// For a table row: "12.2 (수)", with the year when it is not `thisYear`.
export const rowDay = (day, thisYear) => `${yearOf(day) === thisYear ? '' : `${yearOf(day)}.`}${shortDay(day)} (${WEEKDAYS[dateOf(day).getDay()]})`;

// --------------------------------------------------------------- entries --

// Stroke depth bands, far to near, as the judging screen's histogram shows
// them. Depth is binned as the voice says it (tenths of a metre).
const tenths = (m) => Math.round((m ?? 0) * 10) / 10;
export const STROKE_BANDS = Object.freeze([
  { label: '길게 아웃', cls: 'out', test: (c) => !c.in && c.dir === 'long' },
  { label: '0~1m', cls: 'in', test: (c) => c.in && !c.short && tenths(c.depth) < 1 },
  { label: '1~2m', cls: 'in', test: (c) => c.in && !c.short && tenths(c.depth) >= 1 && tenths(c.depth) < 2 },
  { label: '2~3m', cls: 'in', test: (c) => c.in && !c.short && tenths(c.depth) >= 2 && tenths(c.depth) < 3 },
  { label: '3m~서비스라인', cls: 'in', test: (c) => c.in && !c.short && tenths(c.depth) >= 3 },
  { label: '짧음', cls: 'in short', test: (c) => c.in && c.short },
  { label: '옆으로 아웃', cls: 'out', test: (c) => !c.in && c.dir === 'wide' },
].map((b) => Object.freeze(b)));

// Ways out (the call's dir).
const DIRS = ['long', 'wide', 'center', 'net'];

// The counts of one day of one practice:
//   n       balls judged (calls; "놓쳤어요" is unsure)
//   in      of them in; near: in-balls called "라인 근처"
//   long, wide, center (serve), net: outs that way
//   unsure  "놓쳤어요"
// stroke also:
//   short   in-balls before the service line
//   depthSum, depthN: depth of the in-balls (m), for their average (as the
//           judging screen's 평균 깊이: every in-ball with a depth)
//   hist    the judging screen's depth histogram (STROKE_BANDS)
// toss (v3.3; countToss): n serves measured (any end), unsure not measured,
//   hits / catches / drops among n; sums (S) and sums of squares (Q) of
//   integer cm (heights, front/back, fall) or ms (dt): apex and apexY over n;
//   contact, contactY, dt and fall over contactN (hits with a contact); toss
//   (release to apex) over tossN. Integers keep them exact as records are
//   taken out again.
export const TOSS_FIELDS = Object.freeze(['apex', 'apexY', 'contact', 'contactY', 'dt', 'fall', 'toss']);
export function emptyEntry(mode) {
  if (mode === 'toss') {
    return { n: 0, unsure: 0, hits: 0, catches: 0, drops: 0, contactN: 0, tossN: 0, ...Object.fromEntries(TOSS_FIELDS.flatMap((k) => [[`${k}S`, 0], [`${k}Q`, 0]])) };
  }
  return mode === 'stroke'
    ? { n: 0, in: 0, near: 0, short: 0, long: 0, wide: 0, net: 0, unsure: 0, depthSum: 0, depthN: 0, hist: STROKE_BANDS.map(() => 0) }
    : { n: 0, in: 0, near: 0, long: 0, wide: 0, center: 0, net: 0, unsure: 0 };
}

const round3 = (x) => Math.round(x * 1000) / 1000;

// Counts one stored call (app.js record: { in, dir, near, depth, short } or
// { unsure: true }) into an entry; sign -1 takes it out again.
export function count(e, rec, sign = 1) {
  if ('apexS' in e) return countToss(e, rec, sign);
  if (rec.unsure) { e.unsure += sign; return e; }
  e.n += sign;
  if (rec.in) {
    e.in += sign;
    if (rec.near) e.near += sign;
  } else if (DIRS.includes(rec.dir) && rec.dir in e) e[rec.dir] += sign;
  if (e.hist) {
    if (rec.in && rec.short) e.short += sign;
    if (rec.in && Number.isFinite(rec.depth)) {
      e.depthSum = round3(e.depthSum + sign * rec.depth);
      e.depthN += sign;
    }
    const b = STROKE_BANDS.findIndex((x) => x.test(rec));
    if (b >= 0) e.hist[b] += sign;
  }
  return e;
}

// A toss record (app.js storeToss: { kind, apex, apexY, contact, contactY,
// dt, fall, toss } in cm and ms, null where not measured; or { unsure: true,
// why }) into a toss entry; sign -1 takes it out again.
const addSq = (e, k, x, sign) => { e[`${k}S`] += sign * x; e[`${k}Q`] += sign * x * x; };
export function countToss(e, rec, sign = 1) {
  if (rec.unsure) { e.unsure += sign; return e; }
  e.n += sign;
  if (rec.kind === 'hit') e.hits += sign;
  else if (rec.kind === 'catch') e.catches += sign;
  else if (rec.kind === 'drop') e.drops += sign;
  addSq(e, 'apex', Number(rec.apex) || 0, sign);
  addSq(e, 'apexY', Number(rec.apexY) || 0, sign);
  if (Number.isFinite(rec.contact)) {
    e.contactN += sign;
    for (const k of ['contact', 'contactY', 'dt', 'fall']) addSq(e, k, Number(rec[k]) || 0, sign);
  }
  if (Number.isFinite(rec.toss)) { e.tossN += sign; addSq(e, 'toss', rec.toss, sign); }
  return e;
}
// The mean and the sd (n - 1) of a toss field, in its unit (cm or ms), or
// null (the sd needs two).
const N_OF = { apex: 'n', apexY: 'n', contact: 'contactN', contactY: 'contactN', dt: 'contactN', fall: 'contactN', toss: 'tossN' };
export const tossMean = (e, k) => (e && e[N_OF[k]] > 0 ? e[`${k}S`] / e[N_OF[k]] : null);
export function tossSd(e, k) {
  const n = e && e[N_OF[k]];
  if (!(n > 1)) return null;
  return Math.sqrt(Math.max(0, (e[`${k}Q`] - e[`${k}S`] ** 2 / n) / (n - 1)));
}

// Several entries of one practice added up.
export function sumEntries(entries, mode) {
  const s = emptyEntry(mode);
  for (const e of entries) {
    for (const k of Object.keys(s)) {
      if (k === 'hist') s.hist = s.hist.map((x, i) => x + ((e.hist && e.hist[i]) || 0));
      else s[k] += Number(e[k]) || 0;
    }
  }
  if (mode === 'stroke') s.depthSum = round3(s.depthSum);
  return s;
}

export const balls = (e) => e.n + e.unsure;
// Percent of the balls judged, or null when none was.
export const share = (k, n) => (n > 0 ? (100 * k) / n : null);
export const avgDepth = (e) => (e.depthN > 0 ? e.depthSum / e.depthN : null);
// As shown: whole percent; changes in percentage points, worked out from
// the whole percents shown, so that the change matches the figures beside it.
export const pctText = (p) => (p === null ? '-' : `${Math.round(p)}%`);
export function deltaPoints(now, before) {
  if (now === null || before === null) return null;
  return Math.round(now) - Math.round(before);
}
export const deltaText = (d) => `${d > 0 ? '+' : d < 0 ? '−' : '±'}${Math.abs(d)}%p`;
export const depthText = (m) => (m === null ? '-' : `${(Math.round(m * 10) / 10).toFixed(1)}m`);

// --------------------------------------------------------------- history --

export const emptyHistory = () => ({ v: 1, days: {} });
export const isHistory = (h) => !!h && h.v === 1 && !!h.days && typeof h.days === 'object' && !Array.isArray(h.days);
const isEmpty = (e) => !(e.n > 0) && !(e.unsure > 0);

// Counts a stored call into the history (sign -1 takes it out again; an
// entry left with nothing in it goes, and so does a day left empty).
export function countInto(h, rec, sign = 1) {
  if (!rec || !Number.isFinite(rec.at)) return;
  const day = dayKey(rec.at), key = keyOf(rec);
  const d = h.days[day] || (h.days[day] = {});
  const e = d[key] || (d[key] = emptyEntry(modeOfKey(key)));
  count(e, rec, sign);
  if (isEmpty(e)) {
    delete d[key];
    if (!Object.keys(d).length) delete h.days[day];
  }
}

// The history as the stored calls give it, for the first start of a version
// that keeps one. Calls taken off the day's stats with [기록 지우기] (since:
// the time of the last clearing, per entry key) are left out, as they are
// taken out of the history now; only the last clearing is known, so only
// calls of its day before it.
export function buildHistory(calls, since = {}) {
  const h = emptyHistory();
  for (const c of calls || []) {
    if (!c || typeof c !== 'object' || !Number.isFinite(c.at)) continue;
    const s = Number(since[keyOf(c)]) || 0;
    if (c.at < s && dayKey(c.at) === dayKey(s)) continue;
    countInto(h, c);
  }
  return h;
}

// A court-side flip in toss mode (v3.3): the front/back of each toss record
// turned round, in place, and in the history, where each counts on its own
// day unless [기록 지우기] took it out (`since`: the toss entry's last
// clearing, the rule of buildHistory). `each(rec, sign)` re-counts a record
// elsewhere as well (an open run or set). A second flip turns them back.
export function flipTosses(h, recs, since = 0, each = null) {
  for (const rec of recs) {
    if (!rec || rec.unsure || !Number.isFinite(rec.at)) continue;
    const kept = !(rec.at < since && dayKey(rec.at) === dayKey(since));
    if (kept) countInto(h, rec, -1);
    if (each) each(rec, -1);
    for (const k of ['apexY', 'contactY']) if (Number.isFinite(rec[k])) rec[k] = -rec[k] || 0;
    if (kept) countInto(h, rec, 1);
    if (each) each(rec, 1);
  }
}

// The days with balls under `key`, oldest first, from day `from` on (and
// up to day `to`): [{ day, e }].
export function daysOf(h, key, from = '', to = '9999-99-99') {
  return Object.keys(h.days).sort()
    .filter((d) => d >= from && d <= to && h.days[d][key] && !isEmpty(h.days[d][key]))
    .map((day) => ({ day, e: h.days[day][key] }));
}

// The last day before `day` on which balls were judged under `key`.
export function dayBefore(h, key, day) {
  const list = daysOf(h, key, '', daysBefore(day, 1)).filter((x) => x.e.n > 0);
  return list.length ? list[list.length - 1] : null;
}

// --------------------------------------------------------------- summary --

const DIR_SAY = { long: '길게', wide: '옆으로', center: '센터 쪽', net: '네트 앞' };

// The set summary: one short sentence, spoken between sets and shown.
//   serve:  "이번 세트 서브 32개, 인 22개, 길게 6개, 옆으로 3개" (the ways
//           out that came up, at most two, the most first)
//   stroke: "이번 세트 40개, 인 29개, 길게 아웃 6개, 평균 1미터 80 안쪽"
//           (depth in the words of the calls)
// The count is of every ball seen, "놓쳤어요" included.
//   toss:   "이번 세트 토스 12개, 평균 2미터 90, 편차 6센티, 앞으로 평균 20센티"
//           (", 못 잰 것 N개" after the count; the apex height's mean and sd;
//           where the hits were hit, or with no hit where the apexes were:
//           ", 정점 뒤로 평균 10센티")
export function setSentence(mode, e) {
  if (mode === 'toss') return tossSentence(e);
  if (mode === 'stroke') {
    const parts = [`이번 세트 ${balls(e)}개`, `인 ${e.in}개`];
    if (e.long > 0) parts.push(`길게 아웃 ${e.long}개`);
    const d = avgDepth(e);
    if (d !== null) parts.push(`평균 ${depthWords(d)} 안쪽`);
    return parts.join(', ');
  }
  const outs = DIRS.map((d) => [d, e[d] || 0]).filter(([, k]) => k > 0)
    .sort((a, b) => b[1] - a[1]).slice(0, 2); // (a stable sort: ties keep long, wide, centre)
  return [`이번 세트 서브 ${balls(e)}개`, `인 ${e.in}개`, ...outs.map(([d, k]) => `${DIR_SAY[d]} ${k}개`)].join(', ');
}

function tossSentence(e) {
  const parts = [`이번 세트 토스 ${balls(e)}개`];
  if (e.unsure > 0) parts.push(`못 잰 것 ${e.unsure}개`);
  if (e.n > 0) {
    parts.push(`평균 ${heightWords(tossMean(e, 'apex') / 100)}`);
    const sd = tossSd(e, 'apex');
    if (sd !== null) parts.push(`편차 ${Math.round(sd)}센티`);
    const hit = e.contactN > 0, f = frontParts((hit ? tossMean(e, 'contactY') : tossMean(e, 'apexY')) / 100);
    const where = hit ? '' : '정점 ';
    parts.push(f.dir ? `${where}${f.dir} 평균 ${f.amount}` : `${where}평균 라인 위`);
  }
  return parts.join(', ');
}

// How the outs of an entry went, for the screen: "길게 6 · 옆으로 3".
export function outsText(e) {
  return DIRS.filter((d) => d in e && e[d] > 0).map((d) => `${DIR_SAY[d]} ${e[d]}`).join(' · ');
}

// ------------------------------------------------------------------- CSV --

const CSV_HEAD = ['날짜', '연습', '코트', '공', '인', '인 %', '라인 근처', '길게 아웃', '옆으로 아웃', '센터 쪽 아웃', '네트 앞 아웃',
  '짧음', '놓쳤어요', '길게 아웃 %', '평균 깊이(m)', '깊이 0~1m', '깊이 1~2m', '깊이 2~3m', '깊이 3m~서비스라인'];
const KEY_ORDER = ['serve', 'stroke.doubles', 'stroke.singles', 'toss'];
// The toss columns (v3.3), after the 19 above, in a file with toss practice.
const TOSS_HEAD = ['잰 토스', '못 잼', '친 토스', '잡은 토스', '안 친 토스', '끝 모름', '정점 평균(m)', '정점 편차(cm)', '정점 앞뒤 평균(cm)', '정점 앞뒤 편차(cm)',
  '타점 수', '타점 평균(m)', '타점 편차(cm)', '타점 앞뒤 평균(cm)', '타점 앞뒤 편차(cm)', '정점→타점 평균(초)', '정점→타점 편차(초)', '떨어진 거리 평균(cm)', '토스 높이 평균(m, 약)'];
const fixedOr = (x, k, div = 1) => (x === null ? '' : (x / div).toFixed(k));
const tossCells = (e) => [
  e.n, e.unsure, e.hits, e.catches, e.drops, e.n - e.hits - e.catches - e.drops,
  fixedOr(tossMean(e, 'apex'), 2, 100), fixedOr(tossSd(e, 'apex'), 1), fixedOr(tossMean(e, 'apexY'), 1), fixedOr(tossSd(e, 'apexY'), 1),
  e.contactN, fixedOr(tossMean(e, 'contact'), 2, 100), fixedOr(tossSd(e, 'contact'), 1), fixedOr(tossMean(e, 'contactY'), 1), fixedOr(tossSd(e, 'contactY'), 1),
  fixedOr(tossMean(e, 'dt'), 3, 1000), fixedOr(tossSd(e, 'dt'), 3, 1000), fixedOr(tossMean(e, 'fall'), 1), fixedOr(tossMean(e, 'toss'), 2, 100),
];
const cell = (x) => {
  const s = x === null || x === undefined ? '' : String(x);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const fixed1 = (p) => (p === null ? '' : (Math.round(p * 10) / 10).toFixed(1));

// One row of a serve or stroke entry (the 19 columns).
function entryRow(day, key, e) {
  const stroke = modeOfKey(key) === 'stroke';
  return [
    day, stroke ? '스트로크' : '서브', stroke ? COURT_NAMES[linesOfKey(key)] : '', e.n, e.in, fixed1(share(e.in, e.n)), e.near, e.long, e.wide,
    stroke ? '' : e.center, e.net, stroke ? e.short : '', e.unsure, fixed1(share(e.long, e.n)),
    stroke ? (avgDepth(e) === null ? '' : avgDepth(e).toFixed(2)) : '',
    ...(stroke ? e.hist.slice(1, 5) : ['', '', '', '']),
  ];
}
const sortedKeys = (d) => Object.keys(d).sort((a, b) => (KEY_ORDER.indexOf(a) + 1 || 9) - (KEY_ORDER.indexOf(b) + 1 || 9));
const csvText = (rows) => `\uFEFF${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;

// Every day entry as CSV, a row per day and practice, oldest first. With a
// byte-order mark and CRLF line ends, so that spreadsheet programs read the
// Korean headers as they are. With toss practice in it (v3.3) the toss
// columns follow, empty on the other rows, and a toss row has only its day
// and practice in the first 19; without, the file is as v3.2 wrote it.
export function historyCSV(h) {
  const withToss = Object.values(h.days).some((d) => d.toss && !isEmpty(d.toss));
  const rows = [withToss ? [...CSV_HEAD, ...TOSS_HEAD] : CSV_HEAD];
  const blank = TOSS_HEAD.map(() => '');
  for (const day of Object.keys(h.days).sort()) {
    const d = h.days[day];
    for (const key of sortedKeys(d)) {
      const e = d[key];
      if (isEmpty(e)) continue;
      if (key === 'toss') rows.push([day, '토스', ...CSV_HEAD.slice(2).map(() => ''), ...tossCells(e)]);
      else rows.push(withToss ? [...entryRow(day, key, e), ...blank] : entryRow(day, key, e));
    }
  }
  return csvText(rows);
}
