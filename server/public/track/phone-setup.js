/*
 * Live trip tracker: the operator page's "Set up a phone" maker, in a file of its own so that it
 * can be tested on its own (server/src/phoneSetup.test.ts runs this file in a sandbox).
 *
 * For one phone with OwnTracks or Traccar Client it makes the link that sets the app up, the
 * drawing of that link's QR code, the steps to take on the phone, and the settings to type by
 * hand. Nothing here talks to the server or stores anything: the upload key goes into the link
 * and nowhere else.
 *
 * Plain script, no DOM, no build step. admin.html loads it after vendor/qrcodegen-v1.8.0.js and
 * before admin.js, which finds it as window.PhoneSetup. Nothing may throw on odd input.
 */
(function (root) {
  'use strict';

  var APPS = { traccar: 'Traccar Client', owntracks: 'OwnTracks' };
  var NAME_MAX = 16;
  var KEY_MIN = 32; // the server's INGEST_KEY_MIN (access.ts)
  var QUIET = 4;    // modules of white around a QR code, as the standard asks

  // What the Traccar Client link sets, in this order:
  // - accuracy=highest: GPS fixes, not cell or Wi-Fi ones.
  // - interval=10: one position every 10 seconds.
  // - distance=0 and angle=0: no extra positions for distance or bends. Set even at 0, so that
  //   an old value on a phone used before goes.
  // - heartbeat=0: every message is a position.
  // - stop_detection=false: it keeps reporting while the car stands.
  // - buffer=true: it keeps positions while there is no network, and sends them later.
  // - wakelock=true: Android only; positions keep coming with the screen off.
  var TRACCAR_SETTINGS = [
    ['accuracy', 'highest'], ['interval', '10'], ['distance', '0'], ['angle', '0'], ['heartbeat', '0'],
    ['stop_detection', 'false'], ['buffer', 'true'], ['wakelock', 'true']
  ];

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

  function str(v) { return typeof v === 'string' ? v : ''; }

  // ----------------------------- names -----------------------------

  /** The phone's name as the page writes it: trimmed, lower case, spaces and _ as dashes. */
  function normalName(v) {
    return str(v).trim().toLowerCase().replace(/[\s_]+/g, '-');
  }

  /** Why a name cannot be used, or '' when it can. */
  function nameProblem(name) {
    name = str(name);
    if (name === '') return 'Give the phone a name, for example van-rear.';
    if (name.length > NAME_MAX) return 'Keep the name to ' + NAME_MAX + ' characters or fewer.';
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) {
      return 'Use only the letters a to z, digits and single dashes in the name, with no dash at either end.';
    }
    return '';
  }

  /** The two letters OwnTracks shows for the phone: the first letters of the name's first two parts. */
  function tidOf(name) {
    var parts = str(name).split('-').filter(function (p) { return p !== ''; });
    if (parts.length === 0) return '';
    var two = parts.length > 1 ? parts[0].charAt(0) + parts[1].charAt(0) : parts[0].slice(0, 2);
    return two.toUpperCase();
  }

  /**
   * The start of the device id the server gives this phone: bridgeDeviceId in liveBridge.ts cuts
   * the phone's own name the same way. OwnTracks names a phone by its user name and its device,
   * which the configuration below sets to "phone"; Traccar Client by its device identifier.
   */
  function idHead(app, name) {
    if (app !== 'owntracks' && app !== 'traccar') return '';
    var identity = app === 'owntracks' ? str(name) + '\nphone' : str(name);
    var slug = (identity.normalize ? identity.normalize('NFKD') : identity)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 16)
      .replace(/-+$/, '');
    return (app === 'owntracks' ? 'ot-' : 'tc-') + (slug === '' ? '' : slug + '-');
  }

  /** Whether a device id is this phone's: the head, then 32 hexadecimal digits, and nothing more. */
  function sameName(id, app, name) {
    var head = idHead(app, name);
    return head !== '' && typeof id === 'string' && id.indexOf(head) === 0 && /^[0-9a-f]{32}$/.test(id.slice(head.length));
  }

  // ----------------------------- keys and addresses -----------------------------

  /** Whether a key can go into an address as it is: the server's keyFitsAddress (liveBridge.ts). */
  function fitsAddress(key) {
    return /^[A-Za-z0-9._~-]+$/.test(str(key));
  }

  /** What stops a key from being used for this app: a list, empty when nothing does. */
  function keyProblems(key, app, adminKey) {
    var out = [];
    if (key === '') {
      out.push('Paste the upload key (TRACK_INGEST_KEY in the server\'s settings).');
      return out;
    }
    if (key.length < KEY_MIN) out.push('The upload key has at least ' + KEY_MIN + ' characters. Check that all of it was pasted.');
    if (adminKey !== '' && key === adminKey) {
      out.push('That is the operator key. A phone must never hold it: paste the upload key (TRACK_INGEST_KEY) instead.');
    }
    if (app === 'traccar' && !fitsAddress(key)) {
      out.push('This upload key has characters an address cannot carry, so Traccar Client cannot use it. ' +
        'Use OwnTracks, or set an upload key of letters and digits only.');
    }
    return out;
  }

  /** The page's own address without a path ("https://host[:port]"), or '' when it cannot be used. */
  function cleanOrigin(v) {
    var o = str(v).trim().replace(/\/+$/, '');
    return /^https?:\/\/[^\/?#\s@]+$/i.test(o) ? o : '';
  }

  /** What to know about the page's own address, which the phones will send to. */
  function originNotes(origin) {
    var out = [];
    var host = origin.replace(/^https?:\/\//i, '').replace(/:\d+$/, '').toLowerCase();
    if (host === 'localhost' || host === '[::1]' || host === '0.0.0.0' || /^127\./.test(host) || /\.localhost$/.test(host)) {
      out.push('This page is open at this computer\'s own address, which a phone cannot reach. ' +
        'Open the operator page at the address the phones will use, then make the code again.');
    } else if (/^http:/i.test(origin)) {
      out.push('This page is not on https, so the phone would send the key unprotected, and OwnTracks on an iPhone may refuse it. ' +
        'Open the operator page at its https address, then make the code again.');
    }
    return out;
  }

  // ----------------------------- links -----------------------------

  /** UTF-8 bytes of a text. */
  function utf8(text) {
    var out = [];
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
        var d = text.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
          i++;
        }
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }

  /** Standard Base64, padded, of a text's UTF-8 bytes. Written out, as not every browser's btoa takes UTF-8. */
  function base64(text) {
    var b = utf8(str(text));
    var out = '';
    for (var i = 0; i < b.length; i += 3) {
      var n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
      out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63) +
        (i + 1 < b.length ? B64.charAt((n >> 6) & 63) : '=') + (i + 2 < b.length ? B64.charAt(n & 63) : '=');
    }
    return out;
  }

  function traccarQuery(name) {
    return 'id=' + encodeURIComponent(name) + TRACCAR_SETTINGS.map(function (s) { return '&' + s[0] + '=' + s[1]; }).join('');
  }

  /**
   * Traccar Client's setup address, for its own QR code scanner: the scheme, host and path become
   * the server address, so the key in the path stays with it, and the query becomes its settings.
   */
  function traccarAddress(origin, key, name) {
    return origin + '/api/track/traccar/' + key + '?' + traccarQuery(name);
  }

  /** The same setup as a link Traccar Client opens itself, for a page open on that phone. */
  function traccarOpenLink(origin, key, name) {
    return 'org.traccar.client://config?url=' + encodeURIComponent(origin + '/api/track/traccar/' + key) + '&' + traccarQuery(name);
  }

  /**
   * OwnTracks' configuration for this phone, in a fixed order:
   * - mode 3 is HTTP, to the door at this page's own address;
   * - the user name is the phone's name and the password the upload key: the server tells
   *   phones apart by the user name and the device;
   * - auth is the iPhone's switch for signing in (Android signs in whenever both are set);
   * - deviceId "phone" is the device part of the phone's name on the server; tid, the two
   *   letters the app shows;
   * - monitoring 2 is Move mode, which keeps reporting while the car stands;
   * - moveModeLocatorInterval 10 is Android's position every 10 seconds, and
   *   pegLocatorFastestIntervalToInterval keeps it from sending faster than that;
   * - locatorInterval 10 and locatorDisplacement 500 give an iPhone a position every 10 seconds.
   */
  function owntracksConfigText(origin, key, name) {
    return JSON.stringify({
      _type: 'configuration',
      mode: 3,
      url: origin + '/api/track/owntracks',
      auth: true,
      username: name,
      password: key,
      deviceId: 'phone',
      tid: tidOf(name),
      monitoring: 2,
      moveModeLocatorInterval: 10,
      locatorInterval: 10,
      locatorDisplacement: 500,
      pegLocatorFastestIntervalToInterval: true
    });
  }

  /**
   * The link that loads a configuration into OwnTracks. Its Base64 is percent-encoded: OwnTracks
   * for Android decodes the link's query first, which would turn a "+" into a space and break the
   * configuration; an iPhone decodes it too.
   */
  function owntracksLink(configText) {
    return 'owntracks:///config?inline=' + encodeURIComponent(base64(configText));
  }

  // ----------------------------- steps -----------------------------

  var ANDROID_SETTINGS = 'Location "Allow all the time", with "Use precise location" on; notifications allowed; battery use "Unrestricted"';
  var ANDROID_SLEEP = 'Take the app off the phone maker\'s sleep lists: on a Samsung, add it to "Never sleeping apps"; ' +
    'on a Xiaomi, turn Autostart on and set its battery saver to "No restrictions"; on a OnePlus, set it to "Don\'t optimize". ' +
    'Turn Data Saver off.';
  var IPHONE_SETTINGS = 'Location "Always", with Precise Location on; Background App Refresh on. Keep Low Power Mode off.';

  /** The steps on the phone, in order. */
  function steps(app, os, info) {
    var head = str(info && info.idHead);
    var approve = 'On this page, under Phones, approve the phone whose id begins ' + head + '.';
    var store = os === 'iphone' ? 'the App Store' : 'Google Play';
    if (app === 'traccar') {
      return [
        'Install Traccar Client from ' + store + ' and open it once.',
        'In Traccar Client, open its QR code scanner (in its settings) and scan this code. Use the app\'s own scanner, ' +
          'never the camera: the camera would open the address, key and all, in a browser. With this page open on that ' +
          'phone, tap "Open in Traccar Client" instead.',
        os === 'iphone' ? 'In the iPhone\'s Settings, Traccar Client: ' + IPHONE_SETTINGS :
          'In Android\'s Settings, Apps, Traccar Client: ' + ANDROID_SETTINGS + '; physical activity allowed if it asks.',
        os === 'iphone' ? '' : ANDROID_SLEEP,
        'Switch tracking on in Traccar Client, and put the phone on a charger.',
        approve
      ].filter(function (s) { return s !== ''; });
    }
    return [
      'Install OwnTracks from ' + store + ' and open it once.',
      os === 'iphone' ? '' : 'In OwnTracks, Settings, Advanced: switch on loading a configuration from a link or a file. ' +
        'From version 2.6.0 it is off, and the link cannot switch it on.',
      'Point the camera at this code and open the link in OwnTracks, or, with this page open on that phone, tap ' +
        '"Open in OwnTracks". Check the settings it shows, then accept them.',
      os === 'iphone' ? 'In the iPhone\'s Settings, OwnTracks: ' + IPHONE_SETTINGS :
        'In Android\'s Settings, Apps, OwnTracks: ' + ANDROID_SETTINGS + '.',
      os === 'iphone' ? '' : ANDROID_SLEEP,
      'Check that OwnTracks is in Move mode, and put the phone on a charger.',
      approve,
      os === 'iphone' ? '' : 'Set the name once. On Android, changing the address or the user name later makes a new ' +
        'phone and throws away the positions not yet sent.'
    ].filter(function (s) { return s !== ''; });
  }

  /** The settings to type by hand, when neither the code nor the link can be used: [label, value]. */
  function byHand(app, origin, key, name) {
    if (app === 'traccar') {
      return [
        ['Server URL', origin + '/api/track/traccar/' + key],
        ['Device identifier', name],
        ['Location accuracy', 'highest'],
        ['Interval', '10 seconds'],
        ['Distance and angle', '0'],
        ['Heartbeat', '0 (off)'],
        ['Stop detection', 'off'],
        ['Offline buffering', 'on'],
        ['Wake lock (Android)', 'on']
      ];
    }
    return [
      ['Mode', 'HTTP'],
      ['URL', origin + '/api/track/owntracks'],
      ['User name', name],
      ['Password', key],
      ['Device ID', 'phone'],
      ['Tracker ID', tidOf(name)],
      ['Monitoring', 'Move'],
      ['Interval in Move mode (Android)', '10 seconds']
    ];
  }

  // ----------------------------- the QR code -----------------------------

  /**
   * A QR code of a text, as one SVG path: a run for each row of dark modules, inside a white
   * border of QUIET modules. `lib` is the QR Code generator library (window.qrcodegen). The
   * lowest error correction keeps the code small; the library raises it when that costs no size.
   * Null when the library is missing or the text cannot be drawn.
   */
  function qrDrawing(text, lib) {
    try {
      if (typeof text !== 'string' || text === '' || !lib || !lib.QrCode || !lib.QrCode.Ecc) return null;
      var qr = lib.QrCode.encodeText(text, lib.QrCode.Ecc.LOW);
      var size = qr.size;
      var d = '';
      for (var y = 0; y < size; y++) {
        var x = 0;
        while (x < size) {
          if (!qr.getModule(x, y)) {
            x++;
            continue;
          }
          var from = x;
          while (x < size && qr.getModule(x, y)) x++;
          d += 'M' + (from + QUIET) + ' ' + (y + QUIET) + 'h' + (x - from) + 'v1h-' + (x - from) + 'z';
        }
      }
      return { size: size, version: qr.version, view: size + 2 * QUIET, d: d };
    } catch (e) {
      return null;
    }
  }

  // ----------------------------- all of it -----------------------------

  /**
   * Everything the page shows for one phone. `o`: { app: 'traccar' | 'owntracks',
   * os: 'android' | 'iphone', name, key, origin (the page's own), adminKey (the operator key
   * typed on the page, so that it is never put in a phone), bridge (the last status's `bridge`),
   * seen (the ids of the phones the last status listed) }.
   * The result: { ok, problems, notes, app, os, name, tid, idHead, link (what the QR code holds
   * and Copy copies), openLink (for "Open in the app"), config (OwnTracks), steps, byHand }.
   */
  function make(o) {
    o = o && typeof o === 'object' ? o : {};
    var app = o.app === 'owntracks' ? 'owntracks' : 'traccar';
    var os = o.os === 'iphone' ? 'iphone' : 'android';
    var name = normalName(o.name);
    var key = str(o.key).trim();
    var origin = cleanOrigin(o.origin);
    var problems = [];
    var notes = [];
    var np = nameProblem(name);
    if (np) problems.push(np);
    problems = problems.concat(keyProblems(key, app, str(o.adminKey).trim()));
    if (origin === '') problems.push('This page\'s own address cannot be used for a phone. Open the operator page at the address the phones will use.');
    else notes = notes.concat(originNotes(origin));

    var bridge = o.bridge && typeof o.bridge === 'object' ? o.bridge : null;
    if (bridge && bridge.on === false) {
      notes.push('The server has no upload key it can use (TRACK_INGEST_KEY), so it turns these apps away until one is set.');
    }
    if (bridge && bridge.urlSafe === false && app === 'traccar') {
      notes.push('The server says its upload key cannot go in an address, so Traccar Client cannot use it.');
    }
    var out = {
      ok: problems.length === 0,
      problems: problems,
      notes: notes,
      app: app,
      os: os,
      name: name,
      tid: np ? '' : tidOf(name),
      idHead: np ? '' : idHead(app, name),
      link: '',
      openLink: '',
      config: '',
      steps: [],
      byHand: []
    };
    if (!np && Array.isArray(o.seen) && o.seen.some(function (id) { return sameName(id, app, name); })) {
      notes.push('A phone with this name has already reported (its id begins ' + out.idHead + '). ' +
        'Give a second phone a name of its own.');
    }
    if (!out.ok) return out;
    if (app === 'traccar') {
      out.link = traccarAddress(origin, key, name);
      out.openLink = traccarOpenLink(origin, key, name);
    } else {
      out.config = owntracksConfigText(origin, key, name);
      out.link = out.openLink = owntracksLink(out.config);
    }
    out.steps = steps(app, os, out);
    out.byHand = byHand(app, origin, key, name);
    return out;
  }

  root.PhoneSetup = {
    APPS: APPS,
    make: make,
    normalName: normalName,
    nameProblem: nameProblem,
    tidOf: tidOf,
    idHead: idHead,
    sameName: sameName,
    fitsAddress: fitsAddress,
    keyProblems: keyProblems,
    cleanOrigin: cleanOrigin,
    originNotes: originNotes,
    base64: base64,
    traccarAddress: traccarAddress,
    traccarOpenLink: traccarOpenLink,
    owntracksConfigText: owntracksConfigText,
    owntracksLink: owntracksLink,
    steps: steps,
    byHand: byHand,
    qrDrawing: qrDrawing
  };
})(this);
