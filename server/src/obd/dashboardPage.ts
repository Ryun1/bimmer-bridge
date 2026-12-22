/**
 * The OBD live dashboard's page (spec 4.4, docs/history/specs/2026-12-21-obd-live-dashboard-design.md):
 * one self-contained document, inline CSS and JS each carrying the response's CSP nonce, no external
 * resource of any kind and no inline `style` attribute (the CSP allows styles by nonce only; the
 * script sets styles through the CSSOM, which it allows).
 *
 * The script is two parts, both plain browser JavaScript held as strings:
 * - `DASHBOARD_CORE`: pure functions with no DOM (the reducer of the stream's events, the rates, the
 *   chart window, the thresholds), defining one global `DashCore`; the tests run it in `node:vm`.
 * - the view: DOM, SVG and canvas only, calling `DashCore`. Text from the stream reaches the DOM only
 *   through `textContent` and attribute setters.
 *
 * Times on the page are the events' `m` (monotonic ms since the log's start). "Now" is the newest
 * event's `m` plus the time since it arrived, so the page does not depend on the browser's clock
 * agreeing with the recorder's. A connection's replay (up to 20 000 events at once) is applied
 * without drawing; drawing is batched to at most a few frames a second and stops while the tab is
 * hidden.
 */

/**
 * The page's pure part: defines `DashCore` (newState, apply, rates, windowSeries, beyond, fraction,
 * and the helpers the view shares: nowM, stale, status, portVolts, format). Written without
 * backticks or `${` so it can sit in this template string as it is.
 */
