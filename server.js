// Quality Metrics Bridge Server
// Collects data from Tampermonkey scrapes, file ingest, and API posts.
// Run: node server.js
// Endpoints:
//   POST /quality-bridge        — receive scraped data (piles, twms, four QMS reports; ppa/epp if ingest-only off)
//   POST /metrics-ingest/ppa    — housed PPA metrics (CSV or JSON)
//   POST /metrics-ingest/epp    — housed EPP metrics (CSV or JSON)
//   POST /metrics-ingest/frx    — QMS FRX compliance (CSV or JSON)
//   POST /metrics-ingest/qms-ppa — QMS PPA compliance (CSV or JSON)
//   POST /ppa-events-import     — PPA events CSV (computes compliance from paX events)
//   GET  /quality-data          — return latest from all sources
//   GET  /quality-report   — human-readable summary
//   GET  /                 — quality hub

const http = require('http');
const fs = require('fs');
const path = require('path');
const bys = require('./bys-aggregator');
const twmsStore = require('./twms-store');
const twmsPeriods = require('./twms-periods');
const ppaEvents = require('./ppa-events-import');
const metricsIngest = require('./metrics-ingest');
const pilesStore = require('./piles-store');
const qmsCompliance = require('./qms-compliance');
const qmsShifts = require('./qms-shifts');
const qmsReports = require('./qms-report-defs');
const qmsPullJobs = require('./qms-pull-jobs');

const PORT = parseInt(process.env.QUALITY_PORT || '4800');
// PPA/EPP default to file/API ingest â€” set METRICS_INGEST_ONLY=0 to allow QuickSight scrapes again.
const METRICS_INGEST_ONLY = process.env.METRICS_INGEST_ONLY !== '0' && process.env.METRICS_INGEST_ONLY !== 'false';

const store = {
  piles: null,
  audits: {},
  epp: null,
  ppa: null,
  ppaByKey: {},
  eppByKey: {},
  frxByKey: {},
  qmsPpaByKey: {},
  qmsMrByKey: {},
  qmsEppByKey: {},
  frx: null,
  'qms-ppa': null,
  'qms-mr': null,
  'qms-epp': null,
  twms: null,
  twmsByPeriod: {},
  diverts: null,
  ppaEventsImport: null,
  metricsIngest: { ppa: null, epp: null, frx: null, 'qms-ppa': null, 'qms-mr': null, 'qms-epp': null },
  // Dashboard → Tampermonkey job queue (in-memory only).
  pendingPilesBackfill: null,
  pendingQmsPull: null
};

const PPA_EVENTS_DIR = path.join(__dirname, 'ppa-events');
const METRICS_INBOX = path.join(__dirname, 'metrics-inbox');
const METRICS_INBOX_PPA = path.join(METRICS_INBOX, 'ppa');
const METRICS_INBOX_EPP = path.join(METRICS_INBOX, 'epp');
const METRICS_INBOX_FRX = path.join(METRICS_INBOX, 'frx');
const METRICS_INBOX_QMS_PPA = path.join(METRICS_INBOX, 'qms-ppa');
const METRICS_INBOX_QMS_MR = path.join(METRICS_INBOX, 'qms-mr');
const METRICS_INBOX_QMS_EPP = path.join(METRICS_INBOX, 'qms-epp');

const twmsDisk = twmsStore.loadTwmsStore();
store.twmsByPeriod = twmsDisk.byPeriod || {};

// Restore pile audits from disk + quality-log (survives server restarts).
(function initPilesStore() {
  const disk = pilesStore.loadPilesStore();
  store.audits = disk.audits || {};
  store.piles = disk.piles || null;
  const logDir = path.join(__dirname, 'quality-log');
  const fromLogs = pilesStore.ingestPilesLogs(logDir, store.audits);
  pilesStore.pruneAudits(store.audits);
  store.piles = pilesStore.latestPilesEntry(store.audits) || store.piles;
  pilesStore.savePilesStore(store.audits, store.piles);
  const n = Object.keys(store.audits).length;
  console.log(`[piles] ${n} audit(s) loaded` + (fromLogs ? ` (${fromLogs} merged from logs)` : ''));
})();

// Restore persisted proceed-date metrics + backfill from April logs.
(function initMetrics() {
  const saved = bys.loadMetricsStore();
  store.ppaByKey = saved.ppaByKey || {};
  store.eppByKey = saved.eppByKey || {};
  const logDir = path.join(__dirname, 'quality-log');
  const n = bys.ingestLogs(logDir, store.ppaByKey, store.eppByKey);
  if (n) console.log(`[bys] Merged ${n} log lines into metrics store`);
  console.log(`[bys] ppa keys: ${Object.keys(store.ppaByKey).length}, epp keys: ${Object.keys(store.eppByKey).length}`);
  bys.saveMetricsStore(store.ppaByKey, store.eppByKey);
})();

