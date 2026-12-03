'use strict';
/**
 * QMS report store — FRX, PPA, Defects/MR, and EPP by shift window.
 * Keys: YYYY-MM-DD|FHD  (shift-day | corner)
 */
const fs = require('fs');
const path = require('path');
const qms = require('./qms-shifts');
const reports = require('./qms-report-defs');

const STORE_FILE = path.join(__dirname, 'qms-compliance.json');
const KINDS = reports.REPORT_KINDS.slice();

function emptyStore() {
  return { frxByKey: {}, qmsPpaByKey: {}, qmsMrByKey: {}, qmsEppByKey: {}, updatedAt: null };
}

function loadStore() {
  try {
    if (!fs.existsSync(STORE_FILE)) return emptyStore();
    const raw = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    return {
      frxByKey: raw.frxByKey || {},
      qmsPpaByKey: raw.qmsPpaByKey || {},
      qmsMrByKey: raw.qmsMrByKey || {},
      qmsEppByKey: raw.qmsEppByKey || {},
      updatedAt: raw.updatedAt || null
    };
  } catch (e) {
    return emptyStore();
  }
}

function saveStore(store) {
  const out = {
    frxByKey: store.frxByKey || {},
    qmsPpaByKey: store.qmsPpaByKey || {},
    qmsMrByKey: store.qmsMrByKey || {},
    qmsEppByKey: store.qmsEppByKey || {},
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(STORE_FILE, JSON.stringify(out, null, 2));
  return out;
}

function mapFor(store, kind) {
  if (kind === 'qms-ppa') return store.qmsPpaByKey || (store.qmsPpaByKey = {});
  if (kind === 'qms-mr') return store.qmsMrByKey || (store.qmsMrByKey = {});
  if (kind === 'qms-epp') return store.qmsEppByKey || (store.qmsEppByKey = {});
  return store.frxByKey || (store.frxByKey = {});
}

function storeKey(shiftDay, shift) {
  const sh = qms.normalizeShift(shift);
  if (!shiftDay || !sh) return null;
  return shiftDay + '|' + sh;
}

function parseNum(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = parseFloat(String(raw).replace(/,/g, '').replace(/%/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === ',' && !inQ) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

function parseCsv(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (!lines.length) return [];
  const headers = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cells = parseCsvLine(lines[i]);
    const row = {};
    headers.forEach((h, idx) => { row[h] = cells[idx] != null ? cells[idx].trim() : ''; });
    rows.push(row);
  }
  return rows;
}

function pick(row, names) {
  for (let i = 0; i < names.length; i++) {
    const v = row[names[i]];
    if (v !== undefined && v !== '') return v;
  }
  return '';
}

function buildFrxMetrics(row) {
  // Accept CSV snake_case and scrape camelCase (totalCartons, totalEligible, …).
  const total = parseNum(pick(row, [
    'total_cartons', 'totalcartons', 'totalCartons', 'total', 'cartons'
  ]));
  const eligible = parseNum(pick(row, [
    'eligible_cartons', 'total_eligible', 'totaleligible', 'totalEligible',
    'eligiblecartons', 'eligibleCartons', 'eligible'
  ]));
  let missing = parseNum(pick(row, [
    'missing_labels', 'missinglabels', 'missingLabels', 'missing',
    'non_compliant', 'noncompliant', 'nonCompliant'
  ]));
  let compliant = parseNum(pick(row, [
    'compliant', 'compliant_cartons', 'compliantcartons', 'compliantCartons'
  ]));
  let rate = parseNum(pick(row, [
    'compliance_pct', 'compliancepct', 'compliancePct',
    'eligible_rate', 'eligiblerate', 'eligibleRate',
    'rate', 'pct', 'compliance'
  ]));

  if (compliant == null && eligible != null && missing != null) {
    compliant = Math.max(0, eligible - missing);
  }
  if (missing == null && eligible != null && compliant != null) {
    missing = Math.max(0, eligible - compliant);
  }
  if (rate == null && compliant != null && eligible) {
    rate = Math.round((compliant / eligible) * 10000) / 100;
  }

  return {
    kind: 'frx',
    totalCartons: total,
    totalEligible: eligible,
    missingLabels: missing,
    compliant: compliant,
    compliancePct: rate,
    queriedAt: pick(row, ['queried_at', 'queriedAt', 'queried']) || null,
    note: 'Palletized loads only · freightLabel = MISSING'
  };
}

function buildPpaMetrics(row) {
  const total = parseNum(pick(row, [
    'total_pallets', 'totalpallets', 'totalPallets', 'total', 'pallets'
  ]));
  let non = parseNum(pick(row, [
    'non_compliant', 'noncompliant', 'nonCompliant', 'alerts', 'message_sent', 'messageSent'
  ]));
  let compliant = parseNum(pick(row, [
    'compliant', 'compliant_pallets', 'compliantpallets', 'compliantPallets'
  ]));
  let rate = parseNum(pick(row, [
    'compliance_pct', 'compliancepct', 'compliancePct', 'rate', 'pct', 'compliance'
  ]));

  if (compliant == null && total != null && non != null) {
    compliant = Math.max(0, total - non);
  }
  if (non == null && total != null && compliant != null) {
    non = Math.max(0, total - compliant);
  }
  if (rate == null && compliant != null && total) {
    rate = Math.round((compliant / total) * 10000) / 100;
  }

  return {
    kind: 'qms-ppa',
    totalPallets: total,
    nonCompliant: non,
    compliant: compliant,
    compliancePct: rate,
    queriedAt: pick(row, ['queried_at', 'queriedAt', 'queried']) || null,
    note: 'message_sent = yes indicates alert sent'
  };
}

function buildMrMetrics(row) {
  const total = parseNum(pick(row, ['total_events', 'totalevents', 'totalEvents', 'total']));
  const multiReads = parseNum(pick(row, ['multi_reads', 'multireads', 'multiReads']));
  let multiReadPct = parseNum(pick(row, ['multi_read_pct', 'multireadpct', 'multiReadPct', 'multi_read_rate']));
  const noCsx = parseNum(pick(row, ['no_csx', 'nocsx', 'noCsx']));
  let noCsxPct = parseNum(pick(row, ['no_csx_pct', 'nocsxpct', 'noCsxPct', 'no_csx_rate']));
  const wrongFrx = parseNum(pick(row, ['wrong_frx', 'wrongfrx', 'wrongFrx']));
  const judgedCartons = parseNum(pick(row, ['judged_cartons', 'judgedcartons', 'judgedCartons']));
  let wrongFrxPct = parseNum(pick(row, ['wrong_frx_pct', 'wrongfrxpct', 'wrongFrxPct', 'wrong_frx_rate']));
  const judgedCoveragePct = parseNum(pick(row, ['judged_coverage_pct', 'judgedcoveragepct', 'judgedCoveragePct']));
  const unjudgedCartons = parseNum(pick(row, ['unjudged_cartons', 'unjudgedcartons', 'unjudgedCartons']));
  if (multiReadPct == null && multiReads != null && total) multiReadPct = Math.round((multiReads / total) * 10000) / 100;
  if (noCsxPct == null && noCsx != null && total) noCsxPct = Math.round((noCsx / total) * 10000) / 100;
  if (wrongFrxPct == null && wrongFrx != null && judgedCartons) wrongFrxPct = Math.round((wrongFrx / judgedCartons) * 10000) / 100;
  return {
    kind: 'qms-mr',
    totalEvents: total,
    multiReads,
    multiReadPct,
    noCsx,
    noCsxPct,
    wrongFrx,
    wrongFrxPct,
    judgedCartons,
    judgedCoveragePct,
    unjudgedCartons,
    queriedAt: pick(row, ['queried_at', 'queriedAt', 'queried']) || null,
    note: 'Multi-read, no-csX, and wrong-FRX defects'
  };
}

function buildEppMetrics(row) {
  const total = parseNum(pick(row, ['total_pallets', 'totalpallets', 'totalPallets', 'total']));
  let missing = parseNum(pick(row, ['missing_isa', 'missingisa', 'missingIsa', 'missing']));
  let withIsa = parseNum(pick(row, ['with_isa', 'withisa', 'withIsa', 'compliant']));
  let rate = parseNum(pick(row, ['compliance_pct', 'compliancepct', 'compliancePct', 'epp_compliance', 'rate', 'pct']));
  if (withIsa == null && total != null && missing != null) withIsa = Math.max(0, total - missing);
  if (missing == null && total != null && withIsa != null) missing = Math.max(0, total - withIsa);
  if (rate == null && withIsa != null && total) rate = Math.round((withIsa / total) * 10000) / 100;
  return {
    kind: 'qms-epp',
    totalPallets: total,
    missingIsa: missing,
    withIsa,
    compliancePct: rate,
    queriedAt: pick(row, ['queried_at', 'queriedAt', 'queried']) || null,
    note: 'Pallets with ISA attached · target ≥ 95%'
  };
}

function buildMetrics(kind, row) {
  if (kind === 'qms-ppa') return buildPpaMetrics(row);
  if (kind === 'qms-mr') return buildMrMetrics(row);
  if (kind === 'qms-epp') return buildEppMetrics(row);
  return buildFrxMetrics(row);
}

function hasCoreMetrics(kind, metrics) {
  if (kind === 'qms-ppa') return metrics.compliancePct != null || metrics.totalPallets != null || metrics.compliant != null;
  if (kind === 'qms-mr') return metrics.totalEvents != null || metrics.multiReads != null || metrics.noCsx != null || metrics.wrongFrx != null;
  if (kind === 'qms-epp') return metrics.compliancePct != null || metrics.totalPallets != null || metrics.withIsa != null;
  return metrics.compliancePct != null || metrics.totalEligible != null || metrics.totalCartons != null || metrics.compliant != null;
}

function rowToEntry(kind, row, ts) {
  const shiftDay = pick(row, ['shift_day', 'shift_date', 'proceed_date', 'date', 'day']);
  const shift = qms.normalizeShift(pick(row, ['shift', 'corner', 'dashboard_shift', 'target_shift']));
  if (!shiftDay || !shift) return null;

  const metrics = buildMetrics(kind, row);
  if (!hasCoreMetrics(kind, metrics)) return null;

  const startIso = pick(row, ['start_iso', 'range_start', 'start']);
  const endIso = pick(row, ['end_iso', 'range_end', 'end']);
  const win = qms.shiftWindow(shift, shiftDay, false);

  return {
    key: storeKey(shiftDay, shift),
    data: {
      type: kind,
      dataOrigin: pick(row, ['origin', 'data_origin']) || 'ingest',
      shiftDay,
      shift,
      dashboardShift: shift,
      rangeStart: startIso || (win && qms.formatOffsetIso(win.startMs)) || null,
      rangeEnd: endIso || (win && qms.formatOffsetIso(win.endMs)) || null,
      wednesdayOwner: qms.wednesdayOwner(shiftDay),
      queriedAt: row.queried_at || row.queried || null,
      metrics,
      kpis: metrics
    },
    shift,
    timestamp: ts || new Date().toISOString(),
    receivedAt: new Date().toISOString()
  };
}

function mergeEntry(map, entry) {
  if (!entry || !entry.key) return false;
  const prev = map[entry.key];
  if (!prev) {
    map[entry.key] = entry;
    return true;
  }
  const prevM = ((prev.data && prev.data.metrics) || (prev.data && prev.data.kpis) || {});
  const nextM = ((entry.data && entry.data.metrics) || (entry.data && entry.data.kpis) || {});
  const score = (m) => ['totalCartons', 'totalEligible', 'missingLabels', 'compliant', 'compliancePct',
    'totalPallets', 'nonCompliant', 'totalEvents', 'multiReads', 'multiReadPct', 'noCsx',
    'noCsxPct', 'wrongFrx', 'wrongFrxPct', 'judgedCartons', 'judgedCoveragePct',
    'unjudgedCartons', 'missingIsa', 'withIsa']
    .reduce((n, k) => n + (m[k] != null && m[k] !== '' ? 1 : 0), 0);
  const prevScore = score(prevM);
  const nextScore = score(nextM);
  // Prefer richer KPI payloads; only replace a full set with a sparse scrape if timestamps are newer AND richer/equal.
  if (nextScore < prevScore) {
    // Fill gaps on the previous entry from the new scrape, keep existing values.
    const mergedMetrics = Object.assign({}, prevM);
    Object.keys(nextM).forEach((k) => {
      if (mergedMetrics[k] == null && nextM[k] != null) mergedMetrics[k] = nextM[k];
    });
    prev.data = prev.data || {};
    prev.data.metrics = mergedMetrics;
    prev.data.kpis = mergedMetrics;
    if (entry.data && entry.data.queriedAt) prev.data.queriedAt = entry.data.queriedAt;
    prev.receivedAt = entry.receivedAt || prev.receivedAt;
    prev.timestamp = entry.timestamp || prev.timestamp;
    map[entry.key] = prev;
    return true;
  }
  const prevTs = new Date(prev.receivedAt || prev.timestamp || 0).getTime();
  const nextTs = new Date(entry.receivedAt || entry.timestamp || 0).getTime();
  if (nextTs >= prevTs || nextScore > prevScore) {
    // Carry forward any fields the new scrape missed.
    if (entry.data) {
      const merged = Object.assign({}, prevM, nextM);
      Object.keys(prevM).forEach((k) => {
        if (nextM[k] == null && prevM[k] != null) merged[k] = prevM[k];
      });
      entry.data.metrics = merged;
      entry.data.kpis = merged;
      if (!entry.data.queriedAt && prev.data && prev.data.queriedAt) {
        entry.data.queriedAt = prev.data.queriedAt;
      }
    }
    map[entry.key] = entry;
    return true;
  }
  return false;
}

function importCsvText(kind, text, store) {
  if (!KINDS.includes(kind)) return { ok: false, error: 'Invalid kind' };
  const rows = parseCsv(text);
  const map = mapFor(store, kind);
  let merged = 0;
  let skipped = 0;
  const ts = new Date().toISOString();
  rows.forEach((row) => {
    const entry = rowToEntry(kind, row, ts);
    if (!entry) { skipped++; return; }
    if (mergeEntry(map, entry)) merged++;
    else skipped++;
  });
  return { ok: true, kind, merged, skipped, rows: rows.length };
}

function importJson(kind, body, store) {
  if (!KINDS.includes(kind)) return { ok: false, error: 'Invalid kind' };
  const map = mapFor(store, kind);
  const ts = new Date().toISOString();
  let rows = [];
  if (Array.isArray(body)) rows = body;
  else if (body && Array.isArray(body.rows)) rows = body.rows;
  else if (body && body.metrics) rows = [body];
  else if (body && typeof body === 'object') rows = [body];

  let merged = 0;
  let skipped = 0;
  rows.forEach((row) => {
    // Accept scrape-shaped payloads: { shiftDay, shift, metrics }
    const flat = Object.assign({}, row, row.metrics || row.kpis || {});
    if (row.shiftDay && !flat.shift_day) flat.shift_day = row.shiftDay;
    if (row.shift && !flat.shift) flat.shift = row.shift;
    const entry = rowToEntry(kind, flat, ts);
    if (!entry) {
      // Direct metrics object from scrape
      const shiftDay = row.shiftDay || row.shift_day || qms.shiftDayISO();
      const shift = qms.normalizeShift(row.shift || row.dashboardShift) || qms.autoShiftCode();
      const metrics = buildMetrics(kind, Object.assign({}, row, row.metrics || {}));
      const key = storeKey(shiftDay, shift);
      if (!key) { skipped++; return; }
      const win = qms.shiftWindow(shift, shiftDay, false);
      const e = {
        key,
        data: {
          type: kind,
          dataOrigin: row.dataOrigin || 'scrape',
          shiftDay,
          shift,
          dashboardShift: shift,
          queriedAt: row.queriedAt || (row.metrics && row.metrics.queriedAt) || metrics.queriedAt || null,
          rangeStart: row.rangeStart || (win && qms.formatOffsetIso(win.startMs)),
          rangeEnd: row.rangeEnd || (win && qms.formatOffsetIso(win.endMs)),
          wednesdayOwner: qms.wednesdayOwner(shiftDay),
          metrics,
          kpis: metrics
        },
        shift,
        timestamp: ts,
        receivedAt: ts
      };
      if (mergeEntry(map, e)) merged++;
      else skipped++;
      return;
    }
    if (row.dataOrigin) entry.data.dataOrigin = row.dataOrigin;
    if (mergeEntry(map, entry)) merged++;
    else skipped++;
  });
  return { ok: true, kind, merged, skipped, rows: rows.length };
}

function ingestBridgePost(kind, data, shift, timestamp, store) {
  const map = mapFor(store, kind);
  const payload = Object.assign({}, data || {}, { dataOrigin: (data && data.dataOrigin) || 'scrape' });
  if (!payload.shift && shift) payload.shift = shift;
  if (!payload.shiftDay && data && data.shiftDay) payload.shiftDay = data.shiftDay;
  if (!payload.shiftDay) payload.shiftDay = qms.shiftDayISO();
  // Flatten camelCase metrics onto the payload so buildFrx/PpaMetrics can see them.
  if (payload.metrics && typeof payload.metrics === 'object') {
    Object.keys(payload.metrics).forEach((k) => {
      if (payload[k] == null) payload[k] = payload.metrics[k];
    });
  }
  if (payload.queriedAt && payload.metrics && !payload.metrics.queriedAt) {
    payload.metrics.queriedAt = payload.queriedAt;
  }
  const result = importJson(kind, [payload], store);
  const key = storeKey(payload.shiftDay, qms.normalizeShift(payload.shift || shift) || qms.autoShiftCode());
  return { result, key, entry: key ? map[key] : null };
}

function sampleCsv(kind) {
  if (kind === 'qms-ppa') {
    return [
      'shift_day,shift,total_pallets,non_compliant,compliant,compliance_pct',
      '2026-08-11,FHN,343,0,343,100'
    ].join('\n') + '\n';
  }
  if (kind === 'qms-mr') {
    return [
      'shift_day,shift,total_events,multi_reads,multi_read_pct,no_csx,no_csx_pct,wrong_frx,wrong_frx_pct,judged_cartons,judged_coverage_pct,unjudged_cartons',
      '2026-09-02,FHN,6967,73,1.05,77,1.11,20,1.81,1102,15.82,2809'
    ].join('\n') + '\n';
  }
  if (kind === 'qms-epp') {
    return [
      'shift_day,shift,total_pallets,missing_isa,with_isa,compliance_pct',
      '2026-09-02,FHN,697,236,461,66.1'
    ].join('\n') + '\n';
  }
  return [
    'shift_day,shift,total_cartons,eligible_cartons,missing_labels,compliant,compliance_pct',
    '2026-08-10,FHN,36604,8741,828,7913,90.53'
  ].join('\n') + '\n';
}

function importDirectory(kind, dir, store) {
  if (!fs.existsSync(dir)) return { ok: true, merged: 0, files: [] };
  const files = fs.readdirSync(dir).filter((f) => /\.csv$/i.test(f) && !f.startsWith('_'));
  let merged = 0;
  const out = [];
  files.forEach((file) => {
    try {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      const r = importCsvText(kind, text, store);
      merged += r.merged || 0;
      out.push({ file, ok: r.ok, merged: r.merged, skipped: r.skipped });
    } catch (e) {
      out.push({ file, ok: false, error: e.message });
    }
  });
  return { ok: true, merged, files: out };
}

function summarize(store) {
  return {
    frxKeys: Object.keys(store.frxByKey || {}).length,
    qmsPpaKeys: Object.keys(store.qmsPpaByKey || {}).length,
    qmsMrKeys: Object.keys(store.qmsMrByKey || {}).length,
    qmsEppKeys: Object.keys(store.qmsEppByKey || {}).length,
    updatedAt: store.updatedAt || null
  };
}

module.exports = {
  KINDS,
  STORE_FILE,
  loadStore,
  saveStore,
  mapFor,
  storeKey,
  importCsvText,
  importJson,
  ingestBridgePost,
  sampleCsv,
  importDirectory,
  summarize,
  buildFrxMetrics,
  buildPpaMetrics,
  buildMrMetrics,
  buildEppMetrics,
  buildMetrics
};
