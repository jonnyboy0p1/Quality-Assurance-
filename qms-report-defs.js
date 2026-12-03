'use strict';
/**
 * Shared QMS report definitions and text parsers.
 * Runs in Node (tests/server) and in Tampermonkey after being loaded from the bridge.
 */
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.QmsReports = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const BASE = 'https://quality-reports.apphub.example.org/reports/';
  const REPORT_KINDS = ['frx', 'qms-ppa', 'qms-mr', 'qms-epp'];
  const DEFINITIONS = {
    frx: {
      kind: 'frx', slug: 'frx', label: 'FRX', title: 'Compliance Metrics — FRX',
      subtitle: 'Cartons processed vs non-compliant (freightLabel = MISSING)',
      url: BASE + 'frx'
    },
    'qms-ppa': {
      kind: 'qms-ppa', slug: 'ppa', label: 'PPA', title: 'Compliance Metrics — PPA',
      subtitle: 'Pallets processed vs non-compliant (message_sent = yes indicates alert sent)',
      url: BASE + 'ppa'
    },
    'qms-mr': {
      kind: 'qms-mr', slug: 'mr', label: 'Defects', title: 'Defect Metrics — MR',
      subtitle: 'Multi-read, no-csX, and wrong-FRX defects across inbound FRX events',
      url: BASE + 'mr'
    },
    'qms-epp': {
      kind: 'qms-epp', slug: 'epp', label: 'EPP', title: 'EPP Compliance',
      subtitle: 'Pallets processed with an ISA attached (target ≥ 95%)',
      url: BASE + 'epp'
    }
  };

  function normalizeKind(value) {
    const v = String(value || '').toLowerCase().trim();
    if (v === 'frx') return 'frx';
    if (v === 'ppa' || v === 'qms-ppa') return 'qms-ppa';
    if (v === 'mr' || v === 'defect' || v === 'defects' || v === 'qms-mr') return 'qms-mr';
    if (v === 'epp' || v === 'qms-epp') return 'qms-epp';
    return null;
  }

  function definition(value) {
    const kind = normalizeKind(value);
    return kind ? DEFINITIONS[kind] : null;
  }

  function detectSource(url) {
    try {
      const u = new URL(String(url || ''));
      if (u.hostname !== 'quality-reports.apphub.example.org') return null;
      const match = u.pathname.match(/^\/reports\/(frx|ppa|mr|epp)(?:\/|$)/i);
      return match ? normalizeKind(match[1]) : null;
    } catch (e) {
      return null;
    }
  }

  function count(raw) {
    if (raw == null || raw === '' || /%/.test(String(raw))) return null;
    const match = String(raw).match(/-?\d{1,3}(?:,\d{3})+|-?\d+/);
    if (!match) return null;
    const value = Number(match[0].replace(/,/g, ''));
    return Number.isInteger(value) && value >= 0 ? value : null;
  }

  function pct(raw) {
    if (raw == null || raw === '') return null;
    const match = String(raw).match(/(-?\d+(?:\.\d+)?)\s*%?/);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) && value >= 0 && value <= 100
      ? Math.round(value * 100) / 100
      : null;
  }

  function linesOf(raw) {
    return String(raw || '').split(/\r?\n/).map(function (line) {
      return line.replace(/\s+/g, ' ').trim();
    }).filter(Boolean);
  }

  function valueAfter(lines, labelRe, parser, excludeRe) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!labelRe.test(line) || (excludeRe && excludeRe.test(line)) || line.length > 64) continue;
      const inline = parser(line.replace(labelRe, '').replace(/[ⓘ]/g, '').trim());
      if (inline != null) return inline;
      for (let j = 1; j <= 4 && i + j < lines.length; j++) {
        const next = lines[i + j];
        if (/^(queried|total|missing|with\s+isa|compliant|non[-\s]?compliant|eligible|multi[-\s]?read|no\s*csx|wrong\s*frx|epp\s+compliance)/i.test(next) && parser(next) == null) break;
        const value = parser(next);
        if (value != null) return value;
      }
    }
    return null;
  }

  function queriedAt(raw) {
    const match = String(raw || '').match(/Queried:\s*([^\r\n·]+?)(?=\s*·|\r?$|\n)/im);
    return match ? match[1].replace(/\s+/g, ' ').trim() : null;
  }

  function parseFrx(lines, raw) {
    let eligible = valueAfter(lines, /^total\s+eligible\s+cartons?\s*ⓘ?$/i, count);
    let missing = valueAfter(lines, /^missing\s+labels?\s*ⓘ?$/i, count);
    let compliant = valueAfter(lines, /^compliant\s*ⓘ?$/i, count, /non|rate|eligible|missing/i);
    let rate = valueAfter(lines, /^eligible\s+rate\s*ⓘ?$/i, pct);
    if (compliant == null && eligible != null && missing != null) compliant = Math.max(0, eligible - missing);
    if (missing == null && eligible != null && compliant != null) missing = Math.max(0, eligible - compliant);
    if (rate == null && compliant != null && eligible) rate = Math.round((compliant / eligible) * 10000) / 100;
    return {
      kind: 'frx',
      totalCartons: valueAfter(lines, /^total\s+cartons?\s*ⓘ?$/i, count),
      totalEligible: eligible,
      missingLabels: missing,
      compliant: compliant,
      compliancePct: rate,
      queriedAt: queriedAt(raw)
    };
  }

  function parsePpa(lines, raw) {
    let total = valueAfter(lines, /^total\s+pallets?\s*ⓘ?$/i, count);
    let non = valueAfter(lines, /^non[-\s]?compliant\s*ⓘ?$/i, count);
    let compliant = valueAfter(lines, /^compliant\s*ⓘ?$/i, count, /non|rate/i);
    let rate = valueAfter(lines, /^compliance\s+rate\s*ⓘ?$/i, pct);
    if (compliant == null && total != null && non != null) compliant = Math.max(0, total - non);
    if (non == null && total != null && compliant != null) non = Math.max(0, total - compliant);
    if (rate == null && compliant != null && total) rate = Math.round((compliant / total) * 10000) / 100;
    return {
      kind: 'qms-ppa', totalPallets: total, nonCompliant: non, compliant: compliant,
      compliancePct: rate, queriedAt: queriedAt(raw)
    };
  }

  function parseMr(lines, raw) {
    const normalized = String(raw || '').replace(/\s+/g, ' ');
    const judged = normalized.match(/wrong[-–‑]?frx\s+judged\s+([\d,]+)\s+of\s+[\d,]+\s+cartons\s+\(([\d.]+)\s*%\s+coverage\).*?([\d,]+)\s+could\s+not\s+be\s+judged/i);
    return {
      kind: 'qms-mr',
      totalEvents: valueAfter(lines, /^total\s+events?\s*ⓘ?$/i, count),
      multiReads: valueAfter(lines, /^multi[-\s]?reads?\s*ⓘ?$/i, count),
      multiReadPct: valueAfter(lines, /^multi[-\s]?read\s+rate\s*ⓘ?$/i, pct),
      noCsx: valueAfter(lines, /^no\s+csx\s*ⓘ?$/i, count),
      noCsxPct: valueAfter(lines, /^no\s+csx\s+rate\s*ⓘ?$/i, pct),
      wrongFrx: valueAfter(lines, /^wrong\s+frx\s*ⓘ?$/i, count),
      wrongFrxPct: valueAfter(lines, /^wrong\s+frx\s+rate(?:\s*\(partial\))?\s*ⓘ?$/i, pct),
      judgedCartons: judged ? count(judged[1]) : null,
      judgedCoveragePct: judged ? pct(judged[2]) : null,
      unjudgedCartons: judged ? count(judged[3]) : null,
      queriedAt: queriedAt(raw)
    };
  }

  function parseEpp(lines, raw) {
    let total = valueAfter(lines, /^total\s+pallets?\s*ⓘ?$/i, count);
    let missing = valueAfter(lines, /^missing\s+isa\s*ⓘ?$/i, count);
    let withIsa = valueAfter(lines, /^with\s+isa\s*ⓘ?$/i, count);
    let rate = valueAfter(lines, /^epp\s+compliance\s*ⓘ?$/i, pct);
    if (withIsa == null && total != null && missing != null) withIsa = Math.max(0, total - missing);
    if (missing == null && total != null && withIsa != null) missing = Math.max(0, total - withIsa);
    if (rate == null && withIsa != null && total) rate = Math.round((withIsa / total) * 10000) / 100;
    return {
      kind: 'qms-epp', totalPallets: total, missingIsa: missing, withIsa: withIsa,
      compliancePct: rate, queriedAt: queriedAt(raw)
    };
  }

  function parsePageText(value, raw) {
    const kind = normalizeKind(value);
    const lines = linesOf(raw);
    if (kind === 'frx') return parseFrx(lines, raw);
    if (kind === 'qms-ppa') return parsePpa(lines, raw);
    if (kind === 'qms-mr') return parseMr(lines, raw);
    if (kind === 'qms-epp') return parseEpp(lines, raw);
    return null;
  }

  function metricsReady(value, metrics) {
    const kind = normalizeKind(value);
    const m = metrics || {};
    if (kind === 'frx') return Number.isInteger(m.totalEligible) && Number.isInteger(m.compliant) && m.compliancePct != null;
    if (kind === 'qms-ppa') return Number.isInteger(m.totalPallets) && m.compliancePct != null;
    if (kind === 'qms-mr') return Number.isInteger(m.totalEvents) && Number.isInteger(m.multiReads) && Number.isInteger(m.noCsx);
    if (kind === 'qms-epp') return Number.isInteger(m.totalPallets) && Number.isInteger(m.withIsa) && m.compliancePct != null;
    return false;
  }

  return {
    REPORT_KINDS: REPORT_KINDS,
    DEFINITIONS: DEFINITIONS,
    normalizeKind: normalizeKind,
    definition: definition,
    detectSource: detectSource,
    parsePageText: parsePageText,
    metricsReady: metricsReady
  };
});