// Import PPA events CSV exports (drop files in ./ppa-events/).
(function initPpaEventsCsv() {
  const result = ppaEvents.importDirectory(PPA_EVENTS_DIR, store.ppaByKey);
  if (result.merged) {
    bys.saveMetricsStore(store.ppaByKey, store.eppByKey);
    store.ppaEventsImport = {
      source: 'startup',
      at: new Date().toISOString(),
      merged: result.merged,
      files: (result.files || []).map(f => f.file).filter(Boolean)
    };
    console.log(`[ppa-events] Imported ${result.merged} bucket(s) from ${store.ppaEventsImport.files.length} CSV file(s)`);
  }
})();

(function initMetricsInbox() {
  [METRICS_INBOX, METRICS_INBOX_PPA, METRICS_INBOX_EPP, METRICS_INBOX_FRX,
    METRICS_INBOX_QMS_PPA, METRICS_INBOX_QMS_MR, METRICS_INBOX_QMS_EPP].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  });

  ['ppa', 'epp'].forEach(source => {
    const dir = source === 'ppa' ? METRICS_INBOX_PPA : METRICS_INBOX_EPP;
    const map = source === 'ppa' ? store.ppaByKey : store.eppByKey;
    const result = metricsIngest.importDirectory(source, dir, map);
    if (result.merged) {
      store.metricsIngest[source] = {
        source: 'startup',
        at: new Date().toISOString(),
        merged: result.merged,
        files: (result.files || []).filter(f => f.ok).map(f => f.file)
      };
      console.log(`[metrics-ingest] ${source}: ${result.merged} bucket(s) from inbox`);
    }

    const samplePath = path.join(dir, '_sample.csv');
    if (!fs.existsSync(samplePath)) {
      fs.writeFileSync(samplePath, metricsIngest.sampleCsv(source));
    }
  });

  if (store.metricsIngest.ppa || store.metricsIngest.epp) {
    bys.saveMetricsStore(store.ppaByKey, store.eppByKey);
  }
})();

(function initQmsCompliance() {
  const saved = qmsCompliance.loadStore();
  store.frxByKey = saved.frxByKey || {};
  store.qmsPpaByKey = saved.qmsPpaByKey || {};
  store.qmsMrByKey = saved.qmsMrByKey || {};
  store.qmsEppByKey = saved.qmsEppByKey || {};

  [
    { kind: 'frx', dir: METRICS_INBOX_FRX },
    { kind: 'qms-ppa', dir: METRICS_INBOX_QMS_PPA },
    { kind: 'qms-mr', dir: METRICS_INBOX_QMS_MR },
    { kind: 'qms-epp', dir: METRICS_INBOX_QMS_EPP }
  ].forEach(({ kind, dir }) => {
    const result = qmsCompliance.importDirectory(kind, dir, store);
    if (result.merged) {
      store.metricsIngest[kind] = {
        source: 'startup',
        at: new Date().toISOString(),
        merged: result.merged,
        files: (result.files || []).filter(f => f.ok).map(f => f.file)
      };
      console.log(`[qms-compliance] ${kind}: ${result.merged} bucket(s) from inbox`);
    }
    const samplePath = path.join(dir, '_sample.csv');
    if (!fs.existsSync(samplePath)) {
      fs.writeFileSync(samplePath, qmsCompliance.sampleCsv(kind));
    }
  });

  qmsCompliance.saveStore(store);
  const sum = qmsCompliance.summarize(store);
  console.log(`[qms] FRX ${sum.frxKeys} · PPA ${sum.qmsPpaKeys} · Defects ${sum.qmsMrKeys} · EPP ${sum.qmsEppKeys}`);
})();

function persistMetrics() {
  bys.saveMetricsStore(store.ppaByKey, store.eppByKey);
}

function persistQmsCompliance() {
  qmsCompliance.saveStore(store);
}

function ppaStoreKey(data, fallbackShift) {
  return bys.metricStoreKey(data, fallbackShift);
}

function eppStoreKey(data, fallbackShift) {
  return bys.metricStoreKey(data, fallbackShift);
}

function pruneMetricsByKey(map) {
  const cutoff = METRICS_CUTOFF;
  Object.keys(map).forEach(k => {
    const date = k.split('|')[0];
    if (date < cutoff) delete map[k];
  });
}

const METRICS_CUTOFF = '2026-04-01';

function prunePpaByKey() { pruneMetricsByKey(store.ppaByKey); }
function pruneEppByKey() { pruneMetricsByKey(store.eppByKey); }

function auditKey(data) {
  return pilesStore.auditKey(data);
}

