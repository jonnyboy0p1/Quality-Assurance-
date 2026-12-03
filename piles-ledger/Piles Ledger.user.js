// ==UserScript==
// @name         Piles Ledger
// @namespace    site1-quality
// @version      0.5.0
// @description  Pulls a whole year of count-portal piles counts, shows what every shift cleared and how every handoff moved, logs Roster PS staffing, and exports it all to one Excel workbook.
// @author       Jonathan Roa
// @homepageURL  https://github.com/jonnyboy0p1/quality-assurance/tree/main/piles-ledger
// @supportURL   https://github.com/jonnyboy0p1/quality-assurance/issues
// @noframes
// @match        https://count-portal.corp.example.com/*/icqa/piles*
// @match        https://roster.example.net/roster/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      roster.example.net
// @run-at       document-idle
// ==/UserScript==

/*
 * Piles Ledger is separate from PS Piles: its own launcher, its own storage, its own UI.
 *
 * count-portal piles page: the "Ledger" button opens the app. Pull a year (or any range),
 * then read Shifts (net cleared SOS → EOS per crew), Handoffs (EOS → next SOS gaps),
 * Areas (where piles grow and clear) and Staffing (Roster PS HC), or Export Excel.
 * Counts are kept in this browser's IndexedDB for count-portal; the Excel file is the
 * copy that travels (OneDrive, home, Ana, QuickSight).
 *
 * Roster: Update also reads Roster's staffing history for the same days, so the app knows how
 * many AAs were staffed in each location on every shift. Roster roster pages, when open, are
 * logged live in the background as well.
 */