export const DASHBOARD_CORE = String.raw`var DashCore = (function () {
  "use strict";
  /** Samples older than the largest chart window are dropped from memory. */
  var KEEP_MS = 15 * 60 * 1000;
  /** The rates' span. */
  var RATE_MS = 30 * 1000;
  /** A value is stale when older than three of its pid's intervals, and never sooner than this. */
  var STALE_MIN_MS = 5000;
  /** A pid with one sample only (no interval yet) is stale after this. */
  var STALE_ONE_MS = 30 * 1000;

  function newState() {
    return {
      hello: false, before: null, running: false, log: null, order: [], pids: Object.create(null),
      gaps: [], openGap: null, link: true, linkReason: null, ended: null,
      samples: 0, gapCount: 0, req: { ms: [], start: 0 },
      anchorM: 0, anchorAt: 0, anchored: false
    };
  }

  function pidEntry(meta) {
    return { meta: meta, ms: [], vs: [], start: 0, last: null, lastM: null, prevM: null, src: undefined, fails: 0, lastFail: null };
  }

  /** A pid's entry. The map has no prototype, so a pid named __proto__ or constructor is only a name. */
  function pidOf(s, pid) {
    return Object.prototype.hasOwnProperty.call(s.pids, pid) ? s.pids[pid] : null;
  }

  function addPid(s, meta) {
    var had = pidOf(s, meta.pid);
    if (had) return had;
    var p = pidEntry(meta);
    s.pids[meta.pid] = p;
    s.order.push(meta.pid);
    return p;
  }

  function num(x, d) { return typeof x === "number" && isFinite(x) ? x : d; }

  /** The newest event's m and when it arrived: the page's clock. */
  function touch(s, m, nowMs) {
    if (!s.anchored || m >= s.anchorM) { s.anchorM = m; s.anchorAt = nowMs; s.anchored = true; }
  }

  /** The log's time now, in its own m: the newest event's m plus the time since it arrived; an ended log stops at its end. */
  function nowM(s, nowMs) {
    if (s.ended) return s.ended.m;
    if (!s.anchored) return 0;
    return s.anchorM + Math.max(0, nowMs - s.anchorAt);
  }

  /** The first index at or after start whose value is greater than x (ms sorted). */
  function after(ms, start, x) {
    var lo = start, hi = ms.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (ms[mid] > x) hi = mid; else lo = mid + 1; }
    return lo;
  }
  /** The first index at or after start whose value is at least x. */
  function atOrAfter(ms, start, x) {
    var lo = start, hi = ms.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (ms[mid] >= x) hi = mid; else lo = mid + 1; }
    return lo;
  }

  /** Drops what is older than KEEP_MS before the newest m; compacts now and then. */
  function prune(series, cutoff, values) {
    while (series.start < series.ms.length && series.ms[series.start] < cutoff) series.start++;
    if (series.start > 4096 && series.start * 2 > series.ms.length) {
      series.ms = series.ms.slice(series.start);
      if (values) series.vs = series.vs.slice(series.start);
      series.start = 0;
    }
  }

  /** Keeps a series sorted by m even if an event came out of order. */
  function pushSorted(series, m, v, values) {
    var ms = series.ms;
    if (ms.length === 0 || ms[ms.length - 1] <= m) {
      ms.push(m); if (values) series.vs.push(v);
      return;
    }
    var i = after(ms, series.start, m);
    ms.splice(i, 0, m); if (values) series.vs.splice(i, 0, v);
  }

  function request(s, m, nowMs) {
    touch(s, m, nowMs);
    pushSorted(s.req, m, 0, false);
    var cutoff = s.anchorM - KEEP_MS;
    prune(s.req, cutoff, false);
  }

  /** The reducer: applies one stream event to the state and returns the state (a new one for hello). */
  function apply(s, name, d, nowMs) {
    if (name === "hello") {
      var h = newState();
      h.hello = true;
      h.running = !!(d && d.running);
      h.before = d && d.before && typeof d.before === "object" ? d.before : null;
      return h;
    }
    if (!d || typeof d !== "object") return s;
    if (name === "log") {
      // The log hello came with: its counts start from what the replay leaves out. A later log starts from zero.
      var keep = { hello: s.hello, before: s.log ? null : s.before };
      s = newState();
      s.hello = keep.hello;
      s.running = true;
      s.log = d;
      var list = Array.isArray(d.pids) ? d.pids : [];
      for (var i = 0; i < list.length; i++) if (list[i] && typeof list[i].pid === "string") addPid(s, list[i]);
      if (keep.before) {
        s.samples = num(keep.before.samples, 0);
        s.gapCount = num(keep.before.gaps, 0);
        var fails = keep.before.fails && typeof keep.before.fails === "object" ? keep.before.fails : {};
        Object.keys(fails).forEach(function (pid) {
          var fp = pidOf(s, pid), x = fails[pid];
          if (!fp || !x) return;
          fp.fails = num(x.n, 0);
          fp.lastFail = String(x.last);
        });
      }
      return s;
    }
    if (name === "sample") {
      if (typeof d.pid !== "string") return s;
      var m = num(d.m, null), v = num(d.v, null);
      if (m === null || v === null) return s;
      var p = pidOf(s, d.pid) || addPid(s, { pid: d.pid, key: d.pid, name: d.pid, unit: "", weight: 0 });
      s.samples++;
      request(s, m, nowMs);
      // One module a tile, the engine's (no src) once it answers, else the first that did: two modules' values are no one line.
      var module = typeof d.src === "string" ? d.src : null;
      if (p.src === undefined) p.src = module;
      else if (module === null && p.src !== null) {
        p.src = null; p.ms = []; p.vs = []; p.start = 0; p.last = null; p.lastM = null; p.prevM = null;
      } else if (module !== p.src) return s;
      pushSorted(p, m, v, true);
      if (p.lastM === null || m >= p.lastM) { p.prevM = p.lastM; p.last = v; p.lastM = m; }
      else if (p.prevM === null || m > p.prevM) p.prevM = m;
      prune(p, s.anchorM - KEEP_MS, true);
      return s;
    }
    if (name === "readfail") {
      if (typeof d.pid !== "string") return s;
      var fm = num(d.m, null);
      if (fm === null) return s;
      var f = pidOf(s, d.pid) || addPid(s, { pid: d.pid, key: d.pid, name: d.pid, unit: "", weight: 0 });
      // That PID was never asked: no failed reading of it and no request, only the log's clock.
      if (d.status === "reader_busy") { touch(s, fm, nowMs); return s; }
      f.fails++;
      f.lastFail = typeof d.status === "string" ? d.status : "failed";
      request(s, fm, nowMs);
      return s;
    }
    if (name === "gap") {
      var m0 = num(d.m0, null), m1 = num(d.m1, null);
      if (m0 === null || m1 === null) return s;
      s.gaps.push({ m0: m0, m1: m1, reason: typeof d.reason === "string" ? d.reason : "" });
      s.gapCount++;
      s.openGap = null;
      touch(s, m1, nowMs);
      var cut = s.anchorM - KEEP_MS;
      while (s.gaps.length > 0 && s.gaps[0].m1 < cut) s.gaps.shift();
      return s;
    }
    if (name === "link") {
      var at = nowM(s, nowMs);
      if (d.up === false) {
        s.link = false;
        s.linkReason = typeof d.reason === "string" ? d.reason : null;
        s.openGap = { m0: at, m1: null };
      } else if (d.up === true) {
        s.link = true;
        s.linkReason = null;
        // Until the gap line arrives (it follows link up), shade the time the link was down.
        if (s.openGap && s.openGap.m1 === null) s.openGap.m1 = at;
      }
      return s;
    }
    if (name === "end") {
      var em = num(d.m, nowM(s, nowMs));
      // A reconnect the log ended in (no gap line came): keep its span shaded, closed at the end.
      if (s.openGap) s.gaps.push({ m0: s.openGap.m0, m1: s.openGap.m1 === null ? Math.max(s.openGap.m0, em) : s.openGap.m1, reason: s.linkReason || "" });
      touch(s, em, nowMs);
      s.ended = { m: em, reason: typeof d.reason === "string" ? d.reason : "" };
      s.running = false;
      s.link = true;
      s.linkReason = null;
      s.openGap = null;
      if (typeof d.samples === "number") s.samples = d.samples;
      if (typeof d.gaps === "number") s.gapCount = d.gaps;
      return s;
    }
    return s;
  }

  /** Requests a second over the last 30 s: of one pid's samples, or (pid null) every sample and failed reading. */
  function rates(s, pid, nowMs) {
    var series = pid === null || pid === undefined ? s.req : pidOf(s, pid);
    if (!series || !s.log) return 0;
    var now = nowM(s, nowMs);
    var lo = now - RATE_MS;
    var n = after(series.ms, series.start, now) - after(series.ms, series.start, lo);
    var span = Math.min(RATE_MS, Math.max(now, 1000)) / 1000;
    return n / span;
  }

  /**
   * The chart window ending now: segments of [m, v] points (one point before the window, so the line
   * starts at its edge; a new segment after each gap) and the gaps, clipped to the window.
   */
  function windowSeries(s, pid, nowMs, windowMs) {
    var to = nowM(s, nowMs), from = to - windowMs;
    var gaps = [];
    for (var g = 0; g < s.gaps.length; g++) {
      var gp = s.gaps[g];
      if (gp.m1 > from && gp.m0 < to) gaps.push({ m0: Math.max(gp.m0, from), m1: Math.min(gp.m1, to), open: false });
    }
    if (s.openGap) {
      var om1 = s.openGap.m1 === null ? to : s.openGap.m1;
      if (om1 > from && s.openGap.m0 < to) gaps.push({ m0: Math.max(s.openGap.m0, from), m1: Math.min(om1, to), open: s.openGap.m1 === null });
    }
    var segments = [];
    var p = pidOf(s, pid);
    if (p) {
      var i = Math.max(p.start, atOrAfter(p.ms, p.start, from) - 1);
      var end = after(p.ms, p.start, to);
      var seg = [];
      for (; i < end; i++) {
        var m = p.ms[i];
        if (seg.length > 0) {
          var prev = seg[seg.length - 1][0];
          for (var k = 0; k < gaps.length; k++) {
            if (gaps[k].m0 < m && gaps[k].m1 > prev) { segments.push(seg); seg = []; break; }
          }
        }
        seg.push([m, p.vs[i]]);
      }
      if (seg.length > 0) segments.push(seg);
    }
    return { from: from, to: to, segments: segments, gaps: gaps };
  }

  /** Whether a value is past a threshold (strictly, as the summary judges): "above", "below" or null. */
  function beyond(meta, v) {
    if (!meta || typeof v !== "number") return null;
    if (typeof meta.warnAbove === "number" && v > meta.warnAbove) return "above";
    if (typeof meta.warnBelow === "number" && v < meta.warnBelow) return "below";
    return null;
  }

  /** The dial position of a value, clamped 0 to 1; null when the pid has no scale. */
  function fraction(meta, v) {
    if (!meta || typeof meta.min !== "number" || typeof meta.max !== "number" || meta.max <= meta.min) return null;
    var f = (v - meta.min) / (meta.max - meta.min);
    return f < 0 ? 0 : f > 1 ? 1 : f;
  }

  /**
   * How old a pid's value may be before it is stale: three times its own interval (the time
   * between its last two samples), at least 5 s; 30 s when it has had one sample only. So the port
   * voltage, read every 10 s, and a low-weight PID are not stale between two of their readings.
   */
  function staleAfterMs(s, pid) {
    var p = pidOf(s, pid);
    if (!p || p.lastM === null || p.prevM === null) return STALE_ONE_MS;
    return Math.max(STALE_MIN_MS, 3 * (p.lastM - p.prevM));
  }

  /** Whether a pid's last value is older than staleAfterMs (false when it has none). */
  function stale(s, pid, nowMs) {
    var p = pidOf(s, pid);
    if (!p || p.lastM === null) return false;
    return nowM(s, nowMs) - p.lastM > staleAfterMs(s, pid);
  }

  /** The header's state mark; streamUp null: not connected yet. */
  function status(s, streamUp) {
    if (streamUp === null) return { kind: "connecting", text: "Connecting to the recorder", reason: null };
    if (!streamUp) return { kind: "down", text: "Recorder not reachable", reason: null };
    if (!s.log) return { kind: "none", text: "No log yet", reason: null };
    if (s.ended || !s.running) return { kind: "ended", text: "Ended", reason: s.ended ? s.ended.reason : null };
    if (!s.link) return { kind: "reconnecting", text: "Reconnecting to the reader", reason: s.linkReason };
    return { kind: "recording", text: "Recording", reason: null };
  }

  /** The port voltage's last value (ATRV), or null. */
  function portVolts(s) {
    var p = pidOf(s, "ATRV");
    return p && p.last !== null ? p.last : null;
  }

  /** A value as the page shows it: decimals by what it measures. */
  function format(meta, v) {
    if (typeof v !== "number" || !isFinite(v)) return "";
    var key = meta && typeof meta.key === "string" ? meta.key : "";
    var d;
    if (/^(o2|lambda)_/.test(key)) d = 3;
    else if (/^(stft|ltft)_/.test(key) || key === "volts" || key === "ecu_volts" || key === "maf" || key === "timing") d = 1;
    else if (key === "rpm" || key === "speed" || key === "load" || key === "throttle" || key === "coolant" || key === "iat" || key === "ambient") d = 0;
    else if (Math.round(v) === v) d = 0;
    else d = Math.abs(v) < 10 ? 2 : Math.abs(v) < 100 ? 1 : 0;
    var out = v.toFixed(d);
    return out === "-0" || /^-0\.0*$/.test(out) ? out.slice(1) : out;
  }

  return {
    newState: newState, apply: apply, rates: rates, windowSeries: windowSeries, beyond: beyond,
    fraction: fraction, nowM: nowM, stale: stale, staleAfterMs: staleAfterMs, status: status, portVolts: portVolts, format: format,
    KEEP_MS: KEEP_MS
  };
})();
`;