function pruneAudits() {
  pilesStore.pruneAudits(store.audits);
}

function persistPiles() {
  pilesStore.savePilesStore(store.audits, store.piles);
}

const JSON_CORS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*'
};

// History log
const LOG_DIR = path.join(__dirname, 'quality-log');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

function logEntry(source, payload) {
  const date = new Date().toISOString().split('T')[0];
  const file = path.join(LOG_DIR, `${date}.jsonl`);
  const line = JSON.stringify({ ts: new Date().toISOString(), source, payload }) + '\n';
  fs.appendFileSync(file, line);
}

function handlePost(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    try {
      const payload = JSON.parse(body);
      const { source, shift, timestamp } = payload;
      let { data } = payload;

      if (!source || !data) {
        res.writeHead(400, JSON_CORS);
        res.end(JSON.stringify({ error: 'Missing source or data' }));
        return;
      }

      const entry = { data, shift, timestamp, receivedAt: new Date().toISOString() };

      let key = null;
      if (source === 'piles') {
        store[source] = entry;
        key = auditKey(data);
        if (key) {
          store.audits[key] = Object.assign({ key: key }, entry);
          pruneAudits();
          persistPiles();
        }
      } else if (source === 'ppa' || source === 'epp') {
        if (METRICS_INGEST_ONLY) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, source, skipped: true, reason: 'METRICS_INGEST_ONLY â€” use /metrics-ingest or file inbox' }));
          return;
        }
        data = bys.prepareMetricPost(source, data, shift, timestamp);
        if (!data.dataOrigin) data.dataOrigin = 'scrape';
        const sh = bys.normalizeShift(data.dashboardShift || data.shift || shift, shift);
        if (sh) {
          data.dashboardShift = sh;
          data.shift = sh;
        }
        if (source === 'ppa' && data.kpis) {
          if (!data.kpis.ppaScanCompliance && data.kpis.ppaCompliance) {
            data.kpis.ppaScanCompliance = data.kpis.ppaCompliance;
          }
        }
        if (source === 'epp' && data.kpis) {
          if (!data.kpis.palletProvenance && data.kpis.eppCompliance) {
            data.kpis.palletProvenance = data.kpis.eppCompliance;
          }
        }
        entry.data = data;
        store[source] = entry;
        const map = source === 'ppa' ? store.ppaByKey : store.eppByKey;
        key = source === 'ppa' ? ppaStoreKey(data, shift) : eppStoreKey(data, shift);
        if (key) {
          bys.mergeEntryAuthoritative(map, key, entry);
        }
        if (data.metricGrid && data.metricGrid.length) {
          data.metricGrid.forEach(cell => {
            if (!cell || !cell.date || !cell.shift) return;
            const bucketed = bys.bucketProceedDate(cell.date) || cell.date;
            const kpis = Object.assign({}, (data && data.kpis) || {});
            const pct = typeof cell.pct === 'number' ? cell.pct.toFixed(2) + '%' : cell.pct;
            if (source === 'ppa') {
              kpis.ppaScanCompliance = pct;
              kpis.ppaCompliance = pct;
            } else {
              kpis.palletProvenance = pct;
              kpis.eppCompliance = pct;
            }
            const cellData = bys.prepareMetricPost(source, Object.assign({}, data, {
              proceedDate: bucketed,
              processedDate: bucketed,
              processedDateEnd: bucketed,
              dashboardShift: cell.shift,
              shift: cell.shift,
              dataOrigin: data.dataOrigin || 'scrape',
              kpis
            }), cell.shift, timestamp);
            const cellKey = bys.metricStoreKey(cellData, cell.shift);
            if (!cellKey) return;
            bys.mergeEntryAuthoritative(map, cellKey, {
              data: cellData, shift: cell.shift, timestamp, receivedAt: timestamp
            });
          });
          console.log(`[bys] ${source} metricGrid -> ${data.metricGrid.length} cells`);
        }
        if (key || (data.metricGrid && data.metricGrid.length)) {
          if (source === 'ppa') prunePpaByKey();
          else pruneEppByKey();
          persistMetrics();
        } else if (bys.hasMetricValue(source, data)) {
          console.warn(`[bys] ${source} has KPI but no store key (shift=${shift}, proceed=${data.proceedDate || '?'})`);
        } else if (data.rangeAggregate) {
          console.log(`[bys] ${source} range scrape stored for latest proceed date when shift is set`);
        }
      } else if (source === 'twms') {
        data = twmsStore.attachPeriod(data, timestamp);
        entry.data = data;
        const merged = twmsStore.mergeTwmsPost({ byPeriod: store.twmsByPeriod }, entry);
        if (!merged.gap) {
          if (!merged.skipped) {
            store.twms = entry;
            if (merged.bucket && merged.bucket.merged) {
              entry.data.twmsReportMerged = merged.bucket.merged;
            }
          } else {
            console.log(`[twms] period ${merged.key}: ${merged.reason}`);
          }
        }
        key = merged.key;
      } else if (qmsCompliance.KINDS.includes(source)) {
        const ingested = qmsCompliance.ingestBridgePost(source, data, shift, timestamp, store);
        if (ingested.entry) {
          store[source] = ingested.entry;
          key = ingested.key;
          persistQmsCompliance();
        } else {
          store[source] = entry;
        }
      } else {
        store[source] = entry;
      }

      logEntry(source, payload);

      console.log(`[${new Date().toISOString()}] Received ${source} (shift=${shift})` +
        (key ? ` [count ${key}]` : ''));

      res.writeHead(200, JSON_CORS);
      res.end(JSON.stringify({ ok: true, source, shift, key }));
    } catch (err) {
      res.writeHead(400, JSON_CORS);
      res.end(JSON.stringify({ error: err.message }));
    }
  });
}

