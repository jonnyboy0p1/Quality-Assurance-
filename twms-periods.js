'use strict';
/**
 * TWMS period windows (America/Chicago).
 * Night: P1 19:00–23:00 · P2 23:30–02:30 · P3 03:00–05:30 (MET → 06:30)
 * Day:  P1 07:00–11:00 · P2 11:30–14:30 · P3 15:00–17:30 (MET → 18:30)
 */
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    root.TwmsPeriods = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const TZ = 'America/Chicago';
  const ROBOMONITOR_BASE =
    'https://americas.robomonitor.rom.robotics.example.org/d/uis-cosmos-uis-diverts-prodna/uis-cosmos-uis-diverts';

  const NIGHT_PERIODS = [
    { id: 'P1', start: [19, 0], end: [23, 0], startOff: 0, endOff: 0, metEnd: null },
    { id: 'P2', start: [23, 30], end: [2, 30], startOff: 0, endOff: 1, metEnd: null },
    { id: 'P3', start: [3, 0], end: [5, 30], startOff: 1, endOff: 1, metEnd: [6, 30] }
  ];
  const DAY_PERIODS = [
    { id: 'P1', start: [7, 0], end: [11, 0], startOff: 0, endOff: 0, metEnd: null },
    { id: 'P2', start: [11, 30], end: [14, 30], startOff: 0, endOff: 0, metEnd: null },
    { id: 'P3', start: [15, 0], end: [17, 30], startOff: 0, endOff: 0, metEnd: [18, 30] }
  ];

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

  function pad2(n) { return String(n).padStart(2, '0'); }

  function ctParts(date) {
    const d = new Date(date == null ? Date.now() : date);
    const ct = new Date(d.toLocaleString('en-US', { timeZone: TZ }));
    return {
      y: ct.getFullYear(),
      mo: ct.getMonth(),
      d: ct.getDate(),
      day: ct.getDay(),
      hour: ct.getHours(),
      min: ct.getMinutes(),
      ms: d.getTime()
    };
  }

  function ctWallToUtcMs(y, mo, d, h, m) {
    const g = Date.UTC(y, mo, d, h, m);
    const ch = new Date(new Date(g).toLocaleString('en-US', { timeZone: TZ }));
    const back = Date.UTC(ch.getFullYear(), ch.getMonth(), ch.getDate(), ch.getHours(), ch.getMinutes());
    return g + (g - back);
  }

  function shiftDayInfo(parts) {
    const isNight = parts.hour < 7 || parts.hour >= 19;
    let y = parts.y;
    let mo = parts.mo;
    let shiftDay = parts.d;
    if (isNight && parts.hour < 7) {
      const prev = new Date(y, mo, shiftDay);
      prev.setDate(prev.getDate() - 1);
      y = prev.getFullYear();
      mo = prev.getMonth();
      shiftDay = prev.getDate();
    }
    const wd = new Date(y, mo, shiftDay).getDay();
    const half = (wd >= 0 && wd <= 2) ? 'FH' : 'BH';
    const code = half + (isNight ? 'N' : 'D');
    const iso = y + '-' + pad2(mo + 1) + '-' + pad2(shiftDay);
    return { isNight, code, iso, y, mo, d: shiftDay };
  }

  function periodWindow(p, sd, met) {
    const endPair = met && p.metEnd ? p.metEnd : p.end;
    const startMs = ctWallToUtcMs(sd.y, sd.mo, sd.d + (p.startOff || 0), p.start[0], p.start[1]);
    const endMs = ctWallToUtcMs(sd.y, sd.mo, sd.d + (p.endOff || 0), endPair[0], endPair[1]);
    return { startMs, endMs };
  }

  function formatCT(ms) {
    return new Date(ms).toLocaleString('en-US', {
      timeZone: TZ, hour: 'numeric', minute: '2-digit', hour12: false
    });
  }

  function resolveTwmsPeriod(now, met) {
    const parts = ctParts(now);
    const sd = shiftDayInfo(parts);
    const list = sd.isNight ? NIGHT_PERIODS : DAY_PERIODS;
    const useMet = met !== false;

    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const win = periodWindow(p, sd, useMet);
      if (parts.ms >= win.startMs && parts.ms < win.endMs) {
        return {
          id: p.id,
          label: p.id + (useMet && p.metEnd ? ' (MET)' : ''),
          shiftCode: sd.code,
          shiftDay: sd.iso,
          isNight: sd.isNight,
          met: useMet,
          startMs: win.startMs,
          endMs: win.endMs,
          startCT: formatCT(win.startMs),
          endCT: formatCT(win.endMs),
          inGap: false
        };
      }
    }

    let next = null;
    for (const p of list) {
      const win = periodWindow(p, sd, useMet);
      if (parts.ms < win.startMs) {
        next = { id: p.id, startMs: win.startMs, startCT: formatCT(win.startMs) };
        break;
      }
    }

    return {
      id: null,
      label: 'Between periods',
      shiftCode: sd.code,
      shiftDay: sd.iso,
      isNight: sd.isNight,
      met: useMet,
      inGap: true,
      next
    };
  }

  function shiftWindow(code, met, isoDate) {
    const p = isoDate.split('-');
    const y = +p[0];
    const mo = +p[1] - 1;
    const d = +p[2];
    const night = code.charAt(2) === 'N';
    const startH = night ? 19 : 7;
    const startM = 0;
    const endH = night ? (met ? 6 : 5) : (met ? 18 : 17);
    const endM = 30;
    const endOff = night ? 1 : 0;
    const startMs = ctWallToUtcMs(y, mo, d, startH, startM);
    const endMs = ctWallToUtcMs(y, mo, d + endOff, endH, endM);
    return {
      code, night, met: !!met, date: isoDate,
      startCT: pad2(startH) + ':' + pad2(startM),
      endCT: pad2(endH) + ':' + pad2(endM) + (endOff ? ' (+1d)' : ''),
      startMs, endMs
    };
  }

  function periodStoreKey(period) {
    if (!period || !period.id) return null;
    return period.shiftDay + '|' + period.shiftCode + '|' + period.id;
  }

  function robomonitorUrl(fromMs, toMs) {
    return ROBOMONITOR_BASE + '?orgId=1&from=' + fromMs + '&to=' + toMs +
      '&var-datasource=uis-cosmos-prodna-datasource&var-site=SITE1&var-station=All';
  }

  function robomonitorUrlForPeriod(period) {
    if (!period || !period.id) return null;
    return robomonitorUrl(period.startMs, period.endMs);
  }

  /** Merge QuickSight (full table) + RoboMonitor (heatmap/KPIs) into one twmsReport. */
  function mergeTwmsReports(qsReport, rsReport) {
    if (!qsReport && !rsReport) return null;
    const base = qsReport || rsReport;
    const qsSt = (qsReport && qsReport.stations) || [];
    const rsSt = (rsReport && rsReport.stations) || [];
    const byId = {};
    rsSt.forEach(s => { byId[s.id] = Object.assign({}, s); });
    qsSt.forEach(s => {
      byId[s.id] = Object.assign(byId[s.id] || {}, s, { line: TWMS_LINE_FOR[s.id] || 'other' });
    });
    const stations = Object.keys(byId).map(id => byId[id])
      .filter(s => s.pct != null)
      .sort((a, b) => a.pct - b.pct);

    const overall = Object.assign({}, base.overall || {});
    if (rsReport && rsReport.overall) {
      if (rsReport.overall.twmsPct != null) overall.twmsPct = rsReport.overall.twmsPct;
      if (rsReport.overall.missedUnits != null) overall.missedUnits = rsReport.overall.missedUnits;
      if (rsReport.overall.gapUnits != null) overall.gapUnits = rsReport.overall.gapUnits;
      if (rsReport.overall.gapPp != null) overall.gapPp = rsReport.overall.gapPp;
    }
    if (qsReport && qsReport.overall) {
      if (overall.twmsPct == null && qsReport.overall.twmsPct != null) {
        overall.twmsPct = qsReport.overall.twmsPct;
      }
      if (overall.missedUnits == null && qsReport.overall.missedUnits != null) {
        overall.missedUnits = qsReport.overall.missedUnits;
      }
      if (overall.gapUnits == null && qsReport.overall.gapUnits != null) {
        overall.gapUnits = qsReport.overall.gapUnits;
      }
    }

    const lines = {};
    ['5lb', '20lb', 'new20lb', 'other'].forEach(key => {
      const lineSt = stations.filter(s => s.line === key);
      const srcLine = (qsReport && qsReport.lines && qsReport.lines[key]) ||
        (rsReport && rsReport.lines && rsReport.lines[key]) || {};
      lines[key] = Object.assign({}, srcLine, {
        key,
        stationCount: lineSt.length,
        critical: lineSt.filter(s => s.pct < 70).map(s => ({ id: s.id, pct: s.pct }))
      });
    });

    return Object.assign({}, base, {
      dataSource: 'merged',
      stations,
      overall,
      lines,
      slackText: (qsReport && qsReport.slackText) || (rsReport && rsReport.slackText) || ''
    });
  }

  function mergePeriodBucket(bucket) {
    if (!bucket) return null;
    const qs = bucket.quicksight && bucket.quicksight.data && bucket.quicksight.data.twmsReport;
    const rs = bucket.robomonitor && bucket.robomonitor.data && bucket.robomonitor.data.twmsReport;
    return mergeTwmsReports(qs, rs);
  }

  return {
    TZ,
    NIGHT_PERIODS,
    DAY_PERIODS,
    TWMS_LINE_FOR,
    ctParts,
    ctWallToUtcMs,
    shiftDayInfo,
    resolveTwmsPeriod,
    shiftWindow,
    periodStoreKey,
    robomonitorUrl,
    robomonitorUrlForPeriod,
    mergeTwmsReports,
    mergePeriodBucket,
    ROBOMONITOR_BASE
  };
});