/** The page's view: DOM, SVG and canvas, calling `DashCore`. No backticks or `${` (it sits in a template string). */
const DASHBOARD_VIEW = String.raw`(function () {
  "use strict";
  var SVG = "http://www.w3.org/2000/svg";
  var WINDOWS = [2, 5, 15];
  var state = DashCore.newState();
  var streamUp = null;
  var windowMin = 5;
  var builtFor = null, builtCount = -1;
  var tiles = Object.create(null);
  var pending = false;
  var colours = null;
  var source = null;

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function svg(tag, cls) {
    var e = document.createElementNS(SVG, tag);
    if (cls) e.setAttribute("class", cls);
    return e;
  }
  function setText(e, text) { if (e.textContent !== text) e.textContent = text; }
  function now() { return performance.now(); }

  function readColours() {
    var cs = getComputedStyle(document.documentElement);
    function v(name) { return cs.getPropertyValue(name).trim(); }
    colours = { series: v("--series"), crit: v("--crit"), ink2: v("--ink-2"), rule: v("--rule"), gap: v("--gap"), panel: v("--panel") };
    for (var pid in tiles) tiles[pid].pattern = null;
  }

  function clock(ms) {
    var t = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    var mm = (h > 0 && m < 10 ? "0" : "") + m, ss = (s < 10 ? "0" : "") + s;
    return h > 0 ? h + ":" + mm + ":" + ss : mm + ":" + ss;
  }
  function ago(ms) {
    var t = Math.round(ms / 1000);
    if (t < 60) return t + " s";
    return Math.floor(t / 60) + " min " + (t % 60) + " s";
  }
  function rate(r) { return r.toFixed(1) + " a second"; }
  /** A scale's end: whole numbers as they are, others as the pid's values. */
  function scaleText(meta, v) { return Math.round(v) === v ? String(v) : DashCore.format(meta, v); }

  // The dial: an arc of 240 degrees, open at the bottom.
  var A0 = 150, SWEEP = 240, CX = 50, CY = 48, R = 38;
  function pt(f, r) {
    var a = (A0 + SWEEP * f) * Math.PI / 180;
    return (CX + r * Math.cos(a)).toFixed(2) + " " + (CY + r * Math.sin(a)).toFixed(2);
  }
  function arc(f0, f1) {
    if (f1 < f0) { var t = f0; f0 = f1; f1 = t; }
    if (f1 - f0 < 0.002) f1 = f0 + 0.002;
    var large = SWEEP * (f1 - f0) > 180 ? 1 : 0;
    return "M " + pt(f0, R) + " A " + R + " " + R + " 0 " + large + " 1 " + pt(f1, R);
  }

  function buildTile(pid) {
    var p = state.pids[pid], meta = p.meta;
    var t = { pid: pid };
    var root = el("section", "tile");
    root.setAttribute("aria-label", meta.name || pid);
    var head = el("header", "tile-head");
    head.appendChild(el("h2", "tile-name", meta.name || pid));
    t.rate = el("span", "tile-rate", "");
    head.appendChild(t.rate);
    root.appendChild(head);

    var read = el("div", "tile-read");
    var val = el("div", "tile-val");
    t.num = el("span", "num", "");
    val.appendChild(t.num);
    t.unit = el("span", "unit", meta.unit || "");
    val.appendChild(t.unit);
    t.flag = el("p", "flag", "");
    var vbox = el("div", "tile-vbox");
    vbox.appendChild(val);
    vbox.appendChild(t.flag);
    read.appendChild(vbox);

    if (DashCore.fraction(meta, meta.min) !== null) {
      var d = svg("svg", "dial");
      d.setAttribute("viewBox", "0 0 100 86");
      d.setAttribute("aria-hidden", "true");
      var track = svg("path", "dial-track");
      track.setAttribute("d", arc(0, 1));
      d.appendChild(track);
      t.arc = svg("path", "dial-value");
      d.appendChild(t.arc);
      [meta.warnAbove, meta.warnBelow].forEach(function (th) {
        if (typeof th !== "number") return;
        var f = DashCore.fraction(meta, th);
        var tick = svg("path", "dial-tick");
        tick.setAttribute("d", "M " + pt(f, R - 9) + " L " + pt(f, R + 7));
        d.appendChild(tick);
      });
      var lo = svg("text", "dial-scale"); lo.setAttribute("x", "18"); lo.setAttribute("y", "84"); lo.setAttribute("text-anchor", "middle");
      lo.textContent = scaleText(meta, meta.min);
      var hi = svg("text", "dial-scale"); hi.setAttribute("x", "82"); hi.setAttribute("y", "84"); hi.setAttribute("text-anchor", "middle");
      hi.textContent = scaleText(meta, meta.max);
      d.appendChild(lo); d.appendChild(hi);
      t.zero = DashCore.fraction(meta, Math.min(Math.max(0, meta.min), meta.max));
      read.appendChild(d);
    }
    root.appendChild(read);

    t.canvas = el("canvas", "chart");
    t.canvas.setAttribute("role", "img");
    t.canvas.setAttribute("aria-label", "Chart of " + (meta.name || pid) + " over the chosen window");
    root.appendChild(t.canvas);
    t.foot = el("p", "tile-foot", "");
    root.appendChild(t.foot);
    t.hoverX = null;
    t.canvas.addEventListener("pointermove", function (e) {
      var r = t.canvas.getBoundingClientRect();
      t.hoverX = (e.clientX - r.left) / r.width;
      schedule(0);
    });
    t.canvas.addEventListener("pointerleave", function () { t.hoverX = null; schedule(0); });
    t.root = root;
    t.meta = meta;
    return t;
  }

  function buildTiles() {
    var grid = $("tiles");
    while (grid.firstChild) grid.removeChild(grid.firstChild);
    tiles = Object.create(null);
    builtFor = state.log;
    builtCount = state.order.length;
    $("empty").hidden = !!state.log;
    for (var i = 0; i < state.order.length; i++) {
      var t = buildTile(state.order[i]);
      tiles[state.order[i]] = t;
      grid.appendChild(t.root);
    }
  }

  function renderHeader(nowMs) {
    var st = DashCore.status(state, streamUp);
    var mark = $("mark");
    mark.className = "mark " + st.kind;
    setText($("mark-text"), st.text);
    setText($("mark-reason"), st.reason ? st.reason : "");
    $("mark-reason").hidden = !st.reason;
    var log = state.log;
    setText($("label"), log ? (log.label || log.session || "Log") : "OBD live");
    setText($("preset"), log ? (log.preset || "none") : "");
    setText($("reader"), log ? (log.reader || "") : "");
    $("meta").hidden = !log;
    setText($("time"), log ? clock(DashCore.nowM(state, nowMs)) : "");
    setText($("samples"), log ? String(state.samples) : "");
    setText($("gaps"), log ? String(state.gapCount) : "");
    setText($("rate"), log ? DashCore.rates(state, null, nowMs).toFixed(1) : "");
    var volts = DashCore.portVolts(state);
    setText($("volts"), volts === null ? "" : DashCore.format({ key: "volts" }, volts) + " V");
    $("stats").hidden = !log;
    document.title = (st.kind === "recording" ? "" : st.text + ": ") + "OBD live";
  }

  function renderTile(t, nowMs, win) {
    var p = state.pids[t.pid], meta = t.meta;
    var has = p.last !== null;
    var stale = DashCore.stale(state, t.pid, nowMs);
    var past = has ? DashCore.beyond(meta, p.last) : null;
    setText(t.num, has ? DashCore.format(meta, p.last) : "No reading yet");
    t.num.classList.toggle("none", !has);
    t.unit.hidden = !has || !meta.unit;
    var r = DashCore.rates(state, t.pid, nowMs);
    setText(t.rate, rate(r));
    var flag = "";
    if (past === "above") flag = "\u25B2 Above " + DashCore.format(meta, meta.warnAbove) + (meta.unit ? " " + meta.unit : "");
    else if (past === "below") flag = "\u25BC Below " + DashCore.format(meta, meta.warnBelow) + (meta.unit ? " " + meta.unit : "");
    if (p.src) flag = (flag ? flag + ". " : "") + "From module " + p.src + ", not the engine";
    if (stale) flag = (flag ? flag + ". " : "") + "Stale, " + ago(DashCore.nowM(state, nowMs) - p.lastM) + " old";
    setText(t.flag, flag);
    t.flag.hidden = !flag;
    t.root.classList.toggle("past", !!past);
    t.root.classList.toggle("stale", stale);
    if (t.arc) {
      if (has) {
        var f = DashCore.fraction(meta, p.last);
        t.arc.setAttribute("d", arc(t.zero, f));
        t.arc.setAttribute("visibility", "visible");
      } else t.arc.setAttribute("visibility", "hidden");
    }
    var series = DashCore.windowSeries(state, t.pid, nowMs, win);
    var hover = drawChart(t, series);
    var foot = "";
    if (hover) foot = ago(series.to - hover[0]) + " ago: " + DashCore.format(meta, hover[1]) + (meta.unit ? " " + meta.unit : "");
    else if (p.fails > 0) foot = p.fails + (p.fails === 1 ? " failed reading" : " failed readings") + ", the last: " + p.lastFail;
    setText(t.foot, foot);
  }

  function gapPattern(ctx, dpr) {
    var c = document.createElement("canvas");
    var n = Math.round(6 * dpr);
    c.width = n; c.height = n;
    var g = c.getContext("2d");
    g.strokeStyle = colours.gap;
    g.lineWidth = Math.max(1, dpr);
    g.beginPath();
    g.moveTo(0, n); g.lineTo(n, 0);
    g.moveTo(-n / 2, n / 2); g.lineTo(n / 2, -n / 2);
    g.moveTo(n / 2, n * 1.5); g.lineTo(n * 1.5, n / 2);
    g.stroke();
    return ctx.createPattern(c, "repeat");
  }

  /** Draws the rolling chart; returns the hovered point, if any. */
  function drawChart(t, w) {
    var c = t.canvas, dpr = window.devicePixelRatio || 1;
    var cw = c.clientWidth, ch = c.clientHeight;
    if (cw === 0 || ch === 0) return null;
    var W = Math.round(cw * dpr), H = Math.round(ch * dpr);
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; t.pattern = null; }
    var ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    var meta = t.meta;
    var lo = meta.min, hi = meta.max;
    if (typeof lo !== "number" || typeof hi !== "number") {
      lo = Infinity; hi = -Infinity;
      w.segments.forEach(function (seg) { seg.forEach(function (q) { if (q[1] < lo) lo = q[1]; if (q[1] > hi) hi = q[1]; }); });
      if (!isFinite(lo)) { lo = 0; hi = 1; }
      if (hi - lo < 1e-9) { lo -= 1; hi += 1; }
      var pad = (hi - lo) * 0.1; lo -= pad; hi += pad;
    }
    var top = 4, bottom = ch - 4, span = w.to - w.from;
    function X(m) { return ((m - w.from) / span) * cw; }
    function Y(v) { var f = (v - lo) / (hi - lo); f = f < 0 ? 0 : f > 1 ? 1 : f; return bottom - f * (bottom - top); }

    // Gaps: hatched, so a gap reads without colour.
    if (w.gaps.length > 0) {
      if (!t.pattern) t.pattern = gapPattern(ctx, dpr);
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = t.pattern;
      w.gaps.forEach(function (g) {
        var x0 = Math.floor(X(g.m0) * dpr), x1 = Math.ceil(X(g.m1) * dpr);
        ctx.fillRect(x0, 0, Math.max(dpr, x1 - x0), H);
      });
      ctx.restore();
    }
    // Thresholds: dashed lines.
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = colours.crit;
    [meta.warnAbove, meta.warnBelow].forEach(function (th) {
      if (typeof th !== "number" || th < lo || th > hi) return;
      var y = Math.round(Y(th)) + 0.5;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(cw, y); ctx.stroke();
    });
    ctx.setLineDash([]);
    // The line.
    ctx.strokeStyle = colours.series;
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    var last = null;
    w.segments.forEach(function (seg) {
      ctx.beginPath();
      for (var i = 0; i < seg.length; i++) {
        var x = X(seg[i][0]), y = Y(seg[i][1]);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      if (seg.length === 1) ctx.lineTo(X(seg[0][0]) + 0.5, Y(seg[0][1]));
      ctx.stroke();
      last = seg[seg.length - 1];
    });
    if (last) {
      ctx.fillStyle = colours.series;
      ctx.beginPath(); ctx.arc(X(last[0]), Y(last[1]), 3, 0, Math.PI * 2); ctx.fill();
    }
    // Hover: a crosshair at the nearest point.
    var hovered = null;
    if (t.hoverX !== null) {
      var target = w.from + t.hoverX * span, best = Infinity;
      w.segments.forEach(function (seg) {
        seg.forEach(function (q) { var dm = Math.abs(q[0] - target); if (q[0] >= w.from && dm < best) { best = dm; hovered = q; } });
      });
      if (hovered) {
        var hx = Math.round(X(hovered[0])) + 0.5;
        ctx.strokeStyle = colours.ink2; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(hx, 0); ctx.lineTo(hx, ch); ctx.stroke();
        ctx.fillStyle = colours.series; ctx.strokeStyle = colours.panel; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(X(hovered[0]), Y(hovered[1]), 4, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
    }
    // The scale's ends.
    ctx.fillStyle = colours.ink2;
    ctx.font = "10px ui-sans-serif, system-ui, sans-serif";
    ctx.textBaseline = "top";
    ctx.fillText(scaleText(meta, hi), 2, 1);
    ctx.textBaseline = "bottom";
    ctx.fillText(scaleText(meta, lo), 2, ch - 1);
    return hovered;
  }

  function render() {
    pending = false;
    var nowMs = now();
    if (state.log !== builtFor || state.order.length !== builtCount) buildTiles();
    renderHeader(nowMs);
    var win = windowMin * 60 * 1000;
    for (var i = 0; i < state.order.length; i++) {
      var t = tiles[state.order[i]];
      if (t) renderTile(t, nowMs, win);
    }
  }

  /** Draws at most a few times a second: a replay of thousands of events is one frame. */
  function schedule(delay) {
    if (pending) return;
    pending = true;
    setTimeout(function () { requestAnimationFrame(render); }, delay === undefined ? 200 : delay);
  }

  function on(name) {
    source.addEventListener(name, function (e) {
      var data;
      try { data = JSON.parse(e.data); } catch (err) { return; }
      if (name === "hello") streamUp = true;
      state = DashCore.apply(state, name, data, now());
      schedule();
    });
  }

  function connect() {
    source = new EventSource("/events");
    ["hello", "log", "sample", "readfail", "gap", "link", "end"].forEach(on);
    // EventSource's own error event: the stream is down (a failed reading is "readfail").
    source.addEventListener("error", function () {
      streamUp = false;
      schedule(0);
      // A refusal (such as too many viewers) closes it for good: try again in a while.
      if (source.readyState === 2) setTimeout(connect, 5000);
    });
  }

  function buildWindows() {
    var box = $("windows");
    WINDOWS.forEach(function (n) {
      var b = el("button", "win", n + " min");
      b.type = "button";
      b.setAttribute("aria-pressed", n === windowMin ? "true" : "false");
      b.addEventListener("click", function () {
        windowMin = n;
        var all = box.querySelectorAll("button");
        for (var i = 0; i < all.length; i++) all[i].setAttribute("aria-pressed", all[i] === b ? "true" : "false");
        schedule(0);
      });
      box.appendChild(b);
    });
  }

  readColours();
  if (window.matchMedia) {
    var mq = window.matchMedia("(prefers-color-scheme: dark)");
    var changed = function () { readColours(); schedule(0); };
    if (mq.addEventListener) mq.addEventListener("change", changed);
  }
  window.addEventListener("resize", function () { schedule(100); });
  buildWindows();
  connect();
  // The clock, the staleness and the scrolling charts: once a second while the tab is visible.
  setInterval(function () { if (!document.hidden) schedule(0); }, 1000);
  schedule(0);
})();
`;