function handlePpaEventsImport(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    try {
      if (!body.trim()) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: 'Empty CSV body' }));
        return;
      }
      const result = ppaEvents.importCsvText(body, store.ppaByKey);
      if (!result.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(result));
        return;
      }
      prunePpaByKey();
      persistMetrics();
      store.ppaEventsImport = {
        source: 'upload',
        at: new Date().toISOString(),
        rows: result.rows,
        pax: result.pax,
        buckets: result.buckets,
        merged: result.merged,
        keys: result.keys
      };
      console.log(`[ppa-events] Uploaded CSV -> ${result.merged} bucket(s), ${result.pax} paX`);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: true, import: store.ppaEventsImport }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
}

function handleMetricsIngest(source, req, res) {
  if (source !== 'ppa' && source !== 'epp') {
    res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: 'Invalid source' }));
    return;
  }
  const map = source === 'ppa' ? store.ppaByKey : store.eppByKey;
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    try {
      if (!body.trim()) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: 'Empty body' }));
        return;
      }
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      let result;
      if (ctype.includes('json')) {
        result = metricsIngest.importJson(source, JSON.parse(body), map);
      } else {
        result = metricsIngest.importCsvText(source, body, map);
      }
      if (!result.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(result));
        return;
      }
      if (source === 'ppa') prunePpaByKey();
      else pruneEppByKey();
      persistMetrics();
      store.metricsIngest[source] = Object.assign({ at: new Date().toISOString() }, result);
      console.log(`[metrics-ingest] ${source} upload -> ${result.merged} bucket(s)`);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: true, import: store.metricsIngest[source] }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
}

function handleQmsComplianceIngest(kind, req, res) {
  if (!qmsCompliance.KINDS.includes(kind)) {
    res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ error: 'Invalid kind (frx | qms-ppa | qms-mr | qms-epp)' }));
    return;
  }
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    try {
      if (!body.trim()) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: 'Empty body' }));
        return;
      }
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      let result;
      if (ctype.includes('json')) {
        result = qmsCompliance.importJson(kind, JSON.parse(body), store);
      } else {
        result = qmsCompliance.importCsvText(kind, body, store);
      }
      if (!result.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify(result));
        return;
      }
      persistQmsCompliance();
      store.metricsIngest[kind] = Object.assign({ at: new Date().toISOString() }, result);
      console.log(`[qms-compliance] ${kind} upload -> ${result.merged} bucket(s)`);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ ok: true, import: store.metricsIngest[kind] }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
}

function handleGetData(req, res) {
  // If memory was cleared but logs exist (e.g. hot reload), backfill audits.
  if (!Object.keys(store.audits).length) {
    const n = pilesStore.ingestPilesLogs(LOG_DIR, store.audits);
    if (n) {
      store.piles = pilesStore.latestPilesEntry(store.audits) || store.piles;
      persistPiles();
      console.log(`[piles] backfilled ${n} audit(s) from logs on /quality-data`);
    }
  }

  const qmsSum = qmsCompliance.summarize(store);
  const payload = Object.assign({}, store, {
    bysWeeks: bys.buildByShiftWeeks(store.ppaByKey, store.eppByKey),
    metricsIngestOnly: METRICS_INGEST_ONLY,
    housedMetrics: {
      ppaKeys: Object.keys(store.ppaByKey).length,
      eppKeys: Object.keys(store.eppByKey).length,
      frxKeys: qmsSum.frxKeys,
      qmsPpaKeys: qmsSum.qmsPpaKeys,
      qmsMrKeys: qmsSum.qmsMrKeys,
      qmsEppKeys: qmsSum.qmsEppKeys
    },
    qmsShifts: {
      auto: qmsShifts.autoShiftCode(),
      shiftDay: qmsShifts.shiftDayISO(),
      wednesdayOwner: qmsShifts.wednesdayOwner(),
      wedEpoch: qmsShifts.WED_BH_EPOCH,
      window: qmsShifts.shiftWindow(qmsShifts.autoShiftCode(), qmsShifts.shiftDayISO(), false),
      rangeLabel: qmsShifts.rangeLabel(qmsShifts.shiftWindow(qmsShifts.autoShiftCode(), qmsShifts.shiftDayISO(), false))
    },
    pendingPilesBackfill: store.pendingPilesBackfill,
    pendingQmsPull: store.pendingQmsPull
  });
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(JSON.stringify(payload, null, 2));
}

