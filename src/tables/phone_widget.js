// @ts-nocheck
/* global Alert, Color, config, DrawContext, FileManager, Font, Keychain, LinearGradient, ListWidget, Pasteboard, Path, Point, Rect, Script, Size, Device */

// The portfolio on the iPhone's Home Screen, for the free app Scriptable. Paste this whole file into a new script there, run
// it once and give it the widget key from daviesluo.com (menu > iPhone widget), then add a Scriptable widget to the Home
// Screen and choose this script in it.
//
// This text holds no secret: the key is typed or pasted in once and kept in the iPhone's Keychain. It opens these few numbers
// and nothing else. A tap on the widget refreshes it at once. By itself it asks to be refreshed every five minutes, and iOS
// decides when it is; the age at the top counts by itself in between, from the moment the prices were read.

const NUMBERS = 'https://flmvxigozjuizpckllvk.supabase.co/functions/v1/widget';
const KEY = 'daviesluo-widget-key';
const KEY_SHAPE = /^dpw_[A-Za-z0-9_-]{43}$/;
const TIMEOUT_S = 10;
const REFRESH_MS = 5 * 60 * 1000;

// ---- The site's colours. The ground is dark in light mode too, as the site is.

const GAIN = '#56d57b', LOSS = '#ff5f5b', INK = '#f4efe3', SOFT = '#8fa398', FAINT = '#73867b';
const GROUND = ['#0f1713', '#090d0b'];

// ---- The numbers in words: the site's two decimals, a true minus, and no sign on a figure that rounds to nought.

const signOf = (rounded) => (rounded > 0 ? '+' : rounded < 0 ? '\u2212' : '');
const grouped = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const dollars = (n) => (Math.round(n) < 0 ? '\u2212' : '') + '$' + grouped(Math.abs(Math.round(n)));
const change = (n) => signOf(Math.round(n)) + '$' + grouped(Math.abs(Math.round(n)));
const percent = (p) => { const r = Number(p.toFixed(2)); return signOf(r) + Math.abs(r).toFixed(2) + '%'; };
const colourOf = (p) => { const r = Number(p.toFixed(2)); return r > 0 ? new Color(GAIN) : r < 0 ? new Color(LOSS) : new Color(INK, 0.5); };

// ---- The key, and the last good answer (kept on this iPhone alone, never in iCloud).

const files = FileManager.local();
const LAST = files.joinPath(files.libraryDirectory(), 'daviesluo-widget.json');
const RUNS = files.joinPath(files.libraryDirectory(), 'daviesluo-widget-runs.json');

const savedKey = () => (Keychain.contains(KEY) ? Keychain.get(KEY) : null);
const forget = () => { if (files.fileExists(LAST)) files.remove(LAST); };

function numbersOf(text) {
  try {
    const n = JSON.parse(text);
    const figures = [n.at, n.total, n.stocks.usd, n.stocks.pct, n.agents.usd, n.agents.pct, ...n.series.flat()];
    return figures.every(Number.isFinite) && n.series.length > 0 ? n : null;
  } catch { return null; }
}

function lastAnswer() {
  try { return files.fileExists(LAST) ? numbersOf(files.readString(LAST)) : null; } catch { return null; }
}

// ---- How far each of the widget's runs came, the newest last: written before each step, so a run iOS stopped halfway says
// where, and a gap says iOS started none. The script's menu in the app shows them.

function lastRuns() {
  try { const r = JSON.parse(files.readString(RUNS)); return Array.isArray(r) ? r : []; } catch { return []; }
}

const older = config.runsInWidget ? lastRuns().slice(-11) : [], began = Date.now();
let said = '';
function step(word) {
  if (!config.runsInWidget) return;
  try { files.writeString(RUNS, JSON.stringify([...older, [began, word]])); } catch { /* the widget matters more */ }
}

function runsInWords() {
  const two = (n) => String(n).padStart(2, '0');
  const lines = lastRuns().slice(-6).reverse().map(([at, word]) => { const d = new Date(at); return `${two(d.getHours())}:${two(d.getMinutes())}  ${word}`; });
  return lines.length ? 'The widget\u2019s last runs:\n' + lines.join('\n') : 'The widget has not run yet.';
}

/** Asks the server: `numbers` when it answered them, `refused` when the key is not the one that works, else neither. */
async function ask(key) {
  const req = new Request(NUMBERS);
  req.headers = { 'x-widget-key': key };
  req.timeoutInterval = TIMEOUT_S;
  try {
    const text = await req.loadString();
    const status = req.response ? req.response.statusCode : 0;
    return { reached: true, refused: status === 401, numbers: status === 200 ? numbersOf(text) : null };
  } catch { return { reached: false, refused: false, numbers: null }; }
}