const STYLE = `
:root {
  color-scheme: light;
  --bg: #e8ecf0;
  --panel: #ffffff;
  --ink: #17212b;
  --ink-2: #56626e;
  --rule: #d2d9e0;
  --track: #e3e8ed;
  --series: #257de0;
  --crit: #c62f30;
  --crit-bg: #fdeceb;
  --warn: #8a5a00;
  --warn-bg: #fff3d6;
  --good: #0a7d1d;
  --gap: rgba(86, 98, 110, 0.45);
  --focus: #257de0;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #12171d;
    --panel: #1b222a;
    --ink: #e6ecf2;
    --ink-2: #9aa6b2;
    --rule: #2c3540;
    --track: #29323c;
    --series: #4f9bf0;
    --crit: #f07070;
    --crit-bg: #3a1e20;
    --warn: #f2b84b;
    --warn-bg: #3a2e14;
    --good: #3ccc55;
    --gap: rgba(154, 166, 178, 0.4);
    --focus: #4f9bf0;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  background: var(--bg);
  color: var(--ink);
  font: 15px/1.4 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  font-variant-numeric: tabular-nums;
  -webkit-text-size-adjust: 100%;
}
[hidden] { display: none !important; }
.bar {
  position: sticky; top: 0; z-index: 2;
  background: var(--panel);
  border-bottom: 1px solid var(--rule);
  padding: 14px 20px 12px;
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 10px 24px;
  align-items: center;
}
.title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px; min-width: 0; }
h1 { margin: 0; font-size: 22px; font-weight: 650; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.meta { display: flex; flex-wrap: wrap; gap: 2px 16px; margin: 0; color: var(--ink-2); font-size: 13px; }
.meta div, .stats div { display: flex; gap: 6px; align-items: baseline; }
dt { color: var(--ink-2); }
dd { margin: 0; }
.meta dd { color: var(--ink); }
.mark {
  display: inline-flex; align-items: center; gap: 8px;
  padding: 4px 12px 4px 10px; border-radius: 999px;
  font-weight: 600; font-size: 14px;
  background: var(--track); color: var(--ink);
  justify-self: end;
  max-width: 100%;
}
.mark .sym { font-size: 12px; line-height: 1; }
.mark .reason { font-weight: 400; color: var(--ink-2); overflow-wrap: anywhere; }
.mark.recording .sym { color: var(--good); }
.mark.recording .sym::before { content: "\\25CF"; }
.mark.reconnecting { background: var(--warn-bg); color: var(--warn); }
.mark.reconnecting .sym::before { content: "\\21BB"; }
.mark.ended .sym::before { content: "\\25A0"; }
.mark.none .sym::before, .mark.connecting .sym::before { content: "\\25CB"; }
.mark.down { background: var(--crit-bg); color: var(--crit); }
.mark.down .sym::before { content: "\\2715"; }
@media (prefers-reduced-motion: no-preference) {
  .mark.recording .sym { animation: beat 2s ease-in-out infinite; }
  @keyframes beat { 50% { opacity: 0.35; } }
}
.stats {
  grid-column: 1 / -1;
  display: flex; flex-wrap: wrap; gap: 6px 28px; margin: 0;
  font-size: 14px;
}
.stats dd { font-weight: 600; font-size: 17px; }
.controls { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 14px 20px 0; flex-wrap: wrap; }
.controls .legend { margin: 0; color: var(--ink-2); font-size: 13px; }
.windows { display: inline-flex; border: 1px solid var(--rule); border-radius: 8px; overflow: hidden; background: var(--panel); }
.win {
  font: inherit; font-size: 13px; color: var(--ink-2); background: transparent;
  border: 0; padding: 5px 12px; cursor: pointer;
}
.win + .win { border-left: 1px solid var(--rule); }
.win[aria-pressed="true"] { background: var(--ink); color: var(--panel); font-weight: 600; }
.win:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
main { padding: 12px 20px 24px; }
.empty { max-width: 60ch; margin: 48px auto; text-align: center; color: var(--ink-2); }
.empty strong { display: block; color: var(--ink); font-size: 18px; margin-bottom: 6px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px; }
.tile {
  background: var(--panel);
  border: 1px solid var(--rule);
  border-radius: 10px;
  padding: 12px 14px 10px;
  display: flex; flex-direction: column; gap: 6px;
  min-width: 0;
}
.tile.past { border-color: var(--crit); box-shadow: inset 4px 0 0 var(--crit); }
.tile-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.tile-name { margin: 0; font-size: 13px; font-weight: 600; color: var(--ink-2); line-height: 1.3; }
.tile-rate { font-size: 12px; color: var(--ink-2); white-space: nowrap; }
.tile-read { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 76px; }
.tile-vbox { min-width: 0; }
.tile-val { display: flex; align-items: baseline; gap: 6px; }
.num { font-size: 34px; font-weight: 650; letter-spacing: -0.02em; line-height: 1.05; }
.num.none { font-size: 15px; font-weight: 400; color: var(--ink-2); letter-spacing: 0; }
.unit { font-size: 15px; color: var(--ink-2); }
.flag { margin: 4px 0 0; font-size: 13px; font-weight: 600; color: var(--crit); }
.tile.stale .num { color: var(--ink-2); }
.tile.stale:not(.past) .flag { color: var(--warn); }
.dial { width: 92px; height: 80px; flex: none; }
.dial-track, .dial-value { fill: none; stroke-width: 9; stroke-linecap: round; }
.dial-track { stroke: var(--track); }
.dial-value { stroke: var(--series); }
.tile.past .dial-value { stroke: var(--crit); }
.tile.stale .dial-value { stroke: var(--ink-2); }
.dial-tick { stroke: var(--crit); stroke-width: 2.5; stroke-linecap: round; }
.dial-scale { fill: var(--ink-2); font-size: 10px; }
.chart { width: 100%; height: 64px; display: block; border-top: 1px solid var(--rule); touch-action: pan-y; }
.tile-foot { margin: 0; min-height: 1.3em; font-size: 12px; color: var(--ink-2); overflow-wrap: anywhere; }
footer { padding: 0 20px 24px; color: var(--ink-2); font-size: 12px; }
@media (max-width: 560px) {
  .bar { position: static; grid-template-columns: 1fr; padding: 12px 14px 10px; }
  .mark { justify-self: start; }
  .stats { gap: 4px 18px; }
  .controls, main, footer { padding-left: 14px; padding-right: 14px; }
  .tiles { grid-template-columns: 1fr; }
  .num { font-size: 30px; }
}
`;

