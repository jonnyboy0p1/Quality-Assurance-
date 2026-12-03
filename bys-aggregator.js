// By Shift aggregator — rolls up PPA + EPP (Pallet Provenance) bridge scrapes
// into weekly buckets matching the Jan–Mar sheet layout (Wk1 = 2026-01-04).

const fs = require('fs');
const path = require('path');

const BYS_WEEK_EPOCH = '2026-01-04';
const METRICS_START = '2026-04-01';
const BYS_SHIFTS = ['FHD', 'FHN', 'BHD', 'BHN'];
const METRICS_FILE = path.join(__dirname, 'bys-metrics.json');

function parsePct(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = parseFloat(String(raw).replace('%', '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

function ppaPct(data) {
  const k = (data && data.kpis) || {};
  return parsePct(k.ppaScanCompliance || k.ppaCompliance);
}

function eppPct(data) {
  const k = (data && data.kpis) || {};
  return parsePct(k.palletProvenance || k.eppCompliance);
}

function normalizeShift(s, fallback) {
  if (!s) s = fallback;
  if (!s) return null;
  s = String(s).toUpperCase();
  if (BYS_SHIFTS.includes(s)) return s;
  const fb = fallback && BYS_SHIFTS.includes(String(fallback).toUpperCase())
    ? String(fallback).toUpperCase() : null;
  if (s === 'FH') return fb || 'FHN';
  if (s === 'BH') return fb || 'BHD';
  return null;
}

function metricStoreKey(data, fallbackShift) {
  if (!data) return null;
  const shift = normalizeShift(data.dashboardShift || data.shift, fallbackShift);
  if (!shift) return null;
  const date = data.proceedDate || data.processedDateEnd || data.processedDate;
  if (!date || date < METRICS_START) return null;
  return date + '|' + shift;
}

function weekNumForDate(isoDate) {
  const d = new Date(isoDate + 'T12:00:00');
  const start = new Date(BYS_WEEK_EPOCH + 'T12:00:00');
  const diff = Math.floor((d - start) / 86400000);
  if (diff < 0) return null;
  return Math.floor(diff / 7) + 1;
}

function weekStartDate(n) {
  const d = new Date(BYS_WEEK_EPOCH + 'T12:00:00');
  d.setDate(d.getDate() + (n - 1) * 7);
  return d;
}

function weekSaturdayIso(weekNum) {
  const d = weekStartDate(weekNum);
  d.setDate(d.getDate() + 6);
  return d.toISOString().slice(0, 10);
}

function bucketProceedDate(isoDate) {
  if (!isoDate) return null;
  const wk = weekNumForDate(isoDate);
  return wk ? weekSaturdayIso(wk) : isoDate;
}

function hasMetricValue(source, data) {
  if (!data) return false;
  if (source === 'ppa') return ppaPct(data) !== null;
  if (source === 'epp') return eppPct(data) !== null;
  return false;
}

function ensureProceedDate(data, shift, fallbackTs) {
  const out = Object.assign({}, data || {});
  const start = out.processedDate;
  const end = out.processedDateEnd || out.processedDate;
  if (end) out.proceedDate = end;
  else if (fallbackTs) out.proceedDate = String(fallbackTs).slice(0, 10);
  if (!out.proceedDate) return out;
  if (start && end && start !== end) out.rangeAggregate = true;
  const sh = normalizeShift(out.dashboardShift || out.shift, shift);
  if (sh) {
    out.dashboardShift = sh;
    out.shift = sh;
  }
  const bucketed = bucketProceedDate(out.proceedDate);
  if (bucketed) {
    out.proceedDate = bucketed;
    out.processedDate = bucketed;
    out.processedDateEnd = bucketed;
  }
  out.rangeAggregate = false;
  return out;
}

function prepareMetricPost(source, data, shift, timestamp) {
  return ensureProceedDate(data, shift, timestamp);
}

function fmtMd(d) {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return m + '/' + day;
}

function weekMeta(n) {
  const start = weekStartDate(n);
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  return {
    n,
    range: fmtMd(start) + ' \u2013 ' + fmtMd(end),
    month: start.getMonth() + 1
  };
}

function avg(nums) {
  const ok = nums.filter(v => v !== null && v !== undefined && !isNaN(v));
  if (!ok.length) return null;
  return ok.reduce((a, b) => a + b, 0) / ok.length;
}

const ORIGIN_RANK = { scrape: 1, 'ppa-events-csv': 2, ingest: 3 };

function dataOriginRank(data) {
  const o = (data && (data.dataOrigin || data.source)) || 'scrape';
  if (o === 'ppa-events-csv') return ORIGIN_RANK['ppa-events-csv'];
  if (o === 'ingest' || o === 'metrics-csv' || o === 'metrics-json') return ORIGIN_RANK.ingest;
  return ORIGIN_RANK.scrape;
}

function mergeEntry(map, key, entry, tsField) {
  if (!key || !entry) return false;
  const prev = map[key];
  const prevTs = prev && (prev.timestamp || prev.receivedAt);
  const newTs = entry.timestamp || entry.receivedAt || tsField;
  if (!prev || !prevTs || (newTs && newTs >= prevTs)) {
    map[key] = Object.assign({ key }, entry);
    return true;
  }
  return false;
}

// Housed/ingested data outranks QuickSight scrapes; same rank keeps newer timestamp.
function mergeEntryAuthoritative(map, key, entry, tsField) {
  if (!key || !entry) return false;
  const prev = map[key];
  if (!prev) {
    map[key] = Object.assign({ key }, entry);
    return true;
  }
  const prevRank = dataOriginRank(prev.data);
  const newRank = dataOriginRank(entry.data);
  if (newRank > prevRank) {
    map[key] = Object.assign({ key }, entry);
    return true;
  }
  if (newRank < prevRank) return false;
  return mergeEntry(map, key, entry, tsField);
}

function loadMetricsStore() {
  try {
    if (fs.existsSync(METRICS_FILE)) {
      return JSON.parse(fs.readFileSync(METRICS_FILE, 'utf8'));
    }
  } catch (e) {
    console.warn('[bys] Could not load metrics file:', e.message);
  }
  return { ppaByKey: {}, eppByKey: {} };
}

function saveMetricsStore(ppaByKey, eppByKey) {
  try {
    fs.writeFileSync(METRICS_FILE, JSON.stringify({ ppaByKey, eppByKey }, null, 2));
  } catch (e) {
    console.warn('[bys] Could not save metrics file:', e.message);
  }
}

function ingestLogs(logDir, ppaByKey, eppByKey) {
  if (!fs.existsSync(logDir)) return 0;
  let n = 0;
  const files = fs.readdirSync(logDir).filter(f => f.endsWith('.jsonl')).sort();
  files.forEach(file => {
    const day = file.replace('.jsonl', '');
    if (day < '2026-04-01') return;
    const lines = fs.readFileSync(path.join(logDir, file), 'utf8').split('\n');
    lines.forEach(line => {
      if (!line.trim()) return;
      try {
        const row = JSON.parse(line);
        const src = row.source;
        if (src !== 'ppa' && src !== 'epp') return;
        const payload = row.payload || {};
        let data = payload.data;
        if (!data) return;
        data = prepareMetricPost(row.source, data, payload.shift, payload.timestamp || row.ts);
        let key = metricStoreKey(data, payload.shift);
        if (!key && hasMetricValue(row.source, data)) {
          data = ensureProceedDate(data, payload.shift, payload.timestamp || row.ts);
          key = metricStoreKey(data, payload.shift);
        }
        if (!key) return;
        const entry = {
          data,
          shift: payload.shift,
          timestamp: payload.timestamp || row.ts,
          receivedAt: row.ts
        };
        if (src === 'ppa') mergeEntry(ppaByKey, key, entry);
        else mergeEntry(eppByKey, key, entry);
        n++;
      } catch (e) { /* skip bad line */ }
    });
  });
  return n;
}

function buildByShiftWeeks(ppaByKey, eppByKey) {
  const buckets = {};

  function add(map, field, getPct) {
    Object.keys(map || {}).forEach(key => {
      const [date, shift] = key.split('|');
      if (!date || date < METRICS_START) return;
      const wk = weekNumForDate(date);
      if (!wk || wk < 13) return;
      const pct = getPct(map[key].data);
      if (pct === null) return;
      if (!buckets[wk]) {
        buckets[wk] = { ppa: {}, epp: {} };
        BYS_SHIFTS.forEach(s => { buckets[wk].ppa[s] = []; buckets[wk].epp[s] = []; });
      }
      if (!buckets[wk][field][shift]) buckets[wk][field][shift] = [];
      buckets[wk][field][shift].push(pct);
    });
  }

  add(ppaByKey, 'ppa', d => ppaPct(d));
  add(eppByKey, 'epp', d => eppPct(d));

  const weeks = Object.keys(buckets).map(Number).sort((a, b) => a - b).map(wk => {
    const b = buckets[wk];
    const meta = weekMeta(wk);
    const ppa = {}, epp = {};
    BYS_SHIFTS.forEach(s => {
      ppa[s] = avg(b.ppa[s]);
      epp[s] = avg(b.epp[s]);
    });
    const eppVals = BYS_SHIFTS.map(s => epp[s]).filter(v => v !== null);
    return {
      n: meta.n,
      range: meta.range,
      month: meta.month,
      bridge: true,
      noDefect: true,
      ppa,
      epp,
      imptAvg: avg(eppVals),
      dc: {}
    };
  });

  return weeks;
}

function applyMetricGrid(map, source, parentData, grid, timestamp) {
  if (!Array.isArray(grid)) return 0;
  let n = 0;
  grid.forEach(cell => {
    if (!cell || !cell.date || !cell.shift) return;
    const bucketed = bucketProceedDate(cell.date) || cell.date;
    const kpis = Object.assign({}, (parentData && parentData.kpis) || {});
    const pct = typeof cell.pct === 'number' ? cell.pct.toFixed(2) + '%' : cell.pct;
    if (source === 'ppa') {
      kpis.ppaScanCompliance = pct;
      kpis.ppaCompliance = pct;
    } else {
      kpis.palletProvenance = pct;
      kpis.eppCompliance = pct;
    }
    const cellData = prepareMetricPost(source, Object.assign({}, parentData, {
      proceedDate: bucketed,
      processedDate: bucketed,
      processedDateEnd: bucketed,
      dashboardShift: cell.shift,
      shift: cell.shift,
      kpis
    }), cell.shift, timestamp);
    const key = metricStoreKey(cellData, cell.shift);
    if (!key) return;
    mergeEntry(map, key, { data: cellData, shift: cell.shift, timestamp, receivedAt: timestamp });
    n++;
  });
  return n;
}

module.exports = {
  BYS_SHIFTS,
  METRICS_START,
  metricStoreKey,
  ppaStoreKey: metricStoreKey,
  normalizeShift,
  loadMetricsStore,
  saveMetricsStore,
  ingestLogs,
  buildByShiftWeeks,
  ensureProceedDate,
  bucketProceedDate,
  weekSaturdayIso,
  hasMetricValue,
  prepareMetricPost,
  applyMetricGrid,
  mergeEntry,
  mergeEntryAuthoritative,
  dataOriginRank
};