/** What the widget has to show: the numbers, or the one line said in their place. */
async function read() {
  const key = savedKey();
  if (!key) said = 'no key';
  if (!key) return { line: 'Open Scriptable and run this script to add your key.' };
  step('stopped while asking');
  const a = await ask(key);
  said = a.numbers ? 'new numbers' : a.refused ? 'the key has ended' : a.reached ? 'the server had none' : 'no connection';
  step('stopped while drawing, ' + said);
  if (a.numbers) {
    try { files.writeString(LAST, JSON.stringify(a.numbers)); } catch { /* shown all the same */ }
    return { numbers: a.numbers };
  }
  if (a.refused) { forget(); return { line: 'This key has ended. Make a new one on daviesluo.com.' }; }
  const last = lastAnswer();
  return last ? { numbers: last } : { line: 'No numbers yet. Trying again in a few minutes.' };
}

// ---- The sizes: an iPhone's widgets in points, by its screen. Where a model is not listed, the next smaller one's, which
// always fits.

function frame(family) {
  const s = Device.screenSize(), w = Math.min(s.width, s.height), h = Math.max(s.width, s.height);
  const [small, medium, large] =
    w >= 428 ? [170, 364, 382]
    : w >= 414 ? (h >= 800 ? [169, 360, 379] : [159, 348, 357])
    : w >= 390 ? [158, 338, 354]
    : w >= 360 ? (h >= 750 ? [155, 329, 345] : [148, 321, 324])
    : [141, 292, 311];
  return family === 'small' ? { w: small, h: small, k: small / 170 }
    : { w: medium, h: family === 'large' ? large : small, k: small / 170 };
}

const mono = (size) => Font.regularMonospacedSystemFont(size);
const bold = (size) => Font.boldMonospacedSystemFont(size);
/** The height of a line of that type, and the width of a character. */
const lineOf = (size) => size * 1.2;
const CHAR = 0.62;
/** The type's size, or the largest at which that many characters fit the width: a total of eight digits is not cut. */
const fitted = (size, chars, width) => Math.min(size, width / (chars * CHAR));

function write(to, text, font, colour, scale = 0.6) {
  const t = to.addText(text);
  t.font = font;
  t.textColor = colour;
  t.lineLimit = 1;
  t.minimumScaleFactor = scale;
  return t;
}

function row(to) { const r = to.addStack(); r.layoutHorizontally(); return r; }
function column(to) { const c = to.addStack(); c.layoutVertically(); return c; }

// ---- The curve: the last 24 hours, one colour for the line, the fill and the dot: green when it ends at or above where it
// began, red when below. The dotted line is where it began.