/** Dashboard posts backfill jobs; Tampermonkey on count-portal picks them up via /quality-data. */
function handleQualityCmd(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    try {
      const payload = JSON.parse(body || '{}');
      const action = String(payload.action || '');
      if (action === 'piles-backfill') {
        const start = String(payload.start || '');
        const end = String(payload.end || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
          res.writeHead(400, JSON_CORS);
          res.end(JSON.stringify({ error: 'Need start/end as YYYY-MM-DD with start <= end' }));
          return;
        }
        store.pendingPilesBackfill = {
          id: 'pb-' + Date.now(),
          action: 'piles-backfill',
          start,
          end,
          requestedAt: new Date().toISOString(),
          status: 'pending'
        };
        console.log(`[cmd] piles-backfill queued ${start} → ${end}`);
        res.writeHead(200, JSON_CORS);
        res.end(JSON.stringify({ ok: true, pendingPilesBackfill: store.pendingPilesBackfill }));
        return;
      }
      if (action === 'piles-backfill-ack') {
        const id = payload.id;
        const status = String(payload.status || 'done');
        const cur = store.pendingPilesBackfill;
        if (cur && (!id || cur.id === id)) {
          if (status === 'running') {
            cur.status = 'running';
            cur.startedAt = new Date().toISOString();
          } else {
            store.pendingPilesBackfill = null;
            console.log(`[cmd] piles-backfill ${status}` + (payload.sent != null ? ` · sent ${payload.sent}` : ''));
          }
        }
        res.writeHead(200, JSON_CORS);
        res.end(JSON.stringify({ ok: true, pendingPilesBackfill: store.pendingPilesBackfill }));
        return;
      }
      if (action === 'piles-backfill-clear') {
        store.pendingPilesBackfill = null;
        res.writeHead(200, JSON_CORS);
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (action === 'qms-pull') {
        const corners = Array.isArray(payload.corners) && payload.corners.length
          ? payload.corners.map(c => qmsShifts.normalizeShift(c)).filter(Boolean)
          : [qmsShifts.normalizeShift(payload.shift) || qmsShifts.autoShiftCode()];
        const days = Array.isArray(payload.days) && payload.days.length
          ? payload.days.map(d => String(d)).filter(Boolean)
          : [String(payload.shiftDay || qmsShifts.shiftDayISO())];
        const requestedKinds = Array.isArray(payload.kinds) && payload.kinds.length
          ? payload.kinds
          : (payload.kind ? [payload.kind] : qmsReports.REPORT_KINDS);
        const kinds = requestedKinds.map(qmsReports.normalizeKind).filter(Boolean);
        if (!days.length || !corners.length || !kinds.length) {
          res.writeHead(400, JSON_CORS);
          res.end(JSON.stringify({ error: 'qms-pull needs at least one report, day, and shift' }));
          return;
        }
        store.pendingQmsPull = qmsPullJobs.createPullGroup({
          shiftDay: days[0], days, corners, kinds, met: !!payload.met
        });
        console.log(`[cmd] QMS group queued ${kinds.join(', ')} · ${days.length} day(s) · ${corners.join(', ')}`);
        res.writeHead(200, JSON_CORS);
        res.end(JSON.stringify({ ok: true, pendingQmsPull: store.pendingQmsPull }));
        return;
      }
      if (action === 'qms-pull-claim') {
        const cur = store.pendingQmsPull;
        if (!cur || (payload.id && cur.id !== payload.id)) {
          res.writeHead(200, JSON_CORS);
          res.end(JSON.stringify({ ok: true, claimed: false, reason: 'group-not-found' }));
          return;
        }
        const claimed = qmsPullJobs.claimJob(cur, payload.kind, String(payload.workerId || ''));
        res.writeHead(200, JSON_CORS);
        res.end(JSON.stringify({ ok: true, claimed: claimed.claimed, job: claimed.job, pendingQmsPull: cur }));
        return;
      }
      if (action === 'qms-pull-ack') {
        const cur = store.pendingQmsPull;
        if (!cur || (payload.id && cur.id !== payload.id)) {
          res.writeHead(404, JSON_CORS);
          res.end(JSON.stringify({ error: 'QMS pull group not found' }));
          return;
        }
        const result = qmsPullJobs.ackJob(cur, payload);
        if (!result.ok) {
          res.writeHead(409, JSON_CORS);
          res.end(JSON.stringify({ error: result.reason, pendingQmsPull: cur }));
          return;
        }
        console.log(`[cmd] ${payload.kind} ${payload.status || 'progress'} · ${result.job.done}/${result.job.total}`);
        res.writeHead(200, JSON_CORS);
        res.end(JSON.stringify({ ok: true, pendingQmsPull: cur }));
        return;
      }
      if (action === 'qms-pull-clear') {
        store.pendingQmsPull = null;
        res.writeHead(200, JSON_CORS);
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(400, JSON_CORS);
      res.end(JSON.stringify({ error: 'Unknown action' }));
    } catch (err) {
      res.writeHead(400, JSON_CORS);
      res.end(JSON.stringify({ error: err.message }));
    }
  });
}