/** The page, with `nonce` on its style and script tags (the CSP's). */
export function renderDashboardPage(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>OBD live</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<header class="bar">
  <div class="title">
    <h1 id="label">OBD live</h1>
    <dl class="meta" id="meta" hidden>
      <div><dt>Preset</dt><dd id="preset"></dd></div>
      <div><dt>Reader</dt><dd id="reader"></dd></div>
    </dl>
  </div>
  <p class="mark connecting" id="mark" role="status"><span class="sym" aria-hidden="true"></span><span id="mark-text">Connecting to the recorder</span><span class="reason" id="mark-reason" hidden></span></p>
  <dl class="stats" id="stats" hidden>
    <div><dt>Time</dt><dd id="time"></dd></div>
    <div><dt>Samples</dt><dd id="samples"></dd></div>
    <div><dt>Gaps</dt><dd id="gaps"></dd></div>
    <div><dt>Requests a second</dt><dd id="rate"></dd></div>
    <div><dt>Port voltage</dt><dd id="volts"></dd></div>
  </dl>
</header>
<div class="controls">
  <p class="legend">Charts: hatching is a gap in the log; a dashed line is a threshold.</p>
  <div class="windows" id="windows" role="group" aria-label="Chart window"></div>
</div>
<main>
  <div class="empty" id="empty"><strong>No log yet</strong>Start one with obd_log_start; this page fills in as soon as it begins.</div>
  <div class="tiles" id="tiles"></div>
</main>
<footer>Readings from the OBD recorder on this Mac. Nothing on this page can start, stop or change a log. Rates are requests a second over the last 30 s.</footer>
<script nonce="${nonce}">
${DASHBOARD_CORE}
${DASHBOARD_VIEW}
</script>
</body>
</html>
`;
}