function curve(series, w, h) {
  const first = series[0][1], last = series[series.length - 1][1];
  const colour = last >= first ? GAIN : LOSS;
  const end = series[series.length - 1][0], start = Math.min(series[0][0], end - 24 * 3600);
  const HALO = 5.5, right = w - HALO, top = HALO, bottom = h - HALO;
  let low = Infinity, high = -Infinity;
  for (const [, v] of series) { if (v < low) low = v; if (v > high) high = v; }
  // A day that hardly moved is drawn flat, not blown up to the full height.
  const least = Math.abs(first) * 0.0004;
  if (high - low < least) { const mid = (high + low) / 2; low = mid - least / 2; high = mid + least / 2; }
  if (!(high > low)) { low -= 1; high += 1; }
  const x = (t) => ((t - start) / (end - start || 1)) * right;
  const y = (v) => top + ((high - v) / (high - low)) * (bottom - top);
  const points = series.map(([t, v]) => [x(t), y(v)]);

  const g = new DrawContext();
  g.size = new Size(w, h);
  g.opaque = false;
  g.respectScreenScale = true;

  // Under the line, fading to nothing at the foot: bands a point high, each the part of the area inside it. Every Point is an
  // object of the app's, and iOS stops a widget that takes too much memory, so a band keeps the corners alone: of a run along
  // one of its edges, the first and the last: under 1,000 points in the small size, from 6,300 (2026-12-24).
  const from = Math.floor(Math.min(...points.map((p) => p[1])));
  for (let y0 = from; y0 < h; y0++) {
    const y1 = Math.min(h, y0 + 1);
    if (points.every((p) => p[1] >= y1)) continue;
    const band = new Path();
    band.move(new Point(points[0][0], y1));
    let before = null, edgeAt = y1, held = null;
    const corner = (cx, cy) => {
      if (cy === edgeAt && (cy === y0 || cy === y1)) { held = [cx, cy]; return; }
      if (held) band.addLine(new Point(held[0], held[1]));
      held = null;
      edgeAt = cy;
      band.addLine(new Point(cx, cy));
    };
    for (const p of points) {
      // The line crosses the band's edges between two points: the crossings are corners of the band's shape too.
      if (before) {
        for (const edge of (p[1] > before[1] ? [y0, y1] : [y1, y0])) {
          if ((before[1] - edge) * (p[1] - edge) < 0) corner(before[0] + ((edge - before[1]) / (p[1] - before[1])) * (p[0] - before[0]), edge);
        }
      }
      corner(p[0], Math.min(y1, Math.max(y0, p[1])));
      before = p;
    }
    if (held) band.addLine(new Point(held[0], held[1]));
    band.addLine(new Point(points[points.length - 1][0], y1));
    band.closeSubpath();
    g.addPath(band);
    g.setFillColor(new Color(colour, 0.32 * (1 - (y0 - from) / (h - from))));
    g.fillPath();
  }

  g.setFillColor(new Color(SOFT, 0.45));
  for (let x0 = 0; x0 < w; x0 += 5) g.fillRect(new Rect(x0, y(first) - 0.5, Math.min(2, w - x0), 1));

  // The line in straight pieces with a round at each joint, so a sharp turn makes no spike.
  const WIDTH = 1.8;
  g.setStrokeColor(new Color(colour));
  g.setFillColor(new Color(colour));
  g.setLineWidth(WIDTH);
  for (let i = 0; i < points.length; i++) {
    const [px, py] = points[i];
    if (i > 0) {
      const piece = new Path();
      piece.move(new Point(points[i - 1][0], points[i - 1][1]));
      piece.addLine(new Point(px, py));
      g.addPath(piece);
      g.strokePath();
    }
    g.fillEllipse(new Rect(px - WIDTH / 2, py - WIDTH / 2, WIDTH, WIDTH));
  }
  const [ex, ey] = points[points.length - 1];
  g.setFillColor(new Color(colour, 0.25));
  g.fillEllipse(new Rect(ex - HALO, ey - HALO, 2 * HALO, 2 * HALO));
  g.setFillColor(new Color(colour));
  g.fillEllipse(new Rect(ex - 2.8, ey - 2.8, 5.6, 5.6));
  return g.getImage();
}

function drawCurve(to, series, w, h) {
  const i = to.addImage(curve(series, w, h));
  i.imageSize = new Size(w, h);
  i.resizable = true;
  return i;
}

// ---- The age. iOS counts it by itself ("4 min, 12 sec") and gives such a text all the width there is, its words at the left,
// so it stands in a box as wide as the longest it will say before the next refresh: right-hand edge kept, "ago" beside it.

function ageChars(ms) {
  const s = Math.max(0, ms / 1000), d = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  if (s < 60) return d(Math.floor(s), 'sec', 'sec').length;
  if (s < 3600) return (d(Math.floor(s / 60), 'min', 'min') + ', 59 sec').length;
  if (s < 86400) return (d(Math.floor(s / 3600), 'hr', 'hr') + ', 59 min').length;
  return (d(Math.floor(s / 86400), 'day', 'days') + ', 23 hr').length;
}

function age(to, at, size, colour, ago) {
  const now = Date.now(), since = Math.min(at, now);
  const chars = Math.max(ageChars(now - since), ageChars(now - since + REFRESH_MS));
  const box = row(to);
  box.size = new Size(Math.ceil(chars * CHAR * size), 0);
  const d = box.addDate(new Date(since));
  d.applyRelativeStyle();
  d.rightAlignText();
  d.font = mono(size);
  d.textColor = colour;
  d.lineLimit = 1;
  d.minimumScaleFactor = 0.7;
  if (ago) write(to, ' ago', mono(size), colour, 0.7);
}

function header(to, n, size, ago) {
  const r = row(to);
  r.centerAlignContent();
  write(r, 'PORTFOLIO', mono(size), new Color(SOFT), 0.8);
  r.addSpacer();
  if (n) age(r, n.at, size, new Color(SOFT), ago);
}