// Lightweight status endpoint for the Reporting-tab userscript.  It avoids
// downloading the full audit history merely to see whether the dashboard has
// queued an Avg-for-all-shifts backfill.
function handleQualityCmdStatus(req, res) {
  res.writeHead(200, JSON_CORS);
  res.end(JSON.stringify({ pendingPilesBackfill: store.pendingPilesBackfill }));
}

function handleGetReport(req, res) {
  const lines = ['=== SITE1 Quality Metrics Report ===', ''];
  const now = new Date().toISOString();
  lines.push(`Generated: ${now}`);
  lines.push('');

  // Piles
  if (store.piles) {
    lines.push('--- PILES ---');
    const p = store.piles.data;
    if (p.totalPiles !== null) lines.push(`  Total Piles: ${p.totalPiles}`);
    if (p.pilesOver48h !== null) lines.push(`  Over 48h: ${p.pilesOver48h}`);
    if (p.pilesOver24h !== null) lines.push(`  Over 24h: ${p.pilesOver24h}`);
    if (p.tableRows && p.tableRows.length > 0) {
      lines.push(`  Table rows: ${p.tableRows.length}`);
      p.tableRows.slice(0, 5).forEach(r => lines.push(`    ${JSON.stringify(r)}`));
    }
    if (Object.keys(p.summary || {}).length > 0) {
      lines.push(`  Summary: ${JSON.stringify(p.summary)}`);
    }
    lines.push(`  Last update: ${store.piles.timestamp}`);
  } else {
    lines.push('--- PILES: No data yet ---');
  }
  lines.push('');

  // EPP
  if (store.epp) {
    lines.push('--- EPP COMPLIANCE ---');
    const e = store.epp.data;
    if (e.kpis.eppCompliance) lines.push(`  EPP Compliance: ${e.kpis.eppCompliance}`);
    if (e.kpis.allPercentages) lines.push(`  Percentages found: ${e.kpis.allPercentages.join(', ')}`);
    if (e.tables.length > 0) {
      lines.push(`  Tables: ${e.tables.length}`);
      e.tables.forEach((t, i) => {
        lines.push(`    Table ${i}: ${t.headers.join(' | ')}`);
        t.rows.slice(0, 3).forEach(r => lines.push(`      ${r.join(' | ')}`));
      });
    }
    if (e.visuals.length > 0) {
      lines.push(`  Visuals: ${e.visuals.length}`);
      e.visuals.slice(0, 5).forEach(v => lines.push(`    ${v.title}: ${(v.numbers || []).join(', ')}`));
    }
    lines.push(`  Last update: ${store.epp.timestamp}`);
  } else {
    lines.push('--- EPP COMPLIANCE: No data yet ---');
  }
  lines.push('');

  // PPA
  if (store.ppa) {
    lines.push('--- PPA SCAN COMPLIANCE ---');
    const a = store.ppa.data;
    if (a.proceedDate) lines.push(`  Proceed date: ${a.proceedDate}`);
    if (a.processedDate && a.processedDateEnd && a.processedDate !== a.processedDateEnd) {
      lines.push(`  processed_date range: ${a.processedDate} â€“ ${a.processedDateEnd}`);
    }
    lines.push(`  Dashboard shift: ${a.dashboardShift || a.shift || store.ppa.shift}`);
    if (a.kpis.ppaScanCompliance) lines.push(`  PPA Scan Compliance: ${a.kpis.ppaScanCompliance}`);
    else if (a.kpis.ppaCompliance) lines.push(`  PPA Compliance: ${a.kpis.ppaCompliance}`);
    if (a.kpis.scannedTotal != null && a.kpis.denominatorTotal != null) {
      lines.push(`  Scanned / denominator: ${a.kpis.scannedTotal} / ${a.kpis.denominatorTotal}`);
    }
    lines.push(`  Last update: ${store.ppa.timestamp}`);
  } else {
    lines.push('--- PPA SCAN COMPLIANCE: No data yet ---');
  }
  const ppaKeys = Object.keys(store.ppaByKey).sort();
  if (ppaKeys.length) {
    lines.push('');
    lines.push('--- PPA BY PROCEED DATE + SHIFT ---');
    ppaKeys.forEach(k => {
      const e = store.ppaByKey[k];
      const a = e.data || {};
      const pct = (a.kpis && (a.kpis.ppaScanCompliance || a.kpis.ppaCompliance)) || 'â€”';
      lines.push(`  ${k}: ${pct}`);
    });
  }

  res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
  res.end(lines.join('\n'));
}

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return ({
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml'
  })[ext] || 'application/octet-stream';
}

