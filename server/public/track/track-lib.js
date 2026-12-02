/*
 * Live trip tracker: the parts of the public page that need no page, in a file of their own so
 * that they can be tested on their own (server/src/trackPage.test.ts runs this file in a sandbox,
 * with Intl and without).
 *
 * Plain script, no DOM, no build step. index.html loads it just before track.js, which finds it
 * as window.TrackLib. The rules of track.js hold here too: nothing may throw on odd input.
 */
(function (root) {
  'use strict';

  var HOUR_MS = 3600000;
  var WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  /**
   * The two zones the page writes clocks in: 'et' at the start and 'pt' at the finish. The name
   * Intl knows, standard time in hours from UTC (for a browser without time zones), and the
   * short name the page writes after a clock. New York and Los Angeles unless the plan names
   * its own: the zone of the start and of the finish in plan.json (setZones).
   */
  var DEFAULT_ZONES = { et: { name: 'America/New_York', standardH: -5, label: 'ET' }, pt: { name: 'America/Los_Angeles', standardH: -8, label: 'PT' } };
  var ZONES = { et: DEFAULT_ZONES.et, pt: DEFAULT_ZONES.pt };

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // ----------------------------- clocks -----------------------------

  /** UTC ms of 2:00 local standard time on the n-th Sunday (1-based) of a month. */
  function sundayAt2(year, month0, n, standardH) {
    var first = new Date(Date.UTC(year, month0, 1)).getUTCDay();
    var day = 1 + (7 - first) % 7 + (n - 1) * 7;
    return Date.UTC(year, month0, day, 2) - standardH * HOUR_MS;
  }

  /**
   * Hours from UTC of a US zone that keeps summer time, by the rule in force since 2007: summer
   * time from 2:00 on the second Sunday of March to 2:00 (summer time) on the first Sunday of
   * November. Only for a browser whose Intl knows no time zones: Intl is asked first.
   */
  function usOffsetH(ms, standardH) {
    var year = new Date(ms + standardH * HOUR_MS).getUTCFullYear();
    var starts = sundayAt2(year, 2, 2, standardH);
    var ends = sundayAt2(year, 10, 1, standardH) - HOUR_MS;
    return ms >= starts && ms < ends ? standardH + 1 : standardH;
  }

  /** Weekday, month, day and clock in a time zone (null: this computer's), or null where Intl cannot. */
  function makeFmt(tz) {
    try {
      var o = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true };
      if (tz) o.timeZone = tz;
      var f = new Intl.DateTimeFormat('en-US', o);
      f.formatToParts(new Date(0));
      return f;
    } catch (e) {
      return null;
    }
  }

  /**
   * The plan's own zones for the start ('et') and the finish ('pt'): names Intl knows, such as
   * 'America/Chicago'. One that is missing, or that this browser does not know, stays as it
   * was by default. A zone of the plan's own has no summer-time rule here: without Intl its
   * clock is UTC's, and its short name is Intl's ('CST', 'GMT+1'), or none.
   */
  function setZones(start, finish) {
    var pick = function (key, name) {
      if (typeof name !== 'string' || !name || name === DEFAULT_ZONES[key].name || !makeFmt(name)) return DEFAULT_ZONES[key];
      return { name: name, standardH: null, label: null };
    };
    ZONES = { et: pick('et', start), pt: pick('pt', finish) };
  }

  /** The short name written after a clock of zone 'et' or 'pt' at an instant: 'ET', 'CST', or ''. */
  function zoneLabel(zone, ms) {
    var z = Object.prototype.hasOwnProperty.call(ZONES, zone) ? ZONES[zone] : null;
    if (!z) return '';
    if (z.label) return z.label;
    try {
      var ps = new Intl.DateTimeFormat('en-US', { timeZone: z.name, timeZoneName: 'short' }).formatToParts(new Date(ms));
      for (var i = 0; i < ps.length; i++) if (ps[i].type === 'timeZoneName') return ps[i].value;
    } catch (e) {
      // No short name: none is written.
    }
    return '';
  }

  /** The page's formatters for 'et', 'pt' and 'local'; each is null where Intl cannot make it. */
  function clockFormats() {
    return { et: makeFmt(ZONES.et.name), pt: makeFmt(ZONES.pt.name), local: makeFmt(null) };
  }

  /**
   * An instant on the clock of zone 'et', 'pt' or 'local' (this computer's), as parts:
   * { wd, mon, day, h, min, ap }. By `fmt` (one of clockFormats) when there is one; without it,
   * Eastern and Pacific go by the summer-time rule, and 'local' by this computer's own offset.
   */
  function clockParts(ms, zone, fmt) {
    if (fmt) {
      var o = {};
      var ps = fmt.formatToParts(new Date(ms));
      for (var i = 0; i < ps.length; i++) o[ps[i].type] = ps[i].value;
      return { wd: o.weekday, mon: o.month, day: o.day, h: o.hour, min: o.minute, ap: String(o.dayPeriod || '').toUpperCase() };
    }
    var z = Object.prototype.hasOwnProperty.call(ZONES, zone) ? ZONES[zone] : null;
    var d = z && z.standardH === null
      ? new Date(ms)
      : z
      ? new Date(ms + usOffsetH(ms, z.standardH) * HOUR_MS)
      : new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
    var H = d.getUTCHours();
    return {
      wd: WD[d.getUTCDay()], mon: MON[d.getUTCMonth()], day: String(d.getUTCDate()),
      h: String(H % 12 || 12), min: pad2(d.getUTCMinutes()), ap: H < 12 ? 'AM' : 'PM'
    };
  }

  // ----------------------------- places along a line -----------------------------

  var EARTH_MI = 3958.7613;

  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function isPoint(p) { return Array.isArray(p) && isNum(p[0]) && isNum(p[1]); }

  /** Great-circle miles between two [lon, lat] points. */
  function havMi(a, b) {
    var r = Math.PI / 180;
    var dLat = (b[1] - a[1]) * r;
    var dLon = (b[0] - a[0]) * r;
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * EARTH_MI * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  // The miles along the last line measured: a plan places all of a route's stops on one line.
  var measured = { line: null, cum: null };

  function milesAlong(line) {
    if (measured.line === line) return measured.cum;
    var cum = [0];
    for (var i = 1; i < line.length; i++) cum.push(cum[i - 1] + havMi(line[i - 1], line[i]));
    measured = { line: line, cum: cum };
    return cum;
  }

  /**
   * The [lon, lat] at a road mile of a route whose line is `line` and whose length is `miles`:
   * the line measured along its points, scaled so that its end is `miles`. For a planned stop
   * the plan gives by name and mile only. null for a line or a mile that cannot be used.
   */
  function pointAtMile(line, miles, mile) {
    if (!Array.isArray(line) || line.length < 2 || !isNum(mile)) return null;
    for (var k = 0; k < line.length; k++) if (!isPoint(line[k])) return null;
    var cum = milesAlong(line);
    var total = cum[cum.length - 1];
    var last = line[line.length - 1];
    if (!(total > 0)) return [line[0][0], line[0][1]];
    var at = (isNum(miles) && miles > 0 ? mile / miles : mile / total) * total;
    if (at <= 0) return [line[0][0], line[0][1]];
    if (at >= total) return [last[0], last[1]];
    var lo = 0;
    var hi = cum.length - 1;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (cum[mid] <= at) lo = mid;
      else hi = mid;
    }
    var f = cum[hi] > cum[lo] ? (at - cum[lo]) / (cum[hi] - cum[lo]) : 0;
    return [line[lo][0] + f * (line[hi][0] - line[lo][0]), line[lo][1] + f * (line[hi][1] - line[lo][1])];
  }

  root.TrackLib = {
    usOffsetH: usOffsetH,
    makeFmt: makeFmt,
    clockFormats: clockFormats,
    setZones: setZones,
    zoneLabel: zoneLabel,
    clockParts: clockParts,
    pointAtMile: pointAtMile
  };
})(this);