const GAP = 6;
/** Sizes at which each day change (amount and percent on a line) fits its width, the same for both. */
function fittedChanges(s, n, width) {
  const wide = (c) => (change(c.usd).length * s.value + percent(c.pct).length * s.percent) * CHAR;
  const k = Math.min(1, (width - GAP) / Math.max(wide(n.stocks), wide(n.agents)));
  return { ...s, value: s.value * k, percent: s.percent * k };
}

/** STOCKS or STRATEGIES: its name, and under it the day's change, the amount with the percent beside it or the percent alone. */
function dayChange(to, name, c, sizes, withAmount) {
  const col = column(to), colour = colourOf(c.pct);
  write(col, name, mono(sizes.label), new Color(SOFT));
  col.addSpacer(1);
  if (!withAmount) { write(col, percent(c.pct), bold(sizes.value), colour); return; }
  const r = row(col);
  r.bottomAlignContent();
  write(r, change(c.usd), bold(sizes.value), colour);
  r.addSpacer(GAP);
  // The smaller figure lifted by the difference of the two sizes' descents, so both stand on one line.
  const p = row(r);
  p.setPadding(0, 0, (sizes.value - sizes.percent) * 0.24, 0);
  write(p, percent(c.pct), mono(sizes.percent), colour);
}

// ---- The three sizes. The texts' heights are taken off and the curve has the rest, so no band is left empty; the flexible
// spacers beside it take up what an iPhone's own size or type adds.

function paint(w, family, n) {
  const f = frame(family), pad = family === 'small' ? Math.round(14 * f.k) : Math.round(15.5 * f.k), k = Math.max(f.k, 0.88);
  const inW = f.w - 2 * pad, inH = f.h - 2 * pad;
  const total = dollars(n.total);
  w.setPadding(pad, pad, pad, pad);
  if (family === 'small') {
    const s = { head: 9 * k, total: 23 * k, label: 8.5 * k, value: 13 * k };
    header(w, n, s.head, false);
    w.addSpacer(3);
    write(w, total, bold(fitted(s.total, total.length, inW)), new Color(INK));
    w.addSpacer(4);
    drawCurve(w, n.series, inW, Math.floor(inH - lineOf(s.head) - lineOf(s.total) - lineOf(s.label) - lineOf(s.value) - 3 - 4 - 5 - 1 - 2));
    w.addSpacer();
    const r = row(w);
    dayChange(r, 'STOCKS', n.stocks, s, false);
    r.addSpacer();
    dayChange(r, 'STRATEGIES', n.agents, s, false);
    return;
  }
  const large = family === 'large';
  const s = large ? { head: 11.5 * k, total: 34 * k, label: 10.5 * k, value: 18 * k, percent: 12.5 * k, axis: 9.5 * k }
    : { head: 10.5 * k, total: 28 * k, label: 9.5 * k, value: 15.5 * k, percent: 11 * k, axis: 8.5 * k };
  header(w, n, s.head, true);
  w.addSpacer(large ? 5 : 3);
  write(w, total, bold(fitted(s.total, total.length, inW)), new Color(INK));
  w.addSpacer(large ? 10 : 5);
  const above = lineOf(s.head) + lineOf(s.total) + (large ? 15 : 8);
  const axis = (to, width) => {
    const r = row(to);
    r.size = new Size(width, 0);
    write(r, '24h ago', mono(s.axis), new Color(FAINT));
    r.addSpacer();
    write(r, 'now', mono(s.axis), new Color(FAINT));
  };
  if (large) {
    const below = lineOf(s.axis) + 3 + 14 + lineOf(s.label) + 1 + lineOf(s.value);
    drawCurve(w, n.series, inW, Math.floor(inH - above - below - 3));
    w.addSpacer(3);
    axis(w, inW);
    w.addSpacer();
    const r = row(w), fit = fittedChanges(s, n, (inW - 14) / 2);
    dayChange(r, 'STOCKS', n.stocks, fit, true);
    r.addSpacer();
    dayChange(r, 'STRATEGIES', n.agents, fit, true);
    return;
  }
  const body = row(w), chartW = Math.round(inW * 0.55), between = Math.round(inW * 0.065);
  const fit = fittedChanges(s, n, inW - chartW - between);
  body.centerAlignContent();
  const left = column(body);
  drawCurve(left, n.series, chartW, Math.floor(inH - above - lineOf(s.axis) - 2 - 2));
  left.addSpacer(2);
  axis(left, chartW);
  body.addSpacer(between);
  const right = column(body);
  dayChange(right, 'STOCKS', n.stocks, fit, true);
  right.addSpacer(Math.round(10 * f.k));
  dayChange(right, 'STRATEGIES', n.agents, fit, true);
  body.addSpacer();
  w.addSpacer();
}