function sendFile(res, filePath) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': contentTypeFor(filePath) });
  res.end(fs.readFileSync(filePath));
}

function sendRootedFile(res, rootDir, urlPath) {
  let clean;
  try {
    clean = decodeURIComponent(urlPath).replace(/^\/+/, '');
  } catch (e) {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }
  const filePath = path.resolve(rootDir, clean);
  const resolvedRoot = path.resolve(rootDir);
  if (filePath !== resolvedRoot && !filePath.startsWith(resolvedRoot + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  sendFile(res, filePath);
}

function dnmHtmlPath() {
  const active = path.join(__dirname, 'dnm-sorter', 'dnm-sorter.html');
  return fs.existsSync(active) ? active : null;
}

function handleDnmGet(res, url) {
  const dnmDir = path.join(__dirname, 'dnm-sorter');
  const dnmHtml = dnmHtmlPath();

  if (url === '/dnm' || url === '/dnm/') {
    if (!dnmHtml) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('DNM Sorter not found — add dnm-sorter/dnm-sorter.html next to server.js');
      return true;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(dnmHtml));
    return true;
  }

  if (url === '/dnm-sorter.html' || url === '/dnm-sorter/dnm-sorter.html') {
    if (!dnmHtml) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('DNM Sorter not found');
      return true;
    }
    sendFile(res, dnmHtml);
    return true;
  }

  if (url.startsWith('/dnm-sorter/')) {
    sendRootedFile(res, dnmDir, url.slice('/dnm-sorter/'.length));
    return true;
  }

  return false;
}

