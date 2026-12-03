// PPA events CSV import — computes PPA Scan Compliance from paX event exports.
// Denominator: unique paX with a level-2 event. Scanned: level-2 rows with BarcodeType.

const fs = require('fs');
const path = require('path');
const bys = require('./bys-aggregator');

const CT = 'America/Chicago';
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
  const headers = parseCsvLine(lines[0]).map(h => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cells = parseCsvLine(lines[i]);
    const row = {};
    headers.forEach((h, idx) => { row[h] = cells[idx] != null ? cells[idx] : ''; });
    rows.push(row);
  }
  return rows;
}

function ctParts(iso) {
  const d = new Date(iso);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: CT,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false
  });
  const parts = {};
  fmt.formatToParts(d).forEach(p => { if (p.type !== 'literal') parts[p.type] = p.value; });
  const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const day = dayMap[parts.weekday] != null ? dayMap[parts.weekday] : 0;
  const hour = Number(parts.hour);
  const y = parts.year;
  const m = parts.month;
  const dd = parts.day;
  return { day, hour, dateIso: `${y}-${m}-${dd}` };
}

function shiftFromIso(iso) {
  const { day, hour } = ctParts(iso);
  const isNight = hour < 7 || hour >= 19;
  let shiftDay = day;
  if (isNight && hour < 7) shiftDay = (day + 6) % 7;
  const half = (shiftDay >= 0 && shiftDay <= 2) ? 'FH' : 'BH';
  return half + (isNight ? 'N' : 'D');
}

function proceedDateFromIso(iso) {
  const { day, hour, dateIso } = ctParts(iso);
  const isNight = hour < 7 || hour >= 19;
  if (!isNight || hour >= 7) return dateIso;
  const d = new Date(dateIso + 'T12:00:00');
  d.setDate(d.getDate() - 1);
  return d.toISOString().slice(0, 10);
}

function aggregateRows(rows) {
  const pax = {};

  rows.forEach(row => {
    const paxId = String(row.PAX || row.pax || '').trim();
    const time = String(row.Time || row.time || '').trim();
    const level = String(row.Level || row.level || '').trim();
    if (!paxId || !time) return;

    if (!pax[paxId]) {
      pax[paxId] = { levels: new Set(), l2Scan: false, shift: null, proceedDate: null };
    }
    const rec = pax[paxId];
    rec.levels.add(level);

    const sh = shiftFromIso(time);
    const pd = proceedDateFromIso(time);
    if (level === '2') {
      rec.shift = sh;
      rec.proceedDate = pd;
      const bt = String(row.BarcodeType || row.barcodeType || '').trim();
      if (bt) rec.l2Scan = true;
    } else if (!rec.shift) {
      rec.shift = sh;
      rec.proceedDate = pd;
    }
  });

  const raw = {};
  Object.keys(pax).forEach(id => {
    const rec = pax[id];
    if (!rec.levels.has('2') || !rec.shift || !rec.proceedDate) return;
    const bucketed = bys.bucketProceedDate(rec.proceedDate) || rec.proceedDate;
    const key = bucketed + '|' + rec.shift;
    if (!raw[key]) raw[key] = { scanned: 0, denominator: 0, proceedDate: bucketed, shift: rec.shift };
    raw[key].denominator++;
    if (rec.l2Scan) raw[key].scanned++;
  });

  const entries = {};
  Object.keys(raw).forEach(key => {
    const b = raw[key];
    if (b.proceedDate < bys.METRICS_START) return;
    const pct = b.denominator > 0
      ? (Math.round((b.scanned / b.denominator) * 10000) / 100).toFixed(2) + '%'
      : null;
    if (!pct) return;
    entries[key] = {
      data: {
        type: 'ppa',
        dataOrigin: 'ppa-events-csv',
        proceedDate: b.proceedDate,
        processedDate: b.proceedDate,
        processedDateEnd: b.proceedDate,
        dashboardShift: b.shift,
        shift: b.shift,
        kpis: {
          ppaScanCompliance: pct,
          ppaCompliance: pct,
          scannedTotal: b.scanned,
          denominatorTotal: b.denominator,
          targetShift: b.shift
        }
      },
      shift: b.shift,
      timestamp: new Date().toISOString(),
      receivedAt: new Date().toISOString()
    };
  });

  return {
    entries,
    paxCount: Object.keys(pax).length,
    rowCount: rows.length,
    bucketCount: Object.keys(entries).length
  };
}

function mergeIntoPpaByKey(ppaByKey, entries) {
  let merged = 0;
  Object.keys(entries).forEach(key => {
    if (bys.mergeEntryAuthoritative(ppaByKey, key, entries[key])) merged++;
  });
  return merged;
}

function importCsvText(text, ppaByKey) {
  const rows = parseCsv(text);
  if (!rows.length) return { ok: false, error: 'No data rows in CSV' };
  const agg = aggregateRows(rows);
  const merged = mergeIntoPpaByKey(ppaByKey, agg.entries);
  return {
    ok: true,
    rows: agg.rowCount,
    pax: agg.paxCount,
    buckets: agg.bucketCount,
    merged,
    keys: Object.keys(agg.entries).sort()
  };
}

function importCsvFile(filePath, ppaByKey) {
  const text = fs.readFileSync(filePath, 'utf8');
  const result = importCsvText(text, ppaByKey);
  if (result.ok) result.file = path.basename(filePath);
  return result;
}

function importDirectory(dir, ppaByKey) {
  if (!fs.existsSync(dir)) return { ok: true, files: [], merged: 0 };
  const files = fs.readdirSync(dir).filter(f => /\.csv$/i.test(f)).sort();
  const results = [];
  let merged = 0;
  files.forEach(file => {
    const r = importCsvFile(path.join(dir, file), ppaByKey);
    results.push(r);
    if (r.ok) merged += r.merged || 0;
  });
  return { ok: true, files: results, merged };
}

module.exports = {
  parseCsv,
  shiftFromIso,
  proceedDateFromIso,
  aggregateRows,
  importCsvText,
  importCsvFile,
  importDirectory,
  mergeIntoPpaByKey,
  BYS_SHIFTS
};
