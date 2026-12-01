/*
 * Tracker operator page. Plain script, no build step.
 *
 * Every request is a POST to /api/track/admin with the key in the X-Track-Admin header
 * and a JSON body { action, ... }. The key lives in the password field (memory only)
 * unless "Remember on this device" is ticked, when it is also kept in localStorage.
 * All text from the server is written with textContent.
 */
(function () {
  'use strict';

  var ENDPOINT = '/api/track/admin';
  var STORE_KEY = 'track.adminKey';
  var BACK_KEY = 'track.finishBack'; // the finishes Unfinish took back
  var MAX_DELAY_S = 21600;
  var TIMEOUT_MS = 15000; // a call that has no answer by then is given up
  var OLD_MS = 30000;     // a status older than this is marked as old
  var DASH = String.fromCharCode(8211); // en dash
  var DOT = ' ' + String.fromCharCode(183) + ' '; // middle dot

  var ESTIMATED = 'ESTIMATED (the Start press came late or without GPS): check the time, and use "Set start" if it is off';

  // Phones that report with one of these free apps (liveBridge.ts on the server) send positions
  // and nothing else: no health, no Start or Stop press, no driver, no Share live switch. They are
  // judged by what they send. The server names the app in each such phone's `app`.
  var PLAIN_APPS = { owntracks: 'OwnTracks', traccar: 'Traccar Client' };

  var doc = document;
  var win = window;

  function $(id) { return doc.getElementById(id); }

  var el = {
    main: $('adm'), barState: $('bar-state'), barAge: $('bar-age'), statusAge: $('status-age'),
    form: $('key-form'), key: $('key'), remember: $('remember'), auto: $('auto'),
    forget: $('btn-forget'), msg: $('msg'),
    statusEmpty: $('status-empty'), summary: $('summary'),
    devicesEmpty: $('devices-empty'), devices: $('devices'),
    driver: $('driver'), driverNames: $('driver-names'),
    startAt: $('start-at'), startEcho: $('start-echo'), startConfirm: $('btn-start-confirm'),
    startDetected: $('start-detected'), startPlain: $('start-plain'), finishBack: $('finish-back'),
    finishAt: $('finish-at'), finishEcho: $('finish-echo'),
    delay: $('delay'), note: $('note'), noteCount: $('note-count'),
    pvHours: $('pv-hours'), pvLatest: $('pv-latest'), pvOut: $('pv-out'), pvUrl: $('pv-url'),
    pvCopy: $('pv-copy'), pvHint: $('pv-hint'),
    storeEmpty: $('store-empty'), store: $('store'), reply: $('reply')
  };

  var S = {
    status: null,   // the last status reply
    statusAt: 0,    // when that status was asked for (this device's clock), so never too young
    offset: 0,      // server clock minus this device's clock, ms
    seq: 0,         // status requests sent so far
    taken: 0,       // a status request numbered at or below this is out of date: its reply is dropped
    asking: 0,      // status requests still waiting for an answer
    ask: null,      // the latest status request: { abort }
    askFail: '',    // why the last status request failed, if it did
    acting: '',     // the change being sent, if one is (Hide and Show are not counted)
    vis: null,      // the Hide or Show being sent: { abort }
    back: readBack(), // the finishes Unfinish took back, the first one first: "Put the finish back" sends one
    session: 0,     // goes up with "Forget key", so that nothing asked for before it is shown after it
    autoTimer: 0,
    dirty: {}       // fields the operator has typed in since the last status
  };

  function serverNow() { return Date.now() + S.offset; }

  // ----------------------------- formats -----------------------------

  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  /** The app's name for a phone that reports with OwnTracks or Traccar Client, else null. */
  function plainApp(d) {
    return d && typeof d.app === 'string' && Object.prototype.hasOwnProperty.call(PLAIN_APPS, d.app) ? PLAIN_APPS[d.app] : null;
  }
  function grouped(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }

  function makeFmt(tz, seconds) {
    try {
      var o = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true };
      if (seconds) o.second = '2-digit';
      if (tz) o.timeZone = tz;
      var f = new Intl.DateTimeFormat('en-US', o);
      f.formatToParts(new Date(0));
      return f;
    } catch (e) {
      return null;
    }
  }

  var FMT = {
    et: makeFmt('America/New_York', false), ets: makeFmt('America/New_York', true),
    pt: makeFmt('America/Los_Angeles', false), local: makeFmt(null, true)
  };

  function wall(ms, which) {
    var f = FMT[which];
    if (!f) return new Date(ms).toISOString();
    var o = {};
    var ps = f.formatToParts(new Date(ms));
    for (var i = 0; i < ps.length; i++) o[ps[i].type] = ps[i].value;
    return o.weekday + ' ' + o.month + ' ' + o.day + ', ' + o.hour + ':' + o.minute +
      (o.second ? ':' + o.second : '') + ' ' + String(o.dayPeriod || '').toUpperCase();
  }

  function et(ms, seconds) { return isNum(ms) ? wall(ms, seconds ? 'ets' : 'et') + ' ET' : DASH; }
  function pt(ms) { return isNum(ms) ? wall(ms, 'pt') + ' PT' : DASH; }

  /** "12 s", "4 min 5 s", "3 h 2 min", "2 d 4 h" */
  function span(sec) {
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return sec + ' s';
    if (sec < 3600) return Math.floor(sec / 60) + ' min' + (sec % 60 ? ' ' + (sec % 60) + ' s' : '');
    if (sec < 86400) return Math.floor(sec / 3600) + ' h ' + Math.floor((sec % 3600) / 60) + ' min';
    return Math.floor(sec / 86400) + ' d ' + Math.floor((sec % 86400) / 3600) + ' h';
  }

  function bytes(n) {
    if (!isNum(n)) return DASH;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  /** A datetime-local value (this device's clock) for an instant. */
  function toLocalInput(ms) {
    var d = new Date(ms);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + 'T' +
      pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  /** The instant a datetime-local value means on this device's clock, or null. */
  function fromLocalInput(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(value || ''));
    if (!m) return null;
    var ms = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0, 0).getTime();
    return isNum(ms) ? ms : null;
  }

  // ----------------------------- dom helpers -----------------------------

  function h(tag, cls, text) {
    var e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  function badge(text, kind) { return h('span', 'badge' + (kind ? ' ' + kind : ''), text); }

  /** A span that keeps counting: "12 s ago". */
  function agoSpan(ms) {
    if (!isNum(ms)) return h('span', '', 'never');
    var s = h('span', 'ago');
    s.setAttribute('data-t', String(ms));
    s.textContent = span((serverNow() - ms) / 1000) + ' ago';
    return s;
  }

  function tickAges() {
    var nodes = doc.querySelectorAll('.ago');
    for (var i = 0; i < nodes.length; i++) {
      var t = Number(nodes[i].getAttribute('data-t'));
      var text = span((serverNow() - t) / 1000) + ' ago';
      if (nodes[i].textContent !== text) nodes[i].textContent = text;
    }
    showAge();
  }

  /**
   * How old the status on the screen is, in words, next to Hide / Show and above the status.
   * The bar gets the short form, without what comes and goes on every refresh: a bar that
   * grows and shrinks moves the buttons below it under the thumb.
   */
  function showAge() {
    var ms = S.status ? Math.max(0, Date.now() - S.statusAt) : 0;
    var old = ms > OLD_MS;
    var text = !S.status ? '' :
      old ? 'OLD STATUS, from ' + span(ms / 1000) + ' ago: press Refresh.' :
        'Status from ' + span(ms / 1000) + ' ago.';
    var full = (text + (S.askFail ? ' The last refresh failed: ' + S.askFail : '') + (S.asking > 0 ? ' Refreshing now.' : '')).trim();
    var brief = (text + (S.askFail ? ' The last refresh failed.' : '')).trim();
    [[el.barAge, brief], [el.statusAge, full]].forEach(function (pair) {
      var node = pair[0];
      if (node.textContent === pair[1]) return;
      node.textContent = pair[1];
      node.className = 'age' + (old || S.askFail ? ' old' : '');
    });
  }

  /** The one line beside Hide / Show: what the public page shows, as of the last status. */
  function showState(st) {
    var byCar = !!st && Array.isArray(st.carHiddenBy) && st.carHiddenBy.length > 0;
    el.barState.textContent = !st ? 'No status yet.' :
      !st.enabled ? 'Tracker DISABLED' :
        st.hidden ? 'Page HIDDEN by the operator' + (byCar ? ' and by the car' : '') :
          byCar ? 'Page HIDDEN by the car (Share live off)' : 'Page visible to the public';
  }

  /** Add "label: value" to a <dl>; value is text or a list of nodes and strings. */
  function kv(dl, label, value) {
    dl.appendChild(h('dt', '', label));
    var dd = h('dd');
    var items = Array.isArray(value) ? value : [value];
    for (var i = 0; i < items.length; i++) {
      var v = items[i];
      if (v === null || v === undefined || v === '') continue;
      dd.appendChild(typeof v === 'object' && v.nodeType ? v : doc.createTextNode(String(v)));
    }
    if (!dd.firstChild) dd.textContent = DASH;
    dl.appendChild(dd);
  }

  function say(text, kind) {
    el.msg.className = 'msg' + (kind ? ' ' + kind : '');
    el.msg.textContent = text || '';
  }

  // ----------------------------- the key -----------------------------

  function readStored() {
    try { return win.localStorage.getItem(STORE_KEY) || ''; } catch (e) { return ''; }
  }

  function syncStored() {
    try {
      if (el.remember.checked && el.key.value.trim()) win.localStorage.setItem(STORE_KEY, el.key.value.trim());
      else win.localStorage.removeItem(STORE_KEY);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * The finish an Unfinish takes back is nowhere in the status afterwards, and a phone drops a
   * page it has not looked at for a while: so it is also kept here, for the offer to put it back.
   */
  function readBack() {
    try {
      return (win.localStorage.getItem(BACK_KEY) || '').split(',').map(Number).filter(function (t) { return t > 0; });
    } catch (e) {
      return [];
    }
  }

  /**
   * One more finish taken back (null: forget them all). The earlier ones stay: a parked phone can
   * finish the run again, late, and the Unfinish of that must not lose the true finish. Those of
   * a run before this one go. Of more than three, the first and the last two are kept.
   */
  function keepBack(ms) {
    var start = S.status && isNum(S.status.start) ? S.status.start : 0;
    S.back = ms === null ? [] : S.back.filter(function (t) { return t > start; });
    if (ms !== null && S.back.indexOf(ms) === -1) S.back.push(ms);
    if (S.back.length > 3) S.back.splice(1, 1);
    try {
      if (!S.back.length) win.localStorage.removeItem(BACK_KEY);
      else win.localStorage.setItem(BACK_KEY, S.back.join(','));
    } catch (e) { /* kept in memory then */ }
  }

  /**
   * The finishes to offer: while an Unfinish stands, those of this run (one from before its start
   * is an earlier drive's) that it does not have now, and none once one of them was put back.
   */
  function offers(st) {
    var ov = st && st.overrides;
    if (!ov || !isNum(ov.noAutoFinishBefore) || !isNum(st.start) || S.back.indexOf(ov.finish) !== -1) return [];
    return S.back.filter(function (t) { return t > st.start && t !== st.finish; });
  }

  function showBack(st) {
    var list = offers(st);
    el.finishBack.hidden = !list.length;
    // The buttons are made again only when the list changes, not under a thumb on every refresh.
    if (el.finishBack.getAttribute('data-list') === list.join(',')) return;
    el.finishBack.setAttribute('data-list', list.join(','));
    clear(el.finishBack);
    list.forEach(function (t) {
      el.finishBack.appendChild(h('p', '', 'Unfinish took back the finish at ' + pt(t) + ' (' + et(t, true) + ').'));
      var b = h('button', '', 'Put the finish back at ' + pt(t).split(', ').pop());
      b.setAttribute('type', 'button');
      b.setAttribute('data-do', 'finish-back');
      b.setAttribute('data-t', String(t));
      el.finishBack.appendChild(b);
    });
  }

  // ----------------------------- requests -----------------------------

  /**
   * POST one action. Always resolves, after 15 s at the latest: { status, ok, data, retryAfter,
   * error }; a status of 0 means that no answer came. `handle`, if given, gets an abort()
   * that gives the call up at once.
   */
  function call(body, handle) {
    var key = el.key.value.trim();
    var ctl = win.AbortController ? new win.AbortController() : null;
    return new Promise(function (resolve) {
      var timer = 0;
      function done(res) {
        if (timer) win.clearTimeout(timer);
        resolve(res);
      }
      // Resolved here, not by the fetch failing: the page must not depend on the browser
      // noticing the abort. Whatever the fetch says afterwards is too late to count.
      function giveUp(why) {
        done({ status: 0, ok: false, data: null, error: why });
        if (ctl) ctl.abort();
      }
      function failed(e) {
        done({ status: 0, ok: false, data: null, error: e && e.message ? String(e.message) : 'network error' });
      }
      if (handle) handle.abort = function () { giveUp('replaced by a newer press'); };
      if (win.setTimeout) timer = win.setTimeout(function () { giveUp('no answer after ' + TIMEOUT_MS / 1000 + ' s'); }, TIMEOUT_MS);
      try {
        var opts = {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-Track-Admin': key },
          body: JSON.stringify(body)
        };
        if (ctl) opts.signal = ctl.signal;
        win.fetch(ENDPOINT, opts).then(function (r) {
          return r.text().then(function (text) {
            var data = null;
            try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text.slice(0, 2000) }; }
            done({
              status: r.status,
              ok: r.ok && !!data && data.ok === true, // some other server's 200 page is not a success
              data: data,
              retryAfter: r.headers.get('Retry-After')
            });
          });
        }).catch(failed);
      } catch (e) {
        failed(e);
      }
    });
  }

  function problem(res) {
    // A reply that is not ours (the host's own error page) is in "Last reply", not up here.
    var err = res.data && (res.data.error || (res.data.raw ? 'not a reply from the tracker' : ''));
    if (res.status === 0) return 'could not reach the server (' + res.error + ').';
    if (res.status === 401) return 'wrong admin key.';
    if (res.status === 404 && (!err || err === 'not found')) {
      return 'the admin endpoint is off on this server (TRACK_ADMIN_KEY is not set, or is shorter than 32 characters).';
    }
    if (err && res.status < 400) return err; // the tracker's own "no", whatever the number on it
    if (res.status === 429) return 'too many wrong keys. Try again in ' + (res.retryAfter || 'a few') + ' s.';
    return 'HTTP ' + res.status + (err ? ': ' + err : '');
  }

  function showReply(body, res) {
    var head = 'POST ' + JSON.stringify(body) + '\n' + (res.status ? 'HTTP ' + res.status : 'no reply') + '\n\n';
    var text = res.data ? JSON.stringify(res.data, null, 2) : res.error || '(empty)';
    el.reply.textContent = head + text;
  }

  /**
   * True when the change may have been applied although the tracker did not say so: no answer,
   * an answer that is not the tracker's own (a 4xx aside: that turned the request away), or
   * the tracker's 500, which is a failure part of the way through.
   */
  function unsure(res) {
    if (res.data && res.data.ok === false) return res.status === 500;
    return res.status < 400 || res.status >= 500;
  }

  /**
   * One change at a time, except Hide and Show (see act). No button is disabled for it: the
   * others are greyed by the style sheet and the click handler says what they wait for.
   */
  function setActing(label) {
    S.acting = label;
    if (label) el.main.setAttribute('data-acting', '1');
    else el.main.removeAttribute('data-acting');
  }

  function needKey() {
    if (el.key.value.trim()) return true;
    say('enter the admin key first.', 'err');
    el.key.focus();
    return false;
  }

  /**
   * Ask for the status. `quiet` keeps the reply box and the message line as they are. Never
   * disables anything, and may run beside any other call. A newer request gives the older one
   * up: a browser sends only a few at a time to one server, and a pile of requests without an
   * answer would leave no room for Hide.
   */
  function refresh(quiet) {
    if (!needKey()) return Promise.resolve(false);
    var body = { action: 'status' };
    var seq = ++S.seq;
    var session = S.session;
    var askedAt = Date.now();
    var handle = {};
    if (S.ask) S.ask.abort();
    S.ask = handle;
    S.asking++;
    if (!quiet) say('Refresh: asking for the status.');
    showAge();
    return call(body, handle).then(function (res) {
      S.asking--;
      if (session !== S.session || S.ask !== handle || seq <= S.taken) {
        showAge();
        return false;
      }
      S.taken = seq;
      if (!quiet) showReply(body, res);
      if (!res.ok) {
        // A key the server refuses must not be retried on a timer (ten misses lock the door).
        var refused = res.status === 401 || res.status === 404 || res.status === 429;
        if (refused) stopAuto();
        S.askFail = problem(res);
        if (!quiet || refused) say(S.askFail, 'err');
        showAge();
        return false;
      }
      syncStored();
      S.askFail = '';
      S.statusAt = askedAt;
      S.offset = isNum(res.data.now) ? res.data.now - Date.now() : 0;
      S.status = res.data;
      renderStatus(res.data);
      if (!quiet) say('Status as of ' + et(res.data.now, true) + '.', 'ok');
      return true;
    });
  }

  /**
   * Send one change, show the reply, then refresh the status. `after` may return what else to
   * say, as [text, kind]. `isVis` is for Hide and Show: they wait for nothing, and a second
   * press gives the first one up, so that the last press is the one that counts.
   *
   * A change that would take a run off the page, finish it, take its finish back or move its
   * start is refused first (409, guard) with what it would do: that is asked here, and sent
   * again with force on a yes.
   */
  function act(label, body, after, isVis) {
    if (!needKey()) return;
    var session = S.session;
    var handle = {};
    var had = S.status && S.status.finish; // as the press found it
    if (isVis) {
      if (S.vis) S.vis.abort();
      S.vis = handle;
    } else {
      if (S.acting) return sayWait();
      setActing(label);
    }
    say(label + ': sending, not confirmed yet.');
    call(body, handle).then(function (res) {
      if (!isVis) setActing('');
      if (session !== S.session || (isVis && S.vis !== handle)) return;
      if (isVis) S.vis = null;
      showReply(body, res);
      // A status asked for before this moment may be from before the change: not to be shown.
      if (res.ok || unsure(res)) S.taken = S.seq;
      if (res.status === 409 && res.data && res.data.guard === true && !body.force) {
        var why = String(res.data.error || 'this changes the run on the public page.');
        // The server speaks in Eastern time; at the hotel the clock on the wall is Pacific.
        var set = isNum(body.finish) ? '\n\nThe finish you are setting: ' + pt(body.finish) + ' (' + et(body.finish, true) + ').' : '';
        if (win.confirm(label + ': NOT done yet.\n\n' + why + set + '\n\nDo it anyway?')) {
          var again = { force: true };
          for (var k in body) if (Object.prototype.hasOwnProperty.call(body, k)) again[k] = body[k];
          // The server's own number: the status on the screen may be behind. And before it is
          // sent: the answer may be lost although the finish is gone.
          had = res.data.before && res.data.before.finish;
          if (body.unfinish === true && isNum(had)) keepBack(had);
          act(label, again, after);
        } else {
          say(label + ': NOT done. ' + why, 'warn');
          refresh(true);
        }
        return;
      }
      // Not asked first (a server before 1.0.7, or a lost answer): kept now that it may be gone.
      if (body.unfinish === true && !body.force && isNum(had) && (res.ok || unsure(res))) keepBack(had);
      // A server before 1.0.7 says ok when the tracker stayed off.
      var stayedOff = body.action === 'enable' && res.data && (res.ok ? res.data.enabled === false : res.data.ok === false);
      if (!res.ok || stayedOff) {
        var text = res.ok ? String(res.data.error || 'the stored fixes could not be replayed') : problem(res);
        say(label + ': ' + (stayedOff ? 'NOT enabled: ' : '') + text.replace(/\.?$/, '.') + (unsure(res) && !stayedOff ?
          ' It may or may not have been applied: the status will show which.' : ''), 'err');
        if (unsure(res) || stayedOff || res.status === 409) refresh(true);
        return;
      }
      var extra = res.data && res.data.warning ? ' Warning: ' + res.data.warning + '.' : '';
      var more = (after && after(res.data)) || ['', ''];
      say(label + ': done.' + more[0] + extra, extra ? 'warn' : more[1] || 'ok');
      refresh(true);
    });
  }

  /** A question before a change is sent. A no is said too, or the last result would pass for this one's. */
  function ask(label, question) {
    if (win.confirm(question)) return true;
    say(label + ': cancelled, nothing was sent.');
    return false;
  }

  function sayWait() {
    say('"' + S.acting + '" is still being sent (15 s at most), so this was not sent. Hide and Show work meanwhile.', 'warn');
  }

  /** Hide and Show: the reply says what the page does now, so the bar need not wait for the status. */
  function setHidden(data) {
    if (!S.status || !data || typeof data.hidden !== 'boolean') return null;
    S.status.hidden = data.hidden;
    showState(S.status);
    renderSummary(S.status); // or it would say the opposite of the bar until the next status
    if (data.hidden) return null;
    // What the operator's Show does not undo, as far as the last status knows.
    if (!S.status.enabled) return [' But the tracker is disabled: the page shows nothing until Enable.', 'warn'];
    var by = (Array.isArray(S.status.carHiddenBy) ? S.status.carHiddenBy : []).map(function (id) {
      var d = (S.status.devices || []).filter(function (x) { return x.id === id; })[0];
      return d && d.code ? d.code : id;
    });
    return by.length ? [' But the page stays hidden: Share live is off on ' + by.join(' and ') + '.', 'warn'] : null;
  }

  // ----------------------------- status -----------------------------

  function renderSummary(st) {
    var dl = el.summary;
    var ov = st.overrides || null;
    var now = isNum(st.now) ? st.now : Date.now();
    clear(dl);

    // The public page is paused by the operator's hide and as much by the car: "Share live"
    // off on any approved phone (the server lists those phones in carHiddenBy).
    var hiddenBy = Array.isArray(st.carHiddenBy) ? st.carHiddenBy : [];
    var hid = !!st.hidden || hiddenBy.length > 0;
    kv(dl, 'Tracker', [badge(st.enabled ? 'Enabled' : 'DISABLED', st.enabled ? 'on' : 'alert'),
      hid ? badge(st.hidden ? 'HIDDEN from the public' : 'HIDDEN by the car (Share live off)', 'alert') :
        st.enabled ? badge('Public page visible', 'on') : null]);

    var win0 = st.liveFrom;
    var win1 = st.liveUntil;
    var winState = !isNum(win0) || !isNum(win1) ? '' :
      now < win0 ? 'opens in ' + span((win0 - now) / 1000) :
        now > win1 ? 'closed ' + span((now - win1) / 1000) + ' ago' : 'open now';
    kv(dl, 'Public window', [et(win0) + ' to ' + et(win1), winState ? DOT + winState : '']);

    // With the primary phone's Share live off the server keeps no public run and st.start
    // is left over from before, so a start set by hand is shown as it is set.
    var primaryOff = Array.isArray(st.devices) && st.devices.some(function (d) {
      return d.primary && hiddenBy.indexOf(d.id) !== -1;
    });
    var forced = !!ov && isNum(ov.start);
    var delayS = ov && ov.delayS > 0 ? ov.delayS : 0;
    // A start set by hand begins the public run at the set time or when the public window
    // opens, whichever is later, and never when that moment is after the window's end. Until
    // it has, there is no start to show: say when it will show, or that it will not.
    var waiting = '';
    if (forced && st.start !== ov.start && isNum(win0) && isNum(win1) && st.enabled) {
      var opens = Math.max(ov.start, win0);
      if (opens > win1) {
        waiting = 'the public page will NOT show it: the public window ' + (now > win1 ? 'has closed' : 'closes before then');
      } else if (opens > now) {
        waiting = 'the public page shows it ' + (ov.start > win0 ? 'at that time' : 'when the public window opens, ' + et(opens)) +
          (delayS ? ', plus the ' + delayS + ' s delay' : '') +
          (hid ? ', if the page is not hidden then' : '') + '; Start presses are ignored meanwhile';
      }
    }
    var startAt = !forced ? st.start : !waiting && (st.start === ov.start || primaryOff) ? ov.start : null;
    // The status is as of now; the page follows the publication delay later.
    var pageIn = delayS && isNum(startAt) && isNum(win0) && st.enabled && !hid ?
      Math.max(startAt, win0) + delayS * 1000 - now : 0;
    kv(dl, 'Start', [isNum(startAt) ? et(startAt, true) : 'not started',
      forced ? DOT + 'set by the operator' + (startAt === null ? ' for ' + et(ov.start, true) : '') :
        isNum(st.start) && st.startKind !== 'admin' ? DOT + (st.startEstimated ? ESTIMATED : 'detected') : '',
      pageIn > 0 ? DOT + 'on the page in ' + span(pageIn / 1000) + ' (delay ' + delayS + ' s)' : '',
      primaryOff ? DOT + 'as last known: the primary phone\'s Share live is off' : '',
      waiting ? DOT + waiting + ' ("Back to automatic" takes it back)' : '']);
    kv(dl, 'Finish', [isNum(st.finish) ? pt(st.finish) + ' (' + et(st.finish, true) + ')' : 'not finished',
      ov && isNum(ov.finish) ? DOT + 'set by the operator' : '']);

    // A drive on record that the public view has no run for: a rehearsal outside the public
    // window, one the start rules keep off the page, one made while a start is set by hand
    // for later, or one the engine keeps no public view of (the primary phone's Share switch
    // is off). "Start" above is the public
    // view and is empty for it. Left out when the public view has a run of its own.
    var rec = st.run;
    if (rec && isNum(rec.start) && !isNum(st.start)) {
      var outside = isNum(win0) && isNum(win1) && (now < win0 || now > win1);
      kv(dl, 'Drive on record', [
        // "Finished" means arrived at the hotel: a Stop press anywhere else does not finish a run.
        'started ' + et(rec.start, true) + (isNum(rec.finish) ? ', finished ' + et(rec.finish, true) : ', no finish at the hotel'),
        // Switched off, the feed answers "off" to a preview link as well.
        DOT + (!st.enabled ? 'the tracker is disabled: nothing shows it, not even a preview link, until Enable' :
          (outside ? 'outside the public window' : hid ? 'hidden' :
            forced && ov.start > now ? 'not on the public page: a start is set by hand for later, so Start presses are ignored until then' :
              'not on the public page (no start at the garage yet)') + ': only a preview link shows it')]);
    }

    if (ov) {
      kv(dl, 'Driver shown', ov.driver ? ov.driver + DOT + 'set by the operator' : 'from the phone');
      kv(dl, 'Current speed', ov.showSpeed === false ? 'hidden' : 'shown');
      kv(dl, 'Delay', ov.delayS > 0 ? ov.delayS + ' s behind live' : 'live');
      kv(dl, 'Projected finish', ov.etaMode === 'plan' ? 'plan mode' : ov.etaMode === 'paced' ? 'paced mode' : DASH);
      kv(dl, 'Banner', ov.note ? ov.note : 'none');
    }

    var p = st.plan || {};
    kv(dl, 'Plan', [
      String(p.route || DASH), DOT + 'departs ' + et(p.depart),
      isNum(p.totalS) ? DOT + Math.floor(p.totalS / 3600) + ' h ' + Math.round((p.totalS % 3600) / 60) + ' min' : '',
      p.rev ? DOT + 'rev ' + p.rev : '',
      // The plan that ships, with no departure of the team's own: the public page shows no run.
      p.sample === true ? DOT + 'SAMPLE PLAN: no departure is set (TRACK_DEPART), the public page says "Sample plan" and shows no run' : ''
    ]);

    var skew = Math.round(S.offset / 1000);
    kv(dl, 'Server clock', [et(now, true),
      Math.abs(skew) >= 2 ? DOT + 'this device is ' + span(Math.abs(skew)) + (skew > 0 ? ' behind' : ' ahead') : '']);

    el.summary.hidden = false;
    el.statusEmpty.hidden = true;
  }

  function line(label, parts) {
    var p = h('p');
    p.appendChild(h('b', '', label + ' '));
    for (var i = 0; i < parts.length; i++) {
      var v = parts[i];
      if (v === null || v === undefined || v === '') continue;
      if (p.childNodes.length > 1) p.appendChild(doc.createTextNode(DOT));
      p.appendChild(typeof v === 'object' && v.nodeType ? v : doc.createTextNode(String(v)));
    }
    return p;
  }

  function withLabel(label, node) {
    var s = h('span');
    s.appendChild(doc.createTextNode(label + ' '));
    s.appendChild(node);
    return s;
  }

  function actionButton(text, action, id, code, cls, disabled) {
    var b = h('button', cls || '', text);
    b.type = 'button';
    b.setAttribute('data-device', action);
    b.setAttribute('data-id', id);
    b.setAttribute('data-code', code || '??????');
    if (disabled) b.disabled = true;
    return b;
  }

  function renderDevices(st) {
    var box = el.devices;
    var list = Array.isArray(st.devices) ? st.devices : [];
    clear(box);
    clear(el.driverNames);
    el.devicesEmpty.textContent = 'No phone has reported yet. Turn on "Share live" in the app, or start OwnTracks or Traccar Client.';
    el.devicesEmpty.hidden = list.length > 0;
    var names = {};

    list.forEach(function (d) {
      var id = String(d.id || '');
      var plain = plainApp(d);
      var card = h('div', 'dev');
      var head = h('div', 'dev-head');
      head.appendChild(h('span', 'code', d.code || '??????'));
      head.appendChild(badge(d.approved ? 'Approved' : 'Not approved', d.approved ? 'on' : 'alert'));
      if (d.primary) head.appendChild(badge('Primary', 'on'));
      head.appendChild(badge(d.share ? 'Sharing' : 'Sharing off', d.share ? '' : 'alert'));
      var acts = h('div', 'dev-acts');
      if (d.approved) acts.appendChild(actionButton('Unapprove', 'unapprove', id, d.code, 'plain'));
      else acts.appendChild(actionButton('Approve', 'approve', id, d.code));
      acts.appendChild(actionButton('Make primary', 'primary', id, d.code, 'ghost', !d.approved || !!d.primary));
      head.appendChild(acts);
      card.appendChild(head);

      var setName = plain ? bridgeName(id) : '';
      card.appendChild(line('Heard', [agoSpan(d.lastSeen), 'first seen ' + et(d.firstSeen),
        plain ? plain + (setName ? ' "' + setName + '"' : '') : (d.app ? 'app ' + d.app : '')]));
      card.appendChild(line('Run', [
        plain ? 'started and finished from this page (this app has no Start button)' :
          d.run ? (d.run.active ? 'active' : 'stopped') + ', started ' + et(d.run.id, true) : 'none',
        'driver ' + (d.driver || DASH)
      ]));
      card.appendChild(line('Fixes', [
        grouped(d.points || 0) + ' stored',
        isNum(d.lastFixT) ? withLabel('last fix', agoSpan(d.lastFixT)) : 'no fix yet',
        // Such a phone reports no run, so the gap is over all it has sent.
        'longest gap ' + span(d.maxGapS || 0) + (plain ? ' (over everything stored)' : '')
      ]));
      var ph = d.st;
      card.appendChild(line('Phone', plain ? [
        'positions only: no health report, no Start button, no Share live switch',
        'its driver is the one set on this page'
      ] : ph ? [
        ph.fg ? 'app in front' : 'app in the background',
        'queue ' + ph.q,
        'location ' + ph.bg,
        ph.awake ? 'screen kept awake' : 'screen may sleep',
        isNum(ph.lastFixT) ? withLabel('GPS fix', agoSpan(ph.lastFixT)) : 'no GPS fix'
      ] : ['no health report']));
      card.appendChild(h('p', 'dev-id', id));
      box.appendChild(card);

      if (d.driver && !names[d.driver]) {
        names[d.driver] = true;
        var opt = h('option');
        opt.value = String(d.driver);
        el.driverNames.appendChild(opt);
      }
    });
  }

  /** The name a phone with OwnTracks or Traccar Client was set up with, from its id; '' if none. */
  function bridgeName(id) {
    var m = /^(?:ot|tc)-([a-z0-9-]+)-[0-9a-f]{32}$/.exec(id);
    return m ? m[1] : '';
  }

  /** Who may upload, as the server is configured; '' from a server that does not say. */
  function uploadsText(u) {
    if (!u || typeof u !== 'object') return '';
    if (u.gate === 'open') return 'open to anyone: development mode, no key set';
    if (u.gate === 'closed') return 'REFUSED: no key is set on this server';
    if (u.gate !== 'key') return '';
    var which = u.appKey && u.ingestKey ? "the app's key or the upload key" : u.ingestKey ? 'the upload key' : "the app's key";
    return 'need a key (' + which + ')';
  }

  /** What one of the doors for the other apps received since the server started. */
  function tallyText(t) {
    if (!t.requests && !t.unauthorized) return 'nothing yet';
    var count = function (n, what) { return grouped(n || 0) + ' ' + what + (n === 1 ? '' : 's'); };
    var bits = [count(t.requests, 'request'), count(t.positions, 'position')];
    if (t.beats) bits.push(grouped(t.beats) + ' without a position');
    if (t.ignored) bits.push(grouped(t.ignored) + ' ignored (unreadable)');
    if (t.encrypted) bits.push(grouped(t.encrypted) + ' encrypted (take the encryption key out of the app)');
    if (t.unapproved) bits.push(grouped(t.unapproved) + ' from a phone not approved');
    if (t.held) bits.push(grouped(t.held) + ' held back (503)');
    if (t.unauthorized) bits.push(grouped(t.unauthorized) + ' refused (401)');
    return bits.join(', ');
  }

  /** The doors for OwnTracks and Traccar Client, and what each received; null from a server without them. */
  function bridgeParts(b) {
    if (!b || typeof b !== 'object') return null;
    if (!b.on) return ['off: no upload key (TRACK_INGEST_KEY)'];
    var parts = [b.urlSafe ? 'OwnTracks and Traccar Client can report' :
      'OwnTracks can report; Traccar Client cannot: the upload key has characters that do not go into a web address'];
    for (var app in PLAIN_APPS) {
      var t = b[app];
      if (!Object.prototype.hasOwnProperty.call(PLAIN_APPS, app) || !t || typeof t !== 'object') continue;
      parts.push(DOT + PLAIN_APPS[app] + ': ' + tallyText(t));
      if (isNum(t.lastAt)) parts.push(withLabel(', the last', agoSpan(t.lastAt)));
    }
    return parts;
  }

  function renderStore(st) {
    var dl = el.store;
    var s = st.store || {};
    var hl = st.health || null;
    clear(dl);
    if (hl) {
      kv(dl, 'Health', [badge(hl.ok ? 'OK' : 'PROBLEM', hl.ok ? 'on' : 'alert'),
        hl.bootFailed ? 'boot replay failed' + DOT : '',
        hl.engineError ? 'engine: ' + hl.engineError + DOT : '',
        isNum(hl.liveSilentS) ? 'car silent for ' + span(hl.liveSilentS) : '',
        hl.badLines ? DOT + hl.badLines + ' bad log lines' : '']);
    }
    kv(dl, 'Fixes stored', [grouped(s.points || 0), DOT + bytes(s.bytes)]);
    kv(dl, 'Last write', isNum(s.lastAppend) ? agoSpan(s.lastAppend) : 'never');
    kv(dl, 'Last error', s.lastError ? String(s.lastError) : 'none');
    kv(dl, 'Timings', ['boot replay ' + (isNum(s.replayMs) ? s.replayMs + ' ms' : DASH),
      DOT + 'last fold ' + (isNum(s.foldMs) ? s.foldMs + ' ms' : DASH)]);
    kv(dl, 'Folder', s.dir ? String(s.dir) : DASH);
    if (st.cfg) kv(dl, 'Phone cadence', 'sample ' + st.cfg.sampleS + ' s' + DOT + 'send ' + st.cfg.flushS + ' s' + DOT + 'heartbeat ' + st.cfg.hbS + ' s');
    var uploads = uploadsText(st.uploads);
    if (uploads) kv(dl, 'Uploads', uploads);
    var others = bridgeParts(st.bridge);
    if (others) kv(dl, 'Other apps', others);
    if (st.sinceBoot && typeof st.sinceBoot === 'object') {
      var bits = [];
      for (var k in st.sinceBoot) {
        if (Object.prototype.hasOwnProperty.call(st.sinceBoot, k)) bits.push(k + ' ' + st.sinceBoot[k]);
      }
      kv(dl, 'Since boot', bits.join(DOT));
    }
    var p = st.proc;
    if (p && typeof p === 'object') {
      kv(dl, 'Process', ['up ' + span(p.uptimeS) + DOT + 'Node ' + p.node + DOT + p.rssMb + ' MB of memory',
        isNum(p.diskFreeMb) ? DOT + p.diskFreeMb + ' MB of disk free' : '',
        p.rejections ? DOT + p.rejections + ' unhandled errors, the last: ' + p.lastRejection : '']);
    }
    if (st.serverVersion || st.host) {
      kv(dl, 'Server', [st.serverVersion ? 'version ' + st.serverVersion : '', st.host ? DOT + 'track host ' + st.host : '',
        st.planLoaded === false ? DOT + 'NO PLAN FILE' : '']);
    }
    el.store.hidden = false;
    el.storeEmpty.hidden = true;
  }

  /** Bring the inputs in line with the server, except where the operator is typing. */
  function syncInputs(st) {
    var ov = st.overrides || null;
    var active = doc.activeElement;
    if (ov) {
      if (!S.dirty.delay && active !== el.delay && isNum(ov.delayS)) el.delay.value = String(ov.delayS);
      if (!S.dirty.note && active !== el.note) {
        el.note.value = ov.note || '';
        countNote();
      }
      if (!S.dirty.driver && active !== el.driver) el.driver.value = ov.driver || '';
    }
    if (!S.dirty.start && active !== el.startAt) {
      var at = ov && isNum(ov.start) ? ov.start : isNum(st.start) ? st.start : st.plan && isNum(st.plan.depart) ? st.plan.depart : null;
      if (at !== null) el.startAt.value = toLocalInput(at);
      echoStart();
    }
    // Empty until there is a finish: nothing to send by mistake.
    if (!S.dirty.finish && active !== el.finishAt) {
      var end = ov && isNum(ov.finish) ? ov.finish : isNum(st.finish) ? st.finish : null;
      el.finishAt.value = end === null ? '' : toLocalInput(end);
      echoFinish();
    }
    var locked = !!(ov && isNum(ov.start));
    // Not greyed for want of a start: the status on the screen may be from before it, and the
    // server says so if it has none.
    el.startConfirm.disabled = locked;
    el.startConfirm.textContent = locked ? 'Start is set by hand' : 'Confirm detected start';
    el.startDetected.textContent = locked ? 'Set by hand: ' + et(ov.start, true) + '.' :
      !isNum(st.start) ? 'No start detected yet.' :
        st.startEstimated ? et(st.start, true) + ': ' + ESTIMATED + '.' : 'Detected: ' + et(st.start, true) + '.';
    // A primary phone with no Start button: with no start set by hand, the run begins the moment
    // that phone is seen at the start once the public window is open, hours early if it waits there.
    var primary = (Array.isArray(st.devices) ? st.devices : []).filter(function (d) { return d && d.primary; })[0];
    var plain = plainApp(primary);
    if (el.startPlain) {
      el.startPlain.hidden = !plain || locked;
      el.startPlain.textContent = !plain || locked ? '' : 'The primary phone runs ' + plain + ', which has no Start button. ' +
        'Set the start time before the public window opens, then press "Start now" as the car leaves. ' +
        'With no start set, the page goes live as soon as that phone is seen at the start once the window is open.';
    }
  }

  function renderStatus(st) {
    showState(st);
    showAge();
    renderSummary(st);
    renderDevices(st);
    renderStore(st);
    syncInputs(st);
    showBack(st);
  }

  // ----------------------------- controls -----------------------------

  function echoStart() {
    var ms = fromLocalInput(el.startAt.value);
    el.startEcho.textContent = ms === null ? '' : 'Set start would send ' + et(ms, true) + '.';
  }

  function echoFinish() {
    var ms = fromLocalInput(el.finishAt.value);
    el.finishEcho.textContent = ms === null ? '' : 'Set finish would send ' + pt(ms) + ' (' + et(ms, true) + ').';
  }

  function countNote() {
    el.noteCount.textContent = el.note.value.length + ' / 140';
  }

  function setStart(ms, question) {
    if (!ask('Start', question + '\n\n' + et(ms, true) + (ms > serverNow() + 60000 ?
        '\n\nThat time is still to come: until then the page shows no run, and the server ignores Start presses.' : ''))) return;
    act('Start', { action: 'set', start: ms }, function () { S.dirty.start = false; });
  }

  function showPreview(data) {
    if (!data || typeof data.token !== 'string') return;
    var url = new URL('./', win.location.href);
    url.search = '?pv=' + encodeURIComponent(data.token) + (el.pvLatest.checked ? '&asOf=latest&latest=1' : '');
    url.hash = '';
    el.pvUrl.value = url.href;
    el.pvOut.hidden = false;
    el.pvHint.textContent = 'This link works until ' + et(data.expires) +
      '. It shows rehearsal drives that the public page hides: share it only with the team, and never put it in the website embed.';
  }

  var actions = {
    hide: function () { act('Hide', { action: 'hide' }, setHidden, true); },
    show: function () {
      // Asked only when it would put the car back (a Hide whose answer is still on its way counts):
      // Show is next to Hide and Refresh, under one thumb.
      if (((S.status && S.status.hidden) || S.vis) && !ask('Show', 'Show: put the car back on the public page now?\n\nThe road driven meanwhile comes with it.')) return;
      act('Show', { action: 'show' }, setHidden, true);
    },
    refresh: function () { refresh(false); },
    disable: function () {
      if (ask('Disable', 'Disable: switch the whole tracker off?\n\nNothing the phones send is stored, and the public page says the tracker is offline, until you press Enable.')) {
        act('Disable', { action: 'disable' });
      }
    },
    enable: function () {
      if (ask('Enable', 'Switch the tracker on?')) act('Enable', { action: 'enable' });
    },
    'finish-now': function () {
      var ms = Math.round(serverNow());
      if (ask('Finish', 'Finish now: mark the run as finished at ' + pt(ms) + '?\n\nThe public page freezes on this finish until you press Unfinish.')) {
        act('Finish', { action: 'set', finish: ms });
      }
    },
    finish: function () {
      var ms = fromLocalInput(el.finishAt.value);
      if (ms === null) {
        say('pick the finish date and time first.', 'err');
        el.finishAt.focus();
        return;
      }
      if (ask('Finish', 'Set the finish to this time?\n\n' + pt(ms) + '\n' + et(ms, true) +
          (ms > serverNow() + 60000 ? '\n\nThat time is still to come.' : '') +
          '\n\nThe public page freezes on this finish, and everything recorded after it leaves the map.')) {
        act('Finish', { action: 'set', finish: ms }, function () { S.dirty.finish = false; });
      }
    },
    unfinish: function () {
      if (!ask('Unfinish', 'Unfinish: take the finish back?\n\nThe public page goes back to a run in progress, and nothing recorded up to now can finish it again.')) return;
      act('Unfinish', { action: 'set', unfinish: true }, function (data) {
        if (S.status && data.overrides) {
          S.status.finish = null;
          S.status.overrides = data.overrides;
          showBack(S.status);
        }
        var list = offers(S.status).map(function (t) { return et(t, true); });
        return list.length ? [' "Put the finish back" under Finish restores ' + list.join(' or ') + '.', 'ok'] : null;
      });
    },
    'finish-back': function (button) {
      var ms = Number(button.getAttribute('data-t'));
      if (ask('Put the finish back', 'Put the finish back at ' + pt(ms) + '?\n\n' + et(ms, true))) {
        act('Put the finish back', { action: 'set', finish: ms }, function () { el.finishBack.hidden = true; });
      }
    },
    start: function () {
      var ms = fromLocalInput(el.startAt.value);
      if (ms === null) {
        say('pick the start date and time first.', 'err');
        el.startAt.focus();
        return;
      }
      setStart(ms, 'Set the start to this time?');
    },
    'start-now': function () {
      var st = S.status;
      setStart(Math.round(serverNow()), 'Start NOW: set the start to this very moment?' +
        (st && isNum(st.start) ? '\n\nThis replaces the start the page has, ' + et(st.start, true) + '. To keep that one, press Cancel.' : ''));
    },
    'start-confirm': function () {
      // The server locks the start it has when this arrives. The one on the screen may be minutes
      // old (a press by mistake, since replaced), so it is shown here and never sent.
      var st = S.status;
      var seen = st && isNum(st.start) ? st.start : null;
      if (!ask('Confirm start', 'Confirm the DETECTED start: lock the start the server has at this moment, so nothing later can move it?' +
          (seen === null ? '' : '\n\nThe status from ' + span((Date.now() - S.statusAt) / 1000) + ' ago has ' + et(seen, true) + '.' +
            (st.startEstimated ? '\n\n' + ESTIMATED + '.' : '') +
            (st.startKind === 'provisional' ? '\n\nBy that status the car has not left the garage: a Start press after this would be ignored.' : '')))) return;
      act('Confirm start', { action: 'lockStart' }, function (data) {
        S.dirty.start = false;
        if (!isNum(data.start)) return null;
        var moved = seen !== null && Math.abs(data.start - seen) >= 1000;
        return [' The start is locked at ' + et(data.start, true) + '.' + (moved ? ' The screen had ' + et(seen, true) + '.' : ''), moved ? 'warn' : 'ok'];
      });
    },
    'start-clear': function () {
      act('Start', { action: 'set', start: null }, function () { S.dirty.start = false; });
    },
    driver: function () {
      var name = el.driver.value.trim();
      if (!name) {
        say('type the driver\'s first name first.', 'err');
        el.driver.focus();
        return;
      }
      act('Driver', { action: 'set', driver: name }, function () { S.dirty.driver = false; });
    },
    'driver-clear': function () {
      act('Driver', { action: 'set', driver: null }, function () {
        S.dirty.driver = false;
        el.driver.value = '';
      });
    },
    'speed-on': function () { act('Show speed', { action: 'set', showSpeed: true }); },
    'speed-off': function () { act('Hide speed', { action: 'set', showSpeed: false }); },
    delay: function () {
      var n = Number(el.delay.value);
      if (el.delay.value.trim() === '' || !isNum(n) || n < 0 || n > MAX_DELAY_S) {
        say('the delay must be between 0 and ' + MAX_DELAY_S + ' seconds.', 'err');
        el.delay.focus();
        return;
      }
      if (n > 300 && !ask('Delay', 'Set a delay of ' + span(n) + '?\n\nThe page shows the car as it was ' + span(n) +
          ' ago: a start or a finish younger than that comes off the page until it is older.')) return;
      act('Delay', { action: 'set', delayS: Math.round(n) }, function () { S.dirty.delay = false; });
    },
    'eta-plan': function () { act('Projected finish', { action: 'set', etaMode: 'plan' }); },
    'eta-paced': function () { act('Projected finish', { action: 'set', etaMode: 'paced' }); },
    note: function () {
      var text = el.note.value.trim();
      if (!text) {
        say('type the banner text first, or press Clear banner.', 'err');
        el.note.focus();
        return;
      }
      act('Banner', { action: 'set', note: text }, function () { S.dirty.note = false; });
    },
    'note-clear': function () {
      act('Banner', { action: 'set', note: null }, function () {
        S.dirty.note = false;
        el.note.value = '';
        countNote();
      });
    },
    preview: function () {
      var hrs = Number(el.pvHours.value);
      if (!isNum(hrs) || hrs <= 0 || hrs > 72) {
        say('a preview link can last from 1 to 72 hours.', 'err');
        el.pvHours.focus();
        return;
      }
      act('Preview link', { action: 'previewToken', hours: hrs }, showPreview);
    },
    'preview-revoke': function () {
      if (ask('Revoke preview links', 'Revoke every preview link that has been handed out?')) {
        act('Revoke preview links', { action: 'rotatePreview' }, function () { el.pvOut.hidden = true; });
      }
    }
  };

  var deviceActions = {
    approve: function (id) { act('Approve', { action: 'approve', id: id }); },
    unapprove: function (id, code) {
      // With its Share live off, this phone is hiding the car: taken off the list it no longer does.
      var hides = S.status && Array.isArray(S.status.carHiddenBy) && S.status.carHiddenBy.indexOf(id) !== -1;
      var leads = S.status && Array.isArray(S.status.devices) && S.status.devices.some(function (d) { return d.id === id && d.primary; });
      if (ask('Unapprove', 'Unapprove the phone ' + code + '?\n\n' +
          (hides ? 'Its Share live is off, which HIDES the car: unapproving it can put the car BACK on the public page.\n\n' : '') +
          (leads ? 'It is the PRIMARY phone: the other one takes over, with the drivers named on that one. Approving again does not undo that: press Make primary afterwards.\n\n' : '') +
          'Everything it recorded comes off the public map, and nothing more it sends is stored, until it is approved again.')) {
        act('Unapprove', { action: 'unapprove', id: id });
      }
    },
    primary: function (id, code) {
      if (ask('Make primary', 'Make ' + code + ' the primary phone?\n\nThe whole run, its detected start included, is worked out again with this phone in the lead.')) {
        act('Make primary', { action: 'primary', id: id });
      }
    }
  };

  // ----------------------------- wiring -----------------------------

  el.form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    refresh(false);
  });

  function stopAuto() {
    clearInterval(S.autoTimer);
    S.autoTimer = 0;
    el.auto.checked = false;
  }

  /** Forget the key and take everything it fetched off the screen. */
  el.forget.addEventListener('click', function () {
    if ((el.key.value.trim() || readStored()) && !ask('Forget key', 'Forget the admin key on this device?\n\n' +
        'Without it nothing here works, Hide included, until the key is entered again.')) return;
    el.key.value = '';
    el.remember.checked = false;
    syncStored();
    stopAuto();
    S.session++;
    S.status = null;
    keepBack(null);
    showBack(null);
    S.askFail = '';
    S.dirty = {};
    showState(null);
    showAge();
    el.startDetected.textContent = '';
    if (el.startPlain) {
      el.startPlain.textContent = '';
      el.startPlain.hidden = true;
    }
    clear(el.summary);
    clear(el.devices);
    clear(el.store);
    el.summary.hidden = el.store.hidden = true;
    el.statusEmpty.hidden = el.storeEmpty.hidden = el.devicesEmpty.hidden = false;
    el.devicesEmpty.textContent = 'No status yet.';
    el.startConfirm.disabled = true;
    el.pvOut.hidden = true;
    el.pvUrl.value = '';
    clearSetup(false);
    el.reply.textContent = 'Nothing sent yet.';
    say('Key forgotten on this device.', 'ok');
    el.key.focus();
  });

  el.remember.addEventListener('change', function () {
    if (!el.remember.checked && readStored() && !ask('Remember', 'Stop remembering the admin key on this device?\n\n' +
        'Once this page is closed, nothing here works, Hide included, until the key is entered again.')) {
      el.remember.checked = true;
      return;
    }
    if (!syncStored() && el.remember.checked) {
      el.remember.checked = false;
      say('this browser does not allow the key to be stored.', 'err');
    }
  });

  el.auto.addEventListener('change', function () {
    clearInterval(S.autoTimer);
    S.autoTimer = 0;
    if (el.auto.checked) {
      S.autoTimer = setInterval(function () {
        if (!doc.hidden && S.asking === 0 && el.key.value.trim()) refresh(true);
      }, 10000);
    }
  });

  doc.addEventListener('click', function (ev) {
    var t = ev.target;
    if (!t || !t.getAttribute || t.disabled) return;
    var name = t.getAttribute('data-do');
    var deviceAction = t.getAttribute('data-device');
    if ((name || deviceAction) && S.acting && !t.hasAttribute('data-always')) {
      sayWait();
      return;
    }
    // The on-screen keyboard pushes the line with the result off the screen: put it away.
    var field = doc.activeElement;
    if ((name || deviceAction) && field && field.tagName === 'INPUT') field.blur();
    if (name && actions[name]) {
      actions[name](t);
      return;
    }
    if (deviceAction && deviceActions[deviceAction]) {
      deviceActions[deviceAction](t.getAttribute('data-id'), t.getAttribute('data-code'));
    }
  });

  say(''); // takes the "have not loaded" line of the page away

  el.startAt.addEventListener('input', function () {
    S.dirty.start = true;
    echoStart();
  });
  el.finishAt.addEventListener('input', function () {
    S.dirty.finish = true;
    echoFinish();
  });
  el.note.addEventListener('input', function () {
    S.dirty.note = true;
    countNote();
  });
  el.driver.addEventListener('input', function () { S.dirty.driver = true; });
  el.delay.addEventListener('input', function () { S.dirty.delay = true; });

  /** Copy a link field, or select it for the operator to copy where the clipboard is shut. */
  function copyField(field, copied, tell) {
    var done = function () { tell(copied, 'ok'); };
    var manual = function () {
      field.focus();
      field.select();
      tell('Press Ctrl+C or Cmd+C to copy the selected link.', 'ok');
    };
    try {
      if (win.navigator.clipboard && win.navigator.clipboard.writeText) {
        win.navigator.clipboard.writeText(field.value).then(done, manual);
        return;
      }
    } catch (e) { /* fall through */ }
    manual();
  }

  el.pvCopy.addEventListener('click', function () { copyField(el.pvUrl, 'Preview link copied.', say); });

  // ----------------------------- set up a phone -----------------------------

  // The maker is phone-setup.js and its QR code library vendor/qrcodegen-v1.8.0.js. If either did
  // not load, only this section says so: Hide and the rest work as before. Nothing here runs
  // until a button is pressed, and the upload key is never sent or stored.
  var ps = {
    name: $('ps-name'), key: $('ps-key'), make: $('ps-make'), clear: $('ps-clear'), msg: $('ps-msg'),
    out: $('ps-out'), note: $('ps-note'), qr: $('ps-qr'), link: $('ps-link'), copy: $('ps-copy'),
    open: $('ps-open'), steps: $('ps-steps'), hand: $('ps-hand'),
    appTraccar: $('ps-app-traccar'), appOwntracks: $('ps-app-owntracks'),
    osAndroid: $('ps-os-android'), osIphone: $('ps-os-iphone')
  };
  var SVG_NS = 'http://www.w3.org/2000/svg';

  function psSay(text, kind) {
    ps.msg.textContent = text;
    ps.msg.className = 'msg' + (kind ? ' ' + kind : '');
  }

  /** Take the code and the link off the screen, and the key too unless told to keep it. */
  function clearSetup(keepKey) {
    if (!keepKey) ps.key.value = '';
    ps.link.value = '';
    ps.open.setAttribute('href', '#');
    clear(ps.qr);
    clear(ps.steps);
    clear(ps.hand);
    ps.note.textContent = '';
    ps.out.hidden = true;
  }

  /** Draw a QR code: black on white, as many scanners cannot read it the other way round. */
  function drawQr(drawing) {
    var svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + drawing.view + ' ' + drawing.view);
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'QR code of the setup link');
    var back = doc.createElementNS(SVG_NS, 'rect');
    back.setAttribute('width', String(drawing.view));
    back.setAttribute('height', String(drawing.view));
    back.setAttribute('fill', '#fff');
    var path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', drawing.d);
    path.setAttribute('fill', '#000');
    svg.appendChild(back);
    svg.appendChild(path);
    ps.qr.appendChild(svg);
  }

  function makeSetup() {
    try {
      clearSetup(true);
      var lib = win.PhoneSetup;
      if (!lib) {
        psSay('The setup maker did not load. Reload the page.', 'err');
        return;
      }
      var app = ps.appOwntracks.checked ? 'owntracks' : 'traccar';
      var st = S.status;
      var made = lib.make({
        app: app,
        os: ps.osIphone.checked ? 'iphone' : 'android',
        name: ps.name.value,
        key: ps.key.value,
        origin: win.location.origin,
        adminKey: el.key.value,
        bridge: st ? st.bridge : null,
        seen: st && Array.isArray(st.devices) ? st.devices.map(function (d) { return String((d && d.id) || ''); }) : []
      });
      if (!made.ok) {
        psSay(made.problems.join(' '), 'err');
        return;
      }
      ps.name.value = made.name;
      var drawing = lib.qrDrawing(made.link, win.qrcodegen);
      if (drawing) drawQr(drawing);
      ps.link.value = made.link;
      ps.open.setAttribute('href', made.openLink);
      ps.open.textContent = 'Open in ' + lib.APPS[app];
      made.steps.forEach(function (text) { ps.steps.appendChild(h('li', '', text)); });
      made.byHand.forEach(function (row) { kv(ps.hand, row[0], row[1]); });
      ps.note.textContent = made.notes.concat([
        'These links have not been tried on a real phone yet. If a step does not match what the phone shows, type the settings by hand.',
        'The link and the code hold the upload key: show them only to the crew, then press Clear.'
      ]).join(' ');
      ps.out.hidden = false;
      if (drawing) psSay('Made. Set the phone up as the steps say.', 'ok');
      else psSay('Made, but the QR code could not be drawn (its library did not load). Use the link, or type the settings.', 'warn');
    } catch (e) {
      psSay('The setup could not be made. Reload the page.', 'err');
    }
  }

  function setupChanged() {
    clearSetup(true);
    psSay('');
  }

  ps.make.addEventListener('click', makeSetup);
  [ps.name, ps.key].forEach(function (field) {
    field.addEventListener('input', setupChanged);
    field.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      makeSetup();
    });
  });
  [ps.appTraccar, ps.appOwntracks, ps.osAndroid, ps.osIphone].forEach(function (radio) {
    radio.addEventListener('change', setupChanged);
  });
  ps.clear.addEventListener('click', function () {
    clearSetup(false);
    ps.name.value = '';
    psSay('Cleared.', 'ok');
  });
  ps.copy.addEventListener('click', function () { copyField(ps.link, 'Setup link copied.', psSay); });

  setInterval(tickAges, 1000);
  countNote();

  var stored = readStored();
  if (stored) {
    el.key.value = stored;
    el.remember.checked = true;
    refresh(false);
  }
})();