function handleIndex(req, res) {
  sendFile(res, path.join(__dirname, 'index.html'));
}
const server = http.createServer((req, res) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }

  const url = req.url.split('?')[0];

  if (req.method === 'POST' && url === '/quality-bridge') return handlePost(req, res);
  if (req.method === 'POST' && url === '/quality-cmd') return handleQualityCmd(req, res);
  if (req.method === 'GET' && url === '/quality-cmd') return handleQualityCmdStatus(req, res);
  if (req.method === 'POST' && url === '/ppa-events-import') return handlePpaEventsImport(req, res);
  if (req.method === 'POST' && url === '/metrics-ingest/ppa') return handleMetricsIngest('ppa', req, res);
  if (req.method === 'POST' && url === '/metrics-ingest/epp') return handleMetricsIngest('epp', req, res);
  if (req.method === 'POST' && url === '/metrics-ingest/frx') return handleQmsComplianceIngest('frx', req, res);
  if (req.method === 'POST' && url === '/metrics-ingest/qms-ppa') return handleQmsComplianceIngest('qms-ppa', req, res);
  if (req.method === 'POST' && url === '/metrics-ingest/qms-mr') return handleQmsComplianceIngest('qms-mr', req, res);
  if (req.method === 'POST' && url === '/metrics-ingest/qms-epp') return handleQmsComplianceIngest('qms-epp', req, res);
  if (req.method === 'GET' && url === '/quality-data') return handleGetData(req, res);
  if (req.method === 'GET' && url === '/quality-report') return handleGetReport(req, res);
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) return handleIndex(req, res);
  if (req.method === 'GET' && url === '/qualitybridge.user.js') return sendFile(res, path.join(__dirname, 'qualitybridge.user.js'));
  if (req.method === 'GET' && url === '/ps-swcl.json') return sendFile(res, path.join(__dirname, 'ps-swcl.json'));
  if (req.method === 'GET' && url.startsWith('/screenshots/')) return sendRootedFile(res, path.join(__dirname, 'screenshots'), url.slice('/screenshots/'.length));

  if (req.method === 'GET' && url === '/twms-periods.js') {
    const f = path.join(__dirname, 'twms-periods.js');
    if (fs.existsSync(f)) {
      res.writeHead(200, { 'Content-Type': 'application/javascript', 'Access-Control-Allow-Origin': '*' });
      res.end(fs.readFileSync(f));
    } else {
      res.writeHead(404);
      res.end('twms-periods.js not found');
    }
    return;
  }

  if (req.method === 'GET' && url === '/qms-shifts.js') {
    const f = path.join(__dirname, 'qms-shifts.js');
    if (fs.existsSync(f)) {
      res.writeHead(200, { 'Content-Type': 'application/javascript', 'Access-Control-Allow-Origin': '*' });
      res.end(fs.readFileSync(f));
    } else {
      res.writeHead(404);
      res.end('qms-shifts.js not found');
    }
    return;
  }

  if (req.method === 'GET' && url === '/qms-report-defs.js') {
    const f = path.join(__dirname, 'qms-report-defs.js');
    res.writeHead(200, { 'Content-Type': 'application/javascript', 'Access-Control-Allow-Origin': '*' });
    res.end(fs.readFileSync(f));
    return;
  }

  if (req.method === 'GET' && url === '/qms-compliance-page.js') {
    const f = path.join(__dirname, 'qms-compliance-page.js');
    if (fs.existsSync(f)) {
      res.writeHead(200, { 'Content-Type': 'application/javascript', 'Access-Control-Allow-Origin': '*' });
      res.end(fs.readFileSync(f));
    } else {
      res.writeHead(404);
      res.end('qms-compliance-page.js not found');
    }
    return;
  }

  if (req.method === 'GET' && url === '/twms-periods.json') {
    const met = req.url.includes('met=0') ? false : true;
    const period = twmsPeriods.resolveTwmsPeriod(Date.now(), met);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({
      period,
      robomonitorUrl: twmsPeriods.robomonitorUrlForPeriod(period),
      shiftWindow: twmsPeriods.shiftWindow(period.shiftCode, met, period.shiftDay)
    }));
    return;
  }

  if (req.method === 'GET' && url === '/fhns') {
    res.writeHead(302, { Location: '/fhnsquality.html' });
    res.end();
    return;
  }

  // Serve the FHNs Quality page if it sits next to server.js
  // (accepts either filename: fhnsquality.html or fhns-quality.html)
  if (req.method === 'GET' && (url === '/fhns-quality.html' || url === '/fhnsquality.html')) {
    const f = ['fhnsquality.html', 'fhns-quality.html']
      .map(n => path.join(__dirname, n))
      .find(p => fs.existsSync(p));
    if (f) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(fs.readFileSync(f));
    } else {
      res.writeHead(404);
      res.end('fhnsquality.html not found next to server.js');
    }
    return;
  }

  if (req.method === 'GET' && handleDnmGet(res, url)) return;

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Quality Bridge Server running at http://127.0.0.1:${PORT} — by Jonathan Roa`);
  console.log(`  POST /quality-bridge   — receive scraped data`);
  console.log(`  POST /quality-cmd      — dashboard → Tampermonkey piles backfill jobs`);
  console.log(`  POST /ppa-events-import â€” upload PPA events CSV`);
  console.log(`  POST /metrics-ingest/ppa â€” housed PPA metrics (CSV or JSON)`);
  console.log(`  POST /metrics-ingest/epp â€” housed EPP metrics (CSV or JSON)`);
  console.log(`  POST /metrics-ingest/frx — QMS FRX compliance (CSV or JSON)`);
  console.log(`  POST /metrics-ingest/qms-ppa — QMS PPA compliance (CSV or JSON)`);
  console.log(`  POST /metrics-ingest/qms-mr  — QMS Defects metrics (CSV or JSON)`);
  console.log(`  POST /metrics-ingest/qms-epp — QMS EPP compliance (CSV or JSON)`);
  if (METRICS_INGEST_ONLY) console.log(`  PPA/EPP: ingest-only (QuickSight scrapes ignored). Set METRICS_INGEST_ONLY=0 to re-enable.`);
  else console.log(`  PPA/EPP: QuickSight scrapes accepted as fallback`);
  console.log(`  GET  /quality-data     â€” JSON of all sources`);
  console.log(`  GET  /quality-report   â€” text summary`);
  console.log(`  GET  /                 â€” quality hub`);
  console.log(`  GET  /fhnsquality.html â€” dashboard (includes DNM Sorter tab)`);
  console.log(`  GET  /dnm              — DNM Sorter` + (dnmHtmlPath() ? '' : ' (MISSING dnm-sorter/)'));
  console.log(`\nShift: ${getCurrentShiftLabel()}`);
});

function getCurrentShiftLabel() {
  const code = qmsShifts.autoShiftCode();
  return qmsShifts.shiftLabel(code) + ' (Wednesday: FH + BH overlap)';
}
