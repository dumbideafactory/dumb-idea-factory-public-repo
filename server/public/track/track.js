/*
 * Live trip tracker: the public page.
 *
 * Plain script, no build step and no framework. The only library is the vendored
 * MapLibre GL JS, which is loaded on demand after the dashboard is on screen.
 *
 * Rules this file keeps (the server sends a strict Content-Security-Policy):
 *   - every URL is relative, so the page works at /track/ on one host and at / on another;
 *   - all dynamic text is written with textContent (the one piece of html, the routes' credit
 *     for the map's attribution, is built with that text escaped);
 *   - clocks tick from the server's time (feed.now), never from the viewer's clock;
 *   - the dashboard never waits for, or depends on, the map.
 */
(function () {
  'use strict';

  // ----------------------------- constants -----------------------------

  var GOLD = '#F2D5A0';
  // One colour per driver, in order of first appearance, then grey for any further driver.
  // These four were checked for colour-blind separation: do not substitute others.
  var DRIVER_COLORS = ['#c98500', '#d55181', '#9085e9', '#199e70'];
  var DRIVER_OTHER = '#8a8a8a';
  var STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';
  var BLACK_STYLE = {
    version: 8,
    name: 'Routes on black',
    sources: {},
    layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#050505' } }]
  };
  var MAP_DEADLINE_MS = 8000; // tiles must be on their way this long after the page started
  var MAP_WAIT_MS = 3000; // the map waits at most this long to show with its overlays drawn
  var STYLE_RETRY_MS = [15000, 30000, 60000, 120000]; // then every two minutes
  var DEFAULT_BOUNDS = [[-118.6, 31.0], [-73.8, 41.9]];
  var FOLLOW_ZOOM = 9;
  var LITE_FOLLOW_ZOOM = 7;
  var ROUTE_FALLBACK_COLORS = ['#5B9BFF', '#4CC38A', '#F0923B'];
  // The credit for the route lines when the plan gives none of its own: they are drawn from
  // OpenStreetMap data (server/scripts/route-geometry.mjs), whose licence asks for it. The
  // notice must also say that the data is under that licence, so it is named too.
  var ROUTE_CREDIT = '\u00a9 OpenStreetMap contributors';
  var ROUTE_LICENCE = 'ODbL';
  var POLL_DEFAULT_S = 10;
  var POLL_HIDDEN_S = 60;
  var FETCH_TIMEOUT_MS = 12000;
  var RELOAD_MIN_MS = 5 * 60 * 1000;
  var RELOAD_SPREAD_MS = 45000; // open pages reload over this long after a deploy
  var RELOAD_KEY = 'track.reloadAt';
  var REPORTING_MS = 120000; // a lost car heard from more recently than this is reporting
  var HEARD_AFTER_MS = 45000; // ... if that was more than this after its last position
  var CAR_ANIM_MS = 1000;
  var CAR_JUMP_KM = 40; // a bigger hop than this is shown at once, not animated
  var DASH = String.fromCharCode(8211); // en dash
  var DOT = ' ' + String.fromCharCode(183) + ' '; // middle dot
  var SVGNS = 'http://www.w3.org/2000/svg';
  var T0 = Date.now();

  var doc = document;
  var win = window;
  var canFetch = typeof win.fetch === 'function';
  // What the page works out without a page (clocks, places along a line): track-lib.js.
  var Lib = win.TrackLib;

  // ----------------------------- small helpers -----------------------------

  function $(id) { return doc.getElementById(id); }

  function setText(node, text) {
    if (node && node.textContent !== text) node.textContent = text;
  }

  function show(node, on) {
    if (node && node.hidden === !!on) node.hidden = !on;
  }

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function grouped(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

  function h(tag, cls) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    return e;
  }

  function svgEl(tag, attrs, parent) {
    var e = doc.createElementNS(SVGNS, tag);
    for (var k in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, attrs[k]);
    }
    if (parent) parent.appendChild(e);
    return e;
  }

  function reduced() {
    try {
      return !!(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) {
      return false;
    }
  }

  function warn(what, err) {
    try {
      if (win.console && win.console.warn) win.console.warn('[tracker] ' + what, err || '');
    } catch (e) { /* nothing to do */ }
  }

  var framed = (function () {
    try { return win.top !== win.self; } catch (e) { return true; }
  })();
  if (framed) doc.documentElement.classList.add('framed');

  // A preview token in the page URL rides along on every data request, and so does the
  // "follow the latest data" switch of a replay preview. That switch is sent under both of
  // its names (asOf=latest and latest=1) so either spelling in the link works.
  var pageQS = (function () {
    try {
      var sp = new URLSearchParams(win.location.search);
      var pv = sp.get('pv');
      if (!pv) return '';
      var latest = sp.get('asOf') === 'latest' || sp.get('latest') === '1';
      return 'pv=' + encodeURIComponent(pv) + (latest ? '&asOf=latest&latest=1' : '');
    } catch (e) {
      return '';
    }
  })();

  function dataUrl(name, extra) {
    var q = [];
    if (extra) q.push(extra);
    if (pageQS) q.push(pageQS);
    return name + (q.length ? '?' + q.join('&') : '');
  }

  function getJSON(url, timeoutMs, crossOrigin) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, timeoutMs || FETCH_TIMEOUT_MS) : 0;
    var init = { credentials: crossOrigin ? 'omit' : 'same-origin' };
    if (ctl) init.signal = ctl.signal;
    return win.fetch(url, init).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      clearTimeout(timer);
      return j;
    }, function (e) {
      clearTimeout(timer);
      throw e;
    });
  }

  // ----------------------------- time and number formats -----------------------------

  // The clocks are worked out in track-lib.js (loaded just before this file), where they are
  // tested: by Intl where the browser has time zones, else by the summer-time rule.
  var FMT = Lib.clockFormats();

  /** Wall-clock parts of an instant in zone 'et', 'pt' or 'local'. */
  function parts(ms, zone) { return Lib.clockParts(ms, zone, FMT[zone]); }

  /** ' ET' after a clock of zone 'et' (the start's), ' PT' after one of 'pt' (the finish's): the plan's own zones' names. */
  function zl(zone, ms) { var l = Lib.zoneLabel(zone, ms); return l ? ' ' + l : ''; }

  function clock(ms, zone) { var p = parts(ms, zone); return p.h + ':' + p.min + ' ' + p.ap; }
  function dayClock(ms, zone) { var p = parts(ms, zone); return p.wd + ' ' + p.h + ':' + p.min + ' ' + p.ap; }
  function dateClock(ms, zone) {
    var p = parts(ms, zone);
    return p.wd + ' ' + p.mon + ' ' + p.day + ', ' + p.h + ':' + p.min + ' ' + p.ap;
  }
  function toMinute(ms) { return Math.round(ms / 60000) * 60000; }

  /** 7:42:18 */
  function hms(sec) {
    sec = Math.max(0, Math.floor(sec));
    return Math.floor(sec / 3600) + ':' + pad2(Math.floor((sec % 3600) / 60)) + ':' + pad2(sec % 60);
  }

  /** 2d 07:41:12 */
  function countdown(sec) {
    sec = Math.max(0, Math.ceil(sec));
    var d = Math.floor(sec / 86400);
    sec -= d * 86400;
    return (d ? d + 'd ' : '') + pad2(Math.floor(sec / 3600)) + ':' + pad2(Math.floor((sec % 3600) / 60)) + ':' + pad2(sec % 60);
  }

  /** "10 min", "1 h 5 min" (rounded to the minute) */
  function minsRounded(sec) {
    var m = Math.max(1, Math.round(sec / 60));
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
  }

  /** Whole minutes passed: "under 1 min", "4 min", "1 h 12 min" */
  function minsPassed(sec) {
    var m = Math.floor(Math.max(0, sec) / 60);
    if (m < 1) return 'under 1 min';
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
  }

  /** "6 s ago", "3 min ago" */
  function ago(sec) {
    sec = Math.max(0, Math.floor(sec));
    if (sec < 60) return sec + ' s ago';
    if (sec < 3600) return Math.floor(sec / 60) + ' min ago';
    return Math.floor(sec / 3600) + ' h ' + Math.floor((sec % 3600) / 60) + ' min ago';
  }

  // ----------------------------- state -----------------------------

  var S = {
    feed: null,
    plan: null,
    offset: 0,          // server clock minus this device's clock, ms
    haveOffset: false,
    pollSec: POLL_DEFAULT_S,
    fails: 0,
    inFlight: false,
    pollTimer: 0,
    tickTimer: 0,
    lastPollAt: 0,
    firstPage: null,
    reloading: false,
    eased: false,       // the first figures are on screen: later ones ease
    planBusy: false,
    planFails: 0,
    planRetries: 0,
    planTriedAt: 0,
    // old: the path of an earlier epoch, drawn until all of the new one is in. gen counts the
    // epoch changes and the blanks (a hide): a reply asked for before one of them is dropped.
    path: { epoch: null, pts: [], want: 0, busy: false, old: null, gen: 0 },
    routeState: { active: null, dim: [], started: false, key: '' },
    view: null,
    mode: 'whole'       // 'whole' | 'follow' | 'free'
  };

  var car = { shown: null, target: null, hdg: null, st: 'live', raf: 0 };

  function serverNow() { return Date.now() + S.offset; }

  /**
   * feed.now can be a few seconds old when it arrives (caches, slow links), which only ever
   * makes the server look earlier than it is. So keep the largest offset seen, and start
   * over when a sample is far off (the viewer's clock was changed, or a replay preview).
   */
  function syncClock(feedNow) {
    var sample = feedNow - Date.now();
    if (!S.haveOffset || Math.abs(sample - S.offset) > 15000 || sample > S.offset) S.offset = sample;
    S.haveOffset = true;
  }

  // ----------------------------- elements -----------------------------

  var el = {
    app: $('app'), word: $('st-word'), tick: $('st-tick'), ago: $('st-ago'), net: $('st-net'),
    where: $('where'), whereText: $('where-text'), offRoute: $('off-route'), samplePlan: $('sample-plan'),
    local: $('local'), localSun: $('local-sun'), localMoon: $('local-moon'), localTime: $('local-time'), localRest: $('local-rest'),
    note: $('st-note'),
    etaLabel: $('eta-label'), eta: $('eta'), etaZone: $('eta-zone'), etaSub: $('eta-sub'), ahead: $('ahead'), aheadText: $('ahead-text'),
    dialRow: $('dial-row'), dial: $('dial'), speedNow: $('speed-now'), speedPlan: $('speed-plan'),
    elapsed: $('elapsed'), elapsedPct: $('elapsed-pct'), togo: $('togo'), togoPct: $('togo-pct'),
    timeBar: $('time-bar'), timeDone: $('time-done'),
    avatar: $('avatar'), driver: $('driver'), driverSince: $('driver-since'), next: $('next'), nextIn: $('next-in'),
    start: $('start'), fs: $('fs'),
    mapWrap: $('map-wrap'), map: $('map'), mapNote: $('map-note'), mapCredit: $('map-credit'),
    btnWhole: $('btn-whole'), btnFollow: $('btn-follow'),
    ribbon: $('ribbon'), rbDone: $('rb-done'), rbOf: $('rb-of'), rbLeft: $('rb-left'), rbBar: $('rb-bar'), legs: $('legs'),
    result: $('result'), resClock: $('res-clock'), resTimeSr: $('res-time-sr'),
    resRanks: $('res-ranks'), resOverall: $('res-overall'), resClass: $('res-class'), resSrc: $('res-src'),
    resRoute: $('res-route'), resNums: $('res-nums'), resAhead: $('res-ahead'), resAheadText: $('res-ahead-text'),
    drivers: $('drivers'), drvHead: $('drv-head'), drvBody: $('drv-body'), drvNote: $('drv-note'),
    photoCard: $('photo-card'), photoCardImg: $('photo-card-img'), photoCardCount: $('photo-card-count'),
    lightbox: $('lightbox'), lbImg: $('lb-img'), lbCap: $('lb-cap'), lbPrev: $('lb-prev'), lbNext: $('lb-next'), lbClose: $('lb-close')
  };

  // The next stop's second line holds two parts, the distance and the place after it, so
  // the stylesheet can drop the place alone (.nx-place) where a banner has taken the room.
  if (el.nextIn) {
    el.nextIn.textContent = '';
    el.nextIn.hidden = true;
    el.nextDist = el.nextIn.appendChild(h('span'));
    el.nextPlace = el.nextIn.appendChild(h('span', 'nx-place'));
  }

  // ----------------------------- speedometer -----------------------------

  /**
   * 270 degree dial, 0 to 120 mph, drawn once and then only adjusted: a gold bezel, a dark
   * face, a faint track with a glowing gold arc from 0 to the average, the gold needle on
   * the average (the same figure to one decimal underneath), a blue mark at the rim for the
   * plan average and a white ring bead on the arc for the current speed.
   */
  function buildDial(host) {
    var cx = 150;
    var cy = 140;
    var MAX = 120;
    var R_ARC = 108;
    function f2(n) { return n.toFixed(2); }
    function rad(v) { return ((225 - (clamp(v, 0, MAX) / MAX) * 270) * Math.PI) / 180; } // 0 mph is at lower left
    function pt(v, r) {
      var a = rad(v);
      return [cx + r * Math.cos(a), cy - r * Math.sin(a)];
    }
    function arc(v0, v1, r) {
      var p0 = pt(v0, r);
      var p1 = pt(v1, r);
      return 'M' + f2(p0[0]) + ' ' + f2(p0[1]) + 'A' + r + ' ' + r + ' 0 ' + (((v1 - v0) / MAX) * 270 > 180 ? 1 : 0) + ' 1 ' + f2(p1[0]) + ' ' + f2(p1[1]);
    }
    // A clockwise turn from the zero mark about the dial's centre, spelled out so it does
    // not lean on transform-origin.
    function turn(v) {
      return 'translate(' + cx + 'px, ' + cy + 'px) rotate(' + f2((clamp(v, 0, MAX) / MAX) * 270) + 'deg) translate(' + -cx + 'px, ' + -cy + 'px)';
    }
    function stops(grad, list) {
      for (var i = 0; i < list.length; i++) svgEl('stop', { offset: list[i][0], 'stop-color': list[i][1] }, grad);
    }

    var svg = svgEl('svg', { viewBox: '0 0 300 268', 'class': 'dial-svg', role: 'img', focusable: 'false', 'aria-label': 'Speedometer' });
    var defs = svgEl('defs', {}, svg);
    stops(svgEl('radialGradient', { id: 'dl-face', cx: '50%', cy: '38%', r: '70%' }, defs),
      [[0, '#242424'], [0.62, '#101010'], [1, '#050505']]);
    stops(svgEl('linearGradient', { id: 'dl-bezel', x1: 0, y1: 0, x2: 1, y2: 1 }, defs),
      [[0, '#fff3d6'], [0.28, '#b8975a'], [0.52, '#f2d5a0'], [0.78, '#7d6535'], [1, '#e9cf9d']]);
    // Runs from the lower left of the value arc to its upper right; set() keeps it on the arc's box.
    var valGrad = svgEl('linearGradient', { id: 'dl-val', gradientUnits: 'userSpaceOnUse', x1: 42, y1: 216, x2: 258, y2: 32 }, defs);
    stops(valGrad, [[0, '#c9a45c'], [1, '#ffe9bd']]);
    var whole = { filterUnits: 'userSpaceOnUse', x: 0, y: 0, width: 300, height: 268 };
    whole.id = 'dl-sh';
    svgEl('feDropShadow', { dx: 0, dy: 2, stdDeviation: 2.4, 'flood-color': '#000', 'flood-opacity': 0.8 }, svgEl('filter', whole, defs));
    whole.id = 'dl-glow';
    var glow = svgEl('filter', whole, defs);
    svgEl('feGaussianBlur', { stdDeviation: 3.2, result: 'b' }, glow);
    var merge = svgEl('feMerge', {}, glow);
    svgEl('feMergeNode', { 'in': 'b' }, merge);
    svgEl('feMergeNode', { 'in': 'SourceGraphic' }, merge);

    // bezel and face
    svgEl('circle', { cx: cx, cy: cy, r: 126, fill: '#000' }, svg);
    svgEl('circle', { cx: cx, cy: cy, r: 124, fill: 'none', stroke: 'url(#dl-bezel)', 'stroke-width': 4.5 }, svg);
    svgEl('circle', { cx: cx, cy: cy, r: 119, fill: 'url(#dl-face)', stroke: 'rgba(255,255,255,.06)', 'stroke-width': 1 }, svg);

    // track, and the value arc: the same path, shown from 0 to the average by its dash
    svgEl('path', { d: arc(0, MAX, R_ARC), fill: 'none', stroke: 'rgba(255,255,255,.09)', 'stroke-width': 7, 'stroke-linecap': 'round' }, svg);
    var valArc = svgEl('path', {
      d: arc(0, MAX, R_ARC), 'class': 'd-val', fill: 'none', stroke: 'url(#dl-val)', 'stroke-width': 7,
      'stroke-linecap': 'round', pathLength: 270, filter: 'url(#dl-glow)'
    }, svg);
    valArc.style.strokeDasharray = '0 270';
    valArc.style.opacity = '0';

    // ticks every 5, numerals every 20
    for (var v = 0; v <= MAX; v += 5) {
      var major = v % 20 === 0;
      var mid = v % 10 === 0;
      var a = pt(v, 99);
      var b = pt(v, major ? 86 : mid ? 91 : 94);
      svgEl('line', {
        x1: f2(a[0]), y1: f2(a[1]), x2: f2(b[0]), y2: f2(b[1]),
        stroke: major ? '#f3ead4' : mid ? '#9c9483' : '#5e5a50', 'stroke-width': major ? 2.4 : mid ? 1.5 : 1, 'stroke-linecap': 'round'
      }, svg);
      if (major) {
        var t = pt(v, 72);
        svgEl('text', { x: f2(t[0]), y: f2(t[1] + 4.5), 'class': 'd-num', 'text-anchor': 'middle' }, svg).textContent = String(v);
      }
    }

    // plan mark at the rim, bead for the current speed on the arc
    var planMark = svgEl('path', { fill: '#4a87de', stroke: '#000', 'stroke-width': 0.8 }, svg);
    planMark.style.display = 'none';
    var bead0 = pt(0, R_ARC);
    var bead = svgEl('circle', { cx: f2(bead0[0]), cy: f2(bead0[1]), r: 5.2, fill: '#000', stroke: '#fff', 'stroke-width': 2.2, 'class': 'd-rot' }, svg);
    bead.style.transform = turn(0);
    bead.style.display = 'none';

    // needle, drawn on the zero mark and turned; its shadow stays underneath whichever way it points
    var a0 = rad(0);
    var tip = pt(0, 96);
    var half = 5.5;
    var needleD = 'M' + f2(tip[0]) + ' ' + f2(tip[1]) +
      'L' + f2(cx + half * Math.cos(a0 + Math.PI / 2)) + ' ' + f2(cy - half * Math.sin(a0 + Math.PI / 2)) +
      'L' + f2(cx - 20 * Math.cos(a0)) + ' ' + f2(cy + 20 * Math.sin(a0)) +
      'L' + f2(cx + half * Math.cos(a0 - Math.PI / 2)) + ' ' + f2(cy - half * Math.sin(a0 - Math.PI / 2)) + 'Z';
    var needle = svgEl('path', { d: needleD, fill: GOLD, 'class': 'd-rot' }, svgEl('g', { filter: 'url(#dl-sh)' }, svg));
    needle.style.transform = turn(0);
    svgEl('circle', { cx: cx, cy: cy, r: 10.5, fill: '#0b0b0b', stroke: 'url(#dl-bezel)', 'stroke-width': 2.6 }, svg);
    svgEl('circle', { cx: cx, cy: cy, r: 3.2, fill: GOLD }, svg);

    // readout
    var avgText = svgEl('text', { x: cx, y: 229, 'class': 'd-avg', 'text-anchor': 'middle' }, svg);
    avgText.textContent = DASH;
    svgEl('text', { x: cx, y: 243, 'class': 'd-unit', 'text-anchor': 'middle' }, svg).textContent = 'AVERAGE MPH';

    host.insertBefore(svg, host.firstChild);

    var lastKey = '';
    return {
      /** o = { avg, plan, now, showNow } with numbers or null */
      set: function (o) {
        var key = [o.avg, o.plan, o.now, o.showNow].join('|');
        if (key === lastKey) return;
        lastKey = key;

        // Average: needle, arc and figure. Unknown: needle on 0 and a dash.
        var hasAvg = isNum(o.avg);
        var avg = hasAvg ? clamp(o.avg, 0, MAX) : 0;
        needle.style.transform = turn(avg);
        valArc.style.strokeDasharray = ((avg / MAX) * 270).toFixed(1) + ' 270';
        valArc.style.opacity = hasAvg && avg >= 1 ? '' : '0';
        var x0 = pt(avg >= 20 ? 20 : avg, R_ARC)[0]; // the arc's leftmost point is at 20
        var x1 = avg >= 100 ? cx + R_ARC : Math.max(pt(0, R_ARC)[0], pt(avg, R_ARC)[0]);
        var y1 = avg >= 60 ? cy - R_ARC : pt(avg, R_ARC)[1];
        valGrad.setAttribute('x1', f2(x0));
        valGrad.setAttribute('x2', f2(Math.max(x1, x0 + 1)));
        valGrad.setAttribute('y2', f2(Math.min(y1, 215)));
        setText(avgText, hasAvg ? o.avg.toFixed(1) : DASH);

        var hasPlan = isNum(o.plan);
        planMark.style.display = hasPlan ? '' : 'none';
        if (hasPlan) {
          var pa = rad(o.plan);
          var apex = pt(o.plan, 117);
          planMark.setAttribute('d',
            'M' + f2(apex[0]) + ' ' + f2(apex[1]) +
            'L' + f2(cx + 124 * Math.cos(pa + 0.05)) + ' ' + f2(cy - 124 * Math.sin(pa + 0.05)) +
            'L' + f2(cx + 124 * Math.cos(pa - 0.05)) + ' ' + f2(cy - 124 * Math.sin(pa - 0.05)) + 'Z');
        }

        var hasNow = !!o.showNow && isNum(o.now);
        bead.style.display = hasNow ? '' : 'none';
        if (hasNow) bead.style.transform = turn(o.now);

        var label = 'Speedometer. ';
        label += hasAvg ? 'Average speed ' + o.avg.toFixed(1) + ' miles per hour. ' : 'Average speed not available yet. ';
        if (hasPlan) label += 'Plan average ' + Math.round(o.plan) + ' miles per hour. ';
        if (o.showNow) {
          label += !isNum(o.now) ? 'Current speed unknown.' : o.now < 0.5 ? 'Currently stopped.' : 'Current speed ' + Math.round(o.now) + ' miles per hour.';
        }
        svg.setAttribute('aria-label', label.replace(/\s+$/, ''));
      }
    };
  }

  var dial = null;

  // ----------------------------- dashboard -----------------------------

  function planDepart() {
    var f = S.feed;
    if (f && f.plan && isNum(f.plan.depart)) return f.plan.depart;
    return S.plan && isNum(S.plan.depart) ? S.plan.depart : null;
  }

  function planTotalS() {
    var f = S.feed;
    if (f && f.plan && isNum(f.plan.totalS)) return f.plan.totalS;
    return S.plan && isNum(S.plan.totalS) ? S.plan.totalS : null;
  }

  /** The id of the route of record, from the feed or else from the plan. */
  function planRouteId() {
    var f = S.feed;
    if (f && f.plan && typeof f.plan.route === 'string' && f.plan.route) return f.plan.route;
    return S.plan ? S.plan.planRoute : null;
  }

  /** The state to show: the feed's, except that a countdown past its departure shows as overdue. */
  function stateNow(f, now) {
    if (!f) return 'init';
    var s = f.state;
    if (s === 'pre') {
      var dep = planDepart();
      if (dep !== null && now >= dep) return 'overdue';
    }
    return s === 'pre' || s === 'overdue' || s === 'live' || s === 'stopped' || s === 'lost' ||
      s === 'paused' || s === 'finished' ? s : 'off';
  }

  /**
   * Where the car is, for the gold line: the feed's own wording ("96 mi past Columbus, OH")
   * while there is a position. On a route other than the plan route the feed has no place
   * name, so the route is named instead.
   */
  function placeLine(f) {
    if (!f.pos) return '';
    if (typeof f.near === 'string' && f.near.trim()) return f.near.trim();
    var id = f.route && typeof f.route.id === 'string' ? f.route.id : null;
    if (id && id !== planRouteId() && S.plan) {
      for (var i = 0; i < S.plan.routes.length; i++) {
        if (S.plan.routes[i].id === id) return 'On the ' + S.plan.routes[i].name + ' route';
      }
    }
    return '';
  }

  /**
   * When the car came to rest, or was last heard: the feed says so (stateSince) once the
   * server sends it; until then it is the time of the last fix, or of the last message.
   */
  function stateSince(f) {
    if (isNum(f.stateSince)) return f.stateSince;
    return f.pos && isNum(f.pos.t) ? f.pos.t : f.heard;
  }

  /**
   * The moment the car on screen is shown as of, on this page's clock, to count how long a
   * state has held from. A feed published with a delay says which moment it shows (asOf,
   * its now less the delay); that moment moves on by the time since the feed's own now.
   * Without asOf (or with one that makes no sense) it is now, as it always was.
   */
  function shownAt(f, now) {
    return isNum(f.asOf) && isNum(f.now) && f.asOf <= f.now ? f.asOf + (now - f.now) : now;
  }

  /**
   * The phones still report although the car has no new position ("lost"): it stopped at
   * once from speed, or it is out of GPS. Not the same as hearing nothing at all: the last
   * message before a silence arrives with the last position or within half a minute of it,
   * so only one heard well after that position counts.
   */
  function stillReports(f, now) {
    var seen = stateSince(f);
    return isNum(f.heard) && isNum(seen) && f.heard - seen > HEARD_AFTER_MS &&
      shownAt(f, now) - f.heard < REPORTING_MS;
  }

  /**
   * The status row (lamp, state word, the ticking part beside it, "updated ... ago") and the
   * gold line under it. Only the state word sits in the live region.
   */
  function renderStatus(f, st, now) {
    var word = '';
    var tick = '';
    var agoText = '';
    var where = '';
    var look = st; // what the lamp shows
    // The figures are the sample plan's (the server says so in plan.json): marked as such.
    var sample = !!(S.plan && S.plan.sample);

    if (st === 'init') {
      word = canFetch ? 'CONNECTING' : 'UNAVAILABLE';
      if (!canFetch) where = 'This browser cannot show the live tracker.';
    } else if (st === 'pre') {
      var dep = planDepart();
      if (dep === null) {
        word = 'WAITING FOR THE START';
        // The plan that ships, with no departure of the team's own yet.
        if (sample) where = 'No departure has been set yet.';
      } else {
        word = 'STARTS IN';
        tick = countdown((dep - now) / 1000);
        var place = S.plan && S.plan.start && S.plan.start.name ? DOT + S.plan.start.name : '';
        where = dateClock(dep, 'et') + zl('et', dep) + place;
      }
    } else if (st === 'overdue') {
      word = 'ANY MINUTE NOW';
      where = 'Waiting for the car to leave the garage.';
    } else if (st === 'live') {
      word = 'LIVE';
      if (isNum(f.heard)) agoText = 'updated ' + ago((shownAt(f, now) - f.heard) / 1000);
      where = placeLine(f);
    } else if (st === 'stopped') {
      word = 'STOPPED';
      var stoodAt = shownAt(f, now);
      if (isNum(f.heard)) agoText = 'updated ' + ago((stoodAt - f.heard) / 1000);
      var since = stateSince(f);
      var at = placeLine(f);
      var bits = [];
      if (at) bits.push(at);
      if (isNum(since)) bits.push((at ? 'stopped ' : 'Stopped ') + minsPassed((stoodAt - since) / 1000));
      bits.push((bits.length ? 'fuel' : 'Fuel') + ' and driver changes are in the plan');
      where = bits.join(DOT);
    } else if (st === 'lost') {
      var reports = stillReports(f, now);
      word = reports ? 'NO MOVEMENT' : 'NO SIGNAL';
      if (reports) look = 'nomove';
      // The position on the map is the last one heard: say so, and how old it is.
      var seen = stateSince(f);
      if (isNum(seen)) agoText = (reports ? 'seen ' : 'updated ') + ago((shownAt(f, now) - seen) / 1000);
      var lost = [];
      var here = placeLine(f);
      if (here) {
        // The server says "near Columbus, OH", "12 mi to St. Louis, MO" or "83 mi past ...".
        var named = typeof f.near === 'string' && f.near.trim() === here;
        lost.push(named ? 'Last seen ' + (/^(near\b|\d)/i.test(here) ? '' : 'near ') + here : here);
      }
      if (reports) lost.push((lost.length ? 'the' : 'The') + ' phones still report: stopped, or out of GPS');
      if (f.time) lost.push((lost.length ? 'the' : 'The') + ' estimate assumes the car is still moving');
      where = lost.join(DOT);
    } else if (st === 'paused') {
      word = 'PAUSED';
      where = 'Tracking is paused. Back shortly.';
    } else if (st === 'finished') {
      word = 'FINISHED';
      where = placeLine(f);
      if (!where) {
        var done = [];
        if (isNum(f.finish)) done.push('Arrived ' + dayClock(f.finish, 'pt') + zl('pt', f.finish));
        if (f.speed && isNum(f.speed.avg)) done.push((done.length ? 'average ' : 'Average ') + f.speed.avg.toFixed(1) + ' mph');
        where = done.join(DOT);
      }
    } else {
      word = 'OFFLINE';
      where = 'The tracker is offline.';
    }

    var offRoute = !!f && !!f.pos && !!f.route && f.route.offRoute === true && (st === 'live' || st === 'stopped' || st === 'lost');

    if (el.app.getAttribute('data-state') !== look) el.app.setAttribute('data-state', look);
    setText(el.word, word);
    setText(el.tick, tick);
    setText(el.ago, agoText);
    setText(el.whereText, where);
    show(el.offRoute, offRoute);
    show(el.samplePlan, sample);
    show(el.where, !!where || offRoute || sample);

    var note = f && typeof f.note === 'string' ? f.note.trim() : '';
    setText(el.note, note);
    show(el.note, !!note);
  }

  /** "9:42 AM": the wall clock at a fixed number of minutes from UTC, from the UTC parts. */
  function offsetClock(ms, offsetMin) {
    var d = new Date(ms + offsetMin * 60000);
    var H = d.getUTCHours();
    return (H % 12 || 12) + ':' + pad2(d.getUTCMinutes()) + ' ' + (H < 12 ? 'AM' : 'PM');
  }

  /**
   * The time at the car, from feed.local = { offsetMin, abbr, daylight, nextSun }: this
   * page's server-based clock moved to the car's zone, and the next sunset or sunrise in
   * the same zone. Left out when the feed has no local block.
   */
  function renderLocal(f, now) {
    var lc = f && f.local;
    var ok = !!lc && typeof lc === 'object' && isNum(lc.offsetMin) && Math.abs(lc.offsetMin) <= 840;
    show(el.local, ok);
    if (!ok) return;
    var abbr = typeof lc.abbr === 'string' ? lc.abbr.trim().slice(0, 6) : '';
    var day = lc.daylight === true;
    var rest = ' at the car' + DOT + (day ? 'daylight' : 'dark');
    if (isNum(lc.nextSun)) rest += DOT + (day ? 'sunset ' : 'sunrise ') + offsetClock(lc.nextSun, lc.offsetMin);
    setText(el.localTime, offsetClock(now, lc.offsetMin) + (abbr ? ' ' + abbr : ''));
    setText(el.localRest, rest);
    show(el.localSun, day);
    show(el.localMoon, !day);
  }

  // ----------------------------- drivers -----------------------------

  function driverColor(i) { return i < DRIVER_COLORS.length ? DRIVER_COLORS[i] : DRIVER_OTHER; }

  function initialOf(name) {
    var first = typeof Array.from === 'function' ? Array.from(name)[0] : name.charAt(0);
    return (first || '').toUpperCase();
  }

  /**
   * Who drove what, from feed.legs = [{ name, fromMi, toMi, since }] (oldest first). A
   * driver has one colour everywhere (route bar, legend, avatar), handed out in order of
   * first appearance; a driver at the wheel who has no stretch yet takes the next one.
   */
  function driversOf(f) {
    var legs = [];
    var order = [];
    var index = {};
    function known(name) { return Object.prototype.hasOwnProperty.call(index, 'n:' + name.toLowerCase()); }
    function slot(name) {
      var key = 'n:' + name.toLowerCase();
      if (!known(name)) {
        index[key] = order.length;
        order.push({ name: name, color: driverColor(order.length), miles: 0 });
      }
      return order[index[key]];
    }
    var raw = f && Array.isArray(f.legs) ? f.legs.slice(0, 24) : [];
    for (var i = 0; i < raw.length; i++) {
      var l = raw[i];
      if (!l || !isNum(l.fromMi) || !isNum(l.toMi)) continue;
      var name = typeof l.name === 'string' && l.name.trim() ? l.name.trim() : 'Driver';
      var from = Math.max(0, l.fromMi);
      var to = Math.max(from, l.toMi);
      var d = slot(name);
      d.miles += to - from;
      legs.push({ from: from, to: to, color: d.color, initial: initialOf(name) });
    }
    var current = null;
    var who = f && f.driver && f.driver.name ? String(f.driver.name).trim() : '';
    if (who) current = { name: who, initial: initialOf(who), color: known(who) ? slot(who).color : driverColor(order.length) };
    return { legs: legs, order: order, current: current };
  }

  // ----------------------------- results (after the finish) -----------------------------

  /*
   * Once the car has finished, a banner goes across the top (the final time and, where a list
   * of known times is set, its unofficial place) and a table of how each driver did takes the
   * place of the cards that only mean something on the road. Taking the finish back brings
   * them back.
   */

  /**
   * Known finishing times to rank the final time against, optional: `times` in whole minutes,
   * fastest first. `name` and `asOf` say whose list it is and the day it was copied, for the
   * line beside the place: "Unofficial, on <name> of <asOf>". The unofficial place is one more
   * than the number of these faster than the final time to the minute, so a tie shares the
   * place. With no times, no ranking is shown.
   */
  var RANK_LIST = { name: '', asOf: '', times: [] };
  /**
   * A class within that list (for example one make of car), optional: its `times`, in the same
   * form, and the `label` for its line, "2nd of 4 <label> runs", which counts this run too.
   * With no times, no class line.
   */
  var RANK_CLASS = { label: '', times: [] };

  /**
   * Rows of the drivers table that the feed knows nothing about: what a team reports itself,
   * shown exactly as given. An entry is { label, by }, where `by` holds each driver's text
   * under the driver's name in lower case, for example
   * { label: 'Coffees', by: { ana: '4', ben: '2' } }. A driver missing from a row gets a dash.
   */
  var EXTRA_DRIVER_ROWS = [];

  /**
   * The rows worked out from the feed. The two marked `server` come from feed.result, which
   * only a server that measures them sends; without it they are left out.
   */
  var DRIVER_ROWS = [
    { label: 'Miles', cell: function (d) { return grouped(d.mi); } },
    { label: 'Share', cell: function (d) { return isNum(d.share) ? d.share + '%' : DASH; } },
    { label: 'At the wheel', cell: function (d) { return d.turns ? hm(d.wheelS) : DASH; } },
    { label: 'Turns', cell: function (d) { return String(d.turns); } },
    { label: 'Longest turn', cell: function (d) { return d.turns ? hm(d.longestS) : DASH; } },
    { label: 'Avg mph', server: 'avgMph', cell: function (d) { return isNum(d.avgMph) ? d.avgMph.toFixed(1) : DASH; } },
    { label: 'Top speed', server: 'topRank', cell: function (d) { return isNum(d.topRank) ? ordinal(d.topRank) : DASH; } }
  ];

  /**
   * A team's own official final time, in seconds, shown in place of the server's finish less
   * its start, which is timed from the phones and can be a few seconds off; null to show that.
   */
  var FINAL_TIME_S = null;

  /**
   * The photos from the finish, files beside the page, shown once the car has finished: in a card
   * in the map's corner and, from it, full screen. An entry is { src, thumb, caption, alt }:
   * `thumb` is the card's small copy, `caption` the line under the photo full screen, and `alt`
   * says what is in the photo, for anyone who cannot see it. For example
   * { src: 'finish-1.jpg', thumb: 'finish-1-sm.jpg', caption: 'At the finish',
   *   alt: 'The car parked at the finish, with the team beside it' }. With no entries, no card.
   */
  var FINISH_PHOTOS = [];
  var PHOTO_CYCLE_MS = 7000;

  var BASE_TITLE = doc.title;
  var res = { on: null, route: '', drv: '' };
  var photo = { on: false, i: 0, timer: 0, open: false, li: 0, back: null };

  // ----- the finish photos: a card on the map, and full screen from it -----

  /** How far down the map the card reaches, px, for framing the routes below it; 0 without it. */
  function photoCover() {
    var c = el.photoCard;
    return photo.on && c && !c.hidden ? c.offsetTop + c.offsetHeight + 8 : 0;
  }

  function setPhotoCard(on) {
    if (on === photo.on || !el.photoCard) return;
    photo.on = on;
    show(el.photoCard, on);
    if (on) {
      cardPhoto(photo.i, false);
      cyclePhotos();
    } else {
      clearInterval(photo.timer);
      closePhotos();
    }
    // Frame the routes clear of the card (or give the room back).
    if (S.view && S.mode === 'whole') S.view.whole(false);
  }

  function cardPhoto(i, fade) {
    var n = FINISH_PHOTOS.length;
    photo.i = ((i % n) + n) % n;
    var p = FINISH_PHOTOS[photo.i];
    setText(el.photoCardCount, n > 1 ? (photo.i + 1) + ' / ' + n : '');
    show(el.photoCardCount, n > 1);
    setAttr(el.photoCard, 'aria-label', 'Photos from the finish (' + n + '): show full screen');
    var img = el.photoCardImg;
    if (!fade || reduced()) {
      img.src = p.thumb;
      return;
    }
    img.classList.add('fading');
    setTimeout(function () { img.src = p.thumb; }, 450);
  }

  /** The card shows each photo in turn, unless the viewer asks for less motion. */
  function cyclePhotos() {
    clearInterval(photo.timer);
    if (FINISH_PHOTOS.length < 2 || reduced()) return;
    photo.timer = setInterval(function () {
      if (!photo.open && !doc.hidden) cardPhoto(photo.i + 1, true);
    }, PHOTO_CYCLE_MS);
  }

  function lightboxPhoto(i) {
    var n = FINISH_PHOTOS.length;
    photo.li = ((i % n) + n) % n;
    var p = FINISH_PHOTOS[photo.li];
    el.lbImg.src = p.src;
    el.lbImg.alt = p.alt;
    setText(el.lbCap, p.caption + (n > 1 ? DOT + (photo.li + 1) + ' of ' + n : ''));
    show(el.lbPrev, n > 1);
    show(el.lbNext, n > 1);
  }

  function openPhotos(i) {
    if (!el.lightbox) return;
    photo.open = true;
    photo.back = doc.activeElement;
    lightboxPhoto(i);
    show(el.lightbox, true);
    doc.documentElement.classList.add('lb-open');
    el.lbClose.focus();
  }

  function closePhotos() {
    if (!photo.open) return;
    photo.open = false;
    show(el.lightbox, false);
    doc.documentElement.classList.remove('lb-open');
    if (photo.back && typeof photo.back.focus === 'function') photo.back.focus();
    photo.back = null;
  }

  /** "35h 06m" (whole minutes, rounded down; "45m" under an hour) */
  function hm(sec) {
    var m = Math.floor(Math.max(0, sec) / 60);
    var hrs = Math.floor(m / 60);
    return hrs ? hrs + 'h ' + pad2(m % 60) + 'm' : (m % 60) + 'm';
  }

  /** 1st, 2nd, 3rd, 4th, 11th, 22nd */
  function ordinal(n) {
    var v = n % 100;
    return n + (v >= 11 && v <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  }

  /** One more than how many of the sorted `times` are less than `t`. */
  function placeOf(times, t) {
    var n = 0;
    while (n < times.length && times[n] < t) n++;
    return n + 1;
  }

  /** The ahead-of / behind-the-plan pill for feed.time: { text, kind }, text '' when there is none. */
  function planPill(t) {
    if (!t || !isNum(t.aheadS)) return { text: '', kind: '' };
    if (Math.abs(t.aheadS) < 180) return { text: 'On plan', kind: '' };
    return t.aheadS > 0
      ? { text: minsRounded(t.aheadS) + ' ahead of plan', kind: 'ahead' }
      : { text: minsRounded(-t.aheadS) + ' behind plan', kind: 'behind' };
  }

  /**
   * How each driver did, in the order and colours of driversOf: the miles of their stretches
   * and their share of all the miles (whole percents that add up to 100), the time at the wheel
   * (a stretch runs to the next one's start, the last one to the finish), how many turns they
   * took and the longest. feed.result adds what only the server can measure, by name.
   */
  function driverTable(f, who) {
    var by = {};
    var list = who.order.map(function (d) {
      var row = { name: d.name, color: d.color, mi: 0, share: null, wheelS: 0, turns: 0, longestS: 0, avgMph: null, topRank: null };
      by['n:' + d.name.toLowerCase()] = row;
      return row;
    });
    var legs = (Array.isArray(f.legs) ? f.legs.slice(0, 24) : []).filter(function (l) {
      return !!l && isNum(l.fromMi) && isNum(l.toMi);
    });
    legs.forEach(function (l, i) {
      var d = by['n:' + (typeof l.name === 'string' && l.name.trim() ? l.name.trim() : 'Driver').toLowerCase()];
      if (!d) return;
      var from = Math.max(0, l.fromMi);
      d.mi += Math.max(from, l.toMi) - from;
      d.turns++;
      var end = i + 1 < legs.length ? legs[i + 1].since : f.finish;
      if (isNum(l.since) && isNum(end)) {
        var s = Math.max(0, (end - l.since) / 1000);
        d.wheelS += s;
        if (s > d.longestS) d.longestS = s;
      }
    });

    // Largest remainders: the shares as shown always add up to 100.
    var total = 0;
    list.forEach(function (d) { total += d.mi; });
    if (total > 0) {
      var given = 0;
      var rest = list.map(function (d, k) {
        var exact = (100 * d.mi) / total;
        d.share = Math.floor(exact);
        given += d.share;
        return { k: k, r: exact - d.share };
      });
      rest.sort(function (a, b) { return b.r - a.r || a.k - b.k; });
      for (var q = 0; q < 100 - given && q < rest.length; q++) list[rest[q].k].share++;
    }

    var measured = f.result && Array.isArray(f.result.drivers) ? f.result.drivers : [];
    measured.forEach(function (x) {
      var d = x && typeof x.name === 'string' ? by['n:' + x.name.trim().toLowerCase()] : null;
      if (!d) return;
      if (isNum(x.avgMph) && x.avgMph > 0) d.avgMph = x.avgMph;
      if (isNum(x.topRank) && x.topRank >= 1) d.topRank = Math.round(x.topRank);
    });
    return list;
  }

  /** The drivers table: rebuilt only when what it shows changes. */
  function renderDrivers(f, who, on) {
    var list = on ? driverTable(f, who) : [];
    show(el.drivers, list.length > 0);
    if (!list.length) {
      res.drv = '';
      return;
    }
    var rows = [];
    DRIVER_ROWS.forEach(function (r) {
      if (r.server && !list.some(function (d) { return isNum(d[r.server]); })) return;
      rows.push({
        label: r.label,
        cells: list.map(function (d) { return { text: r.cell(d), top: r.server === 'topRank' && d.topRank === 1 }; })
      });
    });
    EXTRA_DRIVER_ROWS.forEach(function (x) {
      rows.push({
        label: x.label,
        cells: list.map(function (d) {
          var v = x.by[d.name.toLowerCase()];
          return { text: typeof v === 'string' && v ? v : DASH, top: false };
        })
      });
    });
    var key = JSON.stringify([list.map(function (d) { return [d.name, d.color]; }), rows]);
    if (key === res.drv) return;
    res.drv = key;

    while (el.drvHead.firstChild) el.drvHead.removeChild(el.drvHead.firstChild);
    el.drvHead.appendChild(h('td', 'drv-corner'));
    list.forEach(function (d) {
      var th = h('th');
      th.setAttribute('scope', 'col');
      var dot = h('i');
      dot.setAttribute('aria-hidden', 'true');
      dot.style.background = d.color;
      th.appendChild(dot);
      th.appendChild(doc.createTextNode(d.name));
      el.drvHead.appendChild(th);
    });
    while (el.drvBody.firstChild) el.drvBody.removeChild(el.drvBody.firstChild);
    rows.forEach(function (r) {
      var tr = h('tr');
      var th = h('th');
      th.setAttribute('scope', 'row');
      th.textContent = r.label;
      tr.appendChild(th);
      r.cells.forEach(function (c) {
        var td = h('td', c.top ? 'top' : '');
        td.textContent = c.text;
        tr.appendChild(td);
      });
      el.drvBody.appendChild(tr);
    });

    var notes = [];
    rows.forEach(function (r) {
      if (r.label === 'Avg mph') notes.push('Avg mph: stops left out.');
      if (r.label === 'Top speed') notes.push('Top speed: ranked only.');
    });
    setText(el.drvNote, notes.join(' '));
    show(el.drvNote, notes.length > 0);
  }

  /** The banner across the top after the finish, and the drivers table. */
  function renderResult(f, st, who) {
    var on = st === 'finished' && !!f && isNum(f.start) && isNum(f.finish) && f.finish >= f.start;
    if (on !== res.on) {
      res.on = on;
      el.app.classList.toggle('has-result', on);
      doc.documentElement.classList.toggle('has-result', on); // a short window may scroll then (track.css)
      show(el.result, on);
    }
    renderDrivers(f, who, on);
    setPhotoCard(on && FINISH_PHOTOS.length > 0);
    if (!on) {
      if (doc.title !== BASE_TITLE) doc.title = BASE_TITLE;
      return;
    }

    // The final time; on the list it counts to the minute (rounded down, as the list's times are).
    var sec = isNum(FINAL_TIME_S) ? FINAL_TIME_S : Math.floor((f.finish - f.start) / 1000);
    var mins = Math.floor(sec / 60);
    var unit = function (n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); };
    setText(el.resClock, hms(sec));
    setText(el.resTimeSr, 'Final time ' + unit(Math.floor(mins / 60), 'hour') + ' ' + unit(mins % 60, 'minute') + ' ' + unit(sec % 60, 'second'));
    var title = 'Finished in ' + hms(sec) + DOT + BASE_TITLE;
    if (doc.title !== title) doc.title = title;

    // Where that time stands on the list, when one is set: overall, and within the class.
    var ranked = RANK_LIST.times.length > 0;
    var classed = RANK_CLASS.times.length > 0;
    if (ranked) {
      setText(el.resOverall, ordinal(placeOf(RANK_LIST.times, mins)) + ' overall');
      setText(el.resSrc, 'Unofficial, on ' + RANK_LIST.name + ' of ' + RANK_LIST.asOf);
    }
    if (classed) {
      var of = RANK_CLASS.times.length + 1; // the class's runs and this one
      var inClass = placeOf(RANK_CLASS.times, mins);
      setText(el.resClass, (inClass === 1 ? 'Fastest' : ordinal(inClass)) + ' of ' + of + ' ' + RANK_CLASS.label + ' runs');
    }
    show(el.resClass, classed);
    show(el.resRanks, ranked);

    // From the start to the finish, then the distance and the average.
    var from = S.plan && S.plan.start ? shortName(S.plan.start.name) : '';
    var to = S.plan && S.plan.finish ? shortName(S.plan.finish.name) : '';
    var routeKey = [from, to, f.start, f.finish].join('|');
    if (routeKey !== res.route) {
      res.route = routeKey;
      var r = el.resRoute;
      while (r.firstChild) r.removeChild(r.firstChild);
      var place = function (name, text) {
        if (name) {
          var b = h('b');
          b.textContent = name;
          r.appendChild(b);
          r.appendChild(doc.createTextNode(' '));
        }
        r.appendChild(doc.createTextNode(text));
      };
      place(from, dayClock(f.start, 'et') + zl('et', f.start));
      r.appendChild(doc.createTextNode(' → '));
      place(to, dayClock(f.finish, 'pt') + zl('pt', f.finish));
    }
    var nums = [];
    var miles = f.mi && isNum(f.mi.done) ? f.mi.done : f.route && isNum(f.route.totalMi) ? f.route.totalMi : null;
    if (miles !== null) nums.push(grouped(miles) + ' mi');
    if (f.speed && isNum(f.speed.avg)) nums.push(f.speed.avg.toFixed(1) + ' mph average');
    setText(el.resNums, nums.join(DOT));

    var pill = planPill(f.time);
    setText(el.resAheadText, pill.text);
    setAttr(el.resAhead, 'class', 'delta' + (pill.kind ? ' ' + pill.kind : ''));
    show(el.resAhead, !!pill.text);
  }

  // ----------------------------- panel -----------------------------

  function renderDash(f, st, now, who) {
    var t = f.time || null;

    // Finish card: the projected finish in Pacific time, against the plan.
    var label = 'Projected finish';
    var eta = null;
    var projected = false;
    if (st === 'finished' && isNum(f.finish)) {
      label = 'Finished';
      eta = f.finish;
    } else if (t && isNum(t.eta)) {
      eta = toMinute(t.eta);
      projected = true;
      // The projected finish has come and gone without a finish: the car is arriving.
      if (now >= t.eta && st !== 'finished') label = 'Arriving';
    } else if (planDepart() !== null && planTotalS() !== null) {
      label = 'Planned finish';
      eta = toMinute(planDepart() + planTotalS() * 1000);
    }
    setText(el.etaLabel, label);
    setText(el.eta, eta === null ? DASH : dayClock(eta, 'pt'));
    if (eta !== null) setText(el.etaZone, Lib.zoneLabel('pt', eta));
    show(el.etaZone, eta !== null && Lib.zoneLabel('pt', eta) !== '');

    var sub = [];
    if (label === 'Finished') {
      var runS = isNum(f.start) ? (f.finish - f.start) / 1000 : t ? t.elapsedS : null;
      if (isNum(runS) && runS >= 0) {
        var runM = Math.floor(runS / 60);
        sub.push('in ' + Math.floor(runM / 60) + ' h ' + (runM % 60) + ' m');
      }
    }
    if (eta !== null && dayClock(eta, 'local') !== dayClock(eta, 'pt')) {
      // only when the viewer is not on Pacific time
      sub.push((parts(eta, 'local').wd !== parts(eta, 'pt').wd ? dayClock(eta, 'local') : clock(eta, 'local')) + ' your time');
    }
    if (projected && planTotalS() !== null) {
      // the plan's finish: the real start (the planned one before it) plus the plan's duration
      var from = isNum(f.start) ? f.start : planDepart();
      if (from !== null) {
        var planEnd = toMinute(from + planTotalS() * 1000);
        sub.push('plan ' + (parts(planEnd, 'pt').wd !== parts(eta, 'pt').wd ? dayClock(planEnd, 'pt') : clock(planEnd, 'pt')) + zl('pt', planEnd));
      }
    }
    setText(el.etaSub, sub.join(DOT));
    show(el.etaSub, sub.length > 0);

    // Ahead of or behind the plan: a pill, never before the start
    var pill = label !== 'Planned finish' ? planPill(t) : { text: '', kind: '' };
    setText(el.aheadText, pill.text);
    setAttr(el.ahead, 'class', 'delta' + (pill.kind ? ' ' + pill.kind : ''));
    show(el.ahead, !!pill.text);

    // Speedometer, with the current and plan speeds beside it
    var sp = f.speed || {};
    var showNow = sp.show !== false && st !== 'finished'; // after the finish it means nothing
    var spNow = st === 'lost' ? null : st === 'stopped' ? 0 : isNum(sp.now) ? sp.now : null;
    if (dial) dial.set({ avg: isNum(sp.avg) ? sp.avg : null, plan: isNum(sp.plan) ? sp.plan : null, now: spNow, showNow: showNow });
    setText(el.speedNow, spNow === null ? DASH : String(Math.round(spNow)));
    setText(el.speedPlan, isNum(sp.plan) ? String(Math.round(sp.plan)) : DASH);
    if (el.dialRow) el.dialRow.classList.toggle('no-now', !showNow);

    // Time elapsed and to go: ticked locally from the server's clock between polls
    var elS = null;
    var goS = null;
    var pct = null;
    if (st === 'finished') {
      elS = isNum(f.finish) && isNum(f.start) ? (f.finish - f.start) / 1000 : t ? t.elapsedS : null;
      goS = 0;
      pct = 100;
    } else if (t) {
      var drift = (now - f.now) / 1000;
      elS = Math.max(0, isNum(f.start) ? (now - f.start) / 1000 : t.elapsedS + drift);
      goS = Math.max(0, isNum(t.eta) ? (t.eta - now) / 1000 : t.toGoS - drift);
      pct = elS + goS > 0 ? clamp(Math.round((100 * elS) / (elS + goS)), 1, 99) : 1;
    } else if ((st === 'pre' || st === 'overdue') && planTotalS() !== null) {
      // Not started yet: the plan's own figures, none of the journey behind and all of it ahead.
      elS = 0;
      goS = planTotalS();
      pct = 0;
    }
    setText(el.elapsed, isNum(elS) ? hms(elS) : DASH);
    setText(el.togo, isNum(goS) ? hms(Math.ceil(goS)) : DASH);
    setText(el.elapsedPct, pct === null ? '' : pct + '% of the journey');
    setText(el.togoPct, pct === null ? '' : (100 - pct) + '%');
    setWidth(el.timeDone, pct === null ? 0 : pct);
    setAttr(el.timeBar, 'aria-label', pct === null ? 'Journey progress not available yet' : pct + '% of the journey time elapsed, ' + (100 - pct) + '% to go');

    // At the wheel
    var dr = who.current;
    setText(el.driver, dr ? dr.name : DASH);
    setText(el.driverSince, dr && f.driver && isNum(f.driver.since) ? 'since ' + clock(f.driver.since, 'et') + zl('et', f.driver.since) : '');
    setText(el.avatar, dr && dr.initial ? dr.initial : DASH);
    if (el.avatar) {
      var tint = dr ? dr.color : '';
      if (el.avatar.getAttribute('data-c') !== tint) {
        el.avatar.setAttribute('data-c', tint);
        el.avatar.style.background = tint;
      }
    }

    // Next stop. The plan's names are long ("Driver change + fuel about 55 miles short of
    // Columbus"): the kind of stop is the title, the distance and the place the second line.
    // The place follows the distance in an element of its own, so the stylesheet can leave it
    // out where the operator's banner has taken the room (the 700 px frame).
    var nx = f.next || null;
    var title = DASH;
    var lead = '';
    var place = '';
    if (nx && nx.name) {
      var full = String(nx.name).trim();
      var dist = isNum(nx.inMi) ? 'in about ' + grouped(Math.max(0, nx.inMi)) + ' mi' : '';
      var m = /^driver change \+ fuel(?![a-z])(.*)$/i.exec(full);
      if (m) {
        var rest = m[1].replace(/^[\s,;:.·–—-]+/, '').trim();
        title = 'Driver change + fuel';
        lead = dist || rest;
        if (dist && rest) place = DOT + rest;
      } else {
        title = full;
        lead = dist;
      }
    }
    setText(el.next, title);
    setText(el.nextDist, lead);
    setText(el.nextPlace, place);
    show(el.nextIn, !!lead);

    // Foot: when and where it started
    var began = '';
    if (isNum(f.start)) {
      began = 'Started ' + dayClock(f.start, 'et') + zl('et', f.start);
    } else if (planDepart() !== null) {
      began = (now < planDepart() ? 'Starts ' : 'Planned start ') + dayClock(planDepart(), 'et') + zl('et', planDepart());
    }
    var garage = S.plan && S.plan.start ? shortName(S.plan.start.name) : '';
    setText(el.start, began && garage ? began + DOT + garage : began);
  }

  function setWidth(node, pct) {
    var w = (Math.round(pct * 10) / 10) + '%';
    if (node && node.style.width !== w) node.style.width = w;
  }

  function setAttr(node, name, value) {
    if (!node) return;
    if (!value) {
      if (node.hasAttribute(name)) node.removeAttribute(name);
    } else if (node.getAttribute(name) !== value) {
      node.setAttribute(name, value);
    }
  }

  // ----------------------------- route bar -----------------------------

  var RB_PLACES = ['Columbus', 'St. Louis', 'Oklahoma City', 'Albuquerque', 'Flagstaff'];
  var RB_PLACES_SHORT = { 'St. Louis': 'St. Louis', 'Oklahoma City': 'OKC', 'Albuquerque': 'ABQ' };
  var RB_COMPACT_BELOW = 440; // px of bar: narrower than this, fewer and shorter place names
  var rb = { key: '', legendKey: '', h: -1 };

  /** Height of the map's bottom edge that the route bar covers (its faint top edge left out). */
  function ribbonCover() {
    var hgt = el.ribbon ? el.ribbon.offsetHeight : 0;
    return hgt > 30 ? hgt - 14 : 0;
  }

  /** What the bar shows, from the feed and the plan. Everything in miles of the route being driven. */
  function ribbonModel(f, st, who) {
    var plan = S.plan;
    var rec = recordRoute();
    var mi = f && f.mi && isNum(f.mi.done) ? f.mi : null;
    var route = mi && f.route ? f.route : null;
    var planId = planRouteId();
    // On another route the bar is that route's length, with no planned stops and no places.
    var other = !!route && typeof route.id === 'string' && !!planId && route.id !== planId;
    var total = null;
    if (route && isNum(route.totalMi) && route.totalMi > 0) total = route.totalMi;
    else if (mi && isNum(mi.left) && mi.done + mi.left > 0) total = mi.done + mi.left;
    else if (!mi && rec && isNum(rec.miles) && rec.miles > 0) total = rec.miles;
    var done = mi && total !== null ? clamp(mi.done, 0, total) : null;

    var legs = [];
    if (done !== null) {
      for (var i = 0; i < who.legs.length; i++) {
        var l = who.legs[i];
        var from = Math.min(l.from, done);
        var to = i === who.legs.length - 1 ? done : Math.min(l.to, done); // the last one ends at the car
        legs.push({ from: from, to: Math.max(from, to), color: l.color, initial: l.initial });
      }
      // No stretches from the server (an older one): one gold stretch from the start to the car.
      if (!legs.length) legs.push({ from: 0, to: done, color: GOLD, initial: '' });
    }

    var stops = [];
    if (!other && rec && total !== null) {
      for (var j = 0; j < rec.stops.length; j++) {
        if (isNum(rec.stops[j].mi) && rec.stops[j].mi > 0 && rec.stops[j].mi < total) stops.push(rec.stops[j].mi);
      }
      stops.sort(function (a, b) { return a - b; });
    }

    return {
      total: total,
      done: done,
      before: !mi && (st === 'pre' || st === 'overdue'),
      legs: legs,
      legend: done !== null && who.legs.length ? who.order : [],
      stops: stops,
      stopsDone: f && isNum(f.stopsDone) ? f.stopsDone : null,
      places: !other && plan && total !== null ? plan.places : []
    };
  }

  /** The named places to label between the two ends, [{ label, mi }], in the order they are passed. */
  function ribbonPlaces(places, total, compact) {
    var inside = places.filter(function (p) { return p.mi > total * 0.04 && p.mi < total * 0.96; });
    var found = [];
    var any = false;
    RB_PLACES.forEach(function (want) {
      for (var i = 0; i < inside.length; i++) {
        if (inside[i].name.toLowerCase().indexOf(want.toLowerCase()) !== 0) continue;
        any = true;
        if (!compact) found.push({ label: shortName(inside[i].name), mi: inside[i].mi });
        else if (RB_PLACES_SHORT[want]) found.push({ label: RB_PLACES_SHORT[want], mi: inside[i].mi });
        return;
      }
    });
    if (!any && inside.length) {
      // None of the usual names: up to five places, evenly spread along the route.
      var n = Math.min(compact ? 3 : 5, inside.length);
      var used = {};
      for (var k = 1; k <= n; k++) {
        var target = (total * k) / (n + 1);
        var best = -1;
        for (var j = 0; j < inside.length; j++) {
          if (!used[j] && (best < 0 || Math.abs(inside[j].mi - target) < Math.abs(inside[best].mi - target))) best = j;
        }
        if (best >= 0) {
          used[best] = true;
          found.push({ label: shortName(inside[best].name), mi: inside[best].mi });
        }
      }
    }
    return found.sort(function (a, b) { return a.mi - b.mi; });
  }

  /**
   * Draw the bar into el.rbBar, in real pixels (W x H): a faint full-length track, one
   * coloured stretch per driver with the driver's initial above it, a diamond above the bar
   * at each planned stop, place names under it, and a bead where the car is.
   */
  function drawRibbon(m, W, H) {
    var host = el.rbBar;
    while (host.firstChild) host.removeChild(host.firstChild);
    var svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', focusable: 'false' }, host);
    var X0 = 8;
    var X1 = Math.max(X0 + 20, W - 8);
    var Y = H >= 56 ? 30 : 20;
    var total = m.total;
    var done = m.done;
    var compact = W < RB_COMPACT_BELOW;
    function x(mi) { return X0 + (clamp(mi, 0, total) / total) * (X1 - X0); }
    function f1(n) { return n.toFixed(1); }
    function text(str, attrs) {
      var t = svgEl('text', attrs, svg);
      t.textContent = str;
      var w = 0;
      try { w = t.getComputedTextLength(); } catch (e) { w = 0; }
      if (!(w > 0)) w = str.length * Number(attrs['font-size']) * 0.6;
      return { node: t, w: w };
    }

    svgEl('line', { x1: X0, y1: Y, x2: X1, y2: Y, stroke: 'rgba(255,255,255,.2)', 'stroke-width': 6, 'stroke-linecap': 'round' }, svg);

    // The stretches, with a 2 px gap between neighbours.
    var runs = [];
    if (total !== null) {
      m.legs.forEach(function (l, i) {
        var a = x(l.from) + (i ? 2 : 0);
        var b = x(l.to);
        if (b - a < 0.2 && !(i === 0 && l.from <= 0)) return;
        svgEl('line', {
          x1: f1(a), y1: Y, x2: f1(Math.max(a, b)), y2: Y, stroke: l.color, 'stroke-width': 6,
          'stroke-linecap': i === 0 && l.from <= 0 ? 'round' : 'butt'
        }, svg);
        runs.push({ a: a, b: b, initial: l.initial });
      });
    }

    // Place names: the two ends always, the others only where they do not collide.
    var dotsAt = [];
    var past = function (mi) { return done !== null && mi <= done; };
    var endY = Y + 19;
    var nyc = text(endLabel('start'), { x: X0, y: endY, 'text-anchor': 'start', 'font-size': 10.5, fill: done !== null ? '#e9dcc0' : '#9a9a9a' });
    var la = text(endLabel('finish'), { x: X1, y: endY, 'text-anchor': 'end', 'font-size': 10.5, fill: total !== null && past(total) ? '#e9dcc0' : '#9a9a9a' });
    dotsAt.push({ x: X0, on: done !== null }, { x: X1, on: total !== null && past(total) });
    if (total !== null) {
      var free = X0 + nyc.w + 7;        // the next label may not start left of this
      var wall = X1 - la.w - 7;         // nor end right of this
      ribbonPlaces(m.places, total, compact).forEach(function (p) {
        var px = x(p.mi);
        var label = text(p.label, { x: f1(px), y: endY, 'text-anchor': 'middle', 'font-size': 10.5, fill: past(p.mi) ? '#e9dcc0' : '#9a9a9a' });
        if (px - label.w / 2 < free || px + label.w / 2 > wall) {
          svg.removeChild(label.node); // it would run into its neighbour: the later one goes
          return;
        }
        free = px + label.w / 2 + 7;
        dotsAt.push({ x: px, on: past(p.mi) });
      });
    }
    dotsAt.forEach(function (d) {
      svgEl('circle', { cx: f1(d.x), cy: Y, r: 3.6, fill: '#0b0b0b', stroke: d.on ? '#fff' : '#8a8a8a', 'stroke-width': 1.4 }, svg);
    });

    // The bead's halo goes under the diamonds, its dot on top of everything.
    var carX = done !== null && total !== null ? x(done) : null;
    if (carX !== null) svgEl('circle', { cx: f1(carX), cy: Y, r: 11, fill: 'rgba(242,213,160,.22)' }, svg);

    // Planned stops: a diamond above the bar, clear of the bead; gold once the stop is used.
    var taken = []; // spans above the bar that are spoken for: [left, right]
    var top = Y - 18;
    m.stops.forEach(function (mi, i) {
      var px = x(mi);
      var used = m.stopsDone !== null ? i < m.stopsDone : past(mi);
      svgEl('path', {
        d: 'M' + f1(px) + ' ' + top + 'l4.2 5l-4.2 5l-4.2 -5Z',
        fill: used ? GOLD : '#0b0b0b', stroke: GOLD, 'stroke-width': 1.2, opacity: used ? 1 : 0.8
      }, svg);
      taken.push([px - 5.2, px + 5.2]);
    });

    // Initials, where the stretch is at least 16 px wide: in the middle of it, or beside a
    // diamond that is in the way, or not at all.
    runs.forEach(function (r) {
      if (!r.initial || r.b - r.a < 16) return;
      var label = text(r.initial, { x: 0, y: Y - 9.5, 'text-anchor': 'middle', 'font-size': 10, 'font-weight': 700, fill: '#e9e9e9' });
      var hw = label.w / 2 + 1.5;
      var mid = (r.a + r.b) / 2;
      var tries = [mid];
      taken.forEach(function (s) { tries.push(s[1] + hw, s[0] - hw); });
      tries = tries.filter(function (c) { return c - hw >= r.a - 1 && c + hw <= r.b + 1; })
        .sort(function (p, q) { return Math.abs(p - mid) - Math.abs(q - mid); });
      var at = null;
      for (var i = 0; i < tries.length && at === null; i++) {
        var clear = true;
        for (var j = 0; j < taken.length; j++) {
          if (tries[i] + hw > taken[j][0] + 0.01 && tries[i] - hw < taken[j][1] - 0.01) { clear = false; break; }
        }
        if (clear) at = tries[i];
      }
      if (at === null) {
        svg.removeChild(label.node);
        return;
      }
      label.node.setAttribute('x', f1(at));
      taken.push([at - hw, at + hw]);
    });

    if (carX !== null) svgEl('circle', { cx: f1(carX), cy: Y, r: 6.2, fill: GOLD, stroke: '#000', 'stroke-width': 1.6 }, svg);

    // The same in words.
    var words = [];
    if (done !== null && total !== null) words.push(grouped(done) + ' of ' + grouped(total) + ' miles driven');
    else if (total !== null) words.push('Route of ' + grouped(total) + ' miles');
    if (m.stops.length) {
      var usedN = m.stopsDone !== null ? clamp(Math.round(m.stopsDone), 0, m.stops.length) : m.stops.filter(past).length;
      words.push(usedN + ' of ' + m.stops.length + ' planned stops done');
    }
    svg.setAttribute('aria-label', words.length ? words.join(', ') : 'Route progress');
  }

  /** Head, bar and legend of the route bar. The drawing is rebuilt only when it would change. */
  function renderRibbon(f, st, who) {
    if (!el.ribbon || !el.rbBar) return;
    var m = ribbonModel(f, st, who);

    if (m.done !== null) {
      setText(el.rbDone, grouped(m.done));
      setText(el.rbOf, 'of ' + grouped(m.total) + ' mi');
      // From the two figures as they are shown, so that they always add up to the total shown
      // (the feed has tenths: 624.5 done and 2,192.5 to go would read 625 and 2,193 of 2,817).
      setText(el.rbLeft, grouped(Math.max(0, Math.round(m.total) - Math.round(m.done))) + ' mi to go');
    } else if (m.before && m.total !== null) {
      setText(el.rbDone, '0');
      setText(el.rbOf, 'of ' + grouped(m.total) + ' mi');
      setText(el.rbLeft, grouped(m.total) + ' mi to go');
    } else {
      setText(el.rbDone, DASH);
      setText(el.rbOf, m.total !== null ? 'of ' + grouped(m.total) + ' mi' : '');
      setText(el.rbLeft, '');
    }

    // Legend: who drove what, in order of first appearance.
    var legendKey = m.legend.map(function (d) { return d.name + '|' + d.color + '|' + Math.round(d.miles); }).join(';');
    if (legendKey !== rb.legendKey && el.legs) {
      rb.legendKey = legendKey;
      while (el.legs.firstChild) el.legs.removeChild(el.legs.firstChild);
      if (m.legend.length) {
        var lead = h('em');
        lead.textContent = 'Who drove what:';
        el.legs.appendChild(lead);
        m.legend.forEach(function (d) {
          var item = h('span', 'num');
          var swatch = h('i');
          swatch.style.background = d.color;
          item.appendChild(swatch);
          item.appendChild(doc.createTextNode(d.name + ' ' + grouped(d.miles) + ' mi'));
          el.legs.appendChild(doc.createTextNode(' ')); // so the line reads as words when copied or read out
          el.legs.appendChild(item);
        });
      }
      show(el.legs, m.legend.length > 0);
    }

    var W = el.rbBar.clientWidth;
    var H = el.rbBar.clientHeight;
    if (W >= 60 && H >= 30) {
      var key = W + 'x' + H + '|' + JSON.stringify([m.total, m.done, m.legs, m.stops, m.stopsDone, m.places]);
      if (key !== rb.key) {
        rb.key = key;
        drawRibbon(m, W, H);
      }
    }
    ribbonSized();
  }

  /** The route bar's height decides where the map's attribution sits and how the route is framed. */
  function ribbonSized() {
    var hgt = el.ribbon ? el.ribbon.offsetHeight : 0;
    if (hgt === rb.h) return;
    rb.h = hgt;
    // The attribution keeps its own 10 px margin: this puts its lower edge on the bar's upper edge.
    if (el.mapWrap) el.mapWrap.style.setProperty('--rb-lift', Math.max(0, hgt - 10) + 'px');
    if (S.view && S.mode === 'whole') S.view.whole(false);
  }

  function render() {
    var now = serverNow();
    var f = S.feed;
    var st = stateNow(f, now);
    var who = driversOf(f);
    renderStatus(f, st, now);
    renderLocal(f, now);
    if (f) renderDash(f, st, now, who);
    renderResult(f, st, who);
    renderRibbon(f, st, who);
    show(el.net, S.fails >= 2);
    return st;
  }

  function tick() {
    clearTimeout(S.tickTimer);
    try { render(); } catch (e) { warn('render failed', e); }
    S.tickTimer = setTimeout(tick, 1000 - (((serverNow() % 1000) + 1000) % 1000) + 20);
  }

  // ----------------------------- feed polling -----------------------------

  /**
   * Paused (hidden by the team) and offline say nothing about the car, and neither does a
   * state this page does not know (shown as offline). The server sends a blank feed then;
   * should one ever carry more, none of it is shown: everything on the page (panel, route
   * bar, map) reads this copy, in which all that the server blanks is blank too. The
   * operator's banner and the plan's own figures stay.
   */
  function shownFeed(f) {
    var s = f.state;
    if (s === 'pre' || s === 'overdue' || s === 'live' || s === 'stopped' || s === 'lost' || s === 'finished') return f;
    var g = {};
    for (var k in f) {
      if (Object.prototype.hasOwnProperty.call(f, k)) g[k] = f[k];
    }
    ['legs', 'local', 'stateSince', 'stopsDone', 'asOf', 'result'].forEach(function (key) { delete g[key]; });
    g.start = g.finish = g.pos = g.heard = g.route = g.mi = g.time = g.driver = g.next = g.near = null;
    var sp = f.speed && typeof f.speed === 'object' ? f.speed : {};
    g.speed = { avg: null, now: null, plan: sp.plan, show: sp.show };
    g.path = { epoch: f.path && typeof f.path === 'object' ? f.path.epoch : 0, n: 0, tail: [] };
    return g;
  }

  function onFeed(raw) {
    syncClock(raw.now);
    var f = shownFeed(raw);
    S.feed = f;
    S.pollSec = clamp(isNum(f.pollSec) ? f.pollSec : POLL_DEFAULT_S, 5, 60);
    maybeReload(f.page);

    var st = 'off';
    try { st = render(); } catch (e) { warn('render failed', e); }
    try { applyToMap(f, st); } catch (e2) { warn('map update failed', e2); }
    easeFromNowOn();

    // What the server publishes of the plan changed (the stops once a run is on the page, a
    // hide, another plan): fetch the body the feed names, at most once in five seconds.
    var age = Date.now() - S.planTriedAt;
    var tag = f.plan && typeof f.plan.tag === 'string' && f.plan.tag ? f.plan.tag : null;
    if (tag && !S.planBusy && (!S.plan || S.plan.tag !== tag) && age > 5000) loadPlan(tag);

    // A plan fetched while the tracker was hidden has no routes or pins, and one that failed
    // is missing altogether: ask again (a limited number of times) once the tracker is back.
    if (!S.planBusy && st !== 'paused' && st !== 'off' && S.planRetries < 8) {
      if (!S.plan ? age > 120000 : (!S.plan.start || !S.plan.finish || !S.plan.routes.length) && age > 60000) {
        S.planRetries++;
        loadPlan();
      }
    }
  }

  /**
   * The first figures go on screen as they are; from the next reading on, the needle, the
   * arc and the bar ease to their new places (the stylesheet waits for .ready).
   */
  function easeFromNowOn() {
    if (S.eased) return;
    S.eased = true;
    var go = function () { el.app.classList.add('ready'); };
    if (typeof win.requestAnimationFrame === 'function') {
      win.requestAnimationFrame(function () { win.requestAnimationFrame(go); });
    } else {
      setTimeout(go, 100);
    }
  }

  function poll() {
    if (S.inFlight) return;
    S.inFlight = true;
    clearTimeout(S.pollTimer);
    S.lastPollAt = Date.now();
    getJSON(dataUrl('feed.json'), FETCH_TIMEOUT_MS).then(function (f) {
      if (!f || typeof f !== 'object' || typeof f.state !== 'string' || !isNum(f.now)) throw new Error('unexpected feed');
      S.fails = 0;
      onFeed(f);
    }).catch(function () {
      S.fails++;
      try { render(); } catch (e) { /* keep polling */ }
    }).then(function () {
      S.inFlight = false;
      schedulePoll();
    });
  }

  function schedulePoll() {
    clearTimeout(S.pollTimer);
    var sec = doc.hidden ? Math.max(POLL_HIDDEN_S, S.pollSec) : S.pollSec;
    if (S.fails > 0) {
      // keep the last data on screen, back off to 30 s, and spread reconnects out a little
      sec = Math.max(sec, Math.min(30, 5 * Math.pow(2, S.fails - 1))) * (0.9 + Math.random() * 0.2);
    }
    S.pollTimer = setTimeout(poll, sec * 1000);
  }

  function pollSoon() {
    if (S.inFlight) return;
    if (Date.now() - S.lastPollAt >= S.pollSec * 1000) poll();
    else schedulePoll();
  }

  /**
   * A new deploy changes feed.page: reload, but never more than once every five minutes.
   * Every open page sees the change within one poll, so the reloads are spread out. A frame
   * that reloads into an error page stays on it, so the server has to answer first; when it
   * does not, a later poll tries again.
   */
  function maybeReload(page) {
    if (typeof page !== 'string' && typeof page !== 'number') return;
    if (S.firstPage === null) { S.firstPage = page; return; }
    if (page === S.firstPage || S.reloading) return;
    var last = T0; // without storage the only memory is the page's own age
    try { last = Number(win.sessionStorage.getItem(RELOAD_KEY)) || 0; } catch (e) { /* keep T0 */ }
    if (Date.now() - last < RELOAD_MIN_MS) return;
    S.reloading = true;
    setTimeout(function () {
      pageAnswers().then(function () {
        try {
          win.sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
        } catch (e) {
          if (Date.now() - T0 < RELOAD_MIN_MS) throw e;
        }
        win.location.reload();
      }).catch(function () {
        S.reloading = false;
      });
    }, 400 + Math.random() * RELOAD_SPREAD_MS);
  }

  /** Resolves when the server answers 200 for this page's own address, fetched afresh. */
  function pageAnswers() {
    // A frame sandboxed without an origin of its own may read nothing but the JSON files:
    // there the feed, which comes from the same server, stands in for the page.
    var url = win.origin === 'null' ? dataUrl('feed.json') : win.location.pathname + win.location.search;
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, FETCH_TIMEOUT_MS) : 0;
    var init = { credentials: 'same-origin', cache: 'no-store' };
    if (ctl) init.signal = ctl.signal;
    return win.fetch(url, init).then(function (r) {
      clearTimeout(timer);
      if (r.status !== 200) throw new Error('HTTP ' + r.status);
    });
  }

  // ----------------------------- plan -----------------------------

  function validPoint(p) {
    return p && isNum(p.lat) && isNum(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180;
  }

  /**
   * The credit for the route lines: the plan's own words and licence (plan.json's
   * source.attribution and source.licence), else OpenStreetMap's and the ODbL, and the
   * licence's address when it is a plain https one.
   */
  function creditOf(src) {
    var said = src && typeof src.attribution === 'string' ? src.attribution.trim().slice(0, 120) : '';
    var licence = src && typeof src.licence === 'string' ? src.licence.trim().slice(0, 40) : '';
    var url = src && typeof src.licenceUrl === 'string' && /^https:\/\/[^\s"'<>]+$/.test(src.licenceUrl) ? src.licenceUrl : null;
    // The ODbL goes only with OpenStreetMap's credit: a plan's own words keep their own licence, or none.
    if (!said) { said = ROUTE_CREDIT; licence = licence || ROUTE_LICENCE; }
    return { lead: 'Route lines ', said: said, licence: licence, url: url };
  }

  /**
   * A planned stop as the page draws it: as the plan gives it, with its place; or, where the
   * plan gives a name and a mile only (TRACK_STOP_DETAIL=name), placed by that mile on its
   * route's line. null for a stop that has neither.
   */
  function drawnStop(s, line, miles) {
    if (validPoint(s)) return s;
    if (!s || !isNum(s.mi)) return null;
    var p = Lib.pointAtMile(line, miles, s.mi);
    return p ? { mi: s.mi, name: typeof s.name === 'string' ? s.name : '', lat: p[1], lon: p[0] } : null;
  }

  function normalizePlan(raw) {
    var routes = [];
    (Array.isArray(raw.routes) ? raw.routes : []).forEach(function (r, i) {
      if (!r || typeof r.id !== 'string' || !/^[\w-]{1,40}$/.test(r.id) || !Array.isArray(r.line)) return;
      var line = r.line.filter(function (p) { return Array.isArray(p) && isNum(p[0]) && isNum(p[1]); });
      if (line.length < 2) return;
      routes.push({
        id: r.id,
        name: typeof r.name === 'string' ? r.name : r.id,
        color: /^#[0-9a-f]{6}$/i.test(r.color) ? r.color : ROUTE_FALLBACK_COLORS[i % ROUTE_FALLBACK_COLORS.length],
        miles: isNum(r.miles) ? r.miles : null,
        line: line,
        stops: (Array.isArray(r.stops) ? r.stops : []).map(function (s) { return drawnStop(s, line, r.miles); }).filter(Boolean)
      });
    });
    // Named places along the plan route (the route bar's labels): [{ name, mi }].
    var places = (Array.isArray(raw.places) ? raw.places : []).filter(function (p) {
      return p && typeof p.name === 'string' && p.name && isNum(p.mi) && p.mi >= 0;
    }).map(function (p) {
      return { name: p.name, mi: p.mi };
    });
    return {
      routes: routes,
      places: places,
      start: validPoint(raw.start) ? raw.start : null,
      finish: validPoint(raw.finish) ? raw.finish : null,
      depart: isNum(raw.depart) ? raw.depart : null,
      totalS: isNum(raw.totalS) ? raw.totalS : null,
      planRoute: typeof raw.planRoute === 'string' ? raw.planRoute : null,
      credit: creditOf(raw.source),
      // Which body of plan.json this is: the feed names the one to have (plan.tag).
      tag: typeof raw.tag === 'string' ? raw.tag : null,
      // The plan that ships, with no departure of the team's own: the page says "Sample plan".
      sample: raw.sample === true,
      bounds: null
    };
  }

  /**
   * Fetch the plan. With the tag the feed names, the address names the body, so a copy a
   * browser keeps under it is never the wrong one; at start-up there is none yet.
   */
  function loadPlan(tag) {
    if (S.planBusy) return;
    S.planBusy = true;
    S.planTriedAt = Date.now();
    var url = typeof tag === 'string' && tag ? dataUrl('plan.json', 'tag=' + encodeURIComponent(tag)) : dataUrl('plan.json');
    getJSON(url, 20000).then(function (raw) {
      if (!raw || typeof raw !== 'object') throw new Error('unexpected plan');
      S.planBusy = false;
      S.planFails = 0;
      S.plan = normalizePlan(raw);
      // The clocks of the start and the finish follow the plan's own zones, if it names them.
      Lib.setZones(S.plan.start && S.plan.start.zone, S.plan.finish && S.plan.finish.zone);
      FMT = Lib.clockFormats();
      noteCredit();
      try { render(); } catch (e) { warn('render failed', e); }
      if (S.view) {
        S.view.setPlan();
        S.view.setRoutes();
        if (S.mode === 'whole') S.view.whole(false);
      }
    }).catch(function () {
      // The dashboard works without the plan; try a few more times for the map's sake.
      S.planBusy = false;
      S.planFails++;
      if (S.planFails < 4) setTimeout(loadPlan, 4000 * S.planFails * S.planFails);
    });
  }

  function planBounds(plan) {
    if (plan.bounds) return plan.bounds;
    var w = 180;
    var s = 90;
    var e = -180;
    var n = -90;
    function add(lon, lat) {
      if (lon < w) w = lon;
      if (lon > e) e = lon;
      if (lat < s) s = lat;
      if (lat > n) n = lat;
    }
    plan.routes.forEach(function (r) { r.line.forEach(function (p) { add(p[0], p[1]); }); });
    if (plan.start) add(plan.start.lon, plan.start.lat);
    if (plan.finish) add(plan.finish.lon, plan.finish.lat);
    plan.bounds = w < e && s < n ? [[w, s], [e, n]] : DEFAULT_BOUNDS;
    return plan.bounds;
  }

  function viewBounds() { return S.plan ? planBounds(S.plan) : DEFAULT_BOUNDS; }

  /** The route of record: its planned stops are the dots on the map. */
  function recordRoute() {
    var p = S.plan;
    if (!p || !p.routes.length) return null;
    var id = S.feed && S.feed.plan && S.feed.plan.route ? S.feed.plan.route : p.planRoute;
    for (var i = 0; i < p.routes.length; i++) if (p.routes[i].id === id) return p.routes[i];
    return p.routes[0];
  }

  function shortName(name) { return String(name || '').split(',')[0].trim(); }

  /**
   * The short name at one end of the route bar: the plan's own (start.label, finish.label),
   * else NYC and LA for a plan in the two zones of the plan that ships, else the end's name
   * up to its first comma, cut to 12 letters.
   */
  function endLabel(which) {
    var p = S.plan ? S.plan[which] : null;
    if (p && typeof p.label === 'string' && p.label) return p.label.slice(0, 12);
    var own = S.plan && S.plan.start && S.plan.finish && (typeof S.plan.start.zone === 'string' || typeof S.plan.finish.zone === 'string');
    if (!own || !p) return which === 'start' ? 'NYC' : 'LA';
    var n = shortName(p.name);
    return n.length > 12 ? n.slice(0, 11) + '…' : n;
  }

  /** Line weight and opacity for one route. */
  function routeLook(id) {
    var rs = S.routeState;
    if (!rs.started) return { w: 3, o: 0.9 };
    if (id === rs.active) return { w: 5, o: 1 };
    if (rs.dim.indexOf(id) !== -1) return { w: 2.5, o: 0.3 };
    return { w: 3, o: 0.85 };
  }

  // ----------------------------- path travelled -----------------------------

  function goodPoint(p) { return Array.isArray(p) && isNum(p[0]) && isNum(p[1]); }

  function samePoint(a, b) {
    return !!a && !!b && a[0] === b[0] && a[1] === b[1] && (a[2] === 1) === (b[2] === 1);
  }

  /**
   * Take feed.path = { epoch, n, tail } and bring the local copy up to date.
   * Returns true when the drawn path has to be refreshed.
   */
  function onFeedPath(p) {
    if (!p || !isNum(p.n)) return false;
    var st = S.path;
    var n = Math.max(0, Math.floor(p.n));
    if (st.epoch !== p.epoch || !n) st.gen++;
    if (st.epoch !== p.epoch) {
      // The server rebuilt the path (late data, a restart): start again from nothing. The
      // old one stays on the map until the new one is in. Paused, off or before a run there
      // is none to wait for (n is 0), so it goes below, at once.
      st.epoch = p.epoch;
      if (st.pts.length && !st.old) st.old = st.pts;
      st.pts = [];
    }
    var tail = (Array.isArray(p.tail) ? p.tail : []).filter(goodPoint);
    if (tail.length > n) tail = tail.slice(tail.length - n);
    var from = n - tail.length; // index of the tail's first point
    st.want = n;
    if (from > st.pts.length) {
      fetchPath(); // a gap between what is held and the tail: ask for the missing stretch
      return false;
    }
    // The tail lines up (or overlaps): the server's copy of that stretch wins.
    var swap = !!st.old;
    st.old = null;
    var same = st.pts.length === n;
    for (var i = 0; same && i < tail.length; i++) same = samePoint(st.pts[from + i], tail[i]);
    if (same) return swap;
    st.pts.length = from;
    for (var j = 0; j < tail.length; j++) st.pts.push(tail[j]);
    return true;
  }

  function fetchPath() {
    var st = S.path;
    if (st.busy) return;
    st.busy = true;
    var gen = st.gen;
    getJSON(dataUrl('path.json', 'from=' + st.pts.length), 20000).then(function (c) {
      st.busy = false;
      if (gen !== st.gen) {
        // Asked for before a hide or another epoch: not to be drawn. Ask again if one is due.
        if (st.pts.length < st.want) fetchPath();
        return;
      }
      if (!c || !Array.isArray(c.pts) || !isNum(c.from)) return;
      var pts = c.pts.filter(goodPoint);
      // Another epoch: rebuilt or hidden just now, or a copy from just before the rebuild.
      // The next feed says which.
      if (c.epoch !== st.epoch || c.from > st.pts.length) return;
      st.pts.length = c.from;
      for (var i = 0; i < pts.length; i++) st.pts.push(pts[i]);
      if (st.pts.length >= st.want) st.old = null;
      drawPath();
      if (pts.length && st.pts.length < st.want) fetchPath();
    }).catch(function () {
      st.busy = false; // the next feed asks again
    });
  }

  function drawPath() {
    if (S.view) S.view.setPath();
  }

  function distKm(aLon, aLat, bLon, bLat) {
    var r = Math.PI / 180;
    var x = (bLon - aLon) * r * Math.cos(((aLat + bLat) / 2) * r);
    var y = (bLat - aLat) * r;
    return Math.sqrt(x * x + y * y) * 6371;
  }

  /**
   * The path as runs of [lon, lat]: solid where both ends are real fixes, dashed where
   * either end is an inferred point. The last real point is joined to the car when close.
   */
  function pathRuns() {
    var pts = S.path.old || S.path.pts;
    var solid = [];
    var inferred = [];
    var run = null;
    var runDashed = null;
    for (var i = 1; i < pts.length; i++) {
      var a = pts[i - 1];
      var b = pts[i];
      var dashed = a[2] === 1 || b[2] === 1;
      if (!run || dashed !== runDashed) {
        run = [[a[0], a[1]]];
        runDashed = dashed;
        (dashed ? inferred : solid).push(run);
      }
      run.push([b[0], b[1]]);
    }
    var tgt = car.target;
    if (tgt && pts.length) {
      var last = pts[pts.length - 1];
      var d = distKm(last[0], last[1], tgt.lon, tgt.lat);
      if (d > 0.01 && d < 3) {
        if (run && runDashed === false) run.push([tgt.lon, tgt.lat]);
        else solid.push([[last[0], last[1]], [tgt.lon, tgt.lat]]);
      }
    }
    return { solid: solid, inferred: inferred };
  }

  // ----------------------------- car marker -----------------------------

  function setMode(mode) {
    S.mode = mode;
    el.btnWhole.setAttribute('aria-pressed', mode === 'whole' ? 'true' : 'false');
    el.btnFollow.setAttribute('aria-pressed', mode === 'follow' ? 'true' : 'false');
  }

  function stopCarAnim() {
    if (car.raf) {
      (win.cancelAnimationFrame || clearTimeout)(car.raf);
      car.raf = 0;
    }
  }

  function placeCar(lon, lat) {
    car.shown = { lon: lon, lat: lat };
    if (S.view) S.view.placeCar(lon, lat);
  }

  function updateCar(pos, st) {
    var view = S.view;
    if (!pos || !isNum(pos.lat) || !isNum(pos.lon)) {
      stopCarAnim();
      car.shown = car.target = null;
      if (view) view.hideCar();
      el.btnFollow.disabled = true;
      if (S.mode === 'follow') {
        setMode('whole');
        if (view) view.whole(true);
      }
      return;
    }
    el.btnFollow.disabled = false;
    car.hdg = isNum(pos.hdg) ? pos.hdg : null;
    car.st = st;
    car.target = { lon: pos.lon, lat: pos.lat };
    if (view) view.carLook(car.hdg, st);

    var from = car.shown;
    var hop = from ? distKm(from.lon, from.lat, pos.lon, pos.lat) : Infinity;
    var animate = !!from && hop > 0.003 && hop < CAR_JUMP_KM && !reduced() && !doc.hidden &&
      typeof win.requestAnimationFrame === 'function';
    stopCarAnim();
    if (!animate) {
      placeCar(pos.lon, pos.lat);
    } else {
      var t0 = 0;
      var step = function (ts) {
        if (!t0) t0 = ts;
        var k = clamp((ts - t0) / CAR_ANIM_MS, 0, 1);
        placeCar(from.lon + (pos.lon - from.lon) * k, from.lat + (pos.lat - from.lat) * k);
        car.raf = k < 1 ? win.requestAnimationFrame(step) : 0;
      };
      car.raf = win.requestAnimationFrame(step);
    }
    if (S.mode === 'follow' && view) view.follow(pos.lon, pos.lat, animate ? CAR_ANIM_MS : 0, false);
  }

  function applyToMap(f, st) {
    var started = !!f.route && st !== 'pre' && st !== 'overdue';
    var active = f.route && typeof f.route.id === 'string' ? f.route.id : null;
    var dim = f.route && Array.isArray(f.route.dim) ? f.route.dim : [];
    var key = [started, active, dim.join(','), f.plan ? f.plan.route : ''].join('|');
    if (key !== S.routeState.key) {
      S.routeState = { active: active, dim: dim, started: started, key: key };
      if (S.view) S.view.setRoutes();
    }
    var before = car.target;
    updateCar(f.pos, st);
    var after = car.target;
    var moved = !before !== !after || (!!before && !!after && (before.lon !== after.lon || before.lat !== after.lat));
    // The line's last stretch runs to the car, so redraw when either of them changes.
    if (onFeedPath(f.path) || moved) drawPath();
  }

  /** The car's shapes, used by the HTML marker and by the svg fallback alike. */
  function carShapes(parent) {
    svgEl('circle', { r: 15, 'class': 'c-halo' }, parent);
    var rot = svgEl('g', { 'class': 'c-rot' }, parent);
    svgEl('path', { d: 'M0 -16.5L6.2 -8.6L-6.2 -8.6Z', 'class': 'c-arrow' }, rot);
    svgEl('circle', { r: 7, 'class': 'c-dot' }, parent);
    var shownHdg = 0;
    return function (hdg) {
      rot.style.display = hdg === null ? 'none' : '';
      if (hdg === null) return;
      // turn the short way round, so 359 to 1 is a 2 degree turn
      shownHdg += ((((hdg - shownHdg) % 360) + 540) % 360) - 180;
      rot.style.transform = 'rotate(' + shownHdg.toFixed(1) + 'deg)';
    };
  }

  /** The margins to keep around the routes on a map of w x hgt px. */
  function fitPadding(w, hgt) {
    var side = w < 480 ? 20 : 44;
    // On a narrow map the garage's label would sit behind the zoom buttons: start lower.
    var top = w < 480 ? Math.min(88, Math.round(hgt * 0.3)) : Math.min(64, Math.round(hgt * 0.2));
    // After the finish the photos' card sits in the top-left corner: frame the routes below it.
    top = Math.max(top, photoCover());
    // The route bar lies over the bottom of the map: frame the routes above it.
    var bottom = Math.max(Math.min(44, Math.round(hgt * 0.14)), ribbonCover() + 8);
    if (hgt - top - bottom < 70) { // little room left: give some of each edge back
      top = Math.min(top, Math.round(hgt * 0.2));
      bottom = Math.max(0, Math.min(bottom, hgt - top - 70));
    }
    // A map smaller than its own padding (a frame in the middle of being resized) keeps
    // 40 px to draw in, so the map library is never asked for a fit it cannot make.
    if (w - 2 * side < 40) side = Math.max(0, Math.floor((w - 40) / 2));
    if (hgt - top - bottom < 40) {
      var k = Math.max(0, hgt - 40) / Math.max(1, top + bottom);
      top = Math.floor(top * k);
      bottom = Math.floor(bottom * k);
    }
    return { top: top, bottom: bottom, left: side, right: side };
  }

  /** Follow mode keeps the car in the middle of the map that shows above the route bar. */
  function followLift() { return Math.round(ribbonCover() / 2); }

  /**
   * Without the street map the routes are drawn on black, and the note says so. It also
   * carries the routes' credit then, in place of the map's own attribution (hidden meanwhile),
   * which carries it beside the street map's.
   */
  function tilesNote(on) {
    show(el.mapNote, on);
    if (el.mapWrap) el.mapWrap.classList.toggle('no-tiles', !!on);
    noteCredit();
  }

  /** The routes' credit in the note: with routes to credit, and only then. */
  function noteCredit() {
    var c = S.plan && S.plan.routes.length ? S.plan.credit : null;
    setText(el.mapCredit, c ? c.lead + c.said + (c.licence ? ', ' + c.licence : '') : '');
    show(el.mapCredit, !!c);
    if (el.mapNote) el.mapNote.classList.toggle('has-credit', !!c);
  }

  /** The routes' credit as the map's attribution takes it: html, the plan's words escaped. */
  function creditHtml(c) {
    var said = escapeHtml(c.said);
    if (c.url) said = '<a href="' + escapeHtml(c.url) + '" target="_blank" rel="noopener">' + said + '</a>';
    return escapeHtml(c.lead) + said + (c.licence ? ', ' + escapeHtml(c.licence) : '');
  }

  function escapeHtml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ----------------------------- map: MapLibre -----------------------------

  function lineGeo(line) {
    return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: line } };
  }

  function pathGeo() {
    var r = pathRuns();
    return {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { k: 's' }, geometry: { type: 'MultiLineString', coordinates: r.solid } },
        { type: 'Feature', properties: { k: 'i' }, geometry: { type: 'MultiLineString', coordinates: r.inferred } }
      ]
    };
  }

  function stopsGeo() {
    var r = recordRoute();
    return {
      type: 'FeatureCollection',
      features: (r ? r.stops : []).map(function (s) {
        return {
          type: 'Feature',
          properties: { label: String(s.name || 'Planned stop') + (isNum(s.mi) ? DOT + 'mile ' + grouped(s.mi) : '') },
          geometry: { type: 'Point', coordinates: [s.lon, s.lat] }
        };
      })
    };
  }

  function createGlView(box) {
    var gl = win.maplibregl;
    var styleReady = false;
    var waiting = null;   // the street style, arrived before the map's own style had loaded
    var street = null;    // the street map's { sources, layers, held } while it is in the style
    var applying = false; // adding the street map: errors now mean it did not go in
    var applyErrs = 0;
    var remoteOn = false;
    var tileOk = false;
    var tileErrs = 0;
    var retryTimer = 0;
    var retries = 0;
    var tileTimer = 0;
    var entering = false;
    var carOn = false;
    var pins = { start: null, finish: null };
    var mapShown = false;  // the map's canvas and markers are on screen (see .map-wait)
    var showSoon = false;
    var pinsDue = false;   // the plan's pins go on with its routes
    var waitTimer = 0;
    var sizeTimer = 0;

    var map = new gl.Map({
      container: box,
      style: BLACK_STYLE,
      bounds: viewBounds(),
      fitBoundsOptions: { padding: fitPadding(box.clientWidth, box.clientHeight) },
      attributionControl: { compact: true },
      cooperativeGestures: framed,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      maxPitch: 0,
      minZoom: 1.5,
      maxZoom: 15,
      fadeDuration: reduced() ? 0 : 200
    });
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    map.addControl(new gl.NavigationControl({ showCompass: false }), 'top-right');

    var carRoot = h('div', 'car');
    var carIn = h('div', 'car-in');
    carIn.setAttribute('data-st', 'live');
    var carSvg = svgEl('svg', { viewBox: '-17 -17 34 34', width: 34, height: 34, 'aria-hidden': 'true', focusable: 'false' }, carIn);
    var turnCar = carShapes(carSvg);
    carRoot.appendChild(carIn);
    var carMarker = new gl.Marker({ element: carRoot, anchor: 'center', subpixelPositioning: true });

    // The overlays take the map's worker a moment, each source on its own, while the pins and
    // the car (HTML markers) would be on screen at once. So the canvas and the markers stay
    // transparent over the page's black (.map-wait) until the first frame with every overlay
    // drawn: the routes, path, stops, pins and car come on together, never pins on an empty
    // map. A plan that comes later brings its pins with its routes for the same reason. The
    // wait is bounded, so the map always shows.
    box.classList.add('map-wait');
    waitAtMost();

    /**
     * Where the overlays go in the street style: above the roads, below the labels. That is
     * the first label layer with nothing after it but labels and boundary lines (the style
     * also has labels further down, under the roads, which is too low). Returns the index of
     * that layer in the list, or the list's length when there is none.
     */
    function labelCut(layers) {
      var cut = layers.length;
      for (var i = layers.length - 1; i >= 0; i--) {
        var l = layers[i];
        var isLabel = l.type === 'symbol';
        var isBoundary = l.type === 'line' && /boundary|admin/i.test(String(l['source-layer'] || '') + ' ' + String(l.id || ''));
        if (!isLabel && !isBoundary) break;
        if (isLabel) cut = i;
      }
      return cut;
    }

    function labelLayerId() {
      var layers = (map.getStyle() || {}).layers || [];
      var cut = labelCut(layers);
      return cut < layers.length ? layers[cut].id : undefined;
    }

    function overlays() {
      if (!styleReady) return;
      var before = labelLayerId();
      // After a lost WebGL context the library puts back the style as it was at the loss, and
      // what changed since was not sent: here and in routes() a source that is there already
      // is sent its present data too.
      var path = map.getSource('trk-path');
      if (path) path.setData(pathGeo());
      else map.addSource('trk-path', { type: 'geojson', data: pathGeo() });
      if (!map.getLayer('trk-path-solid')) {
        map.addLayer({
          id: 'trk-path-solid', type: 'line', source: 'trk-path', filter: ['==', ['get', 'k'], 's'],
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': GOLD, 'line-width': 4 }
        }, before);
      }
      if (!map.getLayer('trk-path-inferred')) {
        map.addLayer({
          id: 'trk-path-inferred', type: 'line', source: 'trk-path', filter: ['==', ['get', 'k'], 'i'],
          layout: { 'line-join': 'round', 'line-cap': 'butt' },
          paint: { 'line-color': GOLD, 'line-width': 4, 'line-dasharray': [1.2, 1.5] }
        }, before);
      }
      if (!map.getSource('trk-stops')) map.addSource('trk-stops', { type: 'geojson', data: stopsGeo() });
      if (!map.getLayer('trk-stops')) {
        map.addLayer({
          id: 'trk-stops', type: 'circle', source: 'trk-stops',
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 3.2, 9, 6],
            'circle-color': '#000', 'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5
          }
        }, before);
      }
      routes();
    }

    function routes() {
      if (!styleReady || !S.plan) return;
      S.plan.routes.forEach(function (r) {
        var id = 'trk-route-' + r.id;
        var src = map.getSource(id);
        if (src) src.setData(lineGeo(r.line));
        // The credit goes on the map's attribution with the street map's (one entry for all three).
        else map.addSource(id, { type: 'geojson', data: lineGeo(r.line), attribution: creditHtml(S.plan.credit) });
        if (!map.getLayer(id)) {
          map.addLayer({
            id: id, type: 'line', source: id,
            layout: { 'line-join': 'round', 'line-cap': 'round' },
            paint: { 'line-color': r.color, 'line-width': 3, 'line-opacity': 0.9 }
          }, 'trk-path-solid');
        }
      });
      looks();
    }

    function looks() {
      if (!styleReady || !S.plan) return;
      S.plan.routes.forEach(function (r) {
        var id = 'trk-route-' + r.id;
        if (!map.getLayer(id)) return;
        var look = routeLook(r.id);
        map.setPaintProperty(id, 'line-width', look.w);
        map.setPaintProperty(id, 'line-opacity', look.o);
      });
      var top = S.routeState.started && S.routeState.active ? 'trk-route-' + S.routeState.active : null;
      if (top && map.getLayer(top)) map.moveLayer(top, 'trk-path-solid');
      var stops = map.getSource('trk-stops');
      if (stops) stops.setData(stopsGeo());
    }

    function pin(kind, p) {
      if (pins[kind]) {
        pins[kind].remove();
        pins[kind] = null;
      }
      if (!p) return;
      var root = h('div', 'pin ' + kind);
      root.appendChild(h('i'));
      var label = h('span');
      label.textContent = shortName(p.name) || (kind === 'start' ? 'Start' : 'Finish');
      root.appendChild(label);
      pins[kind] = new gl.Marker({ element: root, anchor: 'center' }).setLngLat([p.lon, p.lat]).addTo(map);
      // Markers stack in the order they were added; the car stays on top of the pins.
      if (carOn) map.getCanvasContainer().appendChild(carRoot);
    }

    /** The overlays are in the style and all their tiles are in, so this frame drew them. */
    function overlaysDrawn() {
      if (!styleReady) return false;
      var ids = ['trk-path', 'trk-stops'];
      if (S.plan) S.plan.routes.forEach(function (r) { ids.push('trk-route-' + r.id); });
      for (var i = 0; i < ids.length; i++) {
        if (!map.getSource(ids[i]) || !map.isSourceLoaded(ids[i])) return false;
      }
      return true;
    }

    /**
     * Shows the map (once), and puts on the pins that wait for their routes as soon as those
     * are drawn, or at once when the bounded wait is over (force).
     */
    function showMap(force) {
      if (!mapShown) {
        mapShown = true;
        box.classList.remove('map-wait');
      }
      if (pinsDue && (force || overlaysDrawn())) {
        pinsDue = false;
        pin('start', S.plan ? S.plan.start : null);
        pin('finish', S.plan ? S.plan.finish : null);
      }
      if (!pinsDue) clearTimeout(waitTimer);
    }

    // Counted from the map's own style being in: a frame off screen (below the fold, or a tab
    // in the background) draws nothing, and its timers would otherwise show the pins alone.
    function waitAtMost() {
      clearTimeout(waitTimer);
      waitTimer = setTimeout(function () {
        if (!styleReady) { waitAtMost(); return; }
        try { showMap(true); } catch (e) { warn('map pins failed', e); }
      }, MAP_WAIT_MS);
    }

    // A frame with every overlay drawn: the map shows from the next frame, when this one's
    // drawing is on screen (a canvas can reach the screen a frame after the page around it).
    map.on('render', function () {
      if (showSoon || (mapShown && !pinsDue) || !overlaysDrawn()) return;
      showSoon = true;
      win.requestAnimationFrame(function () {
        showSoon = false;
        try { showMap(false); } catch (e) { warn('map pins failed', e); }
      });
    });

    function fallback() {
      waiting = null;
      remoteOn = false;
      tilesNote(true);
      removeStreet();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(function () { tryRemote(false); }, STYLE_RETRY_MS[Math.min(retries, STYLE_RETRY_MS.length - 1)]);
      retries++;
    }

    /** Takes the street map back out, down to the routes on black. The overlays stay. */
    function removeStreet() {
      var s = street;
      street = null;
      if (!s) return;
      try {
        for (var i = s.layers.length - 1; i >= 0; i--) if (map.getLayer(s.layers[i])) map.removeLayer(s.layers[i]);
        for (var j = 0; j < s.sources.length; j++) if (map.getSource(s.sources[j])) map.removeSource(s.sources[j]);
        map.setSprite(null);
        map.setGlyphs(null);
      } catch (e) {
        warn('map street removal failed', e);
      }
    }

    /**
     * Puts the street map into the style that is already on the map, under the overlays (its
     * labels over them). Nothing on the map is replaced, so the routes, path, stops, pins and
     * car stay drawn throughout. Its own background is held back until its first tile has
     * arrived (showStreet): until then the map stays black, and the street map then shows
     * under the overlays. False when it did not all go in (it is then taken out again).
     */
    function addStreet(style) {
      var layers = style.layers.filter(function (l) {
        return l && typeof l.id === 'string' && l.id.indexOf('trk-') !== 0 && !map.getLayer(l.id);
      });
      var cut = labelCut(layers);
      var order = map.getLayersOrder();
      var lowest;
      for (var i = 0; i < order.length; i++) {
        if (order[i].indexOf('trk-') === 0) { lowest = order[i]; break; }
      }
      street = { sources: [], layers: [], held: [] };
      applying = true;
      applyErrs = 0;
      try {
        for (var id in style.sources) {
          if (!Object.prototype.hasOwnProperty.call(style.sources, id) || id.indexOf('trk-') === 0 || map.getSource(id)) continue;
          map.addSource(id, style.sources[id]);
          if (map.getSource(id)) street.sources.push(id);
        }
        map.setGlyphs(style.glyphs || null);
        if (style.sprite) map.setSprite(style.sprite);
        for (var k = 0; k < layers.length; k++) {
          var before = k < cut ? lowest : undefined;
          if (layers[k].type === 'background') {
            // later it goes in where it is in the street style: under the next layer after it
            for (var n = k + 1; n < layers.length; n++) {
              if (layers[n].type !== 'background') { before = layers[n].id; break; }
            }
            street.held.push({ layer: layers[k], before: before });
            continue;
          }
          map.addLayer(layers[k], before);
          if (map.getLayer(layers[k].id)) street.layers.push(layers[k].id);
        }
      } catch (e) {
        applyErrs++;
        warn('map street style failed', e);
      }
      applying = false;
      if (applyErrs || !street.layers.length) {
        removeStreet();
        return false;
      }
      remoteOn = true;
      retries = 0;
      tileOk = false;
      tileErrs = 0;
      tilesNote(false);
      clearTimeout(tileTimer);
      tileTimer = setTimeout(function () { if (remoteOn && !tileOk) tilesNote(true); }, MAP_DEADLINE_MS);
      // On a small map the open attribution covers a lot; fold it to its (i) button
      // after it has been readable for a while (it also folds as soon as the map is dragged).
      setTimeout(function () {
        if (box.clientWidth > 480) return;
        var a = box.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact-show');
        if (a) a.classList.remove('maplibregl-compact-show');
      }, 7000);
      return true;
    }

    /** The street map's first tile is in: its background replaces the black one. */
    function showStreet() {
      var held = street ? street.held : [];
      if (!held.length) return;
      street.held = [];
      for (var i = 0; i < held.length; i++) {
        var h0 = held[i];
        try {
          map.addLayer(h0.layer, h0.before && map.getLayer(h0.before) ? h0.before : undefined);
          if (map.getLayer(h0.layer.id)) street.layers.push(h0.layer.id);
        } catch (e) {
          warn('map street background failed', e);
        }
      }
    }

    /**
     * The street style arrived: in it goes, now or as soon as the map's own style is ready
     * (style.load). That one is on the page already and loads on the first frame drawn, so
     * a wait for it is a frame off screen, not a failure: no tiles note, no fallback.
     */
    function streetArrived(style) {
      if (!styleReady) {
        waiting = style;
        return;
      }
      waiting = null;
      if (!addStreet(style)) fallback();
    }

    /**
     * Routes on black first, and they stay: the street map is added under them when (and
     * if) its style arrives, instead of replacing the style they are drawn in.
     */
    function tryRemote(first) {
      var budget = first ? Math.max(2000, MAP_DEADLINE_MS - (Date.now() - T0)) : MAP_DEADLINE_MS;
      getJSON(STYLE_URL, budget, true).then(function (style) {
        if (!style || style.version !== 8 || !Array.isArray(style.layers) || !style.sources) throw new Error('unexpected style');
        streetArrived(style);
      }).catch(fallback);
    }

    // The map's own style (routes on black) loads once, and is never replaced. Only a lost
    // WebGL context takes it away (the map then has no style at all) and loads it again.
    map.on('webglcontextlost', function () { styleReady = false; });
    map.on('style.load', function () {
      styleReady = true;
      if (!mapShown || pinsDue) waitAtMost();
      try { overlays(); } catch (e) { warn('map overlays failed', e); }
      if (waiting) streetArrived(waiting);
      checkSize();
    });

    map.on('error', function () {
      if (applying) { applyErrs++; return; }
      if (remoteOn && !tileOk && ++tileErrs >= 4) tilesNote(true);
    });

    map.on('sourcedata', function (ev) {
      if (!remoteOn || tileOk || !ev || !ev.tile || !ev.sourceId || String(ev.sourceId).indexOf('trk-') === 0) return;
      tileOk = true;
      tilesNote(false);
      showStreet();
    });

    // The street style names an icon its sprite does not have; a blank stands in for any
    // such image so the map does not log a warning for something outside this page.
    map.on('styleimagemissing', function (ev) {
      try {
        if (ev && ev.id && !map.hasImage(ev.id)) map.addImage(ev.id, { width: 1, height: 1, data: new Uint8Array(4) });
      } catch (e) { /* not worth failing over */ }
    });

    map.on('dragstart', function () { if (S.mode !== 'free') setMode('free'); });
    map.on('zoomstart', function (ev) { if (ev && ev.originalEvent && S.mode === 'whole') setMode('free'); });
    map.on('moveend', function () { entering = false; });
    map.on('resize', function () { if (S.mode === 'whole') whole(false); });

    // The map library watches its box too, but it takes the first size it is told of for the
    // one it was made with. Under a busy site page this script can run while the frame around
    // the page still has no size: the map is then made 400 x 300, and the frame's real size
    // is the one it passes over. So the box is watched here as well, and a map that still has
    // another size a moment later is told. The library goes first, so an ordinary resize is
    // left to it. Neither can set off the other: the map's size never changes the box.
    function checkSize() {
      clearTimeout(sizeTimer);
      sizeTimer = setTimeout(function () {
        // No style: not drawn yet, or the WebGL context is lost. style.load checks again.
        if (!styleReady) return;
        var w = box.clientWidth;
        var hgt = box.clientHeight;
        var st = map.getCanvas().style;
        if (!w || !hgt || (st.width === w + 'px' && st.height === hgt + 'px')) return;
        map.resize();
        map.redraw(); // now, or the resized canvas is blank until the next frame
      }, 200);
    }
    if (typeof win.ResizeObserver === 'function') new win.ResizeObserver(checkSize).observe(box);
    doc.addEventListener('visibilitychange', checkSize);

    map.on('click', 'trk-stops', function (ev) {
      var f = ev.features && ev.features[0];
      if (!f) return;
      new gl.Popup({ closeButton: false, offset: 9, maxWidth: '230px' })
        .setLngLat(f.geometry.coordinates.slice())
        .setText(String(f.properties.label))
        .addTo(map);
    });
    map.on('mouseenter', 'trk-stops', function () { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'trk-stops', function () { map.getCanvas().style.cursor = ''; });

    function whole(animate) {
      entering = false;
      // The map's own size can trail the box for a moment while a frame is being resized,
      // so the fit is made for the smaller of the two (and again on the resize that follows).
      var canvas = map.getCanvas();
      var ratio = (typeof map.getPixelRatio === 'function' && map.getPixelRatio()) || win.devicePixelRatio || 1;
      var w = Math.min(box.clientWidth, canvas.width / ratio);
      var hgt = Math.min(box.clientHeight, canvas.height / ratio);
      if (!(w >= 2) || !(hgt >= 2)) return;
      map.fitBounds(viewBounds(), { padding: fitPadding(w, hgt), maxZoom: 10, duration: animate && !reduced() ? 900 : 0 });
    }

    function follow(lon, lat, ms, enter) {
      var still = reduced() || !ms;
      var up = [0, -followLift()]; // the car sits this far above the map's centre
      if (enter) {
        if (still) { map.easeTo({ center: [lon, lat], zoom: FOLLOW_ZOOM, offset: up, duration: 0 }); return; }
        entering = true;
        map.flyTo({ center: [lon, lat], zoom: FOLLOW_ZOOM, offset: up, duration: 1400 });
        return;
      }
      if (entering) { map.easeTo({ center: [lon, lat], zoom: FOLLOW_ZOOM, offset: up, duration: 900 }); return; }
      if (map.isZooming()) return; // the viewer is zooming: catch up on the next update
      if (still) map.easeTo({ center: [lon, lat], offset: up, duration: 0 });
      else map.easeTo({ center: [lon, lat], offset: up, duration: ms, easing: function (t) { return t; } });
    }

    tryRemote(true);

    return {
      kind: 'gl',
      setPlan: function () {
        if (S.plan) {
          // the pins go on with the routes (showMap), at the latest after the bounded wait
          pinsDue = true;
          waitAtMost();
          map.triggerRepaint();
        }
        try { routes(); } catch (e) { warn('map routes failed', e); }
      },
      setRoutes: function () {
        try { looks(); } catch (e) { warn('map routes failed', e); }
      },
      setPath: function () {
        var src = styleReady ? map.getSource('trk-path') : null;
        if (src) src.setData(pathGeo());
      },
      placeCar: function (lon, lat) {
        carMarker.setLngLat([lon, lat]);
        if (!carOn) {
          carMarker.addTo(map);
          carOn = true;
        }
      },
      hideCar: function () {
        if (carOn) {
          carMarker.remove();
          carOn = false;
        }
      },
      carLook: function (hdg, st) {
        turnCar(hdg);
        carIn.setAttribute('data-st', st);
      },
      whole: whole,
      follow: follow
    };
  }

  // ----------------------------- map: svg fallback (no WebGL) -----------------------------

  /** Routes on black without WebGL: the same overlays as plain svg, with no gestures. */
  function createLiteView(box) {
    var W = 4096; // world size in drawing units (web mercator)
    function wx(lon) { return ((lon + 180) / 360) * W; }
    function wy(lat) {
      var s = clamp(Math.sin((lat * Math.PI) / 180), -0.9999, 0.9999);
      return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * W;
    }

    var svg = svgEl('svg', { 'class': 'lite', 'aria-hidden': 'true', focusable: 'false' });
    var world = svgEl('g', {}, svg);
    var gRoutes = svgEl('g', {}, world);
    var pSolid = svgEl('path', { 'class': 'l-path' }, world);
    var pInferred = svgEl('path', { 'class': 'l-path l-inf' }, world);
    var gStops = svgEl('g', {}, svg);
    var gPins = svgEl('g', {}, svg);
    var carG = svgEl('g', { 'class': 'car', 'data-st': 'live' }, svg);
    var turnCar = carShapes(carG);
    carG.style.display = 'none';
    box.appendChild(svg);

    var cam = { x: wx(-96), y: wy(38.5), k: 0.1 };
    var size = { w: 0, h: 0 };
    var routeEls = {};
    var stops = [];
    var pins = [];
    var carAt = null;

    function pathD(runs) {
      var d = '';
      for (var i = 0; i < runs.length; i++) {
        for (var j = 0; j < runs[i].length; j++) {
          d += (j ? 'L' : 'M') + wx(runs[i][j][0]).toFixed(2) + ' ' + wy(runs[i][j][1]).toFixed(2);
        }
      }
      return d;
    }
    function sx(lon) { return (wx(lon) - cam.x) * cam.k + size.w / 2; }
    function sy(lat) { return (wy(lat) - cam.y) * cam.k + size.h / 2; }

    function layout() {
      size.w = box.clientWidth;
      size.h = box.clientHeight;
      if (!size.w || !size.h) return;
      svg.setAttribute('viewBox', '0 0 ' + size.w + ' ' + size.h);
      if (S.mode === 'follow' && carAt) {
        cam.k = (256 * Math.pow(2, LITE_FOLLOW_ZOOM)) / W;
        cam.x = wx(carAt.lon);
        cam.y = wy(carAt.lat) + followLift() / cam.k;
      } else {
        var b = viewBounds();
        var pad = fitPadding(size.w, size.h);
        var x0 = wx(b[0][0]);
        var x1 = wx(b[1][0]);
        var y0 = wy(b[1][1]);
        var y1 = wy(b[0][1]);
        cam.k = Math.min(
          (size.w - pad.left - pad.right) / Math.max(1e-6, x1 - x0),
          (size.h - pad.top - pad.bottom) / Math.max(1e-6, y1 - y0)
        );
        cam.x = (x0 + x1) / 2 - (pad.left - pad.right) / 2 / cam.k;
        cam.y = (y0 + y1) / 2 - (pad.top - pad.bottom) / 2 / cam.k;
      }
      world.setAttribute('transform',
        'translate(' + (size.w / 2 - cam.x * cam.k).toFixed(2) + ' ' + (size.h / 2 - cam.y * cam.k).toFixed(2) + ') scale(' + cam.k.toFixed(6) + ')');
      var i;
      for (i = 0; i < stops.length; i++) {
        stops[i].node.setAttribute('cx', sx(stops[i].lon).toFixed(1));
        stops[i].node.setAttribute('cy', sy(stops[i].lat).toFixed(1));
      }
      for (i = 0; i < pins.length; i++) {
        var px = sx(pins[i].lon);
        var py = sy(pins[i].lat);
        pins[i].dot.setAttribute('cx', px.toFixed(1));
        pins[i].dot.setAttribute('cy', py.toFixed(1));
        pins[i].label.setAttribute('x', (px + (pins[i].kind === 'start' ? 7 : -7)).toFixed(1));
        pins[i].label.setAttribute('y', (py - 11).toFixed(1));
      }
      if (carAt) carG.setAttribute('transform', 'translate(' + sx(carAt.lon).toFixed(1) + ' ' + sy(carAt.lat).toFixed(1) + ')');
    }

    function looks() {
      if (!S.plan) return;
      S.plan.routes.forEach(function (r) {
        var node = routeEls[r.id];
        if (!node) return;
        var look = routeLook(r.id);
        node.style.stroke = r.color;
        node.style.strokeWidth = look.w + 'px';
        node.style.opacity = String(look.o);
      });
      var top = S.routeState.started && S.routeState.active ? routeEls[S.routeState.active] : null;
      if (top) gRoutes.appendChild(top);
      drawStops();
    }

    function drawStops() {
      while (gStops.firstChild) gStops.removeChild(gStops.firstChild);
      stops = [];
      var r = recordRoute();
      (r ? r.stops : []).forEach(function (s) {
        stops.push({ lon: s.lon, lat: s.lat, node: svgEl('circle', { r: 3.4, 'class': 'l-stop' }, gStops) });
      });
      layout();
    }

    function setPlan() {
      while (gRoutes.firstChild) gRoutes.removeChild(gRoutes.firstChild);
      while (gPins.firstChild) gPins.removeChild(gPins.firstChild);
      routeEls = {};
      pins = [];
      if (S.plan) {
        S.plan.routes.forEach(function (r) {
          routeEls[r.id] = svgEl('path', { 'class': 'l-route', d: pathD([r.line]) }, gRoutes);
        });
        [['start', S.plan.start], ['finish', S.plan.finish]].forEach(function (pair) {
          var p = pair[1];
          if (!p) return;
          var dot = svgEl('circle', { r: 5, 'class': 'l-pin ' + pair[0] }, gPins);
          var label = svgEl('text', { 'class': 'l-label', 'text-anchor': pair[0] === 'start' ? 'end' : 'start' }, gPins);
          label.textContent = shortName(p.name) || (pair[0] === 'start' ? 'Start' : 'Finish');
          pins.push({ kind: pair[0], lon: p.lon, lat: p.lat, dot: dot, label: label });
        });
      }
      looks();
    }

    if (typeof win.ResizeObserver === 'function') new win.ResizeObserver(layout).observe(box);
    else win.addEventListener('resize', layout);
    tilesNote(true);

    return {
      kind: 'lite',
      setPlan: setPlan,
      setRoutes: looks,
      setPath: function () {
        var r = pathRuns();
        pSolid.setAttribute('d', pathD(r.solid));
        pInferred.setAttribute('d', pathD(r.inferred));
      },
      placeCar: function (lon, lat) {
        carAt = { lon: lon, lat: lat };
        carG.style.display = '';
        if (S.mode === 'follow') layout();
        else carG.setAttribute('transform', 'translate(' + sx(lon).toFixed(1) + ' ' + sy(lat).toFixed(1) + ')');
      },
      hideCar: function () {
        carAt = null;
        carG.style.display = 'none';
      },
      carLook: function (hdg, st) {
        turnCar(hdg);
        carG.setAttribute('data-st', st);
      },
      whole: layout,
      follow: layout
    };
  }

  // ----------------------------- map start-up -----------------------------

  function webglOk() {
    try {
      var c = doc.createElement('canvas');
      var g = c.getContext('webgl2') || c.getContext('webgl');
      if (!g) return false;
      var lose = g.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
      return true;
    } catch (e) {
      return false;
    }
  }

  /** Push everything known so far into a view that has just been created. */
  function syncView() {
    var v = S.view;
    if (!v) return;
    v.setPlan();
    v.setRoutes();
    v.setPath();
    if (car.shown) {
      v.placeCar(car.shown.lon, car.shown.lat);
      v.carLook(car.hdg, car.st);
    } else {
      v.hideCar();
    }
    if (S.mode === 'follow' && car.shown) v.follow(car.shown.lon, car.shown.lat, 0, true);
    else v.whole(false);
  }

  function useLite() {
    try {
      el.map.textContent = '';
      el.map.className = 'map-canvas';
      S.view = createLiteView(el.map);
      syncView();
    } catch (e) {
      S.view = null;
      tilesNote(true);
      warn('map unavailable', e);
    }
  }

  /**
   * The map library (script and stylesheet) is fetched only now, after the dashboard is
   * on screen. Without WebGL, or if either file fails or takes too long, the routes are
   * drawn as plain svg instead.
   */
  function startMap() {
    if (!webglOk()) { useLite(); return; }
    var css = 0; // 0 waiting, 1 loaded, -1 failed
    var js = 0;
    var started = false;
    function go(giveUp) {
      if (started || (!giveUp && (!css || !js))) return;
      started = true;
      if (css !== 1 || js !== 1 || !win.maplibregl) { useLite(); return; }
      try {
        S.view = createGlView(el.map);
        syncView();
      } catch (e) {
        warn('WebGL map failed, drawing routes on black', e);
        useLite();
      }
    }
    var link = h('link');
    link.rel = 'stylesheet';
    link.href = 'vendor/maplibre-gl.css';
    link.onload = function () { css = 1; go(false); };
    link.onerror = function () { css = -1; go(false); };
    doc.head.appendChild(link);

    var script = h('script');
    script.src = 'vendor/maplibre-gl.js';
    script.async = true;
    script.onload = function () { js = 1; go(false); };
    script.onerror = function () { js = -1; go(false); };
    doc.head.appendChild(script);

    setTimeout(function () { go(true); }, 25000);
  }

  // ----------------------------- start -----------------------------

  if (el.dial) dial = buildDial(el.dial);
  // "Full screen" opens this page's own address (without its query), wherever it is served:
  // under /track/, or at the root of the tracker's own host.
  if (framed && el.fs) {
    try { el.fs.href = location.origin + location.pathname; } catch (e) { /* keep the markup's link */ }
  }
  show(el.fs, framed);

  // The route bar is drawn in real pixels, so it is drawn again when its box changes.
  (function () {
    function again() {
      try { render(); } catch (e) { warn('render failed', e); }
    }
    if (typeof win.ResizeObserver === 'function' && el.ribbon && el.rbBar) {
      var ro = new win.ResizeObserver(again);
      ro.observe(el.rbBar);
      ro.observe(el.ribbon);
    } else {
      win.addEventListener('resize', again);
    }
  })();

  el.btnWhole.addEventListener('click', function () {
    setMode('whole');
    if (S.view) S.view.whole(true);
  });
  el.btnFollow.addEventListener('click', function () {
    if (!car.shown) return;
    setMode('follow');
    var at = car.target || car.shown;
    if (S.view) S.view.follow(at.lon, at.lat, CAR_ANIM_MS, true);
  });

  if (el.photoCard && el.lightbox) {
    el.photoCard.addEventListener('click', function () { openPhotos(photo.i); });
    el.photoCardImg.addEventListener('load', function () { el.photoCardImg.classList.remove('fading'); });
    el.lbPrev.addEventListener('click', function () { lightboxPhoto(photo.li - 1); });
    el.lbNext.addEventListener('click', function () { lightboxPhoto(photo.li + 1); });
    el.lbClose.addEventListener('click', closePhotos);
    // A tap on the dark around the photo closes it, as a swipe sideways turns to the next.
    el.lightbox.addEventListener('click', function (ev) { if (ev.target === el.lightbox) closePhotos(); });
    var swipe = null;
    el.lightbox.addEventListener('pointerdown', function (ev) { swipe = { x: ev.clientX, y: ev.clientY }; });
    el.lightbox.addEventListener('pointerup', function (ev) {
      if (!swipe) return;
      var dx = ev.clientX - swipe.x;
      var dy = ev.clientY - swipe.y;
      swipe = null;
      if (Math.abs(dx) > 50 && Math.abs(dx) > 2 * Math.abs(dy)) lightboxPhoto(photo.li + (dx < 0 ? 1 : -1));
    });
    doc.addEventListener('keydown', function (ev) {
      if (!photo.open) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closePhotos();
      } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
        ev.preventDefault();
        lightboxPhoto(photo.li + (ev.key === 'ArrowLeft' ? -1 : 1));
      } else if (ev.key === 'Tab') {
        // Keep the keyboard inside the photos while they are open.
        var stops = [el.lbClose, el.lbPrev, el.lbNext].filter(function (b) { return !b.hidden; });
        var at = stops.indexOf(doc.activeElement);
        ev.preventDefault();
        stops[(at + (ev.shiftKey ? stops.length - 1 : 1) + stops.length) % stops.length].focus();
      }
    });
  }

  doc.addEventListener('visibilitychange', function () {
    if (doc.hidden) schedulePoll();
    else {
      tick();
      pollSoon();
    }
  });
  win.addEventListener('online', function () { if (!S.inFlight) poll(); });
  win.addEventListener('pageshow', function (ev) { if (ev.persisted) pollSoon(); });

  tick();
  if (!canFetch) return;
  poll();
  loadPlan();
  startMap();
})();
