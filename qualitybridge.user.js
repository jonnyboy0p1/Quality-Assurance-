// ==UserScript==
// @name         Quality Metrics Bridge (SITE1)
// @namespace    site1-quality
// @version      4.3.0
// @description  Quality Bridge: scrapes count-portal piles, QuickSight metrics, RoboMonitor TWMS Compliance, and pulls all four AppHub QMS reports (FRX/PPA/MR/EPP) in one shot — POSTs to local server.
// @match        http://127.0.0.1:4800/*
// @match        http://localhost:4800/*
// @match        https://count-portal.corp.example.com/SITE1/icqa/piles*
// @match        https://count-portal.corp.example.com/*/SITE1/icqa/piles*
// @match        https://us-east-1.quicksight.aws.example.com/sn/account/examplebi/dashboards/826bce54-5df5-4615-a447-d3f1c663be83*
// @match        https://us-east-1.quicksight.aws.example.com/sn/account/examplebi/dashboards/29b07588-3562-44c9-a2b0-1170b473043a*
// @match        https://us-east-1.quicksight.aws.example.com/sn/account/examplebi/apps/dcddbd4c-a356-4ce7-acbf-a709b250aa35*
// @match        https://americas.robomonitor.rom.robotics.example.org/d/uis-cosmos-uis-diverts*
// @match        https://quality-reports.apphub.example.org/*
// @downloadURL  http://127.0.0.1:4800/qualitybridge.user.js
// @updateURL    http://127.0.0.1:4800/qualitybridge.user.js
// @author       Jonathan Roa
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        GM_openInTab
// @connect      127.0.0.1
// @connect      localhost
// @connect      quality-reports.apphub.example.org
// @connect      apphub.example.org
// @run-at       document-idle
// ==/UserScript==

// Consolidated single script — the one file to install in Tampermonkey.
// Supersedes quality-bridge.user.js (v1.0.0) and the v2.2.0 backup; it is a
// union of all three. Sources: Piles report + landing-page auto-watcher,
// EPP / PPA / TWMS Compliance (QuickSight), and RoboMonitor UIS diverts.