(function () {
  'use strict';

  /* ==================== settings ==================== */
  var VERSION = '0.5.0';
  // Crews: Front Half Sun–Tue, Back Half Thu–Sat, Wednesday alternates weekly.
  // A Sunday of a week whose Wednesday is Back Half (same anchor as PS Piles).
  var CREW_WEEK_ANCHOR = Date.UTC(2026, 8, 20);
  var DAY_START = 7 * 60, NIGHT_START = 19 * 60;   // shift changes, Central minutes
  var MAX_COUNT = 6;                                // counts count-portal can hold per shift
  var FETCH_TIMEOUT_MS = 20000;
  var PARALLEL = 10;                                // most count-portal requests in flight at once
  var DAYS_AHEAD = 8;                               // days being listed / fetched at the same time
  var RETRIES = 3;                                  // a slow or rate-limited request is retried this often
  var GAP_LEVELS = [[5000, 'red'], [3000, 'yellow'], [1500, 'orange']];
  var ROSTER_LOG_KEY = 'ledger-roster-log', ROSTER_LOG_MAX = 40000;
  // Roster boards and sections that staff a piles area (same map as PS Piles).
  var ROSTER_AREA = {
    'ib-ibd|problemsolve': 'Inbound Dock', 'ib-rpnd|problemsolve': 'RPND', 'ib-rpnd|jp': 'Jackpot',
    'ib-iq|amnesty': 'Main Avenue', 'ob-fluid|problemsolve': 'Transfer Out (Fluid)',
    'ob-obd|problemsolve': 'Transfer Out', 'ob-uis|problemsolve': 'UIS'
  };

  /* ==================== small helpers ==================== */
  function num(s) {
    if (s === null || s === undefined) return null;
    var m = String(s).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
  }
  function normName(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function fmt(n) { return n === null || n === undefined || !isFinite(n) ? '—' : Math.round(n).toLocaleString('en-US'); }
  function signed(n) { return n === null || !isFinite(n) ? '—' : (n > 0 ? '+' : '') + fmt(n); }
  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function isoAddDays(iso, days) {
    var p = iso.split('-').map(Number), d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + days));
    return d.toISOString().slice(0, 10);
  }
  function weekday(iso) { var p = iso.split('-').map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay(); }
  function crewHalfFor(iso) {
    var p = iso.split('-').map(Number), day = Date.UTC(p[0], p[1] - 1, p[2]), wd = new Date(day).getUTCDay();
    if (wd < 3) return 'FH';
    if (wd > 3) return 'BH';
    var week = Math.floor((day - CREW_WEEK_ANCHOR) / (7 * 86400000));
    return ((week % 2) + 2) % 2 === 0 ? 'BH' : 'FH';
  }
  function crewFor(date, shift) { return crewHalfFor(date) + (shift === 'Nights' ? 'N' : 'D'); }
  var CREW_NAME = { FHD: 'FH Days', FHN: 'FH Nights', BHD: 'BH Days', BHN: 'BH Nights' };
  var CREWS = ['FHD', 'FHN', 'BHD', 'BHN'];
  var DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  // Operational date and shift now, Central time. Nights before 07:00 belong to yesterday.
  function liveShift() {
    var ct = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    var minute = ct.getHours() * 60 + ct.getMinutes(), night;
    if (minute < DAY_START) { ct.setDate(ct.getDate() - 1); night = true; } else night = minute >= NIGHT_START;
    var iso = ct.getFullYear() + '-' + String(ct.getMonth() + 1).padStart(2, '0') + '-' + String(ct.getDate()).padStart(2, '0');
    return { date: iso, shift: night ? 'Nights' : 'Days' };
  }
  function gapLevel(value) {
    var size = Math.abs(value || 0);
    for (var i = 0; i < GAP_LEVELS.length; i++) if (size >= GAP_LEVELS[i][0]) return GAP_LEVELS[i][1];
    return 'none';
  }
  function gGet(key, fallback) { try { var v = GM_getValue(key); return v === undefined ? fallback : v; } catch (e) { return fallback; } }
  function gSet(key, value) { try { GM_setValue(key, value); } catch (e) { /* storage full or blocked */ } }

  /* ==================== Roster: log staffing ==================== */
  function rosterCapture() {
    var route = location.pathname.match(/^\/roster\/([a-z0-9]+)\/(ib|ob)\/([a-z0-9]+)\/?$/i);
    if (!route) return;
    var site = route[1].toUpperCase(), board = route[2].toLowerCase() + '-' + route[3].toLowerCase();
    var live = liveShift(), log = gGet(ROSTER_LOG_KEY, []), changed = false;
    if (!Array.isArray(log)) log = [];
    Array.prototype.forEach.call(document.querySelectorAll('.section-header'), function (header) {
      var name = header.querySelector('.section-name'), staffed = header.querySelector('.section-staffed'),
        planned = header.querySelector('.section-planned');
      if (!name || !staffed || !/^\d+$/.test(staffed.textContent.trim())) return;
      var section = name.textContent.trim(), s = Number(staffed.textContent.trim());
      var p = planned && /^\d+$/.test(planned.textContent.trim()) ? Number(planned.textContent.trim()) : null;
      // One row per change, plus a heartbeat every 15 minutes, so time on the roster shows.
      for (var i = log.length - 1; i >= 0 && i >= log.length - 300; i--) {
        var row = log[i];
        if (row.board === board && row.section === section && row.date === live.date && row.shift === live.shift) {
          if (row.staffed === s && row.planned === p && Date.now() - row.at < 15 * 60000) return;
          break;
        }
      }
      log.push({ at: Date.now(), site: site, date: live.date, shift: live.shift, crew: crewFor(live.date, live.shift),
        board: board, section: section, area: ROSTER_AREA[board + '|' + normName(section)] || '', staffed: s, planned: p });
      changed = true;
    });
    if (!changed) return;
    if (log.length > ROSTER_LOG_MAX) log = log.slice(log.length - ROSTER_LOG_MAX);
    gSet(ROSTER_LOG_KEY, log);
  }
  function bootRoster() {
    var pending = null;
    function schedule() { clearTimeout(pending); pending = setTimeout(rosterCapture, 800); }
    if (window.MutationObserver) new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true, characterData: true });
    schedule();
    setInterval(rosterCapture, 60000);
  }

  /* ==================== storage (IndexedDB on count-portal) ==================== */
  var DB_NAME = 'piles-ledger', dbPromise = null;
  function db() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var open = indexedDB.open(DB_NAME, 2);
      open.onupgradeneeded = function () {
        var d = open.result;
        ['reports|key', 'days|date', 'staffing|key', 'staffDays|date'].forEach(function (spec) {
          var parts = spec.split('|');
          if (!d.objectStoreNames.contains(parts[0])) d.createObjectStore(parts[0], { keyPath: parts[1] });
        });
      };
      open.onsuccess = function () { resolve(open.result); };
      open.onerror = function () { reject(open.error); };
    });
    return dbPromise;
  }
  function tx(store, mode, work) {
    return db().then(function (d) {
      return new Promise(function (resolve, reject) {
        var t = d.transaction(store, mode), result;
        t.oncomplete = function () { resolve(result); };
        t.onerror = t.onabort = function () { reject(t.error || new Error('Storage failed')); };
        result = work(t.objectStore(store));
      });
    });
  }
  function getAll(store) {
    var out = { rows: [] };
    return tx(store, 'readonly', function (s) { s.getAll().onsuccess = function (e) { out.rows = e.target.result; }; })
      .then(function () { return out.rows; });
  }
  function getKeys(store) {
    var out = { keys: [] };
    return tx(store, 'readonly', function (s) { s.getAllKeys().onsuccess = function (e) { out.keys = e.target.result; }; })
      .then(function () { return out.keys; });
  }
  function putMany(store, rows) { return tx(store, 'readwrite', function (s) { rows.forEach(function (r) { s.put(r); }); }); }
  function clearAll() {
    return ['reports', 'days', 'staffing', 'staffDays'].reduce(function (p, store) {
      return p.then(function () { return tx(store, 'readwrite', function (s) { s.clear(); }); });
    }, Promise.resolve());
  }

  /* ==================== count-portal: read reports ==================== */
  function pilesBase() { var m = location.pathname.match(/^(.*\/icqa\/piles)(?:\/|$)/); return m ? m[1] : '/SITE1/icqa/piles'; }
  function siteName() { var m = pilesBase().match(/\/([A-Z0-9]{3,5})\/icqa\/piles$/i); return m ? m[1].toUpperCase() : ''; }
  function reportUrl(date, shift, n) {
    var u = new URL(location.origin + pilesBase() + '/report');
    u.searchParams.set('audit_date', date); u.searchParams.set('audit_number', String(n)); u.searchParams.set('audit_shift', shift);
    return u.href;
  }
  function signInPage(doc) { return !!doc.querySelector('input[type="password"]') || /sign.?in|log.?in/i.test(doc.title); }
  // Errors carry a kind: 'auth' stops the pull, 'rate' and 'transient' are retried more slowly.
  function pullError(message, kind) { var e = new Error(message); e.kind = kind; return e; }
  async function fetchText(url, signal, headers) {
    var controller = new AbortController(), timedOut = false;
    function cancel() { controller.abort(); }
    signal.addEventListener('abort', cancel, { once: true });
    var timer = setTimeout(function () { timedOut = true; controller.abort(); }, FETCH_TIMEOUT_MS);
    try {
      var r = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal, headers: headers || {} });
      if (r.status === 404 || r.status === 410) return null;
      if (r.status === 401 || r.status === 403) throw pullError('Sign in to Count Portal, then press Update again.', 'auth');
      if (r.status === 429) throw pullError('Count Portal is rate limiting. Wait a few minutes, then press Update again.', 'rate');
      if (r.status >= 500) throw pullError('Count Portal returned HTTP ' + r.status + '. Press Update again later.', 'transient');
      if (!r.ok) throw pullError('Count Portal returned HTTP ' + r.status + '. Press Update again later.', 'auth');
      if (new URL(r.url || url).pathname !== new URL(url).pathname) throw pullError('Sign in to Count Portal, then press Update again.', 'auth');
      return await r.text();
    } catch (e) {
      if (signal.aborted) throw pullError('Cancelled', 'cancel');
      if (timedOut) throw pullError('Count Portal took too long to answer. Press Update again.', 'transient');
      if (!e.kind) e.kind = e.name === 'TypeError' ? 'transient' : 'auth';   // TypeError = the network dropped
      throw e;
    } finally { clearTimeout(timer); signal.removeEventListener('abort', cancel); }
  }
  // Which reports count-portal lists for a date: ['Days|1', ...], or null when the list can't be read.
  async function listedReports(date, signal) {
    var u = new URL(location.origin + pilesBase() + '/available_reports');
    u.searchParams.set('audit_date', date);
    var js;
    try {
      js = await fetchText(u.href, signal, { Accept: 'text/javascript, application/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' });
    } catch (e) { if (e.kind !== 'transient') throw e; return null; }
    if (js === null) return null;
    var m = js.match(/\.html\(\s*"((?:[^"\\]|\\[\s\S])*)"\s*\)/);
    var html = m ? m[1].replace(/\\n/g, '\n').replace(/\\(["'\/\\])/g, '$1') : js;
    var doc = new DOMParser().parseFromString(html, 'text/html'), out = {};
    Array.prototype.forEach.call(doc.querySelectorAll('a[href*="piles/report"]'), function (a) {
      try {
        var q = new URL(a.getAttribute('href'), location.origin).searchParams;
        if (q.get('audit_date') !== date || !q.get('audit_number')) return;
        out[(/night/i.test(q.get('audit_shift') || '') ? 'Nights' : 'Days') + '|' + q.get('audit_number')] = true;
      } catch (e) { /* malformed link */ }
    });
    return Object.keys(out);
  }
  function expandTable(table) {
    var grid = [];
    Array.prototype.forEach.call(table.querySelectorAll('tr'), function (tr, r) {
      grid[r] = grid[r] || [];
      var c = 0;
      Array.prototype.forEach.call(tr.children, function (cell) {
        if (cell.tagName !== 'TD' && cell.tagName !== 'TH') return;
        while (grid[r][c] !== undefined) c++;
        var rs = parseInt(cell.getAttribute('rowspan') || '1', 10) || 1, cs = parseInt(cell.getAttribute('colspan') || '1', 10) || 1;
        var text = cell.textContent.replace(/\s+/g, ' ').trim();
        for (var i = 0; i < rs; i++) for (var j = 0; j < cs; j++) { grid[r + i] = grid[r + i] || []; grid[r + i][c + j] = text; }
        c += cs;
      });
    });
    return grid;
  }
  // One report → { total, areas: {area: total}, rows: [[area, location, total, psHc]], completed, countStart, countEnd, by }.
  function parseReport(doc) {
    var text = doc.body ? (doc.body.textContent || '') : '';
    var rows = [];
    Array.prototype.forEach.call(doc.querySelectorAll('table'), function (table) {
      var grid = expandTable(table), hr = -1;
      for (var r = 0; r < Math.min(grid.length, 12); r++) {
        if ((grid[r] || []).some(function (x) { return /physical (area|location)/i.test(x || ''); })) { hr = r; break; }
      }
      if (hr === -1) return;
      var head = grid[hr].map(normName);
      var iArea = head.indexOf('physicalarea'), iLoc = head.indexOf('physicallocation');
      if (iArea === -1 || iArea === iLoc) return;   // wrapper tables repeat the nested text in one cell
      var iAdj = head.indexOf('adjustedtotal'), iTotal = head.indexOf('total'), iHc = head.indexOf('pshc');
      if (iTotal === -1 && iAdj === -1) return;
      for (var rr = hr + 1; rr < grid.length; rr++) {
        var row = grid[rr];
        if (!row || !row[iArea] || /physical\s*(area|location)/i.test(row[iArea])) continue;
        var value = iAdj !== -1 && num(row[iAdj]) !== null ? num(row[iAdj]) : num(row[iTotal]);
        rows.push([row[iArea].trim(), iLoc !== -1 ? String(row[iLoc] || '').trim() : '', value, iHc !== -1 ? num(row[iHc]) : null]);
      }
    });
    // Area totals: an area subtotal row when the report has one, else the sum of its locations.
    var areas = {}, subtotals = {};
    rows.forEach(function (r) {
      if (r[2] === null) return;
      if (!r[1] || normName(r[1]) === normName(r[0])) subtotals[r[0]] = r[2];
      else areas[r[0]] = (areas[r[0]] || 0) + r[2];
    });
    Object.keys(subtotals).forEach(function (a) { areas[a] = subtotals[a]; });
    var locations = rows.filter(function (r) { return r[1] && normName(r[1]) !== normName(r[0]); });
    var stamps = Array.prototype.map.call(doc.querySelectorAll('img[data-title]'), function (img) { return img.getAttribute('data-title'); })
      .filter(function (s) { return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s); }).sort();
    var by = text.match(/Audit\s+Is\s+Complete\s+by\s+([A-Za-z0-9._-]+)/i);
    var total = Object.keys(areas).reduce(function (s, a) { return s + areas[a]; }, 0);
    return { total: Object.keys(areas).length ? total : null, areas: areas, rows: locations,
      completed: /Audit\s+Is\s+Complete\b|Audit\s+completed\s+at\b/i.test(text),
      countStart: stamps[0] || null, countEnd: stamps[stamps.length - 1] || null, by: by ? by[1] : null };
  }

  /* ==================== Roster staffing history ==================== */
  // Roster's Staffing History API, the one the Roster Unified Suite's Staffing Lookup reads:
  // every staffing move with associate, location, section, zone and start time. Each operational
  // day is read 06:00 → 05:59 and condensed to the distinct AAs per location per shift. Logins stay
  // in this browser (to count each AA once per area); the Excel export carries counts only.
  var ZR_HOST = 'https://roster.example.net', ZR_PARALLEL = 6, ZR_MAX_PAGES = 500, ZR_CHUNK_DAYS = 7, ZR_CHUNKS_AT_ONCE = 2;
  var zrPageSize = 1000;   // drops to 200 if Roster refuses big pages
  var ZR_SIGN_IN = 'Roster needs a sign-in: open roster.example.net in a tab once, then press Update again.';
  function zrAvailable() { return typeof GM_xmlhttpRequest === 'function' && !!siteName(); }
  // One request window covers up to a week of operational days: first 06:00 → day after last 05:59.
  function zrUrl(first, last, page) {
    var u = new URL(ZR_HOST + '/staffing-history/' + siteName().toLowerCase() + '/api/data/');
    u.searchParams.set('start_time', first + 'T06:00'); u.searchParams.set('end_time', isoAddDays(last, 1) + 'T05:59');
    u.searchParams.set('status', 'all'); u.searchParams.set('page_size', String(zrPageSize)); u.searchParams.set('page', String(page));
    return u.href;
  }
  function rosterJson(url, signal) {
    return new Promise(function (resolve, reject) {
      var settled = false, handle = null;
      function finish(fn, value) { if (settled) return; settled = true; signal.removeEventListener('abort', onAbort); fn(value); }
      function onAbort() { try { if (handle && handle.abort) handle.abort(); } catch (e) { /* already done */ } finish(reject, pullError('Cancelled', 'cancel')); }
      signal.addEventListener('abort', onAbort, { once: true });
      handle = GM_xmlhttpRequest({ method: 'GET', url: url, timeout: FETCH_TIMEOUT_MS, withCredentials: true,
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        onload: function (r) {
          var host = '';
          try { host = new URL(r.finalUrl || url).hostname; } catch (e) { /* keep empty */ }
          if (r.status === 404) return finish(resolve, { results: [] });
          if (r.status === 401 || r.status === 403 || (host && host !== 'roster.example.net')) return finish(reject, pullError(ZR_SIGN_IN, 'auth'));
          if (r.status === 429) return finish(reject, pullError('Roster is rate limiting.', 'rate'));
          if (!r.status || r.status >= 500) return finish(reject, pullError('Roster returned HTTP ' + r.status + '.', 'transient'));
          if (r.status >= 400) return finish(reject, pullError('Roster refused the request (HTTP ' + r.status + ').', 'bad'));
          var json;
          try { json = JSON.parse(r.responseText); } catch (e) { return finish(reject, pullError(ZR_SIGN_IN, 'auth')); }
          // Never record a day as "nobody staffed" because the answer looked different.
          if (!Array.isArray(json) && !(json && Array.isArray(json.results))) {
            return finish(reject, pullError('Roster answered in a format the Ledger does not recognise.', 'auth'));
          }
          finish(resolve, json);
        },
        onerror: function () { finish(reject, pullError('Could not reach Roster.', 'transient')); },
        ontimeout: function () { finish(reject, pullError('Roster took too long to answer.', 'transient')); } });
    });
  }
  var CT_PARTS = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  // Operational date and shift a staffing move belongs to: 06:00–18:29 Days, the rest Nights.
  function staffShiftOf(iso) {
    var t = Date.parse(iso);
    if (!isFinite(t)) return null;
    var p = {};
    CT_PARTS.formatToParts(new Date(t)).forEach(function (x) { p[x.type] = x.value; });
    var date = p.year + '-' + p.month + '-' + p.day, m = Number(p.hour) * 60 + Number(p.minute);
    if (m < 6 * 60) return { date: isoAddDays(date, -1), shift: 'Nights' };
    return { date: date, shift: m < 18 * 60 + 30 ? 'Days' : 'Nights' };
  }
  function txt(v) { return v === null || v === undefined ? '' : String(v).trim(); }
  function staffRowsFor(date, records) {
    var rows = {};
    records.forEach(function (r) {
      var when = staffShiftOf(r.start_time);
      if (!when || when.date !== date) return;      // moves started on another day are counted there
      var who = txt(r.associate);
      if (!who) return;
      var board = [txt(r.department || r.dept), txt(r.area)].filter(Boolean).join(' ');
      var row = { date: date, shift: when.shift, crew: crewFor(date, when.shift), board: board,
        loc: txt(r.location), sec: txt(r.section), zone: txt(r.zone) };
      var key = [date, when.shift, row.board, row.loc, row.sec, row.zone].join('|');
      var into = rows[key] = rows[key] || Object.assign({ key: key, who: [], moves: 0 }, row);
      into.moves++;
      if (into.who.indexOf(who) === -1) into.who.push(who);
    });
    return Object.keys(rows).map(function (k) { var r = rows[k]; r.aas = r.who.length; return r; });
  }

  /* ==================== pulling a range ==================== */
  // One request pool shared by every day: while one day's reports download, the next days'
  // report lists are already being read. The first request runs alone, so a signed-out
  // session costs one request. Rate limits halve the pool and wait; a dropped or slow
  // request is retried. Only a sign-in problem (or Cancel) stops the pull.
  function requestPool(signal, onWait, maxWidth) {
    maxWidth = maxWidth || PARALLEL;
    var width = 1, active = 0, waiting = [], ok = 0, failure = null;
    function next() { while (waiting.length && active < width && !failure) { active++; waiting.shift()(); } }
    function pause(ms) {
      return new Promise(function (resolve, reject) {
        var t = setTimeout(resolve, ms);
        signal.addEventListener('abort', function () { clearTimeout(t); reject(pullError('Cancelled', 'cancel')); }, { once: true });
      });
    }
    return {
      get width() { return width; },
      run: async function (task) {
        for (var attempt = 0; ; attempt++) {
          if (failure) throw failure;
          await new Promise(function (resolve) { waiting.push(resolve); next(); });
          try {
            var value = await task();
            ok++;
            // Full width once the site has answered; after a rate limit, earn it back one step per 25 successes.
            if (width < maxWidth && (ok === 1 || ok % 25 === 0)) width = ok === 1 ? maxWidth : width + 1;
            return value;
          } catch (e) {
            if (e.kind === 'bad') throw e;   // the caller adjusts the request; the pool stays usable
            if (e.kind === 'auth' || e.kind === 'cancel' || attempt >= RETRIES) { failure = failure || e; throw e; }
            if (e.kind === 'rate') width = Math.max(1, Math.floor(width / 2));
            var wait = e.kind === 'rate' ? 20000 * (attempt + 1) : 2000 * (attempt + 1);
            if (onWait) onWait(e.kind, wait);
            await pause(wait);
          } finally { active--; next(); }
        }
      }
    };
  }

  var job = null;
  // 'fast' reads each shift's SOS (count 1) and EOS (its last count) — all any view or forecast
  // uses — so about half the requests. 'all' also reads the counts in between (Excel detail).
  function detailMode() { return gGet('ledger-detail', 'fast') === 'all' ? 'all' : 'fast'; }
  async function pullRange(start, end, onTick) {
    if (job) return;
    var live = liveShift();
    if (end >= live.date) end = isoAddDays(live.date, -1);   // the live day belongs to PS Piles
    var mode = detailMode();
    job = { start: start, end: end, days: 0, dayTotal: 0, saved: 0, skipped: 0, missing: 0, error: null, waiting: null,
      staffDays: 0, staffTotal: 0, staffError: null, controller: new AbortController(), startedAt: Date.now() };
    var dates = [];
    for (var d = start; d <= end; d = isoAddDays(d, 1)) dates.push(d);
    job.dayTotal = dates.length;
    onTick();
    var signal = job.controller.signal, have = {}, days = {}, staffHave = {};
    (await getKeys('reports')).forEach(function (k) { have[k] = true; });
    (await getAll('days')).forEach(function (r) { days[r.date] = r; });
    (await getKeys('staffDays')).forEach(function (k) { staffHave[k] = true; });
    job.staffOn = zrAvailable();
    function pilesDone(date) {
      var k = days[date];
      if (!k || !k.listed) return false;
      if (k.done && (k.mode === 'all' || mode === 'fast')) return true;
      return k.listed.every(function (key) { return have[date + '|' + key]; });   // older saves, or "every count"
    }
    var pilesTodo = dates.filter(function (date) { return !pilesDone(date); });
    var staffTodo = job.staffOn ? dates.filter(function (date) { return !staffHave[date]; }) : [];
    job.days = dates.length - pilesTodo.length;
    job.staffTotal = staffTodo.length;
    onTick();
    var pool = requestPool(signal, function (kind, ms) {
      job.waiting = (kind === 'rate' ? 'Count Portal asked us to slow down' : 'A request dropped') + ', retrying in ' + Math.round(ms / 1000) + ' s';
      onTick();
    });
    // One report: null when it does not exist or holds no table.
    async function fetchReport(date, shift, n) {
      var html = await pool.run(function () { return fetchText(reportUrl(date, shift, n), signal); });
      job.waiting = null;
      if (html === null) return null;
      var doc = new DOMParser().parseFromString(html, 'text/html');
      if (signInPage(doc)) throw pullError('Sign in to Count Portal, then press Update again.', 'auth');
      var report = parseReport(doc);
      if (report.total === null) return null;
      return Object.assign({ key: date + '|' + shift + '|' + n, date: date, shift: shift, n: n,
        crew: crewFor(date, shift), site: siteName(), pulledAt: new Date().toISOString() }, report);
    }
    async function pullPilesDay(date) {
      var listed = await pool.run(function () { return listedReports(date, signal); });
      var counts = { Days: [], Nights: [] }, rows = [], tried = 0;
      if (listed) listed.forEach(function (k) { var p = k.split('|'); if (counts[p[0]]) counts[p[0]].push(Number(p[1])); });
      else ['Days', 'Nights'].forEach(function (sh) { for (var n = 1; n <= MAX_COUNT; n++) counts[sh].push(n); });
      async function get(shift, n) {
        if (have[date + '|' + shift + '|' + n]) { job.skipped++; return 'saved'; }
        tried++;
        var r = await fetchReport(date, shift, n);
        if (r) { rows.push(r); have[r.key] = true; }
        return r;
      }
      await Promise.all(['Days', 'Nights'].map(async function (shift) {
        var ns = counts[shift].sort(function (a, b) { return a - b; });
        if (!ns.length) return;
        if (mode === 'all') { await Promise.all(ns.map(function (n) { return get(shift, n); })); return; }
        // SOS and the top count together; if the top count is blank, step down until one has piles.
        var later = ns.filter(function (n) { return n > 1; }).reverse();
        var first = ns[0] === 1 ? get(shift, 1) : null;
        if (first) first.catch(function () { /* surfaced by the await below */ });
        for (var i = 0; i < later.length; i++) {
          var r = await get(shift, later[i]);
          if (r === 'saved' || (r && r.total > 0)) break;
        }
        await first;
      }));
      if (rows.length) await putMany('reports', rows);
      job.saved += rows.length; job.missing += tried - rows.length;
      // Marked done only once its reports are stored, so a cancel resumes cleanly.
      var record = { date: date, listed: listed || rows.map(function (r) { return r.shift + '|' + r.n; }), mode: mode, done: true,
        checkedAt: new Date().toISOString() };
      await putMany('days', [record]);
      days[date] = record;
      job.days++; onTick();
    }
    // Roster, in windows of up to a week of consecutive days, alongside the piles.
    var zrPool = requestPool(signal, null, ZR_PARALLEL);
    var chunks = [];
    staffTodo.forEach(function (date) {
      var c = chunks[chunks.length - 1];
      if (c && c.length < ZR_CHUNK_DAYS && isoAddDays(c[c.length - 1], 1) === date) c.push(date); else chunks.push([date]);
    });
    async function zrWindow(first, last) {
      var list = function (j) { return Array.isArray(j) ? j : j.results; };
      var head = await zrPool.run(function () { return rosterJson(zrUrl(first, last, 1), signal); });
      var records = list(head).slice(), pages = Math.min(Number(head.total_pages) || 1, ZR_MAX_PAGES), rest = [];
      for (var page = 2; page <= pages; page++) {
        rest.push((function (n) { return zrPool.run(function () { return rosterJson(zrUrl(first, last, n), signal); }); })(page));
      }
      (await Promise.all(rest)).forEach(function (j) { records = records.concat(list(j)); });
      return records;
    }
    async function pullStaffChunk(chunk) {
      var records;
      try { records = await zrWindow(chunk[0], chunk[chunk.length - 1]); }
      catch (e) {
        if (e.kind !== 'bad' || zrPageSize === 200) throw e;
        zrPageSize = 200;                                  // Roster wants smaller pages: ask again
        records = await zrWindow(chunk[0], chunk[chunk.length - 1]);
      }
      var rows = [], marks = [];
      chunk.forEach(function (date) {
        var dayRows = staffRowsFor(date, records);
        rows = rows.concat(dayRows);
        marks.push({ date: date, records: records.length, rows: dayRows.length, checkedAt: new Date().toISOString() });
      });
      if (rows.length) await putMany('staffing', rows);
      await putMany('staffDays', marks);
      chunk.forEach(function (date) { staffHave[date] = true; });
      job.staffDays += chunk.length; onTick();
    }
    var pilesAt = 0, staffAt = 0;
    async function pilesWorker() { while (pilesAt < pilesTodo.length && !signal.aborted) await pullPilesDay(pilesTodo[pilesAt++]); }
    async function staffWorker() {
      try { while (staffAt < chunks.length && !signal.aborted && job.staffOn) await pullStaffChunk(chunks[staffAt++]); }
      catch (e) {
        if (e.kind === 'cancel') return;
        job.staffOn = false; job.staffError = e.message;   // piles carry on without Roster
      }
    }
    async function piles() {
      // The first day runs alone (one request settles sign-in), then DAYS_AHEAD at once.
      if (pilesTodo.length) { pilesAt = 1; await pullPilesDay(pilesTodo[0]); }
      var workers = [];
      for (var w = 0; w < DAYS_AHEAD; w++) workers.push(pilesWorker());
      await Promise.all(workers);
    }
    async function staffing() {
      if (!chunks.length) return;
      staffAt = 1;
      try { await pullStaffChunk(chunks[0]); }
      catch (e) { if (e.kind !== 'cancel') { job.staffOn = false; job.staffError = e.message; } return; }
      var workers = [];
      for (var w = 0; w < ZR_CHUNKS_AT_ONCE; w++) workers.push(staffWorker());
      await Promise.all(workers);
    }
    try {
      await Promise.all([piles(), staffing()]);
    } catch (e) {
      job.controller.abort();
      if (e.kind !== 'cancel') job.error = e.message;
    }
    var done = job; job = null;
    return done;
  }

  /* ==================== analysis ==================== */
  // Shift records from the saved counts. SOS = count 1; EOS = the last later count with
  // piles in it (blank reports at the end of a shift are skipped). Cleared = SOS − EOS.
  function buildModel(reports) {
    var byShift = {};
    reports.forEach(function (r) { var k = r.date + '|' + r.shift; (byShift[k] = byShift[k] || []).push(r); });
    var shifts = Object.keys(byShift).map(function (k) {
      var counts = byShift[k].sort(function (a, b) { return a.n - b.n; });
      var first = counts[0], sos = first.n === 1 && first.total > 0 ? first : null;
      var later = counts.filter(function (c) { return c.n > 1 && c.total > 0; }), eos = later[later.length - 1] || null;
      var hcCounts = counts.map(function (c) {
        var vals = c.rows.map(function (r) { return r[3]; }).filter(function (v) { return v !== null && isFinite(v); });
        return vals.length ? vals.reduce(function (s, v) { return s + v; }, 0) : null;
      }).filter(function (v) { return v !== null; });
      var areaNames = {};
      [sos, eos].forEach(function (c) { if (c) Object.keys(c.areas).forEach(function (a) { areaNames[a] = true; }); });
      var areas = Object.keys(areaNames).sort().map(function (a) {
        var s = sos && sos.areas[a] !== undefined ? sos.areas[a] : null, e = eos && eos.areas[a] !== undefined ? eos.areas[a] : null;
        return { area: a, sos: s, eos: e, cleared: s !== null && e !== null ? s - e : null };
      });
      return { date: first.date, shift: first.shift, crew: crewFor(first.date, first.shift), weekday: DAY_NAMES[weekday(first.date)],
        month: first.date.slice(0, 7), counts: counts.length, sosCount: sos ? 1 : null, eosCount: eos ? eos.n : null,
        sos: sos ? sos.total : null, eos: eos ? eos.total : null,
        cleared: sos && eos ? sos.total - eos.total : null, complete: !!(sos && eos),
        psHc: hcCounts.length ? hcCounts.reduce(function (s, v) { return s + v; }, 0) / hcCounts.length : null,
        areas: areas, eosReport: eos, sosReport: sos };
    }).sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : (a.shift === 'Days' ? -1 : 1); });
    var index = {};
    shifts.forEach(function (s) { index[s.date + '|' + s.shift] = s; });
    var handoffs = [];
    shifts.forEach(function (s) {
      var next = s.shift === 'Days' ? index[s.date + '|Nights'] : index[isoAddDays(s.date, 1) + '|Days'];
      if (!next || !s.eosReport || !next.sosReport) return;
      var names = {};
      Object.keys(s.eosReport.areas).concat(Object.keys(next.sosReport.areas)).forEach(function (a) { names[a] = true; });
      var areas = Object.keys(names).sort().map(function (a) {
        var out = s.eosReport.areas[a], inn = next.sosReport.areas[a];
        return { area: a, out: out === undefined ? null : out, in: inn === undefined ? null : inn,
          delta: out === undefined || inn === undefined ? null : inn - out };
      });
      var delta = next.sos - s.eos;
      handoffs.push({ date: s.date, shift: s.shift, crew: s.crew, toDate: next.date, toShift: next.shift, toCrew: next.crew,
        eosCount: s.eosCount, eos: s.eos, sos: next.sos, delta: delta, level: gapLevel(delta), areas: areas });
    });
    return { shifts: shifts, handoffs: handoffs };
  }
  function inPeriod(row, period) { return period === 'all' || row.date.slice(0, period.length) === period; }
  function crewSummary(shifts) {
    return CREWS.map(function (code) {
      var done = shifts.filter(function (s) { return s.crew === code && s.complete; });
      var total = done.reduce(function (t, s) { return t + s.cleared; }, 0);
      var best = done.slice().sort(function (a, b) { return b.cleared - a.cleared; })[0] || null;
      var worst = done.slice().sort(function (a, b) { return a.cleared - b.cleared; })[0] || null;
      return { crew: code, shifts: done.length, total: total, avg: done.length ? total / done.length : null,
        avgSos: done.length ? done.reduce(function (t, s) { return t + s.sos; }, 0) / done.length : null,
        avgEos: done.length ? done.reduce(function (t, s) { return t + s.eos; }, 0) / done.length : null,
        cleared: done.filter(function (s) { return s.cleared > 0; }).length, best: best, worst: worst };
    });
  }
  function areaSummary(shifts) {
    var out = {};
    shifts.filter(function (s) { return s.complete; }).forEach(function (s) {
      s.areas.forEach(function (a) {
        if (a.cleared === null) return;
        var row = out[a.area] = out[a.area] || { area: a.area, shifts: 0, sos: 0, eos: 0, cleared: 0, grew: 0, grewBy: {} };
        row.shifts++; row.sos += a.sos; row.eos += a.eos; row.cleared += a.cleared;
        if (a.cleared < 0) { row.grew++; row.grewBy[s.crew] = (row.grewBy[s.crew] || 0) + 1; }
      });
    });
    return Object.keys(out).map(function (k) { return out[k]; }).sort(function (a, b) { return b.eos / b.shifts - a.eos / a.shifts; });
  }
  function monthsOf(shifts) {
    var m = {};
    shifts.forEach(function (s) { m[s.month] = true; });
    return Object.keys(m).sort();
  }

  /* ==================== outlook: what is likely next ==================== */
  // Tested on June–September 2026 counts before it shipped:
  // - The building's next-week EOS is best predicted by a recency-weighted average
  //   (3-day half-life). Weekday patterns and trend lines made it worse.
  // - An area whose 3-day level runs 25%+ above its 2-week level stayed above that
  //   2-week level the next week 78% of the time (47% for other areas). It usually
  //   eases off the peak, so its forecast blends 70% recent level, 30% 2-week level.
  // - How often an area grew did not predict anything, so it is not scored.
  // The Outlook re-runs these checks on the data saved here and shows the result.
  var SHORT_HL = 3, LONG_HL = 14, RISE = 0.25, MIN_MOVE = 100;
  function dayNum(iso) { var p = iso.split('-').map(Number); return Date.UTC(p[0], p[1] - 1, p[2]) / 86400000; }
  function slotOf(date, shift) { return weekday(date) + (shift === 'Nights' ? 'N' : 'D'); }
  function slotName(slot) { return DAY_NAMES[Number(slot[0])] + ' ' + (slot[1] === 'N' ? 'Nights' : 'Days'); }
  function mean(list) { return list.length ? list.reduce(function (s, v) { return s + v; }, 0) / list.length : null; }
  // Points carry t = day number (+0.5 for Nights), worked out once. Every older point
  // counts: cutting the faint tail shifted the 2-week level and the backtested results.
  function pointT(p) { if (p.t === undefined) p.t = dayNum(p.date) + (p.shift === 'Nights' ? 0.5 : 0); return p.t; }
  // Recency-weighted average of points [{ date, shift, value }] up to day `end`.
  function ewma(points, end, halfLife) {
    var n = 0, d = 0;
    for (var i = 0; i < points.length; i++) {
      var p = points[i], age = end - pointT(p);
      if (age < -0.6) continue;
      var w = Math.pow(0.5, Math.max(0, age) / halfLife); n += w * p.value; d += w;
    }
    return d ? n / d : null;
  }
  function areaSignal(points, end) {
    var past = 0;
    for (var i = 0; i < points.length; i++) if (pointT(points[i]) <= end + 0.5) past++;
    if (past < 8) return null;
    var short = ewma(points, end, SHORT_HL), long = ewma(points, end, LONG_HL);
    var move = short - long, ratio = long > 0 ? move / long : 0;
    var status = ratio >= RISE && move >= MIN_MOVE ? 'Rising' : ratio <= -RISE && -move >= MIN_MOVE ? 'Easing' : 'Steady';
    return { short: short, long: long, next: 0.7 * short + 0.3 * long, status: status, change: ratio };
  }
  // Replays the method on this browser's own data: each day of the last 8 weeks,
  // what it would have said, against what happened the following week.
  function replay(done, areaPoints, endDay) {
    var misses = [], rising = 0, held = 0;
    var eos = done.map(function (s) { return { date: s.date, shift: s.shift, value: s.eos, t: s.day + (s.shift === 'Nights' ? 0.5 : 0) }; });
    for (var cut = endDay - 63; cut <= endDay - 7; cut++) {
      var pastCount = 0, next = [];
      for (var i = 0; i < done.length; i++) {
        var d = done[i].day;
        if (d <= cut) pastCount++; else if (d <= cut + 7) next.push(done[i]);
      }
      if (pastCount < 14 || next.length < 6) continue;
      var guess = ewma(eos, cut, SHORT_HL);
      next.forEach(function (s) { misses.push(Math.abs(s.eos - guess)); });
      Object.keys(areaPoints).forEach(function (area) {
        var sig = areaSignal(areaPoints[area], cut);
        if (!sig || sig.status !== 'Rising') return;
        var after = areaPoints[area].filter(function (p) { return p.t > cut + 0.5 && p.t <= cut + 7.5; });
        if (after.length < 4) return;
        rising++;
        if (mean(after.map(function (p) { return p.value; })) > sig.long) held++;
      });
    }
    return { miss: misses.length ? mean(misses) : null, days: misses.length, rising: rising, held: held };
  }

  var OUTLOOK_DAYS = 150;   // the replay (63 days) plus six 2-week half-lives before it
  function buildOutlook(model) {
    var all = model.shifts.filter(function (s) { return s.complete; });
    if (all.length < 10) return null;
    var last = all[all.length - 1], end = dayNum(last.date);
    all.forEach(function (s) { if (s.day === undefined) s.day = dayNum(s.date); });
    var done = all.filter(function (s) { return end - s.day < OUTLOOK_DAYS; });
    var eosPoints = done.map(function (s) { return { date: s.date, shift: s.shift, value: s.eos }; });
    var nextEos = ewma(eosPoints, end, SHORT_HL), longEos = ewma(eosPoints, end, LONG_HL);
    var lastWeek = done.filter(function (s) { return end - dayNum(s.date) < 7; });
    var areaPoints = {};
    done.forEach(function (s) {
      s.areas.forEach(function (a) {
        if (a.eos === null) return;
        (areaPoints[a.area] = areaPoints[a.area] || []).push({ date: s.date, shift: s.shift, crew: s.crew, value: a.eos, cleared: a.cleared });
      });
    });
    var areas = Object.keys(areaPoints).map(function (area) {
      var pts = areaPoints[area];
      if (end - dayNum(pts[pts.length - 1].date) > 7) return null;          // area no longer counted
      var sig = areaSignal(pts, end);
      if (!sig) return null;
      // Where it tends to grow, over the last 8 weeks: a pattern to check, not a forecast.
      function worst(keyOf) {
        var g = {};
        pts.filter(function (p) { return end - dayNum(p.date) < 56 && p.cleared !== null; }).forEach(function (p) {
          var k = keyOf(p); g[k] = g[k] || { grew: 0, n: 0 }; g[k].n++; if (p.cleared < 0) g[k].grew++;
        });
        var best = Object.keys(g).filter(function (k) { return g[k].n >= 4 && g[k].grew / g[k].n >= 0.6; })
          .sort(function (a, b) { return g[b].grew / g[b].n - g[a].grew / g[a].n || g[b].n - g[a].n; })[0];
        return best ? { key: best, grew: g[best].grew, n: g[best].n } : null;
      }
      var slot = worst(function (p) { return slotOf(p.date, p.shift); }), crew = worst(function (p) { return p.crew; });
      var pattern = [];
      if (slot) pattern.push('grows on ' + slotName(slot.key) + ' (' + slot.grew + ' of ' + slot.n + ')');
      if (crew) pattern.push('grows on ' + CREW_NAME[crew.key] + ' shifts (' + crew.grew + ' of ' + crew.n + ')');
      return Object.assign({ area: area, pattern: pattern }, sig);
    }).filter(Boolean).sort(function (a, b) {
      var rank = { Rising: 0, Steady: 1, Easing: 2 };
      return rank[a.status] - rank[b.status] || b.change - a.change;
    });

    // Locations climbing, same rule as areas.
    var locPoints = {};
    done.filter(function (s) { return end - dayNum(s.date) < 56 && s.eosReport; }).forEach(function (s) {
      s.eosReport.rows.forEach(function (r) {
        if (r[2] === null) return;
        var k = r[0] + '|' + r[1];
        (locPoints[k] = locPoints[k] || []).push({ date: s.date, shift: s.shift, value: r[2] });
      });
    });
    var climbing = Object.keys(locPoints).map(function (k) {
      var sig = areaSignal(locPoints[k], end);
      if (!sig || sig.status !== 'Rising' || sig.short < 150) return null;
      var parts = k.split('|');
      return { area: parts[0], location: parts.slice(1).join('|'), short: sig.short, long: sig.long, change: sig.change };
    }).filter(Boolean).sort(function (a, b) { return (b.short - b.long) - (a.short - a.long); }).slice(0, 10);

    // Same time last year (364 days keeps the weekday): did the next 4 weeks rise or fall?
    var ly = end - 364, yoy = null;
    var lyBefore = all.filter(function (s) { return s.day > ly - 28 && s.day <= ly; });
    var lyAfter = all.filter(function (s) { return s.day > ly && s.day <= ly + 28; });
    if (lyBefore.length >= 10 && lyAfter.length >= 10) {
      var b0 = mean(lyBefore.map(function (s) { return s.eos; })), a0 = mean(lyAfter.map(function (s) { return s.eos; }));
      yoy = { before: b0, after: a0, change: (a0 - b0) / Math.max(b0, 1), from: isoAddDays(last.date, -364) };
    }
    return { endDate: last.date, endShift: last.shift, lastWeek: mean(lastWeek.map(function (s) { return s.eos; })),
      next: nextEos, long: longEos, areas: areas, climbing: climbing, yoy: yoy, check: replay(done, areaPoints, end) };
  }

  /* ==================== staffing model ==================== */
  // Roster locations → piles areas, by name. Locations that match nothing are still listed in Areas.
  var ZR_AREA_RULES = [[/amnesty|main\s*ave/, 'Main Avenue'], [/\batac\b/, 'ATAC'], [/jackpot|\bjp\b/, 'Jackpot'],
    [/\bnpc\b/, 'NPC'], [/rpnd/, 'RPND'], [/mansort/, 'Mansort'], [/\buis\b/, 'UIS'], [/robotic|\brwc\b/, 'Robotic Work Cells'],
    [/fluid|\bobd\b|outbound\s*dock|transfer\s*out|\beol\b/, 'Transfer Out'], [/\bibd\b|inbound\s*dock|ib\s*dock/, 'Inbound Dock']];
  function zrText(r) { return [r.board, r.loc, r.sec, r.zone].join(' ').toLowerCase(); }
  function zrArea(r) {
    var t = zrText(r);
    for (var i = 0; i < ZR_AREA_RULES.length; i++) if (ZR_AREA_RULES[i][0].test(t)) return ZR_AREA_RULES[i][1];
    return '';
  }
  function zrIsPs(r) { return /problem\s*solve|problemsolve|\bps\b|jackpot|\bjp\b|amnesty/.test(zrText(r)); }
  // Distinct AAs per shift and piles area (PS roles, and everyone), plus a per-location summary.
  function buildStaffing(rows, staffDays) {
    var byKey = {}, locs = {}, dated = {};
    staffDays.forEach(function (d) { if (d.records) dated[d.date] = true; });
    rows.forEach(function (r) {
      var area = zrArea(r), ps = zrIsPs(r), shiftKey = r.date + '|' + r.shift;
      if (area) {
        var e = byKey[shiftKey + '|' + area] = byKey[shiftKey + '|' + area] || { ps: {}, all: {} };
        r.who.forEach(function (w) { e.all[w] = 1; if (ps) e.ps[w] = 1; });
      }
      var lk = [r.board, r.loc, r.sec, r.zone].join('|');
      var l = locs[lk] = locs[lk] || { board: r.board, loc: r.loc, sec: r.sec, zone: r.zone, area: area, ps: ps, shifts: {}, aas: 0 };
      l.shifts[shiftKey] = 1; l.aas += r.aas;
    });
    var counts = {};
    Object.keys(byKey).forEach(function (k) { counts[k] = { ps: Object.keys(byKey[k].ps).length, all: Object.keys(byKey[k].all).length }; });
    var list = Object.keys(locs).map(function (k) {
      var l = locs[k], n = Object.keys(l.shifts).length;
      return Object.assign(l, { n: n, avg: l.aas / n });
    }).sort(function (a, b) { return b.avg - a.avg; });
    return { counts: counts, dated: dated, locs: list, has: Object.keys(dated).length > 0 };
  }
  // AAs on one shift in one area: 0 when Roster had that day but nobody was there; null without the day.
  function staffOn(staff, date, shift, area, kind) {
    if (!staff || !staff.dated[date]) return null;
    var c = staff.counts[date + '|' + shift + '|' + area];
    return c ? c[kind] : 0;
  }
  function shiftPsAAs(staff, s) {
    if (!staff || !staff.dated[s.date]) return null;
    return s.areas.reduce(function (t, a) { return t + (staffOn(staff, s.date, s.shift, a.area, 'ps') || 0); }, 0);
  }

  /* ==================== sharing: one file, imported in seconds ==================== */
  // Pull once, share the file (Teams, OneDrive, email), and everyone else imports it instead of
  // pulling. Logins are replaced by a one-way code, so AA counts stay exact without the logins.
  var PACK = 'piles-ledger-data';
  function anon(login) {
    var h = 0x811c9dc5;
    for (var i = 0; i < login.length; i++) { h ^= login.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return 'aa-' + h.toString(36);
  }
  async function gzip(text) {
    if (typeof CompressionStream !== 'function') return { blob: new Blob([text], { type: 'application/json' }), ext: '.json' };
    var stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
    return { blob: await new Response(stream).blob(), ext: '.json.gz' };
  }
  async function readPack(file) {
    var head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    if (head[0] === 0x1f && head[1] === 0x8b) {
      if (typeof DecompressionStream !== 'function') throw new Error('This browser cannot open .gz files.');
      return await new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).text();
    }
    return await file.text();
  }
  async function shareData() {
    if (!state.reports.length) { setStatus('Nothing to share yet. Press Update first.', true); return; }
    setStatus('Packing the data file…');
    await new Promise(function (resolve) { setTimeout(resolve, 30); });
    try {
      var staffing = (await getAll('staffing')).map(function (r) {
        return Object.assign({}, r, { who: r.who.map(function (w) { return /^aa-/.test(w) ? w : anon(w); }) });
      });
      var pack = { format: PACK, version: 1, site: siteName(), exportedAt: new Date().toISOString(), ledger: VERSION,
        reports: state.reports, days: await getAll('days'), staffing: staffing, staffDays: await getAll('staffDays') };
      var out = await gzip(JSON.stringify(pack));
      download('Piles-Ledger-data-' + (siteName() || 'site') + '-' + liveShift().date + out.ext, out.blob);
      setStatus('Data file saved (' + (out.blob.size / 1e6).toFixed(1) + ' MB). Others press Range → Import data to load it in seconds.');
    } catch (e) { setStatus('Could not pack the data: ' + e.message, true); }
  }
  async function importData(file) {
    if (job) { setStatus('Wait for the Update to finish, then import.', true); return; }
    setStatus('Reading ' + file.name + '…');
    try {
      var pack = JSON.parse(await readPack(file));
      if (!pack || pack.format !== PACK || !Array.isArray(pack.reports)) throw new Error('that is not a Piles Ledger data file');
      if (pack.site && siteName() && pack.site !== siteName()) throw new Error('the file is for ' + pack.site + ', this page is ' + siteName());
      var mine = {}, staffMine = {};
      (await getAll('days')).forEach(function (d) { mine[d.date] = d; });
      (await getKeys('staffDays')).forEach(function (k) { staffMine[k] = true; });
      // Keep whichever day record is more complete; never mix two sources' staffing for one day.
      var days = (pack.days || []).filter(function (d) { var m = mine[d.date]; return !m || (d.mode === 'all' && m.mode !== 'all') || (!m.done && d.done); });
      var staffDays = (pack.staffDays || []).filter(function (d) { return !staffMine[d.date]; });
      var takeStaff = {};
      staffDays.forEach(function (d) { takeStaff[d.date] = true; });
      var staffing = (pack.staffing || []).filter(function (r) { return takeStaff[r.date]; });
      await putMany('reports', pack.reports);
      await putMany('days', days);
      if (staffing.length) await putMany('staffing', staffing);
      if (staffDays.length) await putMany('staffDays', staffDays);
      await reload();
      setStatus('Imported ' + fmt(pack.reports.length) + ' counts and ' + staffDays.length + ' days of Roster staffing from ' +
        (pack.site || 'the file') + ' (shared ' + String(pack.exportedAt || '').slice(0, 10) + '). Update adds anything newer.');
    } catch (e) { setStatus('Import failed: ' + e.message, true); }
  }

  /* ==================== Excel ==================== */
  function workbookSheets(model, reports, roster, outlook, staffHistory) {
    var shiftRows = [['Date', 'Weekday', 'Shift', 'Crew', 'Month', 'Counts saved', 'SOS count', 'EOS count', 'SOS piles', 'EOS piles',
      'Net cleared', 'Complete', 'Avg PS HC (count-portal)']];
    model.shifts.forEach(function (s) {
      shiftRows.push([s.date, s.weekday, s.shift, s.crew, s.month, s.counts, s.sosCount, s.eosCount, s.sos, s.eos, s.cleared,
        s.complete ? 'Yes' : 'No', s.psHc === null ? null : Math.round(s.psHc * 10) / 10]);
    });
    var areaRows = [['Date', 'Shift', 'Crew', 'Month', 'Area', 'SOS', 'EOS', 'Net cleared']];
    model.shifts.forEach(function (s) {
      s.areas.forEach(function (a) { areaRows.push([s.date, s.shift, s.crew, s.month, a.area, a.sos, a.eos, a.cleared]); });
    });
    var handoffRows = [['Date', 'Shift', 'Crew', 'EOS count', 'EOS piles', 'Next date', 'Next shift', 'Next crew', 'Next SOS piles',
      'Change (SOS − EOS)', 'Level']];
    var handoffAreaRows = [['Date', 'Shift', 'Crew', 'Next crew', 'Area', 'EOS', 'Next SOS', 'Change']];
    model.handoffs.forEach(function (h) {
      handoffRows.push([h.date, h.shift, h.crew, h.eosCount, h.eos, h.toDate, h.toShift, h.toCrew, h.sos, h.delta, h.level]);
      h.areas.forEach(function (a) { handoffAreaRows.push([h.date, h.shift, h.crew, h.toCrew, a.area, a.out, a.in, a.delta]); });
    });
    var countRows = [['Date', 'Shift', 'Crew', 'Count', 'Area', 'Piles', 'Count start (CT)', 'Count end (CT)', 'Completed by']];
    var locationRows = [['Date', 'Shift', 'Crew', 'Count', 'Area', 'Location', 'Piles', 'PS HC']];
    reports.slice().sort(function (a, b) { return a.key < b.key ? -1 : 1; }).forEach(function (r) {
      Object.keys(r.areas).sort().forEach(function (a) { countRows.push([r.date, r.shift, r.crew, r.n, a, r.areas[a], r.countStart, r.countEnd, r.by]); });
      r.rows.forEach(function (l) { locationRows.push([r.date, r.shift, r.crew, r.n, l[0], l[1], l[2], l[3]]); });
    });
    var staffRows = [['Captured (CT)', 'Date', 'Shift', 'Crew', 'Site', 'Board', 'Section', 'Piles area', 'Staffed', 'Planned']];
    roster.forEach(function (z) {
      staffRows.push([new Date(z.at).toLocaleString('en-US', { timeZone: 'America/Chicago' }), z.date, z.shift, z.crew, z.site,
        z.board, z.section, z.area, z.staffed, z.planned]);
    });
    var historyRows = [['Date', 'Shift', 'Crew', 'Roster board', 'Location', 'Section', 'Zone', 'Piles area', 'PS role', 'AAs', 'Staffing moves']];
    (staffHistory || []).slice().sort(function (a, b) { return a.key < b.key ? -1 : 1; }).forEach(function (r) {
      historyRows.push([r.date, r.shift, r.crew, r.board, r.loc, r.sec, r.zone, zrArea(r), zrIsPs(r) ? 'Yes' : 'No', r.aas, r.moves]);
    });
    var outlookRows = [['As of', 'Area', 'Status', '2-week level (EOS)', 'Last 3 days (EOS)', 'Expected next week (EOS)', 'Change', 'Pattern to check']];
    if (outlook) {
      outlookRows.push([outlook.endDate + ' ' + outlook.endShift, 'Building', '', Math.round(outlook.long), Math.round(outlook.lastWeek),
        Math.round(outlook.next), null, '']);
      outlook.areas.forEach(function (a) {
        outlookRows.push([outlook.endDate + ' ' + outlook.endShift, a.area, a.status, Math.round(a.long), Math.round(a.short), Math.round(a.next),
          Math.round(a.change * 100) / 100, a.pattern.join('; ')]);
      });
    }
    var readme = [['Piles Ledger ' + VERSION], ['Exported ' + new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }) + ' CT'], [],
      ['Sheet', 'One row per'],
      ['Outlook', 'area: where its EOS is heading next week. Rising = last 3 days 25%+ and 100+ piles above its 2-week level.'],
      ['Shifts', 'shift. SOS = count 1; EOS = the last later count with piles in it. Net cleared = SOS − EOS (negative = piles added).'],
      ['Shift areas', 'shift and count-portal area, same SOS/EOS rule.'],
      ['Handoffs', 'shift change: this EOS → the next shift SOS. Level: orange 1,500+, yellow 3,000+, red 5,000+.'],
      ['Handoff areas', 'shift change and area.'],
      ['Counts', 'count and area, as count-portal reported it (adjusted total when shown).'],
      ['Locations', 'count and physical location, with the PS HC count-portal showed.'],
      ['Staffing history', 'shift and Roster location: distinct AAs staffed there (from Roster staffing history), mapped to a piles area by name.'],
      ['Live roster', 'Roster roster reading: logged on change and every 15 minutes while a roster page is open.'],
      [], ['Crews follow the split week: FH Sun–Tue, BH Thu–Sat, Wednesday alternating. Dates before the anchor assume the same rotation.']];
    return [['README', readme], ['Outlook', outlookRows], ['Shifts', shiftRows], ['Shift areas', areaRows], ['Handoffs', handoffRows],
      ['Handoff areas', handoffAreaRows], ['Counts', countRows], ['Locations', locationRows], ['Staffing history', historyRows], ['Live roster', staffRows]];
  }
  function download(name, blob) {
    var url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }
  function csv(rows) {
    return rows.map(function (r) { return r.map(function (v) {
      v = v === null || v === undefined ? '' : String(v);
      return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(','); }).join('\r\n');
  }
  // A plain (stored, uncompressed) ZIP: small enough to write by hand, opens everywhere.
  var CRC_TABLE = null;
  function crc32(bytes) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Uint32Array(256);
      for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_TABLE[n] = c >>> 0; }
    }
    var crc = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }
  function zipStore(files) {
    var enc = new TextEncoder(), parts = [], central = [], offset = 0;
    var now = new Date(), time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    var date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    function header(size) { return { buf: new Uint8Array(size), view: null }; }
    files.forEach(function (f) {
      var name = enc.encode(f.name), crc = crc32(f.data), h = header(30 + name.length), v = new DataView(h.buf.buffer);
      v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, 0x0800, true); v.setUint16(8, 0, true);
      v.setUint16(10, time, true); v.setUint16(12, date, true); v.setUint32(14, crc, true);
      v.setUint32(18, f.data.length, true); v.setUint32(22, f.data.length, true); v.setUint16(26, name.length, true);
      h.buf.set(name, 30);
      var c = header(46 + name.length), cv = new DataView(c.buf.buffer);
      cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true);
      cv.setUint16(12, time, true); cv.setUint16(14, date, true); cv.setUint32(16, crc, true);
      cv.setUint32(20, f.data.length, true); cv.setUint32(24, f.data.length, true); cv.setUint16(28, name.length, true);
      cv.setUint32(42, offset, true); c.buf.set(name, 46);
      parts.push(h.buf, f.data); central.push(c.buf);
      offset += h.buf.length + f.data.length;
    });
    var size = central.reduce(function (t, c) { return t + c.length; }, 0), end = new Uint8Array(22), ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true);
    ev.setUint32(12, size, true); ev.setUint32(16, offset, true);
    return new Blob(parts.concat(central, [end]), { type: 'application/zip' });
  }
  function exportWorkbook(sheets, stamp) {
    // Tampermonkey's @require leaves XLSX in this script's scope; a page script tag puts it on window.
    var xl = (typeof XLSX !== 'undefined' && XLSX) || window.XLSX;
    if (xl && xl.utils) {
      var book = xl.utils.book_new();
      sheets.forEach(function (s) {
        var ws = xl.utils.aoa_to_sheet(s[1]);
        if (s[0] !== 'README') ws['!autofilter'] = { ref: xl.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: 0, c: s[1][0].length - 1 } }) };
        xl.utils.book_append_sheet(book, ws, s[0]);
      });
      var out = xl.write(book, { bookType: 'xlsx', type: 'array', compression: true });
      download('Piles-Ledger-' + stamp + '.xlsx', new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      return 'xlsx';
    }
    // Excel library unavailable: every sheet as a CSV, in one .zip (one download, so browsers
    // do not block it as "multiple downloads"). Each CSV opens in Excel.
    var enc = new TextEncoder();
    download('Piles-Ledger-' + stamp + '-csv.zip', zipStore(sheets.map(function (s) {
      return { name: s[0].replace(/\s+/g, '-') + '.csv', data: enc.encode('﻿' + csv(s[1])) };
    })));
    return 'csv';
  }

  /* ==================== UI ==================== */
  // Three tabs. Outlook first: where piles are heading. Crews: who cleared what, and the
  // handoffs between them. Areas: where piles sit, with Roster staffing underneath.
  var host, root, state = { tab: 'outlook', period: 'all', reports: [], model: null, outlook: null, lastDay: null };
  var AUTO_GAP_DAYS = 31;    // opening the app fetches up to this many missing days by itself
  var CSS = [
    ':host { all:initial; }',
    '* { box-sizing:border-box; } [hidden] { display:none !important; }',
    '.app { position:fixed; left:3vw; top:3vh; width:94vw; height:94vh; min-width:340px; min-height:220px; z-index:2147483000;',
    '  display:flex; flex-direction:column; overflow:hidden; background:var(--bg); color:var(--ink);',
    '  border:1px solid var(--line); border-radius:12px; box-shadow:0 18px 60px rgba(0,0,0,.45); font:13px/1.45 "Inter",system-ui,sans-serif;',
    '  --bg:#f6f7f9; --card:#fff; --ink:#16202c; --muted:#5d6b7a; --line:#d5dbe3; --accent:#0b69c7; --good:#137a3d; --bad:#b3261e;',
    '  --warn:#8a5300; --bad-bg:#fde2e0; --good-bg:#dff3e6; --warn-bg:#fff1d6; --red:#fde2e0; --yellow:#fff3c4; --orange:#ffe2c7;',
    '  container-type:inline-size; }',
    '@media (prefers-color-scheme: dark) { .app { --bg:#111820; --card:#1b2633; --ink:#e7edf4; --muted:#9fb0c3; --line:#33475c;',
    '  --accent:#6cb2ff; --good:#7ddc9c; --bad:#f39b94; --warn:#f2c66d; --bad-bg:#4a1f1d; --good-bg:#183a26; --warn-bg:#433214;',
    '  --red:#4a1f1d; --yellow:#433a14; --orange:#4a3018; } }',
    '.top { display:flex; flex-wrap:wrap; gap:8px 10px; align-items:center; padding:12px 16px; border-bottom:1px solid var(--line);',
    '  cursor:move; user-select:none; touch-action:none; }',
    '.top h1 { margin:0; font-size:17px; } .top .meta { color:var(--muted); font-size:12px; flex:1 1 200px; }',
    '.top .mini { display:none; font-size:12px; font-weight:700; } .btn.icon { padding:6px 10px; min-width:34px; }',
    '.app[data-collapsed="true"] { height:auto !important; min-height:0; }',
    '.app[data-collapsed="true"] > :not(.top) { display:none !important; }',
    '.app[data-collapsed="true"] .top { border-bottom:0; } .app[data-collapsed="true"] .top .mini { display:inline; }',
    '.app[data-collapsed="true"] .top .meta { flex:0 1 auto; }',
    '.app[data-full="true"] { left:0 !important; top:0 !important; width:100vw !important; height:100vh !important; border-radius:0; }',
    '.app[data-full="true"] .top { cursor:default; }',
    '.grip { position:absolute; right:0; bottom:0; width:22px; height:22px; cursor:nwse-resize; touch-action:none; z-index:2;',
    '  background:linear-gradient(135deg, transparent 50%, var(--muted) 50%, var(--muted) 56%, transparent 56%, transparent 68%,',
    '  var(--muted) 68%, var(--muted) 74%, transparent 74%); opacity:.6; } .grip:hover { opacity:1; }',
    '.app[data-full="true"] .grip { display:none; }',
    'button, select, input { font:inherit; color:inherit; } select, input { background:var(--card); border:1px solid var(--line); border-radius:6px; padding:5px 7px; }',
    '.btn { border:1px solid var(--line); background:var(--card); border-radius:6px; padding:6px 11px; cursor:pointer; font-weight:600; }',
    '.btn.primary { background:var(--accent); border-color:var(--accent); color:#fff; } .btn:disabled { opacity:.5; cursor:default; }',
    '.range { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:8px 16px; border-bottom:1px solid var(--line); color:var(--muted); }',
    '.range .data-row { display:flex; flex-wrap:wrap; gap:8px; margin-left:auto; }',
    '.status { padding:6px 16px; color:var(--muted); font-size:12px; border-bottom:1px solid var(--line); } .status.err { color:var(--bad); font-weight:600; }',
    '.status:empty { display:none; }',
    '.bar { height:4px; background:var(--line); } .bar span { display:block; height:100%; background:var(--accent); transition:width .3s; }',
    '.tabs { display:flex; gap:4px; padding:6px 16px 0; border-bottom:1px solid var(--line); }',
    '.tabs button { border:0; background:none; padding:7px 12px; border-bottom:2px solid transparent; cursor:pointer; font-weight:600; color:var(--muted); }',
    '.tabs button[aria-selected="true"] { color:var(--accent); border-color:var(--accent); }',
    '.body { flex:1; overflow:auto; padding:14px 16px 24px; }',
    '.filters { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:12px; color:var(--muted); }',
    '.cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(190px,1fr)); gap:10px; margin-bottom:14px; }',
    '.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px 12px; }',
    '.card h3 { margin:0 0 2px; font-size:12px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; }',
    '.card .big { font-size:22px; font-weight:750; font-variant-numeric:tabular-nums; } .card small { display:block; color:var(--muted); }',
    '.good { color:var(--good); } .bad { color:var(--bad); }',
    '.chip { display:inline-block; padding:1px 7px; border-radius:999px; font-size:11px; font-weight:700; }',
    '.chip[data-s="Rising"] { color:var(--bad); background:var(--bad-bg); } .chip[data-s="Easing"] { color:var(--good); background:var(--good-bg); }',
    '.chip[data-s="Steady"] { color:var(--muted); background:var(--bg); border:1px solid var(--line); }',
    'h2 { font-size:14px; margin:18px 0 6px; } p.note { color:var(--muted); font-size:12px; margin:6px 0 10px; }',
    '.tablewrap { overflow:auto; border:1px solid var(--line); border-radius:8px; background:var(--card); }',
    'table { border-collapse:collapse; width:100%; font-variant-numeric:tabular-nums; }',
    'th, td { padding:6px 9px; border-bottom:1px solid var(--line); text-align:right; white-space:nowrap; }',
    'th:first-child, td:first-child, td.l, th.l { text-align:left; } td.why { text-align:left; white-space:normal; min-width:200px; color:var(--muted); }',
    'th { position:sticky; top:0; background:var(--card); font-size:12px; color:var(--muted); }',
    'tr[data-level="red"] td { background:var(--red); } tr[data-level="yellow"] td { background:var(--yellow); }',
    '.empty { color:var(--muted); padding:30px 0; text-align:center; }',
    'td.cell2 small { display:block; color:var(--muted); font-size:11px; font-weight:400; }',
    '@container (max-width:600px) { th, td { padding:5px 6px; font-size:12px; } td.why { min-width:150px; } }'
  ].join('\n');

  function $(id) { return root.getElementById(id); }
  function defaultRange() {
    var y = Number(liveShift().date.slice(0, 4));
    return { start: (y - 1) + '-10-01', end: isoAddDays(liveShift().date, -1) };
  }
  function build() {
    host = document.createElement('div');
    host.id = 'piles-ledger-host';
    document.body.appendChild(host);
    root = host.attachShadow({ mode: 'open' });
    var y = Number(liveShift().date.slice(0, 4));
    root.innerHTML = '<style>' + CSS + '</style><div class="app" role="dialog" aria-label="Piles Ledger">' +
      '<div class="top" id="top" title="Drag to move · double-click to collapse"><h1>Piles Ledger</h1><span class="meta" id="coverage">Loading…</span>' +
      '<span class="mini" id="mini"></span>' +
      '<button class="btn primary" id="pull" type="button">Update</button><button class="btn" id="cancel" type="button" hidden>Cancel</button>' +
      '<button class="btn" id="export" type="button">Excel</button>' +
      '<button class="btn" id="rangeToggle" type="button" aria-expanded="false" title="Choose what Update pulls">Range</button>' +
      '<button class="btn icon" id="collapse" type="button" aria-expanded="true" aria-label="Collapse" title="Collapse">–</button>' +
      '<button class="btn icon" id="close" type="button" aria-label="Close">✕</button></div>' +
      '<div class="range" id="range" hidden><label>Update pulls <select id="year">' +
      '<option value="default">Oct ' + (y - 1) + ' → yesterday</option><option value="' + y + '">' + y + '</option><option value="' + (y - 1) + '">' + (y - 1) +
      '</option><option value="custom">Custom</option></select></label><input type="date" id="from" aria-label="From" hidden>' +
      '<input type="date" id="to" aria-label="To" hidden><label>Counts <select id="detail"><option value="fast">SOS &amp; EOS (fast)</option><option value="all">Every count</option></select></label>' +
      '<span>Saved days are skipped, so re-running is quick.</span>' +
      '<span class="data-row"><button class="btn" id="share" type="button" title="Save everything as one file others can import">Share data</button>' +
      '<button class="btn" id="importBtn" type="button" title="Load a Piles Ledger data file">Import data</button>' +
      '<input type="file" id="importFile" accept=".gz,.json,application/gzip,application/json" hidden>' +
      '<button class="btn" id="wipe" type="button" title="Delete every saved count from this browser">Clear saved counts</button></span></div>' +
      '<div class="bar" id="bar" hidden><span style="width:0"></span></div><div class="status" id="status" role="status" aria-live="polite"></div>' +
      '<div class="tabs" role="tablist">' + [['outlook', 'Outlook'], ['crews', 'Crews'], ['areas', 'Areas']].map(function (t) {
        return '<button type="button" role="tab" data-tab="' + t[0] + '" aria-selected="' + (t[0] === state.tab) + '">' + t[1] + '</button>'; }).join('') + '</div>' +
      '<div class="body" id="view"></div><div class="grip" id="grip" title="Drag to resize · double-click to reset"></div></div>';
    $('close').addEventListener('click', function () { host.hidden = true; });
    $('rangeToggle').addEventListener('click', function () {
      $('range').hidden = !$('range').hidden; $('rangeToggle').setAttribute('aria-expanded', String(!$('range').hidden)); });
    $('year').addEventListener('change', function () { var c = $('year').value === 'custom'; $('from').hidden = $('to').hidden = !c; });
    $('pull').addEventListener('click', function () { startPull(selectedRange()); });
    $('cancel').addEventListener('click', function () { if (job) job.controller.abort(); });
    $('export').addEventListener('click', doExport);
    $('detail').value = detailMode();
    $('detail').addEventListener('change', function () { gSet('ledger-detail', $('detail').value); });
    $('share').addEventListener('click', shareData);
    $('importBtn').addEventListener('click', function () { $('importFile').value = ''; $('importFile').click(); });
    $('importFile').addEventListener('change', function () { if ($('importFile').files[0]) importData($('importFile').files[0]); });
    $('wipe').addEventListener('click', async function () {
      if (job || !window.confirm('Delete every saved count from this browser? Roster readings and the window layout stay. Update pulls them again.')) return;
      await clearAll();
      state.period = 'all';
      await reload();
      setStatus('Saved counts cleared. Press Update to pull them again.');
    });
    root.querySelector('.tabs').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-tab]'); if (!b) return;
      state.tab = b.getAttribute('data-tab');
      Array.prototype.forEach.call(root.querySelectorAll('.tabs button'), function (x) { x.setAttribute('aria-selected', String(x === b)); });
      render();
    });
    $('view').addEventListener('change', function (e) { if (e.target.id === 'period') { state.period = e.target.value; render(); } });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && host && !host.hidden) host.hidden = true; });
    windowControls();
  }

  /* ---------- the window: move, resize, collapse; remembered between visits ---------- */
  var WINDOW_KEY = 'ledger-window', NARROW = 640, MIN_W = 340, MIN_H = 220;
  var win = null;
  function defaultWindow() {
    var w = Math.min(1180, window.innerWidth * 0.94), h = window.innerHeight * 0.94;
    return { x: (window.innerWidth - w) / 2, y: window.innerHeight * 0.03, w: w, h: h, collapsed: false };
  }
  // Keep the title bar on screen whatever the browser size does.
  function clampWindow(g) {
    var vw = window.innerWidth, vh = window.innerHeight;
    g.w = Math.max(MIN_W, Math.min(g.w, vw)); g.h = Math.max(MIN_H, Math.min(g.h, vh));
    g.x = Math.max(Math.min(0, vw - g.w), Math.min(g.x, vw - 120)); g.y = Math.max(0, Math.min(g.y, vh - 48));
    return g;
  }
  function applyWindow() {
    var app = root.querySelector('.app'), full = window.innerWidth < NARROW;
    app.setAttribute('data-full', String(full));
    app.setAttribute('data-collapsed', String(!!win.collapsed));
    if (!full) {
      clampWindow(win);
      app.style.left = Math.round(win.x) + 'px'; app.style.top = Math.round(win.y) + 'px';
      app.style.width = Math.round(win.w) + 'px'; app.style.height = Math.round(win.h) + 'px';
    }
    $('collapse').textContent = win.collapsed ? '▢' : '–';
    $('collapse').setAttribute('aria-expanded', String(!win.collapsed));
    $('collapse').setAttribute('aria-label', win.collapsed ? 'Expand' : 'Collapse');
    $('collapse').title = win.collapsed ? 'Expand' : 'Collapse';
  }
  function saveWindow() { gSet(WINDOW_KEY, { x: Math.round(win.x), y: Math.round(win.y), w: Math.round(win.w), h: Math.round(win.h), collapsed: !!win.collapsed }); }
  function toggleCollapsed() { win.collapsed = !win.collapsed; applyWindow(); saveWindow(); }
  // One pointer drag helper for both moving (title bar) and resizing (corner grip).
  function dragWith(handle, onMove, skip) {
    handle.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || window.innerWidth < NARROW || (skip && skip(e))) return;
      e.preventDefault();
      var start = { x: e.clientX, y: e.clientY, g: Object.assign({}, win) };
      handle.setPointerCapture(e.pointerId);
      var frame = 0, last = null;
      // One layout per screen frame, however many pointer events arrive.
      function move(ev) {
        last = ev;
        if (frame) return;
        frame = requestAnimationFrame(function () { frame = 0; onMove(last.clientX - start.x, last.clientY - start.y, start.g); applyWindow(); });
      }
      function up() {
        if (frame) { cancelAnimationFrame(frame); frame = 0; if (last) { onMove(last.clientX - start.x, last.clientY - start.y, start.g); applyWindow(); } }
        handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); handle.removeEventListener('pointercancel', up);
        saveWindow();
      }
      handle.addEventListener('pointermove', move); handle.addEventListener('pointerup', up); handle.addEventListener('pointercancel', up);
    });
  }
  function windowControls() {
    var saved = gGet(WINDOW_KEY, null);
    win = saved && isFinite(saved.x) && isFinite(saved.w) ? Object.assign(defaultWindow(), saved) : defaultWindow();
    applyWindow();
    var interactive = function (e) { return !!e.target.closest('button, select, input, a, label'); };
    dragWith($('top'), function (dx, dy, g) { win.x = g.x + dx; win.y = g.y + dy; }, interactive);
    dragWith($('grip'), function (dx, dy, g) { win.w = g.w + dx; win.h = g.h + dy; });
    $('top').addEventListener('dblclick', function (e) { if (!interactive(e)) toggleCollapsed(); });
    $('grip').addEventListener('dblclick', function () { var d = defaultWindow(); win.x = d.x; win.y = d.y; win.w = d.w; win.h = d.h; applyWindow(); saveWindow(); });
    $('collapse').addEventListener('click', toggleCollapsed);
    window.addEventListener('resize', function () { if (host && !host.hidden) applyWindow(); });
  }
  function selectedRange() {
    var v = $('year').value;
    if (v === 'custom') return { start: $('from').value, end: $('to').value };
    if (v === 'default') return defaultRange();
    return { start: v + '-01-01', end: v + '-12-31' };
  }
  async function reload() {
    state.reports = await getAll('reports');
    var days = await getAll('days');
    state.lastDay = days.map(function (d) { return d.date; }).sort().pop() || null;
    state.model = buildModel(state.reports);
    state.outlook = buildOutlook(state.model);
    state.staffRows = await getAll('staffing');
    state.staff = buildStaffing(state.staffRows, await getAll('staffDays'));
    var dates = state.reports.map(function (r) { return r.date; }).sort();
    $('coverage').textContent = state.reports.length ? dates[0] + ' → ' + dates[dates.length - 1] + ' · ' +
      fmt(state.model.shifts.filter(function (s) { return s.complete; }).length) + ' shifts' : 'Nothing saved yet';
    var rising = state.outlook ? state.outlook.areas.filter(function (a) { return a.status === 'Rising'; }) : [];
    $('mini').textContent = !state.outlook ? '' : rising.length ? '⚑ Rising: ' + rising.map(function (a) { return a.area; }).join(', ') : 'Nothing rising';
    $('mini').className = 'mini ' + (rising.length ? 'bad' : 'good');
    render();
  }
  // Keeps itself current: opening the app fetches the days missed since the last pull.
  async function open() {
    if (!host) build(); else host.hidden = false;
    try { await reload(); }
    catch (e) {
      // Private windows and some browser policies block IndexedDB; nothing can be saved then.
      $('coverage').textContent = 'Storage blocked';
      setStatus('This browser is blocking site storage (private window or a storage policy), so counts cannot be saved here. ' +
        'Use a normal window. (' + (e && e.message || e) + ')', true);
      $('pull').disabled = true;
      return;
    }
    if (job) return;
    var yesterday = isoAddDays(liveShift().date, -1);
    if (state.lastDay && state.lastDay < yesterday && dayNum(yesterday) - dayNum(state.lastDay) <= AUTO_GAP_DAYS) {
      startPull({ start: isoAddDays(state.lastDay, 1), end: yesterday });
    }
  }
  function periodSelect(months) {
    var years = {};
    months.forEach(function (m) { years[m.slice(0, 4)] = true; });
    var opts = [['all', 'All saved']].concat(Object.keys(years).sort().reverse().map(function (y) { return [y, y]; }),
      months.slice().reverse().map(function (m) { return [m, new Date(m + '-01T12:00:00Z').toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })]; }));
    if (!opts.some(function (o) { return o[0] === state.period; })) state.period = 'all';
    return '<div class="filters"><label>Period <select id="period">' + opts.map(function (o) {
      return '<option value="' + o[0] + '"' + (o[0] === state.period ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select></label></div>';
  }
  function table(head, rows, rowAttr) {
    return '<div class="tablewrap"><table><thead><tr>' + head.map(function (h) { return '<th>' + h + '</th>'; }).join('') + '</tr></thead><tbody>' +
      rows.map(function (r, i) { return '<tr' + (rowAttr ? rowAttr(i) : '') + '>' + r.join('') + '</tr>'; }).join('') + '</tbody></table></div>';
  }
  function td(v, cls) { return '<td' + (cls ? ' class="' + cls + '"' : '') + '>' + v + '</td>'; }
  function tone(n) { return n === null ? '' : n >= 0 ? 'good' : 'bad'; }
  function pct(n) { return (n > 0 ? '+' : '') + Math.round(n * 100) + '%'; }
  function render() {
    var view = $('view'), model = state.model;
    if (!model || !model.shifts.length) {
      view.innerHTML = '<div class="empty">Nothing saved yet. Press <b>Update</b> to pull everything since October ' +
        (Number(liveShift().date.slice(0, 4)) - 1) + '.<br>It takes a while the first time; you can cancel and carry on later.</div>';
      return;
    }
    if (state.tab === 'outlook') view.innerHTML = outlookView(state.outlook);
    else {
      var shifts = model.shifts.filter(function (s) { return inPeriod(s, state.period); });
      var head = periodSelect(monthsOf(model.shifts));
      view.innerHTML = head + (state.tab === 'crews' ? crewsView(shifts, model.handoffs.filter(function (h) { return inPeriod(h, state.period); })) : areasView(shifts));
    }
  }
  function outlookView(o) {
    if (!o) return '<div class="empty">The Outlook needs about two weeks of complete shifts. Press <b>Update</b>.</div>';
    var rising = o.areas.filter(function (a) { return a.status === 'Rising'; });
    var dir = o.next - o.lastWeek;
    var h = '<p class="note">As of ' + esc(o.endDate + ' ' + o.endShift) + ' EOS. Expected = the average EOS for the coming week.</p><div class="cards">' +
      '<div class="card"><h3>Building next week</h3><div class="big">' + fmt(o.next) + '</div><small>expected avg EOS' +
      (o.check.miss ? ' · usually within ±' + fmt(o.check.miss) : '') + '</small><small class="' + (dir > 0 ? 'bad' : 'good') + '">' +
      (dir > 0 ? '▲ ' : '▼ ') + fmt(Math.abs(dir)) + ' vs last week (' + fmt(o.lastWeek) + ')</small></div>' +
      '<div class="card"><h3>Rising areas</h3><div class="big ' + (rising.length ? 'bad' : 'good') + '">' + rising.length + '</div><small>' +
      (rising.length ? rising.map(function (a) { return esc(a.area); }).join(' · ') : 'Nothing climbing right now') + '</small></div>' +
      '<div class="card"><h3>Same time last year</h3>' + (o.yoy ? '<div class="big ' + (o.yoy.change > 0 ? 'bad' : 'good') + '">' + pct(o.yoy.change) +
        '</div><small>building EOS over the 4 weeks after ' + esc(o.yoy.from) + '</small>' :
        '<div class="big">—</div><small>Pull last year (Range) to compare with this time last year</small>') + '</div></div>';
    var staff = state.staff, recent = state.model.shifts.filter(function (s) { return dayNum(o.endDate) - dayNum(s.date) < 14; });
    function psAvg(area) {
      var v = recent.map(function (s) { return staffOn(staff, s.date, s.shift, area, 'ps'); }).filter(function (x) { return x !== null; });
      return v.length ? mean(v) : null;
    }
    var showStaff = !!(staff && staff.has && recent.some(function (s) { return staff.dated[s.date]; }));
    h += '<h2>Areas next week</h2>' + table(['Area', 'Status', 'Expected', 'Last 3 days', '2-week level'].concat(showStaff ? ['PS AAs (2 wks)'] : [], ['Pattern to check']),
      o.areas.map(function (a) {
        return [td(esc(a.area)), td('<span class="chip" data-s="' + a.status + '">' + a.status + (a.status === 'Steady' ? '' : ' ' + pct(a.change)) + '</span>'),
          td('<b>' + fmt(a.next) + '</b>'), td(fmt(a.short)), td(fmt(a.long))].concat(showStaff ? [td(psAvg(a.area) === null ? '—' : psAvg(a.area).toFixed(1))] : [],
          [td(esc(a.pattern.join(' · ') || '—'), 'why')]);
      }));
    if (o.climbing.length) {
      h += '<h2>Locations climbing</h2>' + table(['Area', 'Location', '2-week level', 'Last 3 days', 'Change'], o.climbing.map(function (c) {
        return [td(esc(c.area)), td(esc(c.location), 'l'), td(fmt(c.long)), td(fmt(c.short)), td('<span class="bad">' + pct(c.change) + '</span>')];
      }));
    }
    var c = o.check;
    h += '<p class="note"><b>How sure is this?</b> Replayed on the data saved here: ' +
      (c.miss ? 'the building forecast missed by ±' + fmt(c.miss) + ' piles per shift on average (' + fmt(c.days) + ' shifts)' : 'not enough history to replay yet') +
      (c.rising ? '; areas flagged Rising stayed above their 2-week level the next week ' + c.held + ' of ' + c.rising + ' times (' +
        Math.round(c.held / c.rising * 100) + '%)' : '') + '. ' +
      'Rising = last 3 days 25%+ and 100+ piles above the 2-week level. Patterns are where an area grew on 60%+ of the last 8 weeks\' shifts; ' +
      'they are leads to check, not forecasts.</p>';
    return h;
  }
  function crewsView(shifts, handoffs) {
    var crews = crewSummary(shifts), done = shifts.filter(function (s) { return s.complete; });
    if (!done.length) return '<div class="empty">No complete shifts in this period.</div>';
    var total = done.reduce(function (t, s) { return t + s.cleared; }, 0);
    var ranked = crews.filter(function (c) { return c.shifts; }).sort(function (a, b) { return b.avg - a.avg; });
    var top = ranked[0], tied = ranked.filter(function (c) { return Math.abs(c.avg - top.avg) < 0.5; });
    var reds = handoffs.filter(function (x) { return x.level === 'red'; });
    var h = '<div class="cards"><div class="card"><h3>Building</h3><div class="big ' + tone(total) + '">' + signed(total) + '</div><small>net cleared · ' +
      done.length + ' shifts</small></div><div class="card"><h3>Best average</h3><div class="big">' +
      tied.map(function (c) { return esc(CREW_NAME[c.crew]); }).join(' / ') + '</div><small>' + signed(top.avg) + ' net cleared / shift</small></div>' +
      '<div class="card"><h3>Red handoffs</h3><div class="big ' + (reds.length ? 'bad' : 'good') + '">' + reds.length + '</div><small>EOS → next SOS gaps of 5,000+</small></div></div>';
    var staffed = !!(state.staff && state.staff.has);
    h += table(['Crew', 'Shifts', 'Net cleared', 'Avg / shift', 'Avg SOS', 'Avg EOS', 'Cleared on', 'Red handoffs out'].concat(staffed ? ['PS AAs / shift'] : []), crews.map(function (c) {
      var out = reds.filter(function (x) { return x.crew === c.crew; }).length;
      var ps = done.filter(function (s) { return s.crew === c.crew; }).map(function (s) { return shiftPsAAs(state.staff, s); }).filter(function (v) { return v !== null; });
      return [td(esc(CREW_NAME[c.crew])), td(c.shifts), td(signed(c.total), tone(c.total)), td('<b>' + signed(c.avg) + '</b>'), td(fmt(c.avgSos)), td(fmt(c.avgEos)),
        td(c.shifts ? Math.round(c.cleared / c.shifts * 100) + '%' : '—'), td(out || '—', out ? 'bad' : '')].concat(staffed ? [td(ps.length ? mean(ps).toFixed(1) : '—')] : []);
    }));
    // Month by month: each crew's average net cleared and average EOS; the month's best is marked.
    var months = monthsOf(done);
    if (months.length) {
      h += '<h2>Month by month</h2>' + table(['Month'].concat(CREWS.map(function (c) { return CREW_NAME[c]; }), ['Best avg / shift', 'Most cleared', 'Building avg EOS']),
        months.slice().reverse().map(function (m) {
          var inMonth = done.filter(function (s) { return s.month === m; });
          var stats = CREWS.map(function (c) {
            var l = inMonth.filter(function (s) { return s.crew === c; });
            return { crew: c, n: l.length, avg: l.length ? mean(l.map(function (s) { return s.cleared; })) : null,
              total: l.reduce(function (t, s) { return t + s.cleared; }, 0), eos: l.length ? mean(l.map(function (s) { return s.eos; })) : null };
          });
          var withData = stats.filter(function (x) { return x.n; });
          var topAvg = Math.max.apply(null, withData.map(function (x) { return x.avg; }));
          var bestAvg = withData.filter(function (x) { return Math.abs(x.avg - topAvg) < 0.5; });   // ties share the star
          var mostTotal = withData.slice().sort(function (a, b) { return b.total - a.total; })[0];
          return [td(m)].concat(stats.map(function (x) {
            if (!x.n) return td('—');
            var best = bestAvg.indexOf(x) !== -1;
            return td((best ? '<b>' : '') + signed(x.avg) + (best ? ' ★</b>' : '') + '<small>EOS ' + fmt(x.eos) + ' · ' + x.n +
              (x.n === 1 ? ' shift' : ' shifts') + '</small>', tone(x.avg) + ' cell2');
          }), [td(bestAvg.length ? '<b>' + bestAvg.map(function (x) { return esc(CREW_NAME[x.crew]); }).join(' / ') + '</b>' : '—'),
            td(mostTotal ? esc(CREW_NAME[mostTotal.crew]) + ' ' + signed(mostTotal.total) : '—'),
            td(fmt(mean(inMonth.map(function (s) { return s.eos; }))))]);
        }));
      h += '<p class="note">Each crew cell: average net cleared per shift (★ = best that month), its average EOS, and how many shifts it had. ' +
        'Most cleared = the biggest monthly total, which also rewards having more shifts.</p>';
    }
    var big = handoffs.filter(function (x) { return x.level === 'red' || x.level === 'yellow'; })
      .sort(function (a, b) { return Math.abs(b.delta) - Math.abs(a.delta); }).slice(0, 12);
    if (big.length) {
      h += '<h2>Biggest handoff gaps</h2>' + table(['Date', 'From', 'EOS', 'To', 'Next SOS', 'Gap', 'Areas that moved'], big.map(function (x) {
        var moves = x.areas.filter(function (a) { return a.delta; }).sort(function (a, b) { return Math.abs(b.delta) - Math.abs(a.delta); }).slice(0, 2)
          .map(function (a) { return esc(a.area) + ' ' + signed(a.delta); }).join(' · ');
        return [td(x.date), td(esc(CREW_NAME[x.crew])), td(fmt(x.eos)), td(esc(CREW_NAME[x.toCrew])), td(fmt(x.sos)), td('<b>' + signed(x.delta) + '</b>'), td(moves || '—', 'why')];
      }), function (i) { return ' data-level="' + big[i].level + '"'; });
      h += '<p class="note">A next SOS far above this EOS usually means a low EOS count (inflating that crew\'s clearance) or piles arriving between counts.</p>';
    }
    return h;
  }
  function areasView(shifts) {
    var areas = areaSummary(shifts);
    if (!areas.length) return '<div class="empty">No complete shifts in this period.</div>';
    var h = table(['Area', 'Avg SOS', 'Avg EOS', 'Avg net cleared', 'Grew on', 'Grew most on'], areas.map(function (a) {
      var crew = Object.keys(a.grewBy).sort(function (x, y) { return a.grewBy[y] - a.grewBy[x]; })[0];
      var v = a.cleared / a.shifts;
      return [td(esc(a.area)), td(fmt(a.sos / a.shifts)), td('<b>' + fmt(a.eos / a.shifts) + '</b>'), td(signed(v), tone(v)),
        td(Math.round(a.grew / a.shifts * 100) + '%'), td(crew ? esc(CREW_NAME[crew]) : '—')];
    }));
    var done = shifts.filter(function (s) { return s.complete; }), months = monthsOf(done);
    if (months.length > 1) {
      h += '<h2>Avg EOS by month</h2>' + table(['Area'].concat(months), areas.map(function (a) {
        return [td(esc(a.area))].concat(months.map(function (m) {
          var l = done.filter(function (s) { return s.month === m; }).map(function (s) {
            return s.areas.filter(function (x) { return x.area === a.area && x.eos !== null; })[0]; }).filter(Boolean);
          return td(l.length ? fmt(mean(l.map(function (x) { return x.eos; }))) : '—');
        }));
      }));
    }
    h += staffingHistoryView(done, areas);
    var log = gGet(ROSTER_LOG_KEY, []);
    if (Array.isArray(log) && log.length) {
      var latest = {};
      log.forEach(function (z) { if (z.area) latest[z.area] = z; });
      h += '<h2>Live roster readings</h2>' + table(['Area', 'Staffed', 'Planned', 'Read'], Object.keys(latest).sort().map(function (k) {
        var z = latest[k];
        return [td(esc(k)), td(z.staffed), td(z.planned === null ? '—' : z.planned), td(esc(z.date + ' ' + z.shift))];
      })) + '<p class="note">' + fmt(log.length) + ' readings from open Roster roster pages (Excel: Live roster sheet).</p>';
    }
    return h;
  }
  function staffingHistoryView(done, areas) {
    var st = state.staff, h = '<h2>Staffing history (Roster)</h2>';
    if (!st || !st.has) {
      return h + '<p class="note">' + (zrAvailable() ? 'No Roster history saved yet. Press <b>Update</b>: it reads Roster\'s staffing history for the same days as the piles. ' +
        'If Roster asks for a sign-in, open roster.example.net in a tab once, then Update again.' :
        'This copy of the script cannot reach Roster. Reinstall the latest Piles Ledger (it needs the Roster permission in its header).') + '</p>';
    }
    var staffedShifts = done.filter(function (s) { return st.dated[s.date]; });
    if (!staffedShifts.length) return h + '<p class="note">No Roster history for the shifts in this period.</p>';
    h += table(['Area', 'Shifts', 'PS AAs / shift', 'All AAs / shift', 'Avg net cleared', 'Cleared per PS AA'], areas.map(function (a) {
      var ps = 0, all = 0, cleared = 0, n = 0;
      staffedShifts.forEach(function (s) {
        var x = s.areas.filter(function (y) { return y.area === a.area && y.cleared !== null; })[0];
        if (!x) return;
        n++; cleared += x.cleared;
        ps += staffOn(st, s.date, s.shift, a.area, 'ps'); all += staffOn(st, s.date, s.shift, a.area, 'all');
      });
      return [td(esc(a.area)), td(n), td(n ? '<b>' + (ps / n).toFixed(1) + '</b>' : '—'), td(n ? (all / n).toFixed(1) : '—'),
        td(n ? signed(cleared / n) : '—', n ? tone(cleared) : ''), td(ps ? signed(cleared / ps) : '—')];
    }));
    var months = monthsOf(staffedShifts);
    if (months.length > 1) {
      h += '<h2>PS AAs per shift, by month</h2>' + table(['Area'].concat(months), areas.map(function (a) {
        return [td(esc(a.area))].concat(months.map(function (m) {
          var v = staffedShifts.filter(function (s) { return s.month === m; }).map(function (s) { return staffOn(st, s.date, s.shift, a.area, 'ps'); });
          return td(v.length ? mean(v).toFixed(1) : '—');
        }));
      }));
    }
    h += '<h2>Roster locations</h2>' + table(['Board', 'Location', 'Section', 'Zone', 'Piles area', 'PS', 'AAs / shift', 'Shifts'],
      st.locs.slice(0, 40).map(function (l) {
        return [td(esc(l.board || '—')), td(esc(l.loc || '—'), 'l'), td(esc(l.sec || '—'), 'l'), td(esc(l.zone || '—'), 'l'),
          td(l.area ? esc(l.area) : '<span class="bad">not matched</span>'), td(l.ps ? 'Yes' : '—'), td(l.avg.toFixed(1)), td(l.n)];
      }));
    h += '<p class="note">AAs = distinct associates staffed in that location during the shift. PS = the location is a Problem Solve, JP or Amnesty role. ' +
      'Roster locations are matched to piles areas by name; anything marked "not matched" is left out of the area numbers. ' +
      'Cleared per PS AA = net piles cleared ÷ PS AAs on the same shifts. Every row is in the Excel export (Staffing history sheet).</p>';
    return h;
  }
  function setStatus(text, error) { $('status').textContent = text || ''; $('status').className = 'status' + (error ? ' err' : ''); }
  function tick() {
    if (!job) return;
    // Repaint progress at most ten times a second; a year pull ticks thousands of times.
    var now = Date.now();
    if (now - (job.painted || 0) < 100 && job.days < job.dayTotal && !job.waiting) return;
    job.painted = now;
    var pctDone = job.dayTotal ? job.days / job.dayTotal * 100 : 0, elapsed = (Date.now() - job.startedAt) / 1000;
    var left = job.days > 2 ? Math.round(elapsed / job.days * (job.dayTotal - job.days) / 60) : null;
    $('bar').firstChild.style.width = pctDone.toFixed(1) + '%';
    setStatus(job.waiting ? job.waiting + '…' : 'Updating ' + job.start + ' → ' + job.end + ' · day ' + job.days + ' of ' + job.dayTotal + ' · ' +
      fmt(job.saved) + ' new counts' + (job.staffTotal ? ' · Roster ' + job.staffDays + ' of ' + job.staffTotal + ' days' : '') +
      (left !== null ? ' · about ' + left + ' min left' : ''));
  }
  async function startPull(range) {
    var start = range.start, end = range.end;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start || '') || !/^\d{4}-\d{2}-\d{2}$/.test(end || '') || start > end) { setStatus('Pick a valid From and To date.', true); return; }
    if (start >= liveShift().date) { setStatus('That range has not happened yet.', true); return; }
    $('pull').disabled = true; $('cancel').hidden = false; $('bar').hidden = false;
    var result = await pullRange(start, end, tick);
    $('pull').disabled = false; $('cancel').hidden = true; $('bar').hidden = true;
    if (!result) return;
    // Redraw first, so "Up to date" never sits above the old numbers.
    await reload();
    var summary = fmt(result.saved) + ' new counts over ' + result.days + ' of ' + result.dayTotal + ' days.' +
      (result.staffDays ? ' Roster staffing for ' + result.staffDays + ' days.' : '');
    var zr = result.staffError ? ' Roster staffing skipped: ' + result.staffError : '';
    if (result.error) setStatus(result.error + ' ' + summary + ' Update again to carry on.' + zr, true);
    else if (result.days < result.dayTotal) setStatus('Cancelled. ' + summary + ' Update again to carry on.' + zr);
    else setStatus((result.saved || result.staffDays ? 'Up to date. ' + summary : 'Up to date.') + zr, !!zr);
  }
  async function doExport() {
    if (!state.reports.length && !gGet(ROSTER_LOG_KEY, []).length) { setStatus('Nothing to export yet. Press Update first.', true); return; }
    $('export').disabled = true;
    setStatus('Building the Excel workbook…');
    await new Promise(function (resolve) { setTimeout(resolve, 30); });   // let the status paint before the heavy work
    try {
      var kind = exportWorkbook(workbookSheets(state.model || buildModel([]), state.reports, gGet(ROSTER_LOG_KEY, []), state.outlook, state.staffRows), liveShift().date);
      setStatus(kind === 'xlsx' ? 'Excel workbook downloaded.' : 'The Excel library could not load, so every sheet was saved as a CSV in one .zip instead.');
    } catch (e) { setStatus('Export failed: ' + e.message, true); }
    $('export').disabled = false;
  }
  function launcher() {
    var b = document.createElement('button');
    b.type = 'button'; b.id = 'piles-ledger-launcher'; b.textContent = 'Ledger'; b.title = 'Piles Ledger (Alt+L)';
    b.setAttribute('style', 'position:fixed;bottom:56px;left:12px;z-index:2147482000;background:#0b69c7;color:#fff;padding:8px 14px;border:none;' +
      'border-radius:6px;font:bold 12px/1.4 "Inter",Arial,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3);cursor:pointer');
    function toggle() { if (host && !host.hidden) host.hidden = true; else open(); }
    b.addEventListener('click', toggle);
    document.addEventListener('keydown', function (e) { if (e.altKey && (e.key === 'l' || e.key === 'L')) toggle(); });
    document.body.appendChild(b);
  }

  // Test hook: the pure pieces, so specs can check the numbers without a browser UI.
  window.__pilesLedger = { parseReport: parseReport, buildModel: buildModel, crewSummary: crewSummary, areaSummary: areaSummary,
    workbookSheets: workbookSheets, crewFor: crewFor,
    buildOutlook: buildOutlook, areaSignal: areaSignal, ewma: ewma,
    staffRowsFor: staffRowsFor, buildStaffing: buildStaffing, zrArea: zrArea, staffShiftOf: staffShiftOf,
    zipStore: zipStore };

  if (location.hostname === 'roster.example.net') bootRoster();
  else launcher();
})();