function build(family, state) {
  const w = new ListWidget();
  const g = new LinearGradient();
  g.colors = GROUND.map((c) => new Color(c));
  g.locations = [0, 1];
  w.backgroundGradient = g;
  w.refreshAfterDate = new Date(Date.now() + REFRESH_MS);
  if (state.numbers) {
    // One stack over the whole widget, so a tap anywhere runs the script again in place (Davies, 2026-12-24: it opened the
    // site). Scriptable has had `setAction` since 1.8; before that a tap does what Edit Widget says under When Interacting.
    // The widget is never given an address: one set would take the tap over from that choice and open the browser.
    w.setPadding(0, 0, 0, 0);
    const all = column(w);
    if (typeof all.setAction === 'function') all.setAction('Refresh', { id: 'refresh' });
    paint(all, family, state.numbers);
    return w;
  }
  const pad = Math.round(15 * frame(family).k);
  w.setPadding(pad, pad, pad, pad);
  header(w, null, 9.5, false);
  w.addSpacer();
  const t = write(w, state.line, Font.systemFont(12), new Color(INK, 0.75), 0.8);
  t.lineLimit = 5;
  w.addSpacer();
  return w;
}

// ---- In the app: the key, then a look at the widget.

async function say(title, message) {
  const a = new Alert();
  a.title = title;
  a.message = message;
  a.addAction('OK');
  await a.presentAlert();
}

/** Asks for a key until one works or he stops; whether one was saved. */
async function askForKey() {
  const copied = String(Pasteboard.pasteString() || '').trim();
  let typed = KEY_SHAPE.test(copied) ? copied : '';
  for (;;) {
    const a = new Alert();
    a.title = 'Widget key';
    a.message = typed ? 'The key you copied is filled in. Save it?' : 'Paste the key from daviesluo.com: menu, iPhone widget, Make key.';
    a.addTextField('dpw_...', typed);
    a.addAction('Save');
    a.addCancelAction('Cancel');
    if (await a.presentAlert() === -1) return false;
    typed = String(a.textFieldValue(0) || '').trim();
    if (!KEY_SHAPE.test(typed)) { await say('That is not a widget key', 'A key starts with dpw_ and is 47 characters long. Copy it again from daviesluo.com.'); typed = ''; continue; }
    const answer = await ask(typed);
    if (answer.refused) { await say('This key does not work', 'It was replaced or revoked. Make a new one on daviesluo.com.'); typed = ''; continue; }
    if (!answer.reached) { await say('No connection', 'The key could not be checked. Try again when you are online.'); continue; }
    forget();
    Keychain.set(KEY, typed);
    return true;
  }
}

async function show(family) {
  const w = build(family, await read());
  if (family === 'small') await w.presentSmall();
  else if (family === 'large') await w.presentLarge();
  else await w.presentMedium();
}

/** Whether this Scriptable can run the script at a tap without opening anything (1.8 and later). */
const tapsInPlace = () => typeof new ListWidget().addStack().setAction === 'function';

async function menu() {
  const a = new Alert();
  a.title = 'Portfolio widget';
  a.message = runsInWords() + '\n\n' + (tapsInPlace() ? 'A tap on the widget refreshes it in place.' : 'This Scriptable is older than 1.8: update it in the App Store, and a tap on the widget refreshes it in place.');
  a.addAction('Preview small');
  a.addAction('Preview medium');
  a.addAction('Preview large');
  a.addAction('Change key');
  a.addDestructiveAction('Remove key');
  a.addCancelAction('Done');
  const i = await a.presentSheet();
  if (i >= 0 && i <= 2) return show(['small', 'medium', 'large'][i]);
  if (i === 3 && await askForKey()) return show('medium');
  if (i === 4) {
    Keychain.remove(KEY);
    forget();
    await say('Key removed', 'The key and the last numbers are gone from this iPhone. To end the key itself, revoke it on daviesluo.com.');
  }
}

if (config.runsInWidget) {
  const family = config.widgetFamily === 'small' || config.widgetFamily === 'large' ? config.widgetFamily : 'medium';
  step('stopped at the start');
  try {
    Script.setWidget(build(family, await read()));
    step('done, ' + said);
  } catch (e) {
    step('error: ' + String(e && e.message || e).slice(0, 120));
    throw e;
  }
} else if (savedKey()) {
  await menu();
} else if (await askForKey()) {
  await show('medium');
}
Script.complete();