(function () {
  'use strict';

  const BRIDGE_URL = 'http://127.0.0.1:4800/quality-bridge';
  const SCRAPE_INTERVAL = 30000;      // 30s between scrapes
  const AUDIT_POLL_INTERVAL = 60000;  // landing page: re-check for new counts every 60s
  const QS_LOAD_WAIT = 8000;          // QuickSight needs time to render
  const METRICS_BACKFILL_WAIT = 14000; // wait after changing QS filters
  const METRICS_BACKFILL_FROM = '2026-04-01';
  const METRICS_FIRST_WEEK = 14;       // Wk14 = week of 04/05
  const METRICS_SHIFTS = ['FHD', 'FHN', 'BHD', 'BHN'];
  const BF_VERSION = '3.4';
  const TWMS_PERIODS_URL = 'http://127.0.0.1:4800/twms-periods.js';
  let _twmsPeriods = null;
  const PILES_LANDING_URL = 'https://count-portal.corp.example.com/SITE1/icqa/piles?locale=en';
  const DAYS_COUNT_SLOTS = [1, 2, 3, 4, 5, 6];
  const NIGHTS_COUNT_SLOTS = [1, 2, 3, 4, 5, 6];

  // --- Utility ---
  function log(msg) {
    console.log(`[QualityBridge] ${msg}`);
  }

  function num(s) {
    if (s === null || s === undefined) return null;
    const m = String(s).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
  }

  function normName(s) {
    return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  /** Header cell → comparable key (strips icons/punctuation). */
  function normHeader(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function findMetricCol(head, names) {
    const norms = head.map(normHeader);
    for (const name of names) {
      const i = norms.indexOf(name);
      if (i !== -1) return i;
    }
    for (let i = 0; i < norms.length; i++) {
      const n = norms[i];
      if (!n) continue;
      for (const name of names) {
        if (n === name || n.startsWith(name)) return i;
      }
    }
    return -1;
  }

  /** Read a numeric grid cell; empty → 0 when the column exists. */
  function cellNum(row, idx) {
    if (idx < 0) return null;
    if (!row) return 0;
    const raw = row[idx];
    if (raw === undefined || raw === null || String(raw).trim() === '') return 0;
    const n = num(raw);
    return n === null ? 0 : n;
  }

  /**
   * Resolve Totes/Cases/Carts/Pallets columns by header name, then fall back to
   * the standard count-portal layout: Loc, Totes, Cases, Packages, Carts, Cages, Pallets…
   */
  function resolveMetricCols(head, idxLoc) {
    let idxTotes = findMetricCol(head, ['totes', 'tote']);
    let idxCases = findMetricCol(head, ['cases', 'case']);
    let idxCarts = findMetricCol(head, ['carts', 'cart']);
    let idxPallets = findMetricCol(head, ['pallets', 'pallet']);
    if (idxLoc !== -1) {
      const norms = head.map(normHeader);
      if (idxTotes === -1 && norms[idxLoc + 1] === 'totes') idxTotes = idxLoc + 1;
      if (idxCases === -1 && norms[idxLoc + 2] === 'cases') idxCases = idxLoc + 2;
      if (idxCarts === -1 && norms[idxLoc + 4] === 'carts') idxCarts = idxLoc + 4;
      if (idxPallets === -1 && norms[idxLoc + 6] === 'pallets') idxPallets = idxLoc + 6;
    }
    return { idxTotes, idxCases, idxCarts, idxPallets };
  }

  function normAuditShift(s) {
    return /night/i.test(String(s || '')) ? 'Nights' : 'Days';
  }

  function countSlotsForShift(shift) {
    return normAuditShift(shift) === 'Nights' ? NIGHTS_COUNT_SLOTS : DAYS_COUNT_SLOTS;
  }

  function detectSource() {
    if (window.__QB_FORCE_SOURCE) return window.__QB_FORCE_SOURCE; // test hook
    const url = location.href;
    if (url.includes('count-portal.corp.example.com') && url.includes('piles')) return 'piles';
    if (url.includes('826bce54-5df5-4615-a447-d3f1c663be83')) return 'epp';
    if (url.includes('29b07588-3562-44c9-a2b0-1170b473043a')) return 'ppa';
    if (url.includes('dcddbd4c-a356-4ce7-acbf-a709b250aa35')) return 'twms';
    if (url.includes('robomonitor') && url.includes('uis-diverts')) return 'twms';
    if (url.includes('quality-reports.apphub.example.org')) return 'apphub';
    return 'unknown';
  }

  function isRoboMonitorTwms() {
    return location.href.includes('robomonitor') && location.href.includes('uis-diverts');
  }

  /** SITE1 OPEX station → weight line (matches UIS divert groupings). */
  const TWMS_LINE_FOR = (function () {
    const m = {};
    for (let i = 1; i <= 25; i++) m['OPEX' + String(i).padStart(2, '0')] = '5lb';
    for (let i = 26; i <= 33; i++) m['OPEX' + String(i).padStart(2, '0')] = '20lb';
    ['OPEX35', 'OPEX36', 'OPEX37', 'OPEX38', 'OPEX39', 'OPEX40', 'OPEX41', 'OPEX42']
      .forEach(id => { m[id] = 'new20lb'; });
    m.OPEX34 = 'other';
    m.OPEX43 = 'other';
    return m;
  })();

  const TWMS_LINE_ORDER = ['5lb', '20lb', 'new20lb', 'other'];
  const TWMS_LINE_LABEL = { '5lb': '5lb', '20lb': '20lb', 'new20lb': 'New 20lb', 'other': 'Other' };
  const TWMS_TARGET = 90;

  function twmsLineFor(id) {
    return TWMS_LINE_FOR[id] || 'other';
  }

  function parseFirstNum(s) {
    if (!s) return null;
    const n = num(String(s).replace(/,/g, ''));
    return n === null ? null : n;
  }

  function parsePctToken(s) {
    if (!s) return null;
    const m = String(s).match(/(\d{1,3}(?:\.\d+)?)\s*%/);
    return m ? Number(m[1]) : null;
  }

  function findTwmsDataCol(headers, field) {
    const keyMap = {
      station: ['station'],
      manualSort: ['manualsort'],
      kickout: ['kickout'],
      totalSorted: ['totalsorted'],
      filteredKo: ['filteredko'],
      unfilteredKo: ['unfilteredko'],
      mheKo: ['mheko'],
      missedSorts: ['missedsorts', 'missedsort'],
      dimensionError: ['dimensionerror'],
      failedToDivert: ['failedtodivert'],
      gapError: ['gaperror'],
      laneUnavailable: ['laneunavailable'],
      notYetReached: ['notyetreached'],
      timeout: ['timeout']
    };
    const keys = keyMap[field] || [field];
    const norms = headers.map(normHeader);
    for (let i = 0; i < norms.length; i++) {
      if (keys.some(k => norms[i] === k || norms[i].includes(k))) return i;
    }
    return -1;
  }

  function cellAt(headers, cells, field) {
    const i = findTwmsDataCol(headers, field);
    return i >= 0 && cells[i] !== undefined ? cells[i] : '';
  }

  function parseTwmsStationRow(headers, cells) {
    const stationRaw = cellAt(headers, cells, 'station');
    const sm = String(stationRaw).match(/OPEX\s*(\d{1,2})/i);
    if (!sm) return null;
    const id = 'OPEX' + String(+sm[1]).padStart(2, '0');
    const pct = parsePctToken(cellAt(headers, cells, 'manualSort'));
    if (pct === null) return null;
    return {
      id,
      pct,
      kickoutPct: parsePctToken(cellAt(headers, cells, 'kickout')),
      totalSorted: parseFirstNum(cellAt(headers, cells, 'totalSorted')) || 0,
      filteredKo: parseFirstNum(cellAt(headers, cells, 'filteredKo')) || 0,
      unfilteredKo: parseFirstNum(cellAt(headers, cells, 'unfilteredKo')) || 0,
      mheKo: parseFirstNum(cellAt(headers, cells, 'mheKo')) || 0,
      missedSorts: parseFirstNum(cellAt(headers, cells, 'missedSorts')) || 0,
      dimensionError: parseFirstNum(cellAt(headers, cells, 'dimensionError')) || 0,
      failedToDivert: parseFirstNum(cellAt(headers, cells, 'failedToDivert')) || 0,
      gapError: parseFirstNum(cellAt(headers, cells, 'gapError')) || 0,
      laneUnavailable: parseFirstNum(cellAt(headers, cells, 'laneUnavailable')) || 0,
      notYetReached: parseFirstNum(cellAt(headers, cells, 'notYetReached')) || 0,
      timeout: parseFirstNum(cellAt(headers, cells, 'timeout')) || 0
    };
  }

  /** Parse QuickSight / Grafana station tables — uses **% Manual Sort** column only. */
  function normalizeTwmsTable(tbl) {
    let headers = (tbl.headers || []).slice();
    let rows = (tbl.rows || []).slice();
    if ((!headers.length || findTwmsDataCol(headers, 'manualSort') < 0) && rows.length) {
      const cand = rows[0];
      const norms = cand.map(normHeader);
      if (norms.some(n => n.includes('station')) && norms.some(n => n.includes('manualsort'))) {
        headers = cand;
        rows = rows.slice(1);
      }
    }
    return { headers, rows };
  }

  function parseTwmsStationTable(tables) {
    let best = [];
    (tables || []).forEach(tbl => {
      const { headers, rows } = normalizeTwmsTable(tbl);
      if (findTwmsDataCol(headers, 'station') < 0) return;
      if (findTwmsDataCol(headers, 'manualSort') < 0) return;
      const parsed = [];
      rows.forEach(cells => {
        const row = parseTwmsStationRow(headers, cells);
        if (row) parsed.push(row);
      });
      if (parsed.length > best.length) best = parsed;
    });
    return best;
  }

  /** Heatmap cells: one OPEX id + one % per tile (Manual Sort %, not kickout). */
  function parseTwmsHeatmapCells(scope) {
    const byId = {};
    const root = scope && scope.querySelectorAll ? scope : document.body;

    function add(id, pct) {
      if (!/^OPEX\d{2}$/.test(id)) return;
      if (pct < 0 || pct > 100) return;
      byId[id] = pct;
    }

    root.querySelectorAll(
      '[class*="heatmap"] *, [class*="Heatmap"] *, [data-testid*="Panel"] *'
    ).forEach(el => {
      const t = (el.innerText || '').trim();
      if (!/OPEX\d/i.test(t) || t.length > 40) return;
      const lines = t.split(/\n+/).map(s => s.trim()).filter(Boolean);
      if (lines.length >= 2) {
        const sm = lines[0].match(/OPEX(\d{1,2})/i);
        const pm = lines[1].match(/(\d{1,3}(?:\.\d+)?)\s*%/);
        if (sm && pm) add('OPEX' + String(+sm[1]).padStart(2, '0'), Number(pm[1]));
        return;
      }
      const sm = t.match(/OPEX(\d{1,2})/i);
      const pm = t.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
      if (sm && pm) add('OPEX' + String(+sm[1]).padStart(2, '0'), Number(pm[1]));
    });

    return Object.keys(byId).map(id => ({ id, pct: byId[id] }));
  }

  function sumField(stations, field) {
    return stations.reduce((s, x) => s + (x[field] || 0), 0);
  }

  function weightedManualSort(stations) {
    const active = stations.filter(s => (s.totalSorted || 0) > 0 && s.pct != null);
    if (!active.length) {
      const withPct = stations.filter(s => s.pct != null);
      return withPct.length ? avgPct(withPct) : null;
    }
    let num = 0;
    let den = 0;
    active.forEach(s => {
      num += s.pct * s.totalSorted;
      den += s.totalSorted;
    });
    return den > 0 ? num / den : null;
  }

  function computeGapTo90(stations) {
    return Math.round(stations.reduce((sum, s) => {
      const t = s.totalSorted || 0;
      if (t <= 0 || s.pct == null) return sum;
      const target = (TWMS_TARGET / 100) * t;
      const actual = (s.pct / 100) * t;
      return sum + Math.max(0, target - actual);
    }, 0));
  }

  function suggestRmeEscalation(s) {
    const ftd = s.failedToDivert || 0;
    const de = s.dimensionError || 0;
    const ge = s.gapError || 0;
    if (ftd >= 15 && de < ftd * 0.6) {
      return 'RME escalation (possible diverter malfunction — high Failed to Divert with low Dimension Error suggests mechanical arm may not be activating, verify on floor)';
    }
    if (ge >= 20 && ftd >= 15) {
      return 'RME escalation (possible belt/diverter sync issue — elevated Failed to Divert + Gap Error pattern suggests mechanical timing, confirm visually)';
    }
    return null;
  }

  function attachLine(stations) {
    return stations.map(s => ({ ...s, line: twmsLineFor(s.id) }))
      .sort((a, b) => a.pct - b.pct);
  }

  function buildTwmsReportFromRecords(records, meta) {
    meta = meta || {};
    const stations = attachLine(records);
    const scrapedLines = meta.scrapedLines || {};
    const lines = {};
    TWMS_LINE_ORDER.forEach(key => {
      const lineRecs = stations.filter(s => s.line === key);
      const scraped = { ...scrapedLines[key] };
      if (scraped.twmsPct == null) scraped.twmsPct = weightedManualSort(lineRecs);
      if (scraped.missedUnits == null) scraped.missedUnits = sumField(lineRecs, 'missedSorts') || null;
      if (scraped.gapUnits == null) scraped.gapUnits = computeGapTo90(lineRecs) || null;
      lines[key] = buildLineReport(stations, scraped, key);
    });

    const active = stations.filter(s => (s.totalSorted || 0) > 0 || s.pct > 0);
    const overallTwms = meta.overallTwms != null ? meta.overallTwms : weightedManualSort(stations);
    const missedUnits = meta.missedUnits != null ? meta.missedUnits :
      (sumField(stations, 'missedSorts') || null);
    const gapUnits = meta.gapUnits != null ? meta.gapUnits :
      (computeGapTo90(stations) || null);

    const overall = {
      twmsPct: overallTwms,
      missedUnits,
      gapUnits,
      gapPp: meta.gapPp != null ? meta.gapPp :
        (overallTwms != null ? Math.max(0, TWMS_TARGET - overallTwms) : null),
      stationsAt90: meta.stationsAt90 != null ? meta.stationsAt90 :
        active.filter(s => s.pct >= TWMS_TARGET).length,
      stationCount: meta.stationCount != null ? meta.stationCount : active.length,
      criticalCount: meta.criticalCount != null ? meta.criticalCount :
        active.filter(s => s.pct < 70).length
    };

    const report = {
      target: TWMS_TARGET,
      site: meta.site || 'SITE1',
      stationFilter: meta.stationFilter || 'All',
      range: meta.range || null,
      dataSource: meta.dataSource || 'unknown',
      overall,
      lines,
      stations,
      actions: {},
      slackText: ''
    };
    report.actions = buildTwmsActions(report);
    report.slackText = buildTwmsSlackText(report);
    return report;
  }

  function panelByTitle(panels, re) {
    return panels.find(p => re.test(p.title) || re.test(p.raw || ''));
  }

  function statFromPanel(panel) {
    if (!panel) return null;
    for (const v of panel.values || []) {
      const p = parsePctToken(v);
      if (p !== null) return p;
    }
    for (const v of panel.values || []) {
      const n = parseFirstNum(v);
      if (n !== null && n <= 100 && String(v).includes('%')) return n;
    }
    const rawPct = parsePctToken(panel.raw || '');
    if (rawPct !== null) return rawPct;
    for (const v of panel.values || []) {
      const n = parseFirstNum(v);
      if (n !== null) return n;
    }
    return null;
  }

  function intFromPanel(panel) {
    if (!panel) return null;
    for (const v of panel.values || []) {
      if (String(v).includes('%')) continue;
      const n = parseFirstNum(v);
      if (n !== null && n >= 0) return Math.round(n);
    }
    const m = (panel.raw || '').match(/([\d,]{2,})/);
    return m ? Math.round(parseFirstNum(m[1])) : null;
  }

  function sectionSlice(text, startRe, endRes) {
    const m = text.match(startRe);
    if (!m || m.index === undefined) return '';
    const start = m.index;
    let end = text.length;
    for (const er of endRes) {
      const em = text.slice(start + 1).match(er);
      if (em && em.index !== undefined) end = Math.min(end, start + 1 + em.index);
    }
    return text.slice(start, end);
  }

  function tabLinePct(text, key) {
    if (key === 'new20lb') {
      const m = text.match(/new\s*20\s*lb\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
      return m ? Number(m[1]) : null;
    }
    if (key === '20lb') {
      const re = /20\s*lb\s*(\d{1,3}(?:\.\d+)?)\s*%/gi;
      let m;
      while ((m = re.exec(text)) !== null) {
        const before = text.slice(Math.max(0, m.index - 4), m.index);
        if (/new\s*$/i.test(before)) continue;
        return Number(m[1]);
      }
      return null;
    }
    if (key === '5lb') {
      const m = text.match(/5\s*lb\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
      return m ? Number(m[1]) : null;
    }
    if (key === 'other') {
      const m = text.match(/other\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
      return m ? Number(m[1]) : null;
    }
    return null;
  }

  function parseLineKpisFromText(text, panels) {
    const out = {};
    const specs = [
      ['5lb', /5\s*lb\s*TWMS/i, [/20\s*lb\s*TWMS/i, /new\s*20\s*lb/i, /other\s*TWMS/i]],
      ['20lb', /20\s*lb\s*TWMS/i, [/new\s*20\s*lb/i, /other\s*TWMS/i, /5\s*lb\s*TWMS/i]],
      ['new20lb', /new\s*20\s*lb\s*TWMS/i, [/other\s*TWMS/i, /5\s*lb\s*TWMS/i]],
      ['other', /other\s*TWMS/i, [/5\s*lb\s*TWMS/i, /new\s*20\s*lb/i]]
    ];
    specs.forEach(([key, startRe, endRes]) => {
      const chunk = sectionSlice(text, startRe, endRes);
      const twmsPct = statFromPanel(panelByTitle(panels, startRe)) ||
        tabLinePct(text, key) ||
        (chunk.match(/TWMS%?\s*(\d{1,3}(?:\.\d+)?)\s*%/i) || [])[1];
      const missedM = chunk.match(/Missed\s*Units\s*([\d,]+)/i);
      const gapM = chunk.match(/Units\s*to\s*90%?\s*([\d,]+)/i);
      const critM = chunk.match(/Critical\s*([\d,]+)/i);
      const at90M = chunk.match(/Stations\s*(?:≥|>=)\s*90%?\s*([\d,]+)/i);
      out[key] = {
        twmsPct: twmsPct != null ? Number(twmsPct) : null,
        missedUnits: missedM ? parseFirstNum(missedM[1]) : null,
        gapUnits: gapM ? parseFirstNum(gapM[1]) : null,
        criticalCount: critM ? parseFirstNum(critM[1]) : null,
        stationsAt90: at90M ? parseFirstNum(at90M[1]) : null
      };
    });
    return out;
  }

  function avgPct(stations) {
    if (!stations.length) return null;
    return stations.reduce((s, x) => s + x.pct, 0) / stations.length;
  }

  function buildLineReport(stations, scrapedLine, key) {
    const lineStations = stations.filter(s => s.line === key);
    const critical = lineStations.filter(s => s.pct < 70);
    const below = lineStations.filter(s => s.pct >= 70 && s.pct < TWMS_TARGET);
    const atAbove = lineStations.filter(s => s.pct >= TWMS_TARGET);
    const sc = scrapedLine || {};
    return {
      key,
      label: TWMS_LINE_LABEL[key],
      twmsPct: sc.twmsPct != null ? sc.twmsPct : weightedManualSort(lineStations),
      missedUnits: sc.missedUnits,
      gapUnits: sc.gapUnits,
      stationCount: lineStations.length,
      criticalCount: sc.criticalCount != null ? sc.criticalCount : critical.length,
      belowTargetCount: below.length,
      atAboveCount: sc.stationsAt90 != null ? sc.stationsAt90 : atAbove.length,
      critical: critical.map(s => ({ id: s.id, pct: s.pct })),
      belowTarget: below.map(s => ({ id: s.id, pct: s.pct })),
      atAbove: atAbove.map(s => ({ id: s.id, pct: s.pct }))
    };
  }

  function buildTwmsSlackText(report) {
    const ct = new Date().toLocaleString('en-US', {
      timeZone: 'America/Chicago',
      month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: true
    });
    const o = report.overall;
    const mark = v => (v >= TWMS_TARGET ? '✅' : '❌');
    const fmt = v => (v == null ? '—' : (typeof v === 'number' ? v.toFixed(1) : v));
    const fmtInt = v => (v == null ? '—' : String(Math.round(v)));
    const lines = [];
    lines.push('📊 TWMS% Update — ' + ct);
    lines.push('');
    lines.push('Overall: ' + fmt(o.twmsPct) + '% ' + mark(o.twmsPct) + ' (Target: ' + TWMS_TARGET + '%)');
  const l = report.lines;
    lines.push('Lines: 5lb: ' + fmt(l['5lb'].twmsPct) + '% | 20lb: ' + fmt(l['20lb'].twmsPct) +
      '% | New 20lb: ' + fmt(l.new20lb.twmsPct) + '% | Other: ' + fmt(l.other.twmsPct) + '%');
    lines.push('Missed Units: ' + fmtInt(o.missedUnits));
    lines.push('Gap to Close: ' + fmtInt(o.gapUnits) + ' units');
    lines.push('');

    const sections = [
      ['5lb', '5LB'],
      ['20lb', '20LB'],
      ['new20lb', 'NEW 20LB']
    ];
    sections.forEach(([key, title]) => {
      const ln = l[key];
      lines.push('━━ ' + title + ' (' + ln.stationCount + ' stations) ━━');
      lines.push('Overall: ' + fmt(ln.twmsPct) + '% ' + mark(ln.twmsPct) + ' (Target: ' + TWMS_TARGET + '%)');
      if (ln.missedUnits != null) lines.push('Missed Units: ' + fmtInt(ln.missedUnits));
      if (ln.gapUnits != null) lines.push('Gap to Close: ' + fmtInt(ln.gapUnits) + ' units');
      lines.push('');
      lines.push('🔴 Critical (<70%):');
      if (ln.critical.length) {
        ln.critical.forEach(s => {
          lines.push('• 🔴 ' + s.id + ' → ' + s.pct.toFixed(1) + '%');
        });
      } else lines.push('• (none)');
      lines.push('');
      lines.push('🟡 Below Target: ' + ln.belowTargetCount + ' stations');
      lines.push('🟢 At/Above 90%: ' + ln.atAboveCount + ' stations');
      lines.push('');
    });
    return lines.join('\n').trim();
  }

  function buildTwmsActions(report) {
    const actions = {};
    const stations = report.stations || [];
    TWMS_LINE_ORDER.forEach(key => {
      const ln = report.lines[key];
      const list = [];
      if (ln.critical.length) {
        list.push({
          n: list.length + 1,
          text: 'Floor walk + coaching (critical stations <70%) → ' +
            ln.critical.map(s => s.id + ' (' + s.pct.toFixed(1) + '%)').join(', ')
        });
      }
      stations.filter(s => s.line === key && s.pct < 70).forEach(s => {
        const rme = suggestRmeEscalation(s);
        if (rme && !list.some(a => a.text.includes(s.id))) {
          list.push({ n: list.length + 1, text: rme + ' → ' + s.id });
        }
      });
      actions[key] = list;
    });
    return actions;
  }

  function getTwmsMet() {
    try { return GM_getValue('twms-met', 'true') !== 'false'; } catch (e) { return true; }
  }

  function twmsPeriodsApi() {
    return _twmsPeriods;
  }

  function loadTwmsPeriods(cb) {
    if (_twmsPeriods) return cb(_twmsPeriods);
    GM_xmlhttpRequest({
      method: 'GET',
      url: TWMS_PERIODS_URL,
      onload(r) {
        try {
          if (r.status !== 200) throw new Error('HTTP ' + r.status);
          const fn = new Function(r.responseText + '\nreturn TwmsPeriods;');
          _twmsPeriods = fn();
          cb(_twmsPeriods);
        } catch (e) {
          log('twms-periods load failed: ' + e.message);
          cb(null);
        }
      },
      onerror() {
        log('twms-periods server offline — start node server.js for auto period URLs');
        cb(null);
      }
    });
  }

  function attachTwmsPeriod(data) {
    const TP = twmsPeriodsApi();
    if (!TP || !data) return data;
    const period = TP.resolveTwmsPeriod(Date.now(), getTwmsMet());
    data.period = period;
    data.periodKey = TP.periodStoreKey(period);
    data.met = getTwmsMet();
    if (data.twmsReport) {
      data.twmsReport.period = period;
      data.twmsReport.periodKey = data.periodKey;
    }
    return data;
  }

  /** Auto-set RoboMonitor Grafana from/to for the active P1/P2/P3 window. */
  function ensureRoboMonitorPeriodUrl() {
    const TP = twmsPeriodsApi();
    if (!TP) return { ok: false, reason: 'no-periods' };
    const period = TP.resolveTwmsPeriod(Date.now(), getTwmsMet());
    if (!period.id) return { ok: false, period, reason: 'gap' };
    const wantFrom = String(period.startMs);
    const wantTo = String(period.endMs);
    const params = new URLSearchParams(location.search);
    if (params.get('from') !== wantFrom || params.get('to') !== wantTo) {
      params.set('from', wantFrom);
      params.set('to', wantTo);
      params.set('var-datasource', params.get('var-datasource') || 'uis-cosmos-prodna-datasource');
      params.set('var-site', params.get('var-site') || 'SITE1');
      params.set('var-station', params.get('var-station') || 'All');
      params.set('orgId', params.get('orgId') || '1');
      const next = location.pathname + '?' + params.toString();
      log(`TWMS ${period.id}: ${period.startCT}–${period.endCT} CT — reloading RoboMonitor`);
      location.replace(next);
      return { ok: false, period, reason: 'navigating' };
    }
    return { ok: true, period };
  }

  function isPilesReport() {
    if (location.href.includes('/piles/report')) return true;
    // Fallback: the report page has an "Area Breakdown" heading
    return Array.from(document.querySelectorAll('h1,h2,h3,h4'))
      .some(h => /area\s*breakdown/i.test(h.textContent));
  }

  /** Week half for a shift-day. Uses apphub-core once it has loaded; the
   *  fallback is the same anchored rotation so the answer never differs. */
  function apphubHalfFor(iso) {
    if (_apphubCore) return _apphubCore.halfForDate(iso, apphubAnchor());
    const p = String(iso).split('-');
    const utc = Date.UTC(+p[0], +p[1] - 1, +p[2]);
    const dow = new Date(utc).getUTCDay();
    if (dow !== 3) return dow <= 2 ? 'FH' : 'BH';
    const a = apphubAnchor();
    const ap = String(a.date).split('-');
    const weeks = Math.round((utc - Date.UTC(+ap[0], +ap[1] - 1, +ap[2])) / (7 * 86400000));
    const same = ((weeks % 2) + 2) % 2 === 0;
    return same ? a.half : (a.half === 'FH' ? 'BH' : 'FH');
  }

  function getCurrentShift() {
    // SITE1 (Central Time). Two shifts a day, split into week-halves:
    //   Day   shift: 07:00 - 17:30 (MET extends to 18:30)
    //   Night shift: 19:00 - 05:30 (MET extends to 06:30 next day)
    //   Front Half (FH) = Sun/Mon/Tue · Back Half (BH) = Thu/Fri/Sat.
    // Wednesday is the swing day: one half works it, alternating every week
    // (anchored on Wed 2026-09-02 = FH). apphub-core owns that calendar.
    // Returns a 4-way code: FHD / FHN / BHD / BHN.
    const ct = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    const day = ct.getDay();   // 0=Sun ... 6=Sat
    const hour = ct.getHours();

    // Night = 19:00-06:59; pre-dawn (before 07:00) belongs to the previous
    // calendar day's night shift.
    const isNight = hour < 7 || hour >= 19;
    let shiftDay = day;
    if (isNight && hour < 7) shiftDay = (day + 6) % 7;

    const y = ct.getFullYear(), mo = ct.getMonth();
    const dnum = ct.getDate() - ((isNight && hour < 7) ? 1 : 0);
    const iso = new Date(Date.UTC(y, mo, dnum)).toISOString().slice(0, 10);
    return apphubHalfFor(iso) + (isNight ? 'N' : 'D');
  }

  function writeBridge(source, data) {
    if (source === 'twms' && data && data.source === 'robomonitor') {
      try {
        const prev = JSON.parse(GM_getValue('quality_twms', 'null') || 'null');
        const p = prev && prev.data;
        const pk = data.periodKey;
        const prevPk = p && p.periodKey;
        if (p && p.source === 'quicksight' && p.twmsReport && pk === prevPk) {
          const prevRich = (p.twmsReport.stations || []).some(s => (s.totalSorted || 0) > 0);
          const newRich = (data.twmsReport?.stations || []).some(s => (s.totalSorted || 0) > 0);
          if (prevRich && !newRich) {
            log('TWMS: keeping QuickSight data for ' + pk);
            return;
          }
        }
      } catch (e) { /* ignore */ }
    }

    let bridgeShift;
    if (source === 'apphub' && data && data.shift) {
      bridgeShift = data.shift;                       // pull is scoped to one shift
    } else if ((source === 'ppa' || source === 'epp') && data) {
      bridgeShift = normalizeMetricsShift(data.dashboardShift || data.shift) || getCurrentShift();
    } else {
      bridgeShift = getCurrentShift();
    }

    const payload = {
      source,
      shift: bridgeShift,
      timestamp: new Date().toISOString(),
      data
    };

    log(`Sending ${source} data: ${JSON.stringify(data).substring(0, 200)}...`);

    GM_xmlhttpRequest({
      method: 'POST',
      url: BRIDGE_URL,
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify(payload),
      onload: (r) => log(`Bridge ${r.status}: ${r.responseText.substring(0, 100)}`),
      onerror: (e) => log(`Bridge error: ${e.statusText}`)
    });

    // Also cache locally
    GM_setValue(`quality_${source}`, JSON.stringify(payload));
  }

  // --- Floating status badge ---
  function createBadge(source, onClick) {
    const badge = document.createElement('div');
    badge.id = 'quality-bridge-badge';
    badge.style.cssText = `
      position: fixed; bottom: 12px; right: 12px; z-index: 99999;
      background: #232f3e; color: #ff9900; padding: 6px 12px;
      border-radius: 4px; font: bold 11px/1.4 "Inter", Arial, sans-serif;
      box-shadow: 0 2px 8px rgba(0,0,0,0.3); cursor: pointer;
      transition: background 0.2s;
    `;
    badge.textContent = `Quality Bridge: ${source.toUpperCase()} ⏳`;
    badge.title = 'Click to force re-scrape';
    badge.addEventListener('click', () => onClick());
    document.body.appendChild(badge);
    return badge;
  }

  function updateBadge(msg, ok = true) {
    const badge = document.getElementById('quality-bridge-badge');
    if (badge) {
      badge.textContent = msg;
      badge.style.color = ok ? '#4caf50' : '#f44336';
    }
  }

  // ============================================================
  // TABLE GRID EXPANSION (handles rowspan/colspan merged cells)
  // ============================================================
  function expandTable(table) {
    const grid = [];
    const rows = table.querySelectorAll('tr');
    rows.forEach((tr, r) => {
      grid[r] = grid[r] || [];
      let c = 0;
      Array.from(tr.children).forEach(cell => {
        if (cell.tagName !== 'TD' && cell.tagName !== 'TH') return;
        while (grid[r][c] !== undefined) c++;
        const rs = parseInt(cell.getAttribute('rowspan') || '1', 10) || 1;
        const cs = parseInt(cell.getAttribute('colspan') || '1', 10) || 1;
        const text = cell.textContent.replace(/\s+/g, ' ').trim();
        for (let i = 0; i < rs; i++) {
          for (let j = 0; j < cs; j++) {
            grid[r + i] = grid[r + i] || [];
            grid[r + i][c + j] = text;
          }
        }
        c += cs;
      });
    });
    return grid;
  }

  // ============================================================
  // PILES REPORT SCRAPER (count-portal /piles/report — Area Breakdown)
  // Works on the live page (no args) or on a fetched document
  // (pass the parsed doc + the report URL for the audit params).
  // ============================================================
  function scrapePilesReport(doc, urlStr) {
    doc = doc || document;
    log('Scraping piles report (Area Breakdown)...');

    const data = {
      report: true,
      auditDate: null, auditShift: null, auditNumber: null,
      totalPiles: null,           // "Piles Total: NNNN" from the page header
      adjustedTotal: null,        // "Adjusted Total: NNNN"
      areaTotals: {},             // { 'Fluid Load': 450, ... } from Total column
      areaAdjusted: {},           // same, from Adjusted Total column
      areaRows: [],               // per-location detail rows
      hasContainerCounts: false,  // true when Totes/Cases/Carts/Pallets columns were found
      departmentOverview: [],
      computedSum: null,          // sum of areaTotals
      computedAdjustedSum: null,
      sumMatchesReported: null,   // computedSum === totalPiles
      diagnostics: []
    };

    // Audit params from URL
    const q = new URL(urlStr || location.href, location.origin).searchParams;
    data.auditDate = q.get('audit_date');
    data.auditShift = q.get('audit_shift');
    data.auditNumber = q.get('audit_number');

    // Header totals (fetched docs have no layout, so innerText may be missing)
    const bodyText = doc.body ? (doc.body.innerText || doc.body.textContent || '') : '';
    let m = bodyText.match(/Piles\s*Total\s*:?\s*([\d,]+)/i);
    if (m) data.totalPiles = num(m[1]);
    m = bodyText.match(/Adjusted\s*Total\s*:?\s*([\d,]+)/i);
    if (m) data.adjustedTotal = num(m[1]);

    // Walk every table; Area Breakdown tables have "Physical Area"/"Physical Location" headers
    doc.querySelectorAll('table').forEach((table, ti) => {
      const grid = expandTable(table);
      if (!grid.length) return;

      // Locate the header row (may not be row 0)
      let hr = -1;
      for (let r = 0; r < Math.min(grid.length, 12); r++) {
        const low = (grid[r] || []).map(x => String(x || '').toLowerCase());
        if (low.some(x => x.includes('physical area')) || low.some(x => x.includes('physical location'))) {
          hr = r;
          break;
        }
      }

      if (hr === -1) {
        // Department Overview table (left panel)
        const low0 = (grid[0] || []).map(x => String(x || '').toLowerCase());
        if (low0.some(x => x.includes('department'))) {
          for (let r = 1; r < grid.length; r++) {
            const row = grid[r];
            if (!row || !row[0] || !String(row[0]).trim()) continue;
            const values = row.slice(1).map(num).filter(v => v !== null);
            if (values.length) {
              data.departmentOverview.push({ department: String(row[0]).trim(), values: values.slice(0, 4) });
            }
          }
        }
        return;
      }

      const head = grid[hr].map(x => String(x || '').toLowerCase());
      const idxArea = head.findIndex(x => x.includes('physical area'));
      const idxLoc = head.findIndex(x => x.includes('physical location'));
      const metrics = resolveMetricCols(head, idxLoc);
      const idxTotes = metrics.idxTotes;
      const idxCases = metrics.idxCases;
      const idxCarts = metrics.idxCarts;
      const idxPallets = metrics.idxPallets;
      const idxAdj = head.findIndex(x => normHeader(x).includes('adjustedtotal'));
      let idxTotal = -1;
      head.forEach((x, i) => {
        const n = normHeader(x);
        if (n === 'total' || (n.startsWith('total') && !n.includes('adjusted'))) idxTotal = i;
      });
      if (idxTotal === -1) {
        head.forEach((x, i) => {
          if (x.includes('total') && !x.includes('adjusted')) idxTotal = i;
        });
      }

      const hasMetrics = idxTotes !== -1 || idxCases !== -1 || idxCarts !== -1 || idxPallets !== -1;
      if (hasMetrics) data.hasContainerCounts = true;

      // The report nests each area table inside an outer wrapper table whose
      // cells contain the *entire* inner table text, so "Physical Area" and
      // "Physical Location" land in the same merged column. Those rows are
      // garbage (all-null totals) — skip the wrapper entirely.
      if (idxArea !== -1 && idxArea === idxLoc) return;

      data.diagnostics.push({
        table: ti,
        headers: grid[hr].slice(0, 20),
        dataRows: grid.length - hr - 1,
        cols: { area: idxArea, loc: idxLoc, totes: idxTotes, cases: idxCases,
                  carts: idxCarts, pallets: idxPallets, total: idxTotal, adjusted: idxAdj }
      });

      if (idxArea === -1 || (idxTotal === -1 && idxAdj === -1)) return;

      for (let r = hr + 1; r < grid.length; r++) {
        const row = grid[r];
        if (!row) continue;
        const areaRaw = row[idxArea];
        if (!areaRaw || !String(areaRaw).trim()) continue;
        const area = String(areaRaw).trim();
        // skip repeated header rows inside the same table
        if (/physical\s*(area|location)/i.test(area)) continue;

        data.areaRows.push({
          area,
          location: idxLoc !== -1 ? String(row[idxLoc] || '').trim() : '',
          totes: cellNum(row, idxTotes),
          cases: cellNum(row, idxCases),
          carts: cellNum(row, idxCarts),
          pallets: cellNum(row, idxPallets),
          total: idxTotal !== -1 ? num(row[idxTotal]) : null,
          adjusted: idxAdj !== -1 ? num(row[idxAdj]) : null
        });
      }
    });

    // Aggregate per area.
    // Prefer an explicit subtotal row (location empty, or location == area name);
    // otherwise sum the individual location rows.
    const byArea = {};
    data.areaRows.forEach(r => {
      (byArea[r.area] = byArea[r.area] || []).push(r);
    });

    Object.keys(byArea).forEach(area => {
      const rows = byArea[area];
      const subtotalRows = rows.filter(r => !r.location || normName(r.location) === normName(area));
      // Prefer a subtotal row that actually carries a number
      const subtotal = subtotalRows.find(r => r.total !== null || r.adjusted !== null) || subtotalRows[0];
      const locRows = rows.filter(r => r.location && normName(r.location) !== normName(area));

      let tot = null, adj = null;
      if (subtotal && subtotal.total !== null) tot = subtotal.total;
      else if (locRows.length) tot = locRows.reduce((s, r) => s + (r.total || 0), 0);
      else if (rows.length && rows[0].total !== null) tot = rows[0].total;

      if (subtotal && subtotal.adjusted !== null) adj = subtotal.adjusted;
      else if (locRows.length) adj = locRows.reduce((s, r) => s + (r.adjusted || 0), 0);
      else if (rows.length && rows[0].adjusted !== null) adj = rows[0].adjusted;

      if (tot !== null) data.areaTotals[area] = tot;
      if (adj !== null) data.areaAdjusted[area] = adj;
    });

    // Cross-check against the page's own reported totals
    data.computedSum = Object.values(data.areaTotals).reduce((s, v) => s + v, 0);
    data.computedAdjustedSum = Object.values(data.areaAdjusted).reduce((s, v) => s + v, 0);
    if (data.totalPiles !== null) {
      data.sumMatchesReported = data.computedSum === data.totalPiles;
    }

    log(`Piles report: ${Object.keys(data.areaTotals).length} areas, ` +
        `sum=${data.computedSum} vs reported=${data.totalPiles} ` +
        `(${data.sumMatchesReported === false ? 'MISMATCH!' : 'ok'})` +
        (data.hasContainerCounts
          ? ` · container cols: ${data.areaRows.filter(r => (r.totes || 0) + (r.cases || 0) + (r.carts || 0) + (r.pallets || 0) > 0).length} rows w/ qty`
          : ' · no container columns detected'));

    return data;
  }

  /** Hash includes per-location container counts so v3.1+ re-sends after a script upgrade. */
  function auditPayloadHash(data) {
    return JSON.stringify([
      data.totalPiles,
      data.adjustedTotal,
      data.areaTotals,
      data.areaAdjusted,
      data.hasContainerCounts,
      (data.areaRows || []).map(r => ({
        a: r.area, l: r.location,
        t: r.totes, c: r.cases, k: r.carts, p: r.pallets,
        tot: r.total, adj: r.adjusted
      }))
    ]);
  }

  // ============================================================
  // LEGACY PILES SCRAPER (non-report piles pages, generic)
  // ============================================================
  function scrapePilesGeneric() {
    log('Scraping piles (generic)...');

    const data = {
      totalPiles: null,
      pilesOver48h: null,
      pilesOver24h: null,
      pilesUnder24h: null,
      tableRows: [],
      summary: {}
    };

    const statCards = document.querySelectorAll('.stat-card, .metric-card, .card, .summary-item, [class*="stat"], [class*="metric"]');
    statCards.forEach(card => {
      const text = card.textContent.trim();
      const numMatch = text.match(/(\d[\d,]*)/);
      if (numMatch) {
        const label = text.replace(numMatch[0], '').trim().toLowerCase();
        if (label.includes('total')) data.totalPiles = parseInt(numMatch[1].replace(/,/g, ''));
        if (label.includes('48') || label.includes('over 48')) data.pilesOver48h = parseInt(numMatch[1].replace(/,/g, ''));
        if (label.includes('24') && !label.includes('48')) data.pilesOver24h = parseInt(numMatch[1].replace(/,/g, ''));
      }
    });

    const tables = document.querySelectorAll('table');
    tables.forEach(table => {
      const headers = Array.from(table.querySelectorAll('thead th, tr:first-child th'))
        .map(th => th.textContent.trim());

      if (headers.length > 0) {
        const rows = table.querySelectorAll('tbody tr');
        rows.forEach(row => {
          const cells = Array.from(row.querySelectorAll('td')).map(td => td.textContent.trim());
          if (cells.length > 0) {
            const rowObj = {};
            headers.forEach((h, i) => { rowObj[h] = cells[i] || ''; });
            data.tableRows.push(rowObj);
          }
        });
      }
    });

    if (data.totalPiles === null) {
      const headings = document.querySelectorAll('h1, h2, h3, .count, .total, [class*="count"], [class*="total"]');
      headings.forEach(el => {
        const n = el.textContent.trim().match(/^(\d[\d,]*)$/);
        if (n) {
          data.summary[el.className || el.tagName] = parseInt(n[1].replace(/,/g, ''));
        }
      });
    }

    // Aging breakdown fallback (carried over from v1.0.0) — dumps any
    // aging-tagged blocks into summary if the page exposes them.
    const agingElements = document.querySelectorAll('[class*="aging"], [class*="age"], .pile-age');
    agingElements.forEach(el => {
      data.summary[el.className] = el.textContent.trim();
    });

    if (data.tableRows.length === 0 && data.totalPiles === null) {
      const allText = document.body.innerText;
      const lines = allText.split('\n').filter(l => l.trim());
      lines.forEach(line => {
        const kv = line.match(/^(.+?)[\s:]+(\d[\d,]*)\s*$/);
        if (kv) {
          data.summary[kv[1].trim()] = kv[2].trim();
        }
      });
    }

    log(`Piles: ${data.tableRows.length} rows, total=${data.totalPiles}`);
    return data;
  }

  function scrapePiles() {
    return isPilesReport() ? scrapePilesReport() : scrapePilesGeneric();
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function isoToday() {
    return new Date().toISOString().slice(0, 10);
  }

  function normalizeMetricsShift(s) {
    if (!s) return null;
    s = String(s).toUpperCase();
    if (METRICS_SHIFTS.includes(s)) return s;
    if (s === 'FH') return getCurrentShift().startsWith('FH') ? getCurrentShift() : 'FHN';
    if (s === 'BH') return getCurrentShift().startsWith('BH') ? getCurrentShift() : 'BHD';
    return null;
  }

  function inferMetricFromPercentages(pcts, kind) {
    const vals = (pcts || [])
      .map(p => parseFloat(String(p).replace('%', '')))
      .filter(v => Number.isFinite(v));
    if (!vals.length) return null;
    if (kind === 'ppa') {
      const hi = vals.filter(v => v >= 90 && v <= 100);
      if (hi.length) return hi[0].toFixed(2) + '%';
      return null;
    }
    const mid = vals.filter(v => v >= 15 && v <= 88);
    if (!mid.length) return null;
    const band = mid.filter(v => v >= 25 && v <= 75);
    const pick = band.length ? band[0] : mid[mid.length - 1];
    return pick.toFixed(2) + '%';
  }

  function weekSaturdayIso(weekNum) {
    const d = new Date('2026-01-04T12:00:00');
    d.setDate(d.getDate() + (weekNum - 1) * 7 + 6);
    return d.toISOString().slice(0, 10);
  }

  function bucketProceedDateClient(isoDate) {
    if (!isoDate) return null;
    const d = new Date(isoDate + 'T12:00:00');
    const start = new Date('2026-01-04T12:00:00');
    const diff = Math.floor((d - start) / 86400000);
    if (diff < 0) return isoDate;
    const wk = Math.floor(diff / 7) + 1;
    return weekSaturdayIso(wk);
  }

  function findLabelPctInDom(labelRe) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (!labelRe.test(walker.currentNode.textContent || '')) continue;
      let el = walker.currentNode.parentElement;
      for (let up = 0; up < 8 && el; up++) {
        const m = (el.innerText || '').replace(/\s+/g, ' ').match(/(\d{1,3}\.\d{1,2})\s*%/);
        if (m) return m[1] + '%';
        el = el.parentElement;
      }
    }
    return null;
  }

  function scrapeQsGridTables() {
    const tables = [];
    document.querySelectorAll('[role="grid"], [class*="table-visual"], [class*="Table"]').forEach(grid => {
      const headers = [];
      const rows = [];
      grid.querySelectorAll('[role="row"]').forEach((row, ri) => {
        const cells = Array.from(row.querySelectorAll(
          '[role="columnheader"], [role="gridcell"], [role="cell"], th, td'
        )).map(c => c.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean);
        if (!cells.length) return;
        const isHead = row.querySelector('[role="columnheader"]') ||
          (ri === 0 && cells.some(c => /FHD|FHN|week|proven|compliance/i.test(c)));
        if (isHead && !headers.length) headers.push(...cells);
        else rows.push(cells);
      });
      if (headers.length || rows.length) tables.push({ headers, rows: rows.slice(0, 80) });
    });
    return tables;
  }

  function ensureMetricsDates(data) {
    const end = data.processedDateEnd || data.processedDate;
    if (end) data.proceedDate = end;
    else data.proceedDate = isoToday();
    const bucketed = bucketProceedDateClient(data.proceedDate);
    if (bucketed) {
      data.proceedDate = bucketed;
      data.processedDate = bucketed;
      data.processedDateEnd = bucketed;
    }
    const sh = normalizeMetricsShift(data.dashboardShift || data.shift);
    if (sh) {
      data.dashboardShift = sh;
      data.shift = sh;
    }
    return data;
  }

  function backfillReady() {
    if (GM_getValue('qb-bf-version', '') === BF_VERSION) return;
    for (let wk = METRICS_FIRST_WEEK; wk <= 30; wk++) {
      const date = weekSaturdayIso(wk);
      METRICS_SHIFTS.forEach(s => {
        GM_deleteValue(backfillDoneKey('ppa', date, s));
        GM_deleteValue(backfillDoneKey('epp', date, s));
      });
    }
    GM_setValue('qb-bf-version', BF_VERSION);
  }

  function scrapeHasKpi(source, data) {
    if (source === 'ppa') return !!(data.kpis && (data.kpis.ppaScanCompliance || data.kpis.ppaCompliance));
    if (source === 'epp') return !!(data.kpis && (data.kpis.palletProvenance || data.kpis.eppCompliance));
    return false;
  }

  function buildMetricsBackfillQueue() {
    const today = isoToday();
    const out = [];
    for (let wk = METRICS_FIRST_WEEK; wk <= 30; wk++) {
      const date = weekSaturdayIso(wk);
      if (date < METRICS_BACKFILL_FROM || date > today) continue;
      METRICS_SHIFTS.forEach(shift => out.push({ weekNum: wk, date, shift }));
    }
    return out;
  }

  function backfillDoneKey(source, date, shift) {
    return `qb-bf-${source}-${date}-${shift}`;
  }

  function parseLabelToIso(label) {
    if (!label) return null;
    const s = String(label).trim();
    let m = s.match(/(20\d{2})[\/-](\d{2})[\/-](\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = s.match(/(\d{2})\/(\d{2})\/(20\d{2})/);
    if (m) return `${m[3]}-${m[1]}-${m[2]}`;
    m = s.match(/Wk\s*(\d{1,2})/i);
    if (m) return weekSaturdayIso(Number(m[1]));
    return null;
  }

  function parsePctCell(v) {
    if (v === null || v === undefined) return null;
    const n = parseFloat(String(v).replace('%', '').replace(/,/g, ''));
    return Number.isFinite(n) ? n : null;
  }

  // Pull shift × week cells from pivot tables on the dashboard (range filter OK).
  function scrapeShiftWeekTables(tables, source) {
    const out = [];
    (tables || []).forEach(t => {
      const headers = (t.headers || []).map(h => String(h).trim());
      const shiftCols = {};
      headers.forEach((h, i) => {
        METRICS_SHIFTS.forEach(code => {
          if (new RegExp('\\b' + code + '\\b').test(h)) shiftCols[code] = i;
        });
      });
      if (Object.keys(shiftCols).length < 2) return;
      (t.rows || []).forEach(row => {
        const label = row[0] || row.find(c => /wk|20\d{2}|\d{2}\/\d{2}/i.test(String(c))) || '';
        const date = parseLabelToIso(label);
        if (!date || date < METRICS_BACKFILL_FROM) return;
        METRICS_SHIFTS.forEach(code => {
          const idx = shiftCols[code];
          if (idx === undefined) return;
          const pct = parsePctCell(row[idx]);
          if (pct === null) return;
          const bucketed = bucketProceedDateClient(date) || date;
          out.push({ date: bucketed, shift: code, pct, source });
        });
      });
    });
    return out;
  }

  async function clickFirstMatch(re, tags = 'button, [role="button"], span, div, label, li, a') {
    const els = document.querySelectorAll(tags);
    for (const el of els) {
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (re.test(t) && t.length < 60) {
        el.click();
        return el;
      }
    }
    return null;
  }

  async function applyQsProceedDate(isoDate) {
    const slash = isoDate.replace(/-/g, '/');
    await clickFirstMatch(/processed_date/i);
    await sleep(1200);
    const inputs = Array.from(document.querySelectorAll('input')).filter(inp => {
      const hint = ((inp.value || '') + (inp.getAttribute('placeholder') || '') + (inp.getAttribute('aria-label') || '')).toLowerCase();
      return inp.type === 'date' || /date|20\d{2}/.test(hint);
    });
    if (inputs.length >= 1) {
      inputs.forEach(inp => {
        inp.focus();
        inp.value = slash;
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    await clickFirstMatch(/^(apply|update|ok|done|filter)$/i);
    await sleep(METRICS_BACKFILL_WAIT);
  }

  async function applyQsShiftFilter(shift) {
    await clickFirstMatch(/shift/i);
    await sleep(800);
    const el = Array.from(document.querySelectorAll('button, li, label, span, div, option'))
      .find(e => (e.textContent || '').trim() === shift);
    if (el) el.click();
    await sleep(5000);
  }

  async function runMetricsBackfillStep(source) {
    backfillReady();
    const queue = buildMetricsBackfillQueue().filter(t => !GM_getValue(backfillDoneKey(source, t.date, t.shift)));
    if (!queue.length) return false;
    const t = queue[0];
    log(`Backfill ${source}: ${t.date} ${t.shift} (${queue.length} left)`);
    await applyQsProceedDate(t.date);
    await applyQsShiftFilter(t.shift);
    let data = scrapeQuickSight(source);
    data.processedDate = t.date;
    data.processedDateEnd = t.date;
    data.proceedDate = t.date;
    data.dashboardShift = t.shift;
    data.shift = t.shift;
    data.backfill = true;
    const grid = scrapeShiftWeekTables(data.tables, source);
    if (grid.length) data.metricGrid = grid;
    if (!scrapeHasKpi(source, data) && !grid.length) {
      log(`Backfill ${source} ${t.date} ${t.shift}: no KPI yet — will retry`);
      updateBadge(`Quality Bridge: ${source.toUpperCase()} BF retry ${t.date} ${t.shift}`, false);
      return true;
    }
    ensureMetricsDates(data);
    writeBridge(source, data);
    GM_setValue(backfillDoneKey(source, t.date, t.shift), String(Date.now()));
    updateBadge(`Quality Bridge: ${source.toUpperCase()} BF ${t.date} ${t.shift} · ${queue.length - 1} left`, true);
    return true;
  }

  function finalizeMetricsData(source, data) {
    const filters = parseQsFilters();
    if (filters.processedDate) data.processedDate = filters.processedDate;
    if (filters.processedDateEnd) data.processedDateEnd = filters.processedDateEnd;
    if (filters.processedDateEnd || filters.processedDate) {
      data.proceedDate = filters.processedDateEnd || filters.processedDate;
    }
    const sh = normalizeMetricsShift(filters.shift || data.dashboardShift || data.shift);
    if (sh) {
      data.dashboardShift = sh;
      data.shift = sh;
    }
    const gridTables = scrapeQsGridTables();
    data.tables = (data.tables || []).concat(gridTables);
    const grid = scrapeShiftWeekTables(data.tables, source);
    if (grid.length) data.metricGrid = grid;
    if (source === 'ppa' && !data.kpis.ppaScanCompliance && data.kpis.ppaCompliance) {
      data.kpis.ppaScanCompliance = data.kpis.ppaCompliance;
    }
    if (source === 'epp' && !data.kpis.palletProvenance && data.kpis.eppCompliance) {
      data.kpis.palletProvenance = data.kpis.eppCompliance;
    }
    if (source === 'epp' && !data.kpis.palletProvenance && data.kpis.allPercentages) {
      const guess = inferMetricFromPercentages(data.kpis.allPercentages, 'epp');
      if (guess) {
        data.kpis.palletProvenance = guess;
        data.kpis.eppCompliance = guess;
      }
    }
    ensureMetricsDates(data);
    return data;
  }

  // ============================================================
  // QUICKSIGHT SCRAPER (EPP + PPA)
  // ============================================================
  const QS_SHIFT_CODES = ['FHD', 'FHN', 'BHD', 'BHN'];

  function normQsDate(s) {
    if (!s) return null;
    const m = String(s).match(/(\d{4})[\/-](\d{2})[\/-](\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
  }

  function parseQsFilters() {
    const out = { processedDate: null, processedDateEnd: null, shift: null };
    const text = document.body.innerText || '';

    const rangeNear = text.match(
      /processed_date[\s\S]{0,120}?(\d{4}[\/-]\d{2}[\/-]\d{2})\s*[-–]\s*(\d{4}[\/-]\d{2}[\/-]\d{2})/i
    );
    if (rangeNear) {
      out.processedDate = normQsDate(rangeNear[1]);
      out.processedDateEnd = normQsDate(rangeNear[2]);
    } else {
      const singleNear = text.match(/processed_date[\s\S]{0,80}?(\d{4}[\/-]\d{2}[\/-]\d{2})/i);
      if (singleNear) out.processedDate = normQsDate(singleNear[1]);
    }

    if (!out.processedDate) {
      const abs = text.match(
        /Absolute date range[\s\S]{0,160}?(\d{4}\/\d{2}\/\d{2})[\s\S]{0,60}?(\d{4}\/\d{2}\/\d{2})/i
      );
      if (abs) {
        out.processedDate = normQsDate(abs[1]);
        out.processedDateEnd = normQsDate(abs[2]);
      }
    }

    document.querySelectorAll(
      '[class*="filter"], [class*="Filter"], [data-testid*="filter"], [class*="parameter"]'
    ).forEach(el => {
      const t = (el.textContent || '').replace(/\s+/g, ' ');
      if (!/shift/i.test(t)) return;
      QS_SHIFT_CODES.forEach(code => {
        if (new RegExp('\\b' + code + '\\b').test(t)) out.shift = code;
      });
    });

    if (!out.shift) {
      const sm = text.match(/shift[^\n]{0,50}\b(FHD|FHN|BHD|BHN)\b/i);
      if (sm) out.shift = sm[1].toUpperCase();
    }

    return out;
  }

  function extractPctFromBlock(text) {
    if (!text) return null;
    const m = text.match(/(\d{1,3}\.\d{1,2})%/);
    return m ? m[1] + '%' : null;
  }

  function findVisualByTitle(visuals, re) {
    return visuals.find(v => re.test(v.title || '') || re.test(v.raw || ''));
  }

  function scrapePpaScanCompliance(visuals, allText) {
    const dom = findLabelPctInDom(/PPA\s*Scan\s*Compliance/i);
    if (dom) return dom;

    const scanVisual = findVisualByTitle(visuals, /PPA\s*Scan\s*Compliance/i);
    if (scanVisual) {
      const fromVisual = extractPctFromBlock(scanVisual.raw);
      if (fromVisual) return fromVisual;
    }

    const block = allText.match(/PPA\s*Scan\s*Compliance[\s\S]{0,250}?(\d{1,3}\.\d{1,2})%/i);
    if (block) return block[1] + '%';

    const numM = allText.match(/\(count\)Scanned_Total[^\d]*([\d,]+)/i);
    const denM = allText.match(/\(count\)paX_Total_PSC_denominator[^\d]*([\d,]+)/i);
    if (numM && denM) {
      const n = num(numM[1]);
      const d = num(denM[1]);
      if (n !== null && d && d > 0) {
        return (Math.round((n / d) * 10000) / 100).toFixed(2) + '%';
      }
    }

    const pcts = (allText.match(/(\d{1,3}\.\d{1,2})%/g) || [])
      .map(p => parseFloat(p))
      .filter(v => v >= 90 && v <= 100);
    if (pcts.length) return (Math.round(pcts[0] * 100) / 100).toFixed(2) + '%';

    return null;
  }

  function scrapePalletProvenance(visuals, tables, allText) {
    const dom = findLabelPctInDom(/Pallet\s*Proven/i);
    if (dom) return dom;

    const provVisual = findVisualByTitle(visuals, /Pallet\s*Proven/i);
    if (provVisual) {
      const fromVisual = extractPctFromBlock(provVisual.raw);
      if (fromVisual) return fromVisual;
    }

    const eppCov = allText.match(/EPP\s*Coverage[\s\S]{0,600}?Pallet\s*Proven\w*[\s\S]{0,160}?(\d{1,3}\.\d{1,2})%/i);
    if (eppCov) return eppCov[1] + '%';

    const block = allText.match(/Pallet\s*Proven\w*[\s\S]{0,160}?(\d{1,3}\.\d{1,2})%/i);
    if (block) return block[1] + '%';

    for (const t of tables || []) {
      const idx = (t.headers || []).findIndex(h => /pallet\s*proven/i.test(h));
      if (idx >= 0 && t.rows && t.rows.length) {
        for (const row of t.rows) {
          const m = String(row[idx]).match(/(\d{1,3}\.\d{1,2})/);
          if (m) return m[1] + '%';
        }
      }
      for (const row of (t.rows || [])) {
        const ri = row.findIndex(c => /pallet\s*proven/i.test(String(c)));
        if (ri >= 0 && row[ri + 1]) {
          const m = String(row[ri + 1]).match(/(\d{1,3}\.\d{1,2})/);
          if (m) return m[1] + '%';
        }
      }
    }

    for (const el of document.querySelectorAll('text, tspan')) {
      const parent = el.parentElement && el.parentElement.parentElement;
      if (parent && /pallet\s*proven/i.test(parent.textContent || '')) {
        const m = (el.textContent || '').match(/^(\d{1,3}\.\d{1,2})%?$/);
        if (m) return m[1] + '%';
      }
    }

    const svgPcts = [];
    document.querySelectorAll('text, tspan').forEach(el => {
      const m = (el.textContent || '').trim().match(/^(\d{1,3}\.\d{1,2})%$/);
      if (m) svgPcts.push(parseFloat(m[1]));
    });
    const provish = svgPcts.filter(v => v >= 15 && v <= 88);
    if (provish.length) return provish[0].toFixed(2) + '%';

    return null;
  }

  function parsePctFromBlock(s) {
    if (!s) return null;
    const m = String(s).match(/(\d{1,3}\.\d{1,2})%/);
    return m ? m[1] + '%' : null;
  }

  function scrapeQuickSight(dashboardType) {
    log(`Scraping QuickSight: ${dashboardType}...`);

    const data = {
      type: dashboardType,
      shift: getCurrentShift(),
      kpis: {},
      tables: [],
      visuals: []
    };

    const visuals = document.querySelectorAll(
      '.quicksight-visual, [class*="VisualContainer"], [class*="visual-container"], ' +
      '[class*="sheetVisual"], [data-testid*="visual"]'
    );

    visuals.forEach((visual, idx) => {
      const titleEl = visual.querySelector(
        '[class*="visual-title"], [class*="VisualTitle"], [class*="Title"], h2, h3'
      );
      const title = titleEl ? titleEl.textContent.trim() : `Visual_${idx}`;
      const content = visual.textContent.trim().substring(0, 500);
      const numbers = content.match(/[\d,]+\.?\d*%?/g) || [];
      data.visuals.push({ title, numbers: numbers.slice(0, 20), raw: content.substring(0, 200) });
    });

    const tables = document.querySelectorAll('table, [role="table"], [class*="Table"]');
    tables.forEach(table => {
      const headers = [];
      const rows = [];

      table.querySelectorAll('thead th, [role="columnheader"], [class*="header-cell"]').forEach(th => {
        headers.push(th.textContent.trim());
      });

      if (headers.length === 0) {
        const firstRow = table.querySelector('tr, [role="row"]');
        if (firstRow) {
          firstRow.querySelectorAll('th, td, [role="cell"], [role="columnheader"]').forEach(cell => {
            headers.push(cell.textContent.trim());
          });
        }
      }

      const dataRows = table.querySelectorAll('tbody tr, [role="row"]');
      dataRows.forEach((row, ri) => {
        if (ri === 0 && headers.length === 0) return;
        const cells = Array.from(row.querySelectorAll('td, [role="cell"], [role="gridcell"]'))
          .map(c => c.textContent.trim());
        if (cells.length > 0 && cells.some(c => c !== '')) {
          rows.push(cells);
        }
      });

      if (headers.length > 0 || rows.length > 0) {
        data.tables.push({ headers, rows: rows.slice(0, 80) });
      }
    });

    scrapeQsGridTables().forEach(t => data.tables.push(t));

    const allText = document.body.innerText;

    if (dashboardType === 'epp') {
      const filters = parseQsFilters();
      data.processedDate = filters.processedDate;
      data.processedDateEnd = filters.processedDateEnd || filters.processedDate;
      data.proceedDate = data.processedDateEnd || data.processedDate;
      data.dashboardShift = normalizeMetricsShift(filters.shift);
      data.shift = data.dashboardShift || normalizeMetricsShift(getCurrentShift());
      data.kpis.targetShift = data.shift;
      data.kpis.dashboardShift = data.dashboardShift;

      const pctMatches = allText.match(/(\d{1,3}\.\d{1,2})%/g);
      if (pctMatches) data.kpis.allPercentages = pctMatches.slice(0, 20);

      let provPct = scrapePalletProvenance(data.visuals, data.tables, allText);
      if (!provPct && data.kpis.allPercentages) {
        provPct = inferMetricFromPercentages(data.kpis.allPercentages, 'epp');
      }
      if (provPct) {
        data.kpis.palletProvenance = provPct;
        data.kpis.eppCompliance = provPct;
      }
    }

    if (dashboardType === 'ppa') {
      const filters = parseQsFilters();
      data.processedDate = filters.processedDate;
      data.processedDateEnd = filters.processedDateEnd || filters.processedDate;
      data.proceedDate = data.processedDateEnd || data.processedDate;
      data.dashboardShift = normalizeMetricsShift(filters.shift);
      data.shift = data.dashboardShift || normalizeMetricsShift(getCurrentShift());
      data.kpis.targetShift = data.shift;
      data.kpis.dashboardShift = data.dashboardShift;

      const pctMatches = allText.match(/(\d{1,3}\.\d{1,2})%/g);
      if (pctMatches) data.kpis.allPercentages = pctMatches.slice(0, 20);

      let scanPct = scrapePpaScanCompliance(data.visuals, allText);
      if (!scanPct && data.kpis.allPercentages) {
        scanPct = inferMetricFromPercentages(data.kpis.allPercentages, 'ppa');
      }
      if (scanPct) {
        data.kpis.ppaScanCompliance = scanPct;
        data.kpis.ppaCompliance = scanPct;
      }

      const numM = allText.match(/\(count\)Scanned_Total[^\d]*([\d,]+)/i);
      const denM = allText.match(/\(count\)paX_Total_PSC_denominator[^\d]*([\d,]+)/i);
      if (numM) data.kpis.scannedTotal = num(numM[1]);
      if (denM) data.kpis.denominatorTotal = num(denM[1]);
    }

    if (dashboardType === 'twms') {
      data.kpis.targetShift = getCurrentShift();
      data.source = 'quicksight';

      const records = parseTwmsStationTable(data.tables);
      if (records.length) {
        const report = buildTwmsReportFromRecords(records, {
          dataSource: 'quicksight',
          site: 'SITE1'
        });
        data.twmsReport = report;
        data.kpis.compliance = report.overall.twmsPct != null ?
          report.overall.twmsPct.toFixed(2) + '%' : null;
        data.kpis.missedUnits = report.overall.missedUnits;
        data.kpis.gapUnits = report.overall.gapUnits;
        log(`QuickSight TWMS: ${records.length} stations, overall ${report.overall.twmsPct != null ? report.overall.twmsPct.toFixed(1) : '?'}%`);
      } else {
        const complianceMatch = allText.match(/(?:% Manual Sort|compliance|TWMS)[:\s]*(\d+\.?\d*)\s*%/i);
        if (complianceMatch) data.kpis.compliance = complianceMatch[1] + '%';
        const pctMatches = allText.match(/(\d{1,3}\.\d{1,2})%/g);
        if (pctMatches) data.kpis.allPercentages = pctMatches.slice(0, 10);
        log('QuickSight TWMS: station table not found yet — scroll the full table into view');
      }
    }

    const svgs = document.querySelectorAll('svg');
    svgs.forEach((svg, i) => {
      const texts = Array.from(svg.querySelectorAll('text'))
        .map(t => t.textContent.trim())
        .filter(t => t && t.match(/\d/));
      if (texts.length > 0 && texts.length < 50) {
        data.visuals.push({ title: `Chart_SVG_${i}`, numbers: texts });
      }
    });

    log(`QuickSight ${dashboardType}: ${data.visuals.length} visuals, ${data.tables.length} tables`);
    return data;
  }

  // ============================================================
  // ROBOMONITOR SCRAPER (Grafana — UIS diverts TWMS Compliance, SITE1)
  // ============================================================
  function scrapeRoboMonitor() {
    log('Scraping RoboMonitor TWMS Compliance...');
    const params = new URLSearchParams(location.search);
    const allText = (document.body.innerText || '').replace(/\s+/g, ' ');
    const panels = [];

    const panelSel =
      '[data-testid^="data-testid Panel"], .panel-container, ' +
      '[class*="panel-container"], .react-grid-item';
    let panelEls = Array.from(document.querySelectorAll(panelSel));
    panelEls = panelEls.filter(p => !panelEls.some(o => o !== p && o.contains(p)));
    if (!panelEls.length) panelEls = Array.from(document.querySelectorAll('section'));

    panelEls.forEach((panel, idx) => {
      const titleEl = panel.querySelector(
        '.panel-title, [class*="panel-title"], ' +
        '[data-testid="data-testid Panel header"], h2, h6'
      );
      let title = (titleEl ? titleEl.textContent : '').replace(/\s+/g, ' ').trim();
      if (!title) title = 'Panel_' + idx;
      if (title.length > 90) title = title.slice(0, 90);
      const txt = (panel.innerText || '').replace(/\s+/g, ' ').trim();
      if (!txt) return;
      const nums = (txt.match(/-?[\d,]+\.?\d*%?/g) || []).slice(0, 12);
      panels.push({ title, values: nums, raw: txt.slice(0, 220), el: panel });
    });

    const tables = [];
    document.querySelectorAll('[role="table"], table, [class*="rdg"]').forEach(t => {
      const headers = Array.from(t.querySelectorAll('[role="columnheader"], thead th'))
        .map(h => h.textContent.trim()).filter(Boolean);
      const rows = [];
      t.querySelectorAll('[role="row"], tbody tr').forEach(r => {
        const cells = Array.from(r.querySelectorAll('[role="gridcell"], [role="cell"], td'))
          .map(c => c.textContent.trim());
        if (cells.length && cells.some(c => c !== '')) rows.push(cells);
      });
      if (headers.length || rows.length) tables.push({ headers, rows: rows.slice(0, 50) });
    });

    const heatmapPanel = panels
      .filter(p => /station\s*heatmap|overall\s*TWMS/i.test(p.title + ' ' + p.raw))
      .sort((a, b) => (b.raw.match(/OPEX/gi) || []).length - (a.raw.match(/OPEX/gi) || []).length)[0];

    let records = parseTwmsStationTable(tables);
    if (!records.length && heatmapPanel && heatmapPanel.el) {
      const heatCells = parseTwmsHeatmapCells(heatmapPanel.el);
      records = heatCells.map(c => ({ ...c, totalSorted: 0, missedSorts: 0 }));
    } else if (heatmapPanel && heatmapPanel.el) {
      const heatCells = parseTwmsHeatmapCells(heatmapPanel.el);
      const byId = {};
      records.forEach(r => { byId[r.id] = r; });
      heatCells.forEach(c => {
        if (!byId[c.id]) byId[c.id] = { ...c, totalSorted: 0, missedSorts: 0 };
        else if (byId[c.id].pct == null) byId[c.id].pct = c.pct;
      });
      records = Object.values(byId);
    }

    const scrapedLines = parseLineKpisFromText(allText, panels);

    const manualSortM = allText.match(/%\s*Manual\s*Sort[\s\S]{0,60}?(\d{1,3}(?:\.\d+)?)\s*%/i);
    const overallM = allText.match(/Overall\s*TWMS%?\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
    const overallTwms = statFromPanel(panelByTitle(panels, /overall\s*TWMS/i)) ||
      statFromPanel(panelByTitle(panels, /%\s*Manual\s*Sort/i)) ||
      (overallM ? Number(overallM[1]) : null) ||
      (manualSortM ? Number(manualSortM[1]) : null);
    const missedUnits = intFromPanel(panelByTitle(panels, /missed\s*units/i)) ||
      parseFirstNum((allText.match(/Missed\s*Units\s*([\d,]+)/i) || [])[1]) ||
      (records.length ? sumField(records, 'missedSorts') : null);
    const gapUnits = intFromPanel(panelByTitle(panels, /units\s*to\s*90/i)) ||
      parseFirstNum((allText.match(/Units\s*to\s*90%?\s*([\d,]+)/i) || [])[1]) ||
      (records.length ? computeGapTo90(records) : null);
    const gapPp = statFromPanel(panelByTitle(panels, /gap\s*to\s*target/i)) ||
      parseFirstNum((allText.match(/Gap\s*to\s*Target\s*([\d.]+)\s*pp/i) || [])[1]);
    const stationsAt90 = intFromPanel(panelByTitle(panels, /stations\s*(?:≥|>=)\s*90/i));
    const criticalCount = intFromPanel(panelByTitle(panels, /\bcritical\b/i));

    const twmsReport = records.length ? buildTwmsReportFromRecords(records, {
      dataSource: 'robomonitor',
      site: params.get('var-site') || 'SITE1',
      stationFilter: params.get('var-station') || 'All',
      range: { from: params.get('from') || '', to: params.get('to') || '' },
      scrapedLines,
      overallTwms,
      missedUnits,
      gapUnits,
      gapPp,
      stationsAt90,
      criticalCount
    }) : null;

    const data = {
      type: 'twms',
      source: 'robomonitor',
      shift: getCurrentShift(),
      site: params.get('var-site') || 'SITE1',
      station: params.get('var-station') || 'All',
      range: { from: params.get('from') || '', to: params.get('to') || '' },
      kpis: {
        targetShift: getCurrentShift(),
        compliance: overallTwms != null ? overallTwms.toFixed(1) + '%' : null,
        missedUnits,
        gapUnits
      },
      twmsReport,
      panels: panels.map(p => ({ title: p.title, values: p.values, raw: p.raw })),
      tables
    };

    log(`RoboMonitor TWMS: ${records.length} stations, overall ${twmsReport ? twmsReport.overall.twmsPct : overallTwms}%`);
    return data;
  }

  // ============================================================
  // AUDIT WATCHER (piles landing page — "Reporting" screen)
  // Re-fetches the landing page every AUDIT_POLL_INTERVAL, finds the
  // completed (green) counts, fetches each report and bridges it.
  // A new count finishing shows up here without anyone touching the tab.
  // ============================================================
  const sentAuditHashes = {}; // key -> hash of last payload sent

  function buildReportUrl(date, shift, num) {
    const u = new URL('/SITE1/icqa/piles/report', location.origin);
    u.searchParams.set('audit_date', date);
    u.searchParams.set('audit_number', String(num));
    u.searchParams.set('audit_shift', shift);
    return u.href;
  }

  function expandAuditTargets(links) {
    const byDS = {};
    links.forEach(l => {
      const parts = l.key.split('|');
      if (parts.length < 3) return;
      const dsKey = parts[0] + '|' + parts[1];
      byDS[dsKey] = byDS[dsKey] || { date: parts[0], shift: parts[1], nums: new Set() };
      byDS[dsKey].nums.add(parts[2]);
    });
    const expanded = links.slice();
    const seen = {};
    links.forEach(l => { seen[l.key] = true; });
    Object.values(byDS).forEach(({ date, shift, nums }) => {
      countSlotsForShift(shift).forEach(n => {
        const key = `${date}|${shift}|${n}`;
        if (seen[key]) return;
        seen[key] = true;
        expanded.push({
          key,
          url: buildReportUrl(date, shift, n),
          label: `${shift} #${n} ${date}`,
          completed: nums.has(String(n))
        });
      });
    });
    expanded.sort((a, b) => {
      const pa = a.key.split('|'), pb = b.key.split('|');
      if (pa[0] !== pb[0]) return pa[0].localeCompare(pb[0]);
      if (pa[1] !== pb[1]) return pa[1].localeCompare(pb[1]);
      return Number(pa[2]) - Number(pb[2]);
    });
    return expanded;
  }

  function findAuditLinksIn(doc) {
    const seen = {};
    const out = [];
    doc.querySelectorAll('a[href*="piles/report"]').forEach(a => {
      let u;
      try { u = new URL(a.getAttribute('href'), location.origin); } catch (e) { return; }
      const date = u.searchParams.get('audit_date');
      const numStr = u.searchParams.get('audit_number');
      const auditShift = u.searchParams.get('audit_shift') || '';
      if (!date || !numStr) return;
      const key = `${date}|${normAuditShift(auditShift)}|${numStr}`;
      if (seen[key]) return;
      seen[key] = true;
      // Bootstrap-style buttons: green = btn-success (completed), red = btn-danger
      const cls = a.className + ' ' + (a.parentElement ? a.parentElement.className : '');
      out.push({
        key,
        url: u.href,
        label: a.textContent.trim() || key,
        completed: /success/i.test(cls) && !/danger/i.test(cls)
      });
    });
    return out;
  }

  function fetchDoc(url) {
    return fetch(url, { credentials: 'same-origin', cache: 'no-store' })
      .then(r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(html => new DOMParser().parseFromString(html, 'text/html'));
  }

  // The dashboard queues an Avg-for-all-shifts request on the local bridge.
  // The Reporting tab owns the authenticated count-portal session, so it must
  // consume that request and post the reports back to the bridge.
  let pilesBackfillBusy = false;

  function bridgeCommand(method, body) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url: BRIDGE_URL.replace(/\/quality-bridge$/, '/quality-cmd'),
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        data: body ? JSON.stringify(body) : undefined,
        onload: (r) => {
          if (r.status < 200 || r.status >= 300) {
            reject(new Error('bridge HTTP ' + r.status));
            return;
          }
          try { resolve(JSON.parse(r.responseText || '{}')); }
          catch (e) { reject(new Error('bridge returned invalid JSON')); }
        },
        onerror: (e) => reject(new Error((e && e.statusText) || 'bridge unavailable'))
      });
    });
  }

  function writeBackfillAudit(data) {
    const payload = {
      source: 'piles',
      shift: getCurrentShift(),
      timestamp: new Date().toISOString(),
      data
    };
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: BRIDGE_URL,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(payload),
        onload: (r) => r.status >= 200 && r.status < 300
          ? resolve()
          : reject(new Error('audit post HTTP ' + r.status)),
        onerror: (e) => reject(new Error((e && e.statusText) || 'audit post failed'))
      });
    });
  }

  function nextIsoDate(date) {
    const d = new Date(date + 'T12:00:00');
    d.setDate(d.getDate() + 1);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }

  async function runPilesBackfill() {
    if (pilesBackfillBusy) return;
    let status;
    try { status = await bridgeCommand('GET'); }
    catch (e) { log('Piles backfill status: ' + e.message); return; }
    const job = status && status.pendingPilesBackfill;
    if (!job || job.action !== 'piles-backfill' || job.status !== 'pending') return;

    pilesBackfillBusy = true;
    let sent = 0;
    try {
      await bridgeCommand('POST', { action: 'piles-backfill-ack', id: job.id, status: 'running' });
      updateBadge('Quality Bridge: backfill ' + job.start + ' → ' + job.end + '…', true);
      for (let date = job.start; date <= job.end; date = nextIsoDate(date)) {
        for (const shift of ['Days', 'Nights']) {
          for (const slot of countSlotsForShift(shift)) {
            const url = buildReportUrl(date, shift, slot);
            const reportDoc = await fetchDoc(url);
            const data = scrapePilesReport(reportDoc, url);
            if (!data.areaRows.length && data.totalPiles === null) continue;
            await writeBackfillAudit(data);
            sent++;
            await sleep(120);
          }
        }
      }
      await bridgeCommand('POST', { action: 'piles-backfill-ack', id: job.id, status: 'done', sent });
      updateBadge('Quality Bridge: backfill done · ' + sent + ' audit(s)', true);
      log('Piles backfill complete: ' + sent + ' audit(s)');
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      log('Piles backfill failed: ' + message);
      try {
        await bridgeCommand('POST', { action: 'piles-backfill-ack', id: job.id, status: 'error', sent, error: message });
      } catch (ackError) { log('Piles backfill error acknowledgement failed: ' + ackError.message); }
      updateBadge('Quality Bridge: backfill failed — ' + message, false);
    } finally {
      pilesBackfillBusy = false;
    }
  }

  let watchCount = 0;
  function watchAudits() {
    watchCount++;
    fetchDoc(location.href).then(doc => {
      const links = findAuditLinksIn(doc);
      if (!links.length) {
        updateBadge('Quality Bridge: WATCH — no Days/Nights counts yet', false);
        return;
      }
      // Probe #1–#6 for each date+shift on the Reporting page.
      const targets = expandAuditTargets(links);
      const completedN = links.filter(l => l.completed).length;
      updateBadge(`Quality Bridge: Days/Nights ${completedN}/${links.length} done · ${targets.length} probed (#${watchCount})`, true);

      let chain = Promise.resolve();
      targets.forEach(l => {
        chain = chain
          .then(() => fetchDoc(l.url))
          .then(reportDoc => {
            const data = scrapePilesReport(reportDoc, l.url);
            if (!data.areaRows.length && data.totalPiles === null) {
              log(`${l.label}: no data yet, skipping`);
              return;
            }
            const hash = auditPayloadHash(data);
            if (sentAuditHashes[l.key] === hash) return; // unchanged since last send
            sentAuditHashes[l.key] = hash;
            log(`New/updated count ${l.label} (${l.key}) — sending to bridge`);
            writeBridge('piles', data);
          })
          .catch(e => log(`${l.label}: ${e.message}`));
      });
    }).catch(e => updateBadge('Quality Bridge: WATCH ✗ ' + e.message, false));
  }

  // ============================================================
  // APPHUB QMS — pull all four reports at once (FRX / PPA / MR / EPP)
  //
  // All four live on one origin, so a single authenticated AppHub tab can
  // pull the other three same-origin. Strategy, in order:
  //   1. hidden same-origin iframes (renders the SPA, full DOM access)
  //   2. same-origin fetch of the HTML + any API URLs the app itself called
  //   3. background tabs (each tab's own userscript self-scrapes and posts)
  // Everything is shift-scoped: one pull = one FHD/FHN/BHD/BHN window.
  // ============================================================
  const APPHUB_HOST = 'quality-reports.apphub.example.org';
  const APPHUB_CORE_URL = 'http://127.0.0.1:4800/apphub-core.js';
  const APPHUB_RENDER_TIMEOUT = 30000;  // max wait for one report to render
  const APPHUB_SETTLE_POLL = 600;       // how often to check if it's done
  const APPHUB_SETTLE_STABLE = 3;       // consecutive stable reads = rendered
  const APPHUB_MAX_PAYLOAD = 120000;    // cap per captured API payload

  const HK_CMD = 'apphub_pull_cmd';
  const HK_STATE = 'apphub_pull_state';
  const HK_ALIVE = 'apphub_tab_alive';
  const HK_LEARNED = 'apphub_learned_params';
  const HK_HOME = 'apphub_home_shift';
  const HK_ANCHOR = 'apphub_wed_anchor';
  const HK_SELECT_SHIFT = 'apphub_select_shift';   // "1" = also pick Days/Nights on the page's Shift listbox

  /** Wednesday of record: FH worked Wed 2026-09-02, and it alternates from
   *  there. Kept in sync with the dashboard, which can re-anchor it. */
  const WED_ANCHOR_DEFAULT = { date: '2026-09-02', half: 'FH' };

  var _apphubCore = null;   // var: read by getCurrentShift() before init
  let _apphubBusy = false;

  function isAppHubPage() {
    return location.hostname === APPHUB_HOST;
  }

  function isAppHubReportPage() {
    return isAppHubPage() && /\/reports\/(frx|ppa|mr|epp)\b/i.test(location.pathname);
  }

  function apphubReportKeyFromUrl(u) {
    const m = String(u || location.href).match(/\/reports\/(frx|ppa|mr|epp)\b/i);
    return m ? m[1].toLowerCase() : null;
  }

  function gmJson(key, fallback) {
    try { return JSON.parse(GM_getValue(key, 'null')) || fallback; }
    catch (e) { return fallback; }
  }

  function homeShift() {
    return String(GM_getValue(HK_HOME, 'FHN') || 'FHN').toUpperCase();
  }

  function apphubAnchor() {
    try {
      const a = JSON.parse(GM_getValue(HK_ANCHOR, 'null'));
      if (a && /^\d{4}-\d{2}-\d{2}$/.test(String(a.date || ''))) {
        return { date: a.date, half: String(a.half).toUpperCase() === 'BH' ? 'BH' : 'FH' };
      }
    } catch (e) { /* fall through */ }
    return WED_ANCHOR_DEFAULT;
  }

  /** apphub-core.js is served by the local bridge so page, server and script
   *  all share one shift/URL model. */
  function loadAppHubCore(cb) {
    if (_apphubCore) { cb(_apphubCore); return; }
    if (typeof AppHubCore !== 'undefined') { _apphubCore = AppHubCore; cb(_apphubCore); return; }
    GM_xmlhttpRequest({
      method: 'GET',
      url: APPHUB_CORE_URL + '?t=' + Date.now(),
      onload: (r) => {
        try {
          const factory = new Function(r.responseText + '\n;return (typeof AppHubCore!=="undefined")?AppHubCore:this.AppHubCore;');
          _apphubCore = factory.call({});
          if (!_apphubCore) throw new Error('AppHubCore not exported');
          log('AppHub core loaded');
        } catch (e) {
          log('AppHub core parse failed: ' + e.message);
          _apphubCore = null;
        }
        cb(_apphubCore);
      },
      onerror: () => { log('AppHub core fetch failed — is server.js running?'); cb(null); }
    });
  }

  // ---------- extraction ----------

  function apphubIsLeaf(el) {
    return !el.querySelector('*');
  }

  function apphubText(el) {
    return String(el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  const APPHUB_VALUE_RE = /^-?(?:\d{1,3}(?:,\d{3})+|\d{1,7})(?:\.\d+)?\s*%?$/;
  const APPHUB_LABEL_JUNK = /^(?:\d|[%.,\s-]|n\/?a)*$/i;

  /** Best-effort label for a value node: aria/title, then nearby text. */
  function apphubLabelFor(el) {
    const attr = el.getAttribute('aria-label') || el.getAttribute('title') ||
      (el.parentElement && (el.parentElement.getAttribute('aria-label') || el.parentElement.getAttribute('title')));
    if (attr && !APPHUB_LABEL_JUNK.test(attr)) return String(attr).replace(/\s+/g, ' ').trim();

    // <dt>Label</dt><dd>98.2%</dd> and sibling label/value pairs
    let sib = el.previousElementSibling;
    while (sib) {
      const t = apphubText(sib);
      if (t && !APPHUB_LABEL_JUNK.test(t) && t.length <= 80) return t;
      sib = sib.previousElementSibling;
    }
    // climb: a KPI card usually holds exactly one number and one caption
    let node = el.parentElement, hops = 0;
    while (node && hops < 4) {
      const leaves = Array.from(node.querySelectorAll('*')).filter(apphubIsLeaf);
      const words = leaves
        .map(apphubText)
        .filter(t => t && !APPHUB_LABEL_JUNK.test(t) && t.length <= 80);
      if (words.length) return words[0];
      node = node.parentElement; hops++;
    }
    return null;
  }

  /** Scrape KPI tiles / headline numbers into { label: value }. */
  function apphubExtractKpis(doc) {
    const out = {};
    const nodes = Array.from(doc.querySelectorAll(
      '[class*="kpi" i],[class*="metric" i],[class*="stat" i],[class*="score" i],' +
      '[class*="value" i],[class*="tile" i],[class*="card" i],[data-testid],dd,h1,h2,h3,strong,b,span,div,p'
    ));
    nodes.forEach(el => {
      if (!apphubIsLeaf(el)) return;
      // Table/grid cells are already captured as rows — don't double-count them
      // as KPIs, or every numeric cell becomes a fake headline metric.
      if (el.closest('table,[role="table"],[role="grid"],[role="treegrid"],[role="row"]')) return;
      const t = apphubText(el);
      if (!t || t.length > 24 || !APPHUB_VALUE_RE.test(t)) return;
      const label = apphubLabelFor(el);
      if (!label) return;
      const key = label.replace(/[: ]+$/, '').trim();
      if (!key || out[key] !== undefined) return;
      out[key] = t;
    });
    return out;
  }

  /** Tables, with merged cells expanded, plus their nearest heading. */
  function apphubExtractTables(doc) {
    const out = [];
    Array.from(doc.querySelectorAll('table')).forEach(tbl => {
      const grid = expandTable(tbl);
      const rows = grid.filter(r => r && r.some(c => c && c.trim()));
      if (rows.length < 2) return;
      let title = '';
      let prev = tbl.previousElementSibling, hops = 0;
      while (prev && hops < 3 && !title) {
        if (/^H[1-6]$/.test(prev.tagName)) title = apphubText(prev);
        prev = prev.previousElementSibling; hops++;
      }
      if (!title) {
        const cap = tbl.querySelector('caption');
        if (cap) title = apphubText(cap);
      }
      out.push({ title: title || null, headers: rows[0], rows: rows.slice(1, 400) });
    });

    // ARIA grids (common in React data tables that render divs, not <table>)
    Array.from(doc.querySelectorAll('[role="table"],[role="grid"],[role="treegrid"]')).forEach(g => {
      const rowEls = Array.from(g.querySelectorAll('[role="row"]'));
      if (rowEls.length < 2) return;
      const rows = rowEls.map(r => Array.from(r.querySelectorAll('[role="columnheader"],[role="gridcell"],[role="cell"]'))
        .map(apphubText));
      const useful = rows.filter(r => r.some(c => c));
      if (useful.length < 2) return;
      out.push({
        title: g.getAttribute('aria-label') || null,
        headers: useful[0],
        rows: useful.slice(1, 400)
      });
    });
    return out;
  }

  /** JSON the app embedded in the page (Next.js / Redux hydration / ld+json). */
  function apphubEmbeddedJson(doc) {
    const out = [];
    Array.from(doc.querySelectorAll('script')).forEach(sc => {
      const type = (sc.getAttribute('type') || '').toLowerCase();
      const txt = String(sc.textContent || '');
      if (!txt || txt.length > APPHUB_MAX_PAYLOAD) return;
      if (type.includes('json')) {
        try { out.push({ from: sc.id || type, json: JSON.parse(txt) }); } catch (e) { /* not json */ }
        return;
      }
      const m = txt.match(/__(?:INITIAL_STATE|PRELOADED_STATE|NEXT_DATA|APP_DATA)__\s*=\s*(\{[\s\S]*?\})\s*[;<]/);
      if (m) {
        try { out.push({ from: 'inline-state', json: JSON.parse(m[1]) }); } catch (e) { /* partial */ }
      }
    });
    return out;
  }

  /** URLs the SPA itself requested — reveals its real API + param names. */
  function apphubResourceUrls(win) {
    try {
      return win.performance.getEntriesByType('resource')
        .filter(e => !e.initiatorType || /xmlhttprequest|fetch|script/i.test(e.initiatorType))
        .map(e => e.name)
        .filter(u => /\/(api|graphql|data|service|v\d)\b/i.test(u) && !/\.(js|css|png|jpe?g|svg|woff2?)(\?|$)/i.test(u));
    } catch (e) { return []; }
  }

  /** Re-fetch the app's own API calls (same-origin, cookies included). */
  function apphubFetchApis(urls, ctxFetch) {
    const f = ctxFetch || fetch;
    const uniq = Array.from(new Set(urls)).slice(0, 6);
    return Promise.all(uniq.map(u =>
      f(u, { credentials: 'include', cache: 'no-store' })
        .then(r => (r.ok ? r.text() : null))
        .then(t => {
          if (!t || t.length > APPHUB_MAX_PAYLOAD) return null;
          try { return { url: u, json: JSON.parse(t) }; } catch (e) { return null; }
        })
        .catch(() => null)
    )).then(list => list.filter(Boolean));
  }

  /** Everything worth having from one rendered report document. The page
   *  TEXT is the primary source (apphub-core reads the known tiles by
   *  label); DOM heuristics and tables are kept as backup and detail. */
  function apphubHarvest(doc, win, urlStr) {
    return {
      url: urlStr,
      text: doc.body ? apphubText(doc.body) : '',
      kpis: apphubExtractKpis(doc),
      tables: apphubExtractTables(doc),
      apiPayloads: apphubEmbeddedJson(doc),
      apiUrls: win ? apphubResourceUrls(win) : []
    };
  }

  function apphubLooksLoaded(doc) {
    if (!doc || !doc.body) return false;
    const txt = apphubText(doc.body);
    if (!txt || txt.length < 40) return false;
    if (/\b(loading|please wait|authenticating|signing in)\b/i.test(txt) && txt.length < 200) return false;
    // "Queried: 3:50:34 AM CDT" is the page's own "data is in" marker.
    if (/Queried:\s*\d/i.test(txt)) return true;
    return doc.querySelector('table,[role="grid"],[role="table"]') !== null || /\d\s*%/.test(txt);
  }

  function apphubSleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  async function apphubWaitFor(fn, timeoutMs, every) {
    const started = Date.now();
    for (;;) {
      let v = null;
      try { v = fn(); } catch (e) { /* keep polling */ }
      if (v) return v;
      if (Date.now() - started > timeoutMs) return null;
      await apphubSleep(every || 150);
    }
  }

  function apphubFindByText(root, selector, re) {
    return Array.from(root.querySelectorAll(selector)).find(el => re.test(apphubText(el))) || null;
  }

  /** Set a React-controlled input. Native setter + input event first; if the
   *  masked input rejects that, type it character by character. */
  async function apphubSetInput(frameWin, input, value) {
    const proto = frameWin.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    input.focus();
    setter.call(input, '');
    input.dispatchEvent(new frameWin.Event('input', { bubbles: true }));
    setter.call(input, value);
    input.dispatchEvent(new frameWin.Event('input', { bubbles: true }));
    input.dispatchEvent(new frameWin.Event('change', { bubbles: true }));
    await apphubSleep(80);
    if (input.value === value) return 'set';

    // Masked inputs (Cloudscape DateInput/TimeInput) want keystrokes.
    setter.call(input, '');
    input.dispatchEvent(new frameWin.Event('input', { bubbles: true }));
    for (const ch of value) {
      const kd = new frameWin.KeyboardEvent('keydown', { key: ch, bubbles: true, cancelable: true });
      input.dispatchEvent(kd);
      if (!kd.defaultPrevented) {
        setter.call(input, input.value + ch);
        input.dispatchEvent(new frameWin.Event('input', { bubbles: true }));
      }
      input.dispatchEvent(new frameWin.KeyboardEvent('keyup', { key: ch, bubbles: true }));
    }
    input.dispatchEvent(new frameWin.Event('change', { bubbles: true }));
    input.blur();
    await apphubSleep(80);
    return input.value.replace(/\D/g, '') === value.replace(/\D/g, '') ? 'typed' : 'rejected:' + input.value;
  }

  /** The input that belongs to a form label such as "Start date": the label's
   *  own control, else the nearest input AFTER the label in document order
   *  (four fields share one wrapper, so "first input in the parent" would hand
   *  every label the same box). */
  function apphubInputNearLabel(root, labelRe) {
    const INPUT = 'input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"])';
    const nodes = Array.from(root.querySelectorAll('label, span, div, legend'));
    for (const node of nodes) {
      const t = apphubText(node);
      if (!t || t.length > 40 || !labelRe.test(t)) continue;
      if (node.tagName === 'LABEL' && node.control) return node.control;
      const forId = node.getAttribute && node.getAttribute('for');
      if (forId) { const el = root.querySelector('#' + CSS.escape(forId)); if (el) return el; }
      let scope = node, hops = 0;
      while (scope && hops < 5) {
        const after = Array.from(scope.querySelectorAll(INPUT)).find(inp =>
          inp !== node && (node.compareDocumentPosition(inp) & Node.DOCUMENT_POSITION_FOLLOWING));
        if (after) return after;
        scope = scope.parentElement; hops++;
      }
    }
    return null;
  }

  /** The date-range trigger is an AWS UI button with aria-haspopup="dialog" —
   *  but so are the little (i) info popovers, so pick it by what it shows. */
  function apphubFindDateTrigger(doc) {
    const btns = Array.from(doc.querySelectorAll('button[aria-haspopup="dialog"]'));
    const dateish = /\d{4}-\d{2}-\d{2}|\d{4}\/\d{2}\/\d{2}|\bLast\s+\d+\s+\w+|prior day|week to date|month to date|all time|select (a )?(date|range)|date range|absolute range/i;
    return btns.find(b => dateish.test(apphubText(b))) ||
      btns.filter(b => apphubText(b).length > 6).sort((a, b) => apphubText(b).length - apphubText(a).length)[0] ||
      null;
  }

  /** Peek at the Shift listbox so we learn its option labels (diagnostic —
   *  the absolute date range already scopes the numbers exactly). */
  async function apphubReadShiftOptions(doc, frameWin) {
    const btn = doc.querySelector('button[aria-haspopup="listbox"]');
    if (!btn) return null;
    btn.click();
    const list = await apphubWaitFor(() => doc.querySelector('[role="listbox"]'), 2000);
    let opts = null;
    if (list) opts = Array.from(list.querySelectorAll('[role="option"]')).map(apphubText).filter(Boolean);
    btn.dispatchEvent(new frameWin.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await apphubSleep(120);
    if (doc.querySelector('[role="listbox"]')) btn.click();   // toggle closed
    return opts;
  }

  /** Drive the page's own date-range picker to the shift window and confirm
   *  the trigger now shows it. Returns { ok, verified, diag[] }. */
  async function apphubApplyWindow(H, doc, frameWin, win) {
    const diag = [];
    const pv = H.pickerValues(win);
    const trigger = apphubFindDateTrigger(doc);
    if (!trigger) { diag.push('no date-range trigger found'); return { ok: false, verified: false, diag }; }
    diag.push('trigger: "' + apphubText(trigger).slice(0, 60) + '"');
    if (apphubText(trigger).startsWith(pv.startIsoLocal) && apphubText(trigger).includes(pv.endIsoLocal)) {
      diag.push('already on the requested window');
      return { ok: true, verified: true, diag, unchanged: true };
    }

    trigger.click();
    const dialog = await apphubWaitFor(() => {
      const ds = Array.from(doc.querySelectorAll('[role="dialog"]'));
      return ds.find(d => d.querySelector('input') || apphubFindByText(d, 'button', /^apply$/i)) || null;
    }, 4000);
    if (!dialog) { diag.push('picker dialog did not open'); return { ok: false, verified: false, diag }; }

    // Relative ("Last 24 hours") vs Absolute — we need absolute.
    const absCtl = apphubFindByText(dialog, 'label,button,[role="radio"],[role="tab"],span', /^absolute( range)?$/i);
    if (absCtl) {
      const target = absCtl.tagName === 'LABEL' && absCtl.control ? absCtl.control : absCtl;
      target.click();
      await apphubSleep(200);
      diag.push('switched to absolute range');
    } else {
      diag.push('no absolute/relative switch (assuming absolute)');
    }

    const inputs = Array.from(dialog.querySelectorAll('input'))
      .filter(i => !/^(radio|checkbox|hidden)$/i.test(i.type || ''));
    const hint = i => (i.placeholder || i.getAttribute('aria-label') || i.name || '').toLowerCase();
    let sd = apphubInputNearLabel(dialog, /^start\s*date$/i);
    let st = apphubInputNearLabel(dialog, /^start\s*time$/i);
    let ed = apphubInputNearLabel(dialog, /^end\s*date$/i);
    let et = apphubInputNearLabel(dialog, /^end\s*time$/i);
    if (sd && st && ed && et) {
      diag.push('inputs found by label');
    } else {
      const dates = inputs.filter(i => /yyyy|date/.test(hint(i)));
      const times = inputs.filter(i => /hh|time/.test(hint(i)));
      if (dates.length >= 2 && times.length >= 2) {
        [sd, ed] = dates; [st, et] = times;
        diag.push('inputs found by placeholder');
      } else if (inputs.length >= 4) {
        [sd, st, ed, et] = inputs;
        diag.push('inputs classified by order (' + inputs.map(hint).join('|') + ')');
      } else {
        diag.push('expected 4 inputs, found ' + inputs.length + ' (' + inputs.map(hint).join('|') + ')');
        return { ok: false, verified: false, diag };
      }
    }

    const dateFmt = v => (/-/.test(hint(sd)) ? v : v.replace(/-/g, '/'));
    const r1 = await apphubSetInput(frameWin, sd, dateFmt(pv.startDate));
    const r2 = await apphubSetInput(frameWin, st, pv.startTime);
    const r3 = await apphubSetInput(frameWin, ed, dateFmt(pv.endDate));
    const r4 = await apphubSetInput(frameWin, et, pv.endTime);
    diag.push('inputs: ' + [r1, r2, r3, r4].join(', '));

    const apply = apphubFindByText(dialog, 'button', /^apply$/i);
    if (!apply) { diag.push('no Apply button'); return { ok: false, verified: false, diag }; }
    apply.click();
    await apphubWaitFor(() => !doc.contains(dialog) || dialog.offsetParent === null, 3000);

    // Cloudscape shows a validation error inside the dialog if it rejected the range.
    const err = doc.contains(dialog) ? apphubFindByText(dialog, '[role="alert"],[class*="error" i]', /./) : null;
    if (err) diag.push('picker error: ' + apphubText(err).slice(0, 120));

    const before = apphubText(trigger);
    await apphubWaitFor(() => apphubText(apphubFindDateTrigger(doc) || trigger) !== before, 3000, 100);
    const after = apphubText(apphubFindDateTrigger(doc) || trigger);
    const verified = after.includes(pv.startIsoLocal) && after.includes(pv.endIsoLocal);
    diag.push('after apply: "' + after.slice(0, 70) + '" ' + (verified ? '✓ matches window' : '✗ does not match'));
    return { ok: true, verified, diag, triggerText: after };
  }

  /** Load one report in a hidden same-origin iframe and wait for it to settle. */
  function apphubPullViaIframe(url) {
    return new Promise(resolve => {
      const frame = document.createElement('iframe');
      // Real size offscreen: virtualized tables render nothing at 0x0.
      frame.style.cssText =
        'position:fixed;left:-10000px;top:0;width:1600px;height:1200px;border:0;opacity:0;pointer-events:none;';
      frame.setAttribute('aria-hidden', 'true');
      frame.src = url;

      let done = false;
      let stable = 0, lastSig = '';
      const started = Date.now();

      function finish(result) {
        if (done) return;
        done = true;
        clearInterval(timer);
        // The picker driver needs the live frame; the caller removes it later.
        if (!result || !result.keepFrame) { try { frame.remove(); } catch (e) { /* already gone */ } }
        resolve(result);
      }

      const timer = setInterval(() => {
        let doc = null;
        try { doc = frame.contentDocument; } catch (e) {
          finish({ blocked: true, reason: 'cross-origin/frame blocked' });
          return;
        }
        if (!doc) {
          if (Date.now() - started > 8000) finish({ blocked: true, reason: 'no frame document' });
          return;
        }
        const sig = String((doc.body && doc.body.textContent || '').length) + ':' +
          doc.querySelectorAll('table,[role="row"]').length;
        if (apphubLooksLoaded(doc)) {
          stable = sig === lastSig ? stable + 1 : 0;
          lastSig = sig;
          if (stable >= APPHUB_SETTLE_STABLE) {
            finish({ doc: doc, win: frame.contentWindow, keepFrame: true, frame: frame });
            return;
          }
        } else {
          lastSig = sig;
        }
        if (Date.now() - started > APPHUB_RENDER_TIMEOUT) {
          finish(apphubLooksLoaded(doc)
            ? { doc: doc, win: frame.contentWindow, keepFrame: true, frame: frame }
            : { empty: true, reason: 'render timeout', doc: doc, win: frame.contentWindow, frame: frame });
        }
      }, APPHUB_SETTLE_POLL);

      document.body.appendChild(frame);
    });
  }

  /** No-iframe fallback: same-origin HTML fetch (catches server-rendered pages). */
  function apphubPullViaFetch(url) {
    return fetch(url, { credentials: 'include', cache: 'no-store' })
      .then(r => (r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status))))
      .then(html => ({ doc: new DOMParser().parseFromString(html, 'text/html') }))
      .catch(e => ({ error: e.message }));
  }

  // ---------- one report, one document: apply window → wait → read ----------

  /** Drive a rendered report document (a hidden frame OR the live tab) to the
   *  shift window and read it. Shared by every pull path. */
  async function apphubDriveDocument(H, def, doc, frameWin, win, opts) {
    const o = opts || {};
    const diag = [];
    let shiftOptions = null;
    try {
      const beforeMeta = H.extractPageMeta(apphubText(doc.body));
      if (def.hasShiftSelect && !o.skipShiftPeek) {
        shiftOptions = await apphubReadShiftOptions(doc, frameWin);
        if (shiftOptions) diag.push('shift options: ' + shiftOptions.join(' | '));
      }
      const applied = await apphubApplyWindow(H, doc, frameWin, win);
      diag.push.apply(diag, applied.diag);

      if (applied.ok && !applied.unchanged) {
        await apphubWaitForRequery(H, doc, beforeMeta.queriedAt);
      }
      if (def.hasShiftSelect && GM_getValue(HK_SELECT_SHIFT, '0') === '1') {
        const sel = await apphubSelectShift(doc, frameWin, win.code);
        diag.push(sel.diag);
        if (sel.changed) await apphubWaitForRequery(H, doc, H.extractPageMeta(apphubText(doc.body)).queriedAt);
      }
    } catch (e) {
      diag.push('driver error: ' + e.message);
    }
    const raw = apphubHarvest(doc, frameWin, o.url || (doc.location && doc.location.href) || null);
    raw.diag = diag;
    raw.shiftOptions = shiftOptions;
    const rep = H.normalizeReport(def.key, raw, win);
    if (!rep.windowVerified && !rep.note) {
      rep.note = 'picker did not land on the shift window — numbers are for the page\'s own range';
    }
    return rep;
  }

  /** After Apply: wait for "Queried:" to change, then for the tiles to settle. */
  async function apphubWaitForRequery(H, doc, prevQueried) {
    await apphubWaitFor(() => {
      const m = H.extractPageMeta(apphubText(doc.body));
      return m.queriedAt && m.queriedAt !== prevQueried;
    }, 20000, 400);
    let last = '', stable = 0;
    await apphubWaitFor(() => {
      const sig = apphubText(doc.body).length + ':' + doc.querySelectorAll('table tr').length;
      stable = sig === last ? stable + 1 : 0; last = sig;
      return stable >= 2;
    }, 6000, 400);
  }

  /** Opt-in: also pick Days/Nights on the page's Shift listbox after the range
   *  is set. Off by default — the absolute range already scopes the numbers,
   *  and a wrong option could zero them. Turn on with GM value
   *  apphub_select_shift = "1" once we have seen the option labels. */
  async function apphubSelectShift(doc, frameWin, code) {
    const night = String(code).endsWith('N');
    const half = String(code).slice(0, 2);
    const want = [code, night ? 'night' : 'day', half + (night ? 'n' : 'd'),
      (half === 'FH' ? 'front' : 'back') + ' half ' + (night ? 'night' : 'day')].map(s => s.toLowerCase());
    const btn = doc.querySelector('button[aria-haspopup="listbox"]');
    if (!btn) return { changed: false, diag: 'shift select: no listbox button' };
    btn.click();
    const list = await apphubWaitFor(() => doc.querySelector('[role="listbox"]'), 2000);
    if (!list) return { changed: false, diag: 'shift select: listbox did not open' };
    const opts = Array.from(list.querySelectorAll('[role="option"]'));
    const hit = opts.find(o => { const t = apphubText(o).toLowerCase(); return want.some(w => t === w || t.includes(w)); });
    if (!hit) {
      btn.dispatchEvent(new frameWin.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { changed: false, diag: 'shift select: no option matched ' + code + ' among ' + opts.map(apphubText).join(' | ') };
    }
    hit.click();
    await apphubSleep(300);
    return { changed: true, diag: 'shift select: chose "' + apphubText(hit) + '"' };
  }

  /** Pull one report in a hidden same-origin frame. */
  async function apphubPullOne(H, def, win, opts) {
    const o = opts || {};
    const url = H.reportUrl(def.key, win, {});
    let res = o.forceFetch ? { blocked: true } : await apphubPullViaIframe(url);
    if (res.blocked) {
      log(`AppHub ${def.key}: iframe unavailable (${res.reason || 'blocked'}), trying fetch`);
      res = await apphubPullViaFetch(url);
      if (res.error) return H.normalizeReport(def.key, { note: res.error, url }, win);
      const raw = apphubHarvest(res.doc, null, url);
      raw.windowVerified = false;
      raw.note = 'framing blocked; fetched page shows its default range, not the shift';
      return H.normalizeReport(def.key, raw, win);
    }
    if (!res.doc) return H.normalizeReport(def.key, { note: res.reason || 'no document', url }, win);
    const rep = await apphubDriveDocument(H, def, res.doc, res.win, win, { url: url });
    if (res.frame) { try { res.frame.remove(); } catch (e) { /* gone */ } }
    return rep;
  }

  // ---------- state shared with the dashboard ----------

  function apphubSummary(reports) {
    const out = {};
    Object.keys(reports).forEach(k => out[k] = apphubSummaryOne(reports[k]));
    return out;
  }

  function apphubSummaryOne(r) {
    return {
      ok: !!(r && r.ok), pct: r ? r.primaryPct : null, rows: r ? r.rowCount : 0,
      verified: !!(r && r.windowVerified), detail: r ? r.detail : null, note: r ? r.note : null
    };
  }

  function apphubSetState(state) {
    try { GM_setValue(HK_STATE, JSON.stringify(Object.assign({ ts: Date.now() }, state))); }
    catch (e) { /* storage full */ }
  }

  /** Several tabs contribute to one pull, so state is merged per report. */
  function apphubMergeState(cmdTs, kind, rep, meta) {
    let st = gmJson(HK_STATE, null);
    if (!st || st.cmdTs !== cmdTs) st = { cmdTs: cmdTs, phase: 'running', reports: {}, startedAt: new Date().toISOString() };
    Object.assign(st, meta || {});
    if (kind && rep) st.reports[kind] = apphubSummaryOne(rep);
    const all = _apphubCore ? _apphubCore.REPORT_KEYS : ['frx', 'ppa', 'mr', 'epp'];
    const have = all.filter(k => st.reports[k]);
    st.total = all.length;
    st.okCount = have.filter(k => st.reports[k].ok).length;
    st.verifiedCount = have.filter(k => st.reports[k].verified).length;
    if (have.length === all.length && st.phase !== 'done') { st.phase = 'done'; st.finishedAt = new Date().toISOString(); }
    if (meta && meta.phase) st.phase = meta.phase;
    st.ts = Date.now();
    try { GM_setValue(HK_STATE, JSON.stringify(st)); } catch (e) { /* storage full */ }
    return st;
  }

  // ---------- who does what: claims across the open QMS tabs ----------
  //
  // A pull command reaches EVERY tab on this origin. Each report tab claims
  // its own report and drives its own page (the path proven on the real
  // site). Then one tab is elected hub and pulls the reports nobody claimed
  // in hidden frames — or, in "tabs" mode, opens a tab for each of them.

  const WORKER_ID = 'qb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

  function claimKey(kind) { return 'apphub_claim_' + kind; }

  function claimRead(cmdTs, kind) {
    const c = gmJson(claimKey(kind), null);
    return c && c.cmdTs === cmdTs ? c : null;
  }

  function claimWrite(cmdTs, kind, status) {
    GM_setValue(claimKey(kind), JSON.stringify({ cmdTs: cmdTs, worker: WORKER_ID, status: status || 'claimed', ts: Date.now() }));
  }

  function apphubWindowFor(H, cmd) {
    const shift = H.normalizeShiftCode(cmd.shift || 'auto', homeShift());
    const date = cmd.date || H.shiftDayInfo(Date.now()).iso;
    return H.shiftWindow(shift, !!cmd.met, date);
  }

  /** This tab drives its own report page for the command's window and posts. */
  async function apphubDriveSelf(H, cmd) {
    const kind = apphubReportKeyFromUrl();
    const def = kind && H.reportDef(kind);
    if (!def) return null;
    const win = apphubWindowFor(H, cmd);
    updateBadge(`QMS ${def.label}: setting calendar to ${win.code} ${win.date}…`, true);
    apphubMergeState(cmd.ts, null, null, { shift: win.code, date: win.date });
    const rep = await apphubDriveDocument(H, def, document, window, win, { url: location.href });
    const reports = {}; reports[kind] = rep;
    writeBridge('apphub', {
      apphub: true, shift: win.code, shiftDate: win.date, met: !!win.met,
      windowStart: win.startIso, windowEnd: win.endIso,
      reports: reports, pulledAt: new Date().toISOString(), worker: WORKER_ID
    });
    apphubMergeState(cmd.ts, kind, rep, { shift: win.code, date: win.date });
    const val = rep.primaryPct !== null ? rep.primaryPct + '%' : 'no %';
    updateBadge(`QMS ${def.label} ${val} · ${win.code} ${win.date} ${rep.windowVerified ? '✓ on window' : '⚠ not on window'}`, rep.windowVerified);
    return rep;
  }

  /** Hidden-frame pull for a set of reports (default: all four). */
  async function apphubPullFrames(H, cmd, kinds) {
    const win = apphubWindowFor(H, cmd);
    const defs = H.REPORTS.filter(d => kinds.includes(d.key));
    apphubMergeState(cmd.ts, null, null, { shift: win.code, date: win.date });
    updateBadge(`QMS hub: pulling ${defs.map(d => d.label).join('+')} · ${win.code} ${win.date}`, true);
    const reports = {};
    await Promise.all(defs.map(def =>
      apphubPullOne(H, def, win, cmd)
        .then(r => { reports[def.key] = r; apphubMergeState(cmd.ts, def.key, r, null); })
        .catch(e => { reports[def.key] = H.normalizeReport(def.key, { note: e.message }, win); apphubMergeState(cmd.ts, def.key, reports[def.key], null); })
    ));
    writeBridge('apphub', {
      apphub: true, shift: win.code, shiftDate: win.date, met: !!win.met,
      windowStart: win.startIso, windowEnd: win.endIso,
      reports: reports, pulledAt: new Date().toISOString(), worker: WORKER_ID
    });
    return reports;
  }

  /** Open a tab per report; each drives itself on load via the #qb-pull hash. */
  function apphubOpenTabsFor(H, cmd, kinds) {
    const win = apphubWindowFor(H, cmd);
    const hash = '#qb-pull=' + encodeURIComponent(JSON.stringify({ ts: cmd.ts, shift: win.code, date: win.date, met: !!win.met }));
    H.REPORTS.filter(d => kinds.includes(d.key)).forEach((def, i) => {
      const url = H.reportUrl(def.key, win, {}) + hash;
      setTimeout(() => {
        try { GM_openInTab(url, { active: false, insert: true }); }
        catch (e) { window.open(url, '_blank'); }
      }, i * 1200);
    });
  }

  /** Entry point for a pull command, in every tab that hears it. */
  async function apphubOnCommand(cmd) {
    if (!cmd || !cmd.ts) return;
    if (_apphubBusy) return;
    _apphubBusy = true;
    const started = Date.now();
    try {
      const H = await new Promise(res => loadAppHubCore(res));
      if (!H) { apphubSetState({ phase: 'error', cmdTs: cmd.ts, error: 'apphub-core.js unreachable — start server.js in the Quality folder' }); return; }

      // 1. My own report, if this is a report tab.
      const myKind = apphubReportKeyFromUrl();
      if (myKind) {
        claimWrite(cmd.ts, myKind);
        await apphubSleep(250 + Math.random() * 250);
        const c = claimRead(cmd.ts, myKind);
        if (c && c.worker === WORKER_ID) {
          try { await apphubDriveSelf(H, cmd); }
          catch (e) { log('self drive failed: ' + e.message); }
          claimWrite(cmd.ts, myKind, 'done');
        }
      }

      // 2. Hub election for whatever no tab claimed.
      await apphubSleep(1500);
      claimWrite(cmd.ts, 'hub');
      await apphubSleep(250 + Math.random() * 250);
      const hub = claimRead(cmd.ts, 'hub');
      if (!hub || hub.worker !== WORKER_ID) return;

      const leftovers = H.REPORT_KEYS.filter(k => !claimRead(cmd.ts, k));
      if (leftovers.length) {
        log('hub ' + WORKER_ID + ': ' + leftovers.join(',') + ' have no tab — ' + (cmd.mode === 'tabs' ? 'opening tabs' : 'pulling in frames'));
        if (cmd.mode === 'tabs') apphubOpenTabsFor(H, cmd, leftovers);
        else await apphubPullFrames(H, cmd, leftovers);
      }

      // 3. Close out: wait for the other tabs' reports, then declare done.
      await apphubWaitFor(() => {
        const st = gmJson(HK_STATE, null);
        return st && st.cmdTs === cmd.ts && st.phase === 'done';
      }, cmd.mode === 'tabs' ? 120000 : 90000, 1500);
      let st = gmJson(HK_STATE, null);
      if (!st || st.cmdTs !== cmd.ts || st.phase !== 'done') {
        st = apphubMergeState(cmd.ts, null, null, { phase: 'done', note: 'some reports did not report back in time', finishedAt: new Date().toISOString() });
      }
      const win = apphubWindowFor(H, cmd);
      updateBadge(`QMS: ${st.verifiedCount}/${st.total} on window · ${win.code} ${win.date} (${Math.round((Date.now() - started) / 1000)}s)`, st.verifiedCount > 0);
    } finally {
      _apphubBusy = false;
    }
  }

  /** Kept for the dashboard's "no tab open" path and the badge. */
  function apphubPullViaTabs(shift, date, met) {
    loadAppHubCore(H => {
      if (!H) return;
      const cmd = { ts: Date.now(), shift: shift || 'auto', date: date || null, met: !!met, mode: 'tabs' };
      apphubOpenTabsFor(H, cmd, H.REPORT_KEYS);
      apphubSetState({ phase: 'tabs', cmdTs: cmd.ts, shift: cmd.shift, date: cmd.date, note: 'Opened 4 report tabs; each sets its calendar and posts itself.' });
    });
  }

  // ---------- apphub page runtime ----------

  /** Every AppHub report tab scrapes what it is showing — the page's OWN
   *  range ("Last 24 hours", today-so-far…), which is not a shift window. It
   *  goes to the bridge as a LIVE reading, kept apart from shift pulls, so a
   *  glance at the tab never gets filed as FHN data. Unless, of course, the
   *  page happens to be sitting exactly on a shift window — then it counts. */
  function apphubSelfScrape() {
    const key = apphubReportKeyFromUrl();
    if (!key || _apphubBusy) return;
    loadAppHubCore(H => {
      if (!H) { updateBadge('AppHub: start server.js to enable the bridge', false); return; }
      const raw = apphubHarvest(document, window, location.href);
      const meta = H.extractPageMeta(raw.text);
      let win = null;
      if (meta.range && meta.range.start) {
        const startDate = meta.range.start.slice(0, 10);
        win = H.SHIFTS.map(code => H.shiftWindow(code, false, startDate))
          .concat(H.SHIFTS.map(code => H.shiftWindow(code, true, startDate)))
          .find(w => H.rangeMatchesWindow(meta.range, w)) || null;
      }
      const rep = H.normalizeReport(key, raw, win);
      const reports = {}; reports[key] = rep;
      writeBridge('apphub', {
        apphub: true, single: key, live: !win,
        shift: win ? win.code : null, shiftDate: win ? win.date : null, met: win ? win.met : false,
        pageRange: meta.range || null,
        reports: reports, pulledAt: new Date().toISOString()
      });
      const val = rep.primaryPct !== null ? rep.primaryPct + '%' : (rep.rowCount ? rep.rowCount + ' rows' : 'no data');
      updateBadge(
        `QMS ${key.toUpperCase()} ${val}` +
        (win ? ` · ${win.code} ${win.date} ✓` : ` · live (${(meta.range && meta.range.text) || 'page range'})`),
        rep.ok
      );
    });
  }

  /** A tab opened by the hub carries its orders in the URL hash. */
  function apphubHashCommand() {
    const m = location.hash.match(/#qb-pull=(.+)$/);
    if (!m) return null;
    try {
      const cmd = JSON.parse(decodeURIComponent(m[1]));
      history.replaceState(null, '', location.pathname + location.search);   // don't re-run on reload
      return cmd;
    } catch (e) { return null; }
  }

  function runAppHubPage() {
    const key = apphubReportKeyFromUrl();
    createBadge('QMS' + (key ? ' ' + key.toUpperCase() : ''), () => {
      // Badge click = pull everything for the live shift, across all open tabs.
      GM_setValue(HK_CMD, JSON.stringify({ ts: Date.now(), shift: 'auto', mode: 'frames', from: WORKER_ID }));
      apphubOnCommand({ ts: Number(JSON.parse(GM_getValue(HK_CMD, '{}')).ts), shift: 'auto', mode: 'frames' });
    });
    GM_setValue(HK_ALIVE, String(Date.now()));
    setInterval(() => GM_setValue(HK_ALIVE, String(Date.now())), 20000);

    // The dashboard's Pull buttons (and other tabs' badge clicks) arrive here.
    try {
      GM_addValueChangeListener(HK_CMD, (_k, _old, val, remote) => {
        if (!remote || !val) return;
        let cmd; try { cmd = JSON.parse(val); } catch (e) { return; }
        if (!cmd || Date.now() - (cmd.ts || 0) > 60000) return;
        apphubOnCommand(cmd);
      });
    } catch (e) {
      log('GM_addValueChangeListener unavailable — dashboard buttons need this AppHub tab focused');
    }

    const hashCmd = apphubHashCommand();
    if (key) {
      if (hashCmd) {
        // Opened by the hub for one specific window: drive it once the page is up.
        setTimeout(() => {
          loadAppHubCore(H => {
            if (!H) return;
            apphubWaitFor(() => apphubLooksLoaded(document), APPHUB_RENDER_TIMEOUT, 500)
              .then(() => apphubDriveSelf(H, hashCmd))
              .then(rep => { if (rep) claimWrite(hashCmd.ts, key, 'done'); })
              .catch(e => log('hash pull failed: ' + e.message));
          });
        }, 1500);
      } else {
        setTimeout(apphubSelfScrape, QS_LOAD_WAIT);
      }
      setInterval(apphubSelfScrape, 120000);
    } else {
      updateBadge('QMS hub ready — click to pull all 4 reports for the live shift', true);
    }
  }

  // ---------- dashboard side of the bus ----------

  function apphubTabAlive() {
    const ts = Number(GM_getValue(HK_ALIVE, '0')) || 0;
    return Date.now() - ts < 90000;
  }

  function apphubEmit(detail) {
    try { window.dispatchEvent(new CustomEvent('qb-apphub-status', { detail: detail })); }
    catch (e) { /* page gone */ }
  }

  /** Wire the dashboard's Pull buttons to whichever AppHub tab is open. */
  function runAppHubDashboardBridge() {
    window.addEventListener('qb-apphub-pull', (ev) => {
      const d = (ev && ev.detail) || {};
      const cmd = {
        ts: Date.now(),
        shift: d.shift || 'auto',
        date: d.date || null,
        met: !!d.met,
        mode: d.mode || 'frames'
      };
      if (d.homeShift) GM_setValue(HK_HOME, String(d.homeShift).toUpperCase());
      if (d.wedAnchor && d.wedAnchor.date) GM_setValue(HK_ANCHOR, JSON.stringify(d.wedAnchor));

      if (!apphubTabAlive()) {
        if (d.mode === 'tabs' || d.openIfClosed) {
          apphubPullViaTabs(cmd.shift, cmd.date, cmd.met);
          apphubEmit({ phase: 'tabs', message: 'No AppHub tab open — opening the four report tabs; each sets its own calendar.' });
        } else {
          apphubEmit({
            phase: 'error',
            needsTab: true,
            message: 'No AppHub tab open. Open ' + APPHUB_BASE_HINT + ' in a tab (stays logged in), then pull again.'
          });
        }
        return;
      }
      GM_setValue(HK_CMD, JSON.stringify(cmd));
      apphubEmit({ phase: 'sent', message: 'Pulling ' + cmd.shift + ' from the AppHub tab…', shift: cmd.shift });
    });

    try {
      GM_addValueChangeListener(HK_STATE, (_k, _old, val) => {
        let st; try { st = JSON.parse(val); } catch (e) { return; }
        if (st) apphubEmit(st);
      });
    } catch (e) { /* older TM: dashboard polls /quality-data instead */ }

    // Tell the page whether a AppHub tab is reachable right now.
    setInterval(() => apphubEmit({ phase: 'heartbeat', tabAlive: apphubTabAlive() }), 5000);
    apphubEmit({ phase: 'heartbeat', tabAlive: apphubTabAlive() });
  }

  const APPHUB_BASE_HINT = 'https://' + APPHUB_HOST + '/reports/frx';

  // ============================================================
  // LOCAL DASHBOARD (http://127.0.0.1:4800/fhnsquality.html)
  // Tampermonkey does NOT scrape here — it monitors the bridge and guides setup.
  // ============================================================
  function isLocalDashboard() {
    return /^https?:\/\/(127\.0\.0\.1|localhost):4800/i.test(location.href);
  }

  function runLocalDashboardHelper() {
    let openReporting = false;
    const badge = createBadge('dashboard', () => {
      if (openReporting) window.open(PILES_LANDING_URL, '_blank');
      else refreshLocalDashboard();
    });
    badge.style.left = '12px';
    badge.style.right = 'auto';
    badge.style.maxWidth = '420px';
    badge.style.whiteSpace = 'normal';
    badge.style.lineHeight = '1.35';
    badge.title = 'Monitors the local bridge. Scraping runs on count-portal Reporting, not this page.';

    function refreshLocalDashboard() {
      fetch('/quality-data', { cache: 'no-store' })
        .then(r => {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(d => {
          const audits = d.audits || {};
          const keys = Object.keys(audits);
          const days = keys.filter(k => normAuditShift(k.split('|')[1] || '') === 'Days');
          const nights = keys.filter(k => normAuditShift(k.split('|')[1] || '') === 'Nights');
          const withContainers = keys.filter(k => audits[k].data && audits[k].data.hasContainerCounts);
          if (!keys.length) {
            openReporting = true;
            updateBadge('Dashboard: no pile data — click to open count-portal Reporting', false);
            return;
          }
          openReporting = false;
          const latest = keys.map(k => audits[k]).sort((a, b) =>
            String(b.receivedAt || '').localeCompare(String(a.receivedAt || '')))[0];
          const p = latest && latest.data;
          const dateHint = p && p.auditDate ? p.auditDate : '';
          const shiftHint = p && p.auditShift ? normAuditShift(p.auditShift) : '';
          updateBadge(
            `Dashboard: ${days.length} Days + ${nights.length} Nights audit(s) on server` +
            (withContainers.length ? ` · ${withContainers.length} w/ Totes/Cases/Carts/Pallets` : ' · re-scrape for container cols') +
            (dateHint ? ` · set By Day → ${dateHint} ${shiftHint}` : ''),
            true
          );
        })
        .catch(e => {
          openReporting = false;
          updateBadge('Dashboard: server offline — run node server.js in Quality folder', false);
          log('Dashboard poll failed: ' + e.message);
        });
    }

    refreshLocalDashboard();
    setInterval(refreshLocalDashboard, 10000);
  }

  if (isLocalDashboard()) {
    log('FHNs Quality dashboard — monitoring local bridge (scraping runs on count-portal, not here)');
    runLocalDashboardHelper();
    runAppHubDashboardBridge();
    return;
  }

  // AppHub QMS: every tab on this origin can pull all four reports.
  if (isAppHubPage()) {
    log('AppHub QMS page — multi-report pull ready (' + (apphubReportKeyFromUrl() || 'hub') + ')');
    runAppHubPage();
    return;
  }

  // ============================================================
  // MAIN LOOP
  // ============================================================
  const source = detectSource();
  let scrapeCount = 0;
  let metricsBackfillBusy = false;

  async function runScrape() {
    let data;
    try {
      if (source === 'twms') {
        await new Promise(resolve => loadTwmsPeriods(() => resolve()));
        if (isRoboMonitorTwms()) {
          const nav = ensureRoboMonitorPeriodUrl();
          if (!nav.ok) {
            if (nav.reason === 'navigating') return;
            if (nav.reason === 'gap') {
              updateBadge('TWMS: between periods (' + (nav.period && nav.period.shiftCode) + ')', false);
              return;
            }
          }
        }
      }

      if ((source === 'ppa' || source === 'epp') && !metricsBackfillBusy) {
        metricsBackfillBusy = true;
        try {
          const didBf = await runMetricsBackfillStep(source);
          if (didBf) return;
        } finally {
          metricsBackfillBusy = false;
        }
      }

      switch (source) {
        case 'piles':
          data = scrapePiles();
          break;
        case 'epp':
          data = scrapeQuickSight('epp');
          break;
        case 'ppa':
          data = scrapeQuickSight('ppa');
          break;
        case 'twms':
          data = isRoboMonitorTwms() ? scrapeRoboMonitor() : scrapeQuickSight('twms');
          break;
        default:
          log('Unknown source, skipping');
          return;
      }

      scrapeCount++;
      if (source === 'ppa' || source === 'epp') data = finalizeMetricsData(source, data);
      if (source === 'twms') data = attachTwmsPeriod(data);
      writeBridge(source, data);

      let badgeMsg = `Quality Bridge: ${source.toUpperCase()} ✓ (#${scrapeCount})`;
      if (source === 'twms' && data && data.period && data.period.id) {
        badgeMsg = `Quality Bridge: TWMS ${data.period.id} ✓ (#${scrapeCount})`;
      }
      let badgeOk = true;
      if (data && data.report) {
        if (data.sumMatchesReported === false) {
          badgeMsg = `Quality Bridge: PILES ⚠ sum ${data.computedSum} ≠ ${data.totalPiles} (#${scrapeCount})`;
          badgeOk = false;
        } else if (data.totalPiles !== null) {
          badgeMsg = `Quality Bridge: PILES ✓ ${data.totalPiles} (#${scrapeCount})`;
        }
      }
      updateBadge(badgeMsg, badgeOk);
    } catch (err) {
      log(`Scrape error: ${err.message}`);
      updateBadge(`Quality Bridge: ${source.toUpperCase()} ✗ ${err.message}`, false);
    }
  }

  // Landing page ("Reporting" screen) gets the audit watcher instead of a scrape:
  // it re-fetches the page itself, so new counts are picked up automatically
  // without reloading the tab.
  const isPilesLanding = source === 'piles' && !isPilesReport();

  if (isPilesLanding) {
    log(`Piles landing page — watching Days/Nights counts every ${AUDIT_POLL_INTERVAL / 1000}s`);
    const runPilesLandingCycle = () => {
      runPilesBackfill().finally(watchAudits);
    };
    createBadge('piles', runPilesLandingCycle);
    setTimeout(() => {
      runPilesLandingCycle();
      setInterval(runPilesLandingCycle, AUDIT_POLL_INTERVAL);
    }, 2500);
  } else {
    // Wait for page to fully render before first scrape
    const initialDelay = source === 'piles' ? 3000 : QS_LOAD_WAIT;
    const scrapeEvery = (source === 'ppa' || source === 'epp') ? 20000 : SCRAPE_INTERVAL;

    log(`Detected source: ${source}, first scrape in ${initialDelay / 1000}s, then every ${scrapeEvery / 1000}s`);
    createBadge(source, runScrape);
    if (source === 'twms') loadTwmsPeriods(() => {});

    setTimeout(() => {
      runScrape();
      setInterval(runScrape, scrapeEvery);
    }, initialDelay);
  }

})();
