// Authoritative PPA / EPP metrics ingest — file drop or POST, not QuickSight scrape.
// CSV columns (header row required):
//   proceed_date, shift, compliance_pct [, scanned, denominator]
// Aliases: date, ppa_pct, epp_pct, pallet_provenance_pct, pct

const fs = require('fs');
const path = require('path');
const bys = require('./bys-aggregator');

const BYS_SHIFTS = bys.BYS_SHIFTS;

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
  const headers = parseCsvLine(lines[0]).map(h => h.trim().toLowerCase());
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

function normHeader(row, names) {
  for (let i = 0; i < names.length; i++) {
    const v = row[names[i]];
    if (v !== undefined && v !== '') return v;
  }
  return '';
}

function parsePct(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = parseFloat(String(raw).replace('%', '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function fmtPct(n) {
  return (Math.round(n * 100) / 100).toFixed(2) + '%';
}

function buildEntry(source, row, ts) {
  const date = normHeader(row, ['proceed_date', 'date', 'processed_date', 'proceeddate']);
  const shiftRaw = normHeader(row, ['shift', 'dashboard_shift', 'target_shift']);
  const shift = bys.normalizeShift(shiftRaw, shiftRaw);
  if (!date || !shift) return null;

  const pctRaw = source === 'ppa'
    ? normHeader(row, ['compliance_pct', 'ppa_pct', 'ppa_scan_compliance', 'ppa_compliance', 'pct'])
    : normHeader(row, ['compliance_pct', 'epp_pct', 'pallet_provenance_pct', 'pallet_provenance', 'epp_compliance', 'pct']);
  const pctNum = parsePct(pctRaw);
  if (pctNum === null) return null;

  const scanned = parseInt(normHeader(row, ['scanned', 'scanned_total', 'ppa_scanned', 'epp_scanned']).replace(/,/g, ''), 10);
  const denom = parseInt(normHeader(row, ['denominator', 'denominator_total', 'ppa_denominator', 'epp_denominator']).replace(/,/g, ''), 10);

  const bucketed = bys.bucketProceedDate(date) || date;
  const kpis = { targetShift: shift };
  if (source === 'ppa') {
    kpis.ppaScanCompliance = fmtPct(pctNum);
    kpis.ppaCompliance = kpis.ppaScanCompliance;
  } else {
    kpis.palletProvenance = fmtPct(pctNum);
    kpis.eppCompliance = kpis.palletProvenance;
  }
  if (Number.isFinite(scanned)) kpis.scannedTotal = scanned;
  if (Number.isFinite(denom)) kpis.denominatorTotal = denom;

  const data = {
    type: source,
    dataOrigin: 'ingest',
    proceedDate: bucketed,
    processedDate: bucketed,
    processedDateEnd: bucketed,
    dashboardShift: shift,
    shift,
    kpis
  };

  return {
    data,
    shift,
    timestamp: ts || new Date().toISOString(),
    receivedAt: new Date().toISOString()
  };
}

function rowsToEntries(source, rows, ts) {
  const entries = {};
  let skipped = 0;
  (rows || []).forEach(row => {
    const entry = buildEntry(source, row, ts);
    if (!entry) { skipped++; return; }
    const key = bys.metricStoreKey(entry.data, entry.shift);
    if (!key || key.split('|')[0] < bys.METRICS_START) { skipped++; return; }
    entries[key] = entry;
  });
  return { entries, skipped };
}

function mergeEntries(map, entries) {
  let merged = 0;
  let skipped = 0;
  Object.keys(entries).forEach(key => {
    if (bys.mergeEntryAuthoritative(map, key, entries[key])) merged++;
    else skipped++;
  });
  return { merged, skipped };
}

function importCsvText(source, text, map) {
  const rows = parseCsv(text);
  if (!rows.length) return { ok: false, error: 'No data rows in CSV' };
  const { entries, skipped: parseSkip } = rowsToEntries(source, rows);
  if (!Object.keys(entries).length) {
    return { ok: false, error: 'No valid rows (need proceed_date, shift, compliance_pct)' };
  }
  const { merged, skipped } = mergeEntries(map, entries);
  return {
    ok: true,
    source,
    rows: rows.length,
    merged,
    skipped: parseSkip + skipped,
    keys: Object.keys(entries).sort()
  };
}

function importJson(source, body, map) {
  let rows = [];
  if (Array.isArray(body)) rows = body;
  else if (body && Array.isArray(body.rows)) rows = body.rows;
  else return { ok: false, error: 'JSON must be an array or { rows: [...] }' };

  const normalized = rows.map(r => {
    const out = {};
    Object.keys(r || {}).forEach(k => { out[String(k).toLowerCase()] = r[k]; });
    return out;
  });

  const { entries, skipped: parseSkip } = rowsToEntries(source, normalized);
  if (!Object.keys(entries).length) {
    return { ok: false, error: 'No valid rows in JSON payload' };
  }
  const { merged, skipped } = mergeEntries(map, entries);
  return {
    ok: true,
    source,
    rows: rows.length,
    merged,
    skipped: parseSkip + skipped,
    keys: Object.keys(entries).sort()
  };
}

function importDirectory(source, dir, map) {
  if (!fs.existsSync(dir)) return { ok: true, files: [], merged: 0 };
  const files = fs.readdirSync(dir).filter(f => /\.csv$/i.test(f)).sort();
  const results = [];
  let merged = 0;
  files.forEach(file => {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    const r = importCsvText(source, text, map);
    r.file = file;
    results.push(r);
    if (r.ok) merged += r.merged || 0;
  });
  return { ok: true, source, files: results, merged };
}

function sampleCsv(source) {
  return 'proceed_date,shift,compliance_pct,scanned,denominator\n' +
    '2026-04-05,FHD,99.12,1500,1512\n' +
    '2026-04-05,FHN,' + (source === 'ppa' ? '98.85' : '97.40') + ',2100,2125\n';
}

module.exports = {
  BYS_SHIFTS,
  parseCsv,
  buildEntry,
  importCsvText,
  importJson,
  importDirectory,
  mergeEntries,
  sampleCsv
};
