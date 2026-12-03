'use strict';
/**
 * QMS / SITE1 shift windows (America/Chicago).
 *
 * Days:   07:00 – 17:30
 * Nights: 19:00 – 05:30 (+1 calendar day)
 *
 * FH = Sun–Wed · BH = Wed–Sat. Wednesday belongs to both halves.
 */
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    root.QmsShifts = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const TZ = 'America/Chicago';
  const SHIFTS = ['FHD', 'FHN', 'BHD', 'BHN'];
  /** Retained for compatibility with older saved payloads. */
  const WED_BH_EPOCH = '2026-08-12';

  const QMS_FRX = 'https://quality-reports.apphub.example.org/reports/frx';
  const QMS_PPA = 'https://quality-reports.apphub.example.org/reports/ppa';
  const QMS_MR = 'https://quality-reports.apphub.example.org/reports/mr';
  const QMS_EPP = 'https://quality-reports.apphub.example.org/reports/epp';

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

  function parseIsoDate(iso) {
    const p = String(iso || '').split('-');
    if (p.length < 3) return null;
    return { y: +p[0], mo: +p[1] - 1, d: +p[2] };
  }

  function isoFromYmd(y, mo, d) {
    return y + '-' + pad2(mo + 1) + '-' + pad2(d);
  }

  function weekdayOfIso(iso) {
    const p = parseIsoDate(iso);
    if (!p) return null;
    // Noon UTC avoids DST edge when reading weekday in CT via Date.
    const ct = new Date(new Date(Date.UTC(p.y, p.mo, p.d, 17, 0)).toLocaleString('en-US', { timeZone: TZ }));
    return ct.getDay();
  }

  /** Nearest Sunday (start of week) for a shift-day ISO date. */
  function weekSundayIso(iso) {
    const p = parseIsoDate(iso);
    if (!p) return null;
    const wd = weekdayOfIso(iso);
    const sun = new Date(p.y, p.mo, p.d - wd);
    return isoFromYmd(sun.getFullYear(), sun.getMonth(), sun.getDate());
  }

  function wednesdayOfWeek(iso) {
    const sun = weekSundayIso(iso);
    if (!sun) return null;
    const p = parseIsoDate(sun);
    const wed = new Date(p.y, p.mo, p.d + 3);
    return isoFromYmd(wed.getFullYear(), wed.getMonth(), wed.getDate());
  }

  /** Sun–Sat ISO dates for the week containing `iso`. */
  function daysInWeek(iso) {
    const sun = weekSundayIso(iso || shiftDayISO());
    if (!sun) return [];
    const p = parseIsoDate(sun);
    const out = [];
    for (let i = 0; i < 7; i++) {
      const dt = new Date(p.y, p.mo, p.d + i);
      out.push(isoFromYmd(dt.getFullYear(), dt.getMonth(), dt.getDate()));
    }
    return out;
  }

  function weeksBetweenWednesdays(isoA, isoB) {
    const a = parseIsoDate(isoA);
    const b = parseIsoDate(isoB);
    if (!a || !b) return 0;
    const msA = Date.UTC(a.y, a.mo, a.d);
    const msB = Date.UTC(b.y, b.mo, b.d);
    return Math.round((msB - msA) / (7 * 86400000));
  }

  /** Wednesday is a scheduled overlap for both halves. */
  function wednesdayOwner(iso) {
    return 'BOTH';
  }

  function halvesForShiftDay(iso) {
    const wd = weekdayOfIso(iso);
    if (wd == null) return [];
    if (wd >= 0 && wd <= 2) return ['FH'];
    if (wd >= 4 && wd <= 6) return ['BH'];
    return ['FH', 'BH'];
  }

  /** Default half for auto-selection; FHN is the personal Wednesday default. */
  function halfForShiftDay(iso) {
    const halves = halvesForShiftDay(iso);
    return halves[0] || null;
  }

  function isShiftScheduled(code, iso) {
    const shift = normalizeShift(code);
    if (!shift) return false;
    return halvesForShiftDay(iso).includes(shift.slice(0, 2));
  }

  function shiftDayISO(now) {
    const parts = ctParts(now);
    let y = parts.y;
    let mo = parts.mo;
    let d = parts.d;
    if (parts.hour < 7) {
      const prev = new Date(y, mo, d);
      prev.setDate(prev.getDate() - 1);
      y = prev.getFullYear();
      mo = prev.getMonth();
      d = prev.getDate();
    }
    return isoFromYmd(y, mo, d);
  }

  function isNightNow(now) {
    const hour = ctParts(now).hour;
    return hour < 7 || hour >= 19;
  }

  function autoShiftCode(now) {
    const iso = shiftDayISO(now);
    const half = halfForShiftDay(iso) || 'FH';
    return half + (isNightNow(now) ? 'N' : 'D');
  }

  function normalizeShift(code) {
    if (!code) return null;
    const s = String(code).toUpperCase().replace(/\s+/g, '');
    if (SHIFTS.includes(s)) return s;
    if (s === 'FHDAYS' || s === 'FHDAY') return 'FHD';
    if (s === 'FHNIGHTS' || s === 'FHNIGHT') return 'FHN';
    if (s === 'BHDAYS' || s === 'BHDAY') return 'BHD';
    if (s === 'BHNIGHTS' || s === 'BHNIGHT') return 'BHN';
    return null;
  }

  function shiftLabel(code) {
    return ({ FHD: 'FH Days', FHN: 'FH Nights', BHD: 'BH Days', BHN: 'BH Nights' })[code] || code;
  }

  function shiftWindow(code, isoDate, met) {
    const c = normalizeShift(code);
    const p = parseIsoDate(isoDate || shiftDayISO());
    if (!c || !p) return null;
    const night = c.charAt(2) === 'N';
    const startH = night ? 19 : 7;
    const startM = 0;
    const endH = night ? (met ? 6 : 5) : (met ? 18 : 17);
    const endM = 30;
    const endOff = night ? 1 : 0;
    const startMs = ctWallToUtcMs(p.y, p.mo, p.d, startH, startM);
    const endMs = ctWallToUtcMs(p.y, p.mo, p.d + endOff, endH, endM);
    return {
      code: c,
      night: night,
      met: !!met,
      date: isoFromYmd(p.y, p.mo, p.d),
      half: c.slice(0, 2),
      startCT: pad2(startH) + ':' + pad2(startM),
      endCT: pad2(endH) + ':' + pad2(endM) + (endOff ? ' (+1d)' : ''),
      startMs: startMs,
      endMs: endMs,
      wednesdayOwner: wednesdayOwner(isoFromYmd(p.y, p.mo, p.d))
    };
  }

  /** Absolute-range strings matching QMS date picker (offset America/Chicago). */
  function formatOffsetIso(ms) {
    const d = new Date(ms);
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset'
    }).formatToParts(d);
    const get = (t) => (parts.find((x) => x.type === t) || {}).value || '00';
    const y = get('year');
    const mo = get('month');
    const day = get('day');
    const h = get('hour');
    const mi = get('minute');
    const s = get('second');
    let off = (parts.find((x) => x.type === 'timeZoneName') || {}).value || 'GMT-05:00';
    off = off.replace(/^GMT/, '').replace(/^UTC/, '') || '-05:00';
    if (/^[+-]\d{2}$/.test(off)) off += ':00';
    return y + '-' + mo + '-' + day + 'T' + h + ':' + mi + ':' + s + off;
  }

  function rangeLabel(win) {
    if (!win) return '';
    return formatOffsetIso(win.startMs) + ' — ' + formatOffsetIso(win.endMs);
  }

  /** Readable fallback when ISO offset formatting is unavailable in the browser. */
  function humanRange(win) {
    if (!win) return '';
    return win.date + '  ' + win.startCT + ' → ' + win.endCT + ' CT' + (win.met ? ' +MET' : '');
  }

  /** Date/time strings for the QMS AppHub absolute-range picker (YYYY/MM/DD, HH:mm:ss). */
  function qmsPickerFields(code, isoDate, met) {
    const win = shiftWindow(code, isoDate, met);
    if (!win) return null;
    const start = ctParts(win.startMs);
    const end = ctParts(win.endMs);
    const slash = (p) => p.y + '/' + pad2(p.mo + 1) + '/' + pad2(p.d);
    return {
      shiftCode: win.code,
      shiftDay: win.date,
      met: !!win.met,
      startDate: slash(start),
      startTime: pad2(start.hour) + ':' + pad2(start.min) + ':00',
      endDate: slash(end),
      endTime: pad2(end.hour) + ':' + pad2(end.min) + ':00',
      rangeLabel: rangeLabel(win),
      humanRange: humanRange(win),
      key: win.date + '|' + win.code + '|' + (win.met ? '1' : '0')
    };
  }

  /** Live window for the current clock (auto shift + auto shift-day). */
  function liveWindow(met) {
    const code = autoShiftCode();
    const day = shiftDayISO();
    const win = shiftWindow(code, day, met);
    const fields = qmsPickerFields(code, day, met);
    return { code, day, win, fields };
  }

  function allFourWindows(isoDate, met) {
    const date = isoDate || shiftDayISO();
    return SHIFTS.map((code) => shiftWindow(code, date, met)).filter(Boolean);
  }

  /**
   * Shift-days in a week (Sun–Sat) that belong to a half, honoring Wed ownership.
   * Returns ISO dates for Days (D) and Nights (N) codes.
   */
  function cornersForWeek(anyIsoInWeek) {
    const sun = weekSundayIso(anyIsoInWeek || shiftDayISO());
    const p = parseIsoDate(sun);
    const out = { FHD: [], FHN: [], BHD: [], BHN: [], wednesdayOwner: 'BOTH' };
    for (let i = 0; i < 7; i++) {
      const dt = new Date(p.y, p.mo, p.d + i);
      const iso = isoFromYmd(dt.getFullYear(), dt.getMonth(), dt.getDate());
      halvesForShiftDay(iso).forEach((half) => {
        out[half + 'D'].push(iso);
        out[half + 'N'].push(iso);
      });
    }
    return out;
  }

  function qmsUrl(kind) {
    const value = String(kind || '').toLowerCase();
    if (value === 'ppa' || value === 'qms-ppa') return QMS_PPA;
    if (value === 'mr' || value === 'qms-mr' || value === 'defects') return QMS_MR;
    if (value === 'epp' || value === 'qms-epp') return QMS_EPP;
    return QMS_FRX;
  }

  return {
    TZ,
    SHIFTS,
    WED_BH_EPOCH,
    QMS_FRX,
    QMS_PPA,
    QMS_MR,
    QMS_EPP,
    pad2,
    ctParts,
    ctWallToUtcMs,
    shiftDayISO,
    autoShiftCode,
    normalizeShift,
    shiftLabel,
    shiftWindow,
    rangeLabel,
    formatOffsetIso,
    humanRange,
    qmsPickerFields,
    liveWindow,
    wednesdayOwner,
    halvesForShiftDay,
    halfForShiftDay,
    isShiftScheduled,
    weekSundayIso,
    wednesdayOfWeek,
    daysInWeek,
    allFourWindows,
    cornersForWeek,
    qmsUrl,
    isNightNow
  };
});
