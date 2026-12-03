(function () {
  'use strict';
  function bootDnmSorter(opts) {
    opts = opts || {};
    var root = opts.root || document.getElementById('dnmApp');
    if (!root) return;
    if (root.dataset.dnmReady === '1') return;
    root.dataset.dnmReady = '1';
    if (opts.embedded) root.classList.add('embed-mode');

  const LS_KEY = 'dnm-sorter-prefs-v3';
  const PL_HEADERS = [
    'AA Login', 'Manager', 'Home Area', 'Shift Pattern', 'Emp ID',
    'Permission Lost', 'PL Status', 'Days Since Last Activity',
  ];

  const DNM_SORT_SPECS = [
    { keys: ['aalogin', 'login', 'aa login'], dir: 'asc', label: 'AA Login' },
    { keys: ['area', 'homearea', 'home area'], dir: 'asc', label: 'Area' },
    { keys: ['manager'], dir: 'asc', label: 'Manager' },
    { keys: ['hourstilpl3', 'hours til pl3'], dir: 'asc', label: 'Hours til PL3' },
  ];

  const PL_ACTIVITY_COMPLIANT = 30;
  const PL_ACTIVITY_CRITICAL = 60;

  const PL_SORT_BY_DAYS = [
    { keys: ['dayssincelastactivity', 'days since last activity'], dir: 'desc', label: 'Days Inactive' },
  ];

  const COL_KEYS = {
    login: ['aalogin', 'login', 'aa login'],
    area: ['area', 'homearea', 'home area'],
    manager: ['manager'],
    shift: ['shiftpattern', 'shift pattern'],
    path: ['pathfamily', 'path family'],
    hours: ['hourstilpl3', 'hours til pl3'],
    status: ['dnmstatus', 'dnm status'],
    staffed: ['staffedfordnm', 'staffed for dnm'],
    permission: ['permissionlost', 'permission lost', 'permission'],
    plstatus: ['plstatus', 'pl status'],
    daysInactive: ['dayssincelastactivity', 'days since last activity'],
    daysSinceWorked: ['dayssincelastworked', 'days since last worked'],
    location: ['currentlocation', 'current location'],
    emp: ['empid', 'emp id'],
  };

  /* Critical columns shown in the table (matches the export layout) */
  const DNM_DISPLAY_KEYS = ['login', 'manager', 'area', 'shift', 'path', 'staffed', 'status'];

  /* PL focus layout — days visible without horizontal scroll */
  const PL_FOCUS_HEADER_ORDER = [
    'AA Login',
    'Days Since Last Activity',
    'Manager',
    'Home Area',
    'Shift Pattern',
    'PL Status',
    'Permission Lost',
  ];

  const LOGIN_KEYS = COL_KEYS.login;
  const MANAGER_KEYS = COL_KEYS.manager;
  const AREA_KEYS = COL_KEYS.area;

  const $ = (id) => root.querySelector('#' + id);
  const dropDnm = $('drop-dnm');
  const dropPl = $('drop-pl');
  const fileDnm = $('file-dnm');
  const filePl = $('file-pl');
  const tagDnm = $('tag-dnm');
  const tagPl = $('tag-pl');
  const statusEl = $('status');
  const downloadBtn = $('download');
  const downloadAllBtn = $('download-all');
  const copyBtn = $('copy');
  const printBtn = $('print');
  const clearBtn = $('clear');
  const viewTabs = $('view-tabs');
  const tabDnm = $('tab-dnm');
  const tabPl = $('tab-pl');
  const countDnm = $('count-dnm');
  const countPl = $('count-pl');
  const results = $('results');
  const table = $('table');
  const thead = table.querySelector('thead');
  const tbody = table.querySelector('tbody');
  const metaEl = $('meta');

  const fManager = $('f-manager');
  const fArea = $('f-area');
  const fShift = $('f-shift');
  const fPath = $('f-path');
  const fLogin = $('f-login');
  const fStatus = $('f-status');
  const fStaffed = $('f-staffed');
  const fHoursMax = $('f-hours-max');
  const fDaysMin = $('f-days-min');
  const fDaysMax = $('f-days-max');
  const fPlCompliance = $('f-pl-compliance');
  const fPlStatus = $('f-pl-status');
  const fDnmCompliance = $('f-dnm-compliance');
  const presetRisk = $('preset-risk');
  const presetWarn = $('preset-warn');
  const presetAll = $('preset-all');
  const presetUnstaffed = $('preset-unstaffed');
  const sortDaysDesc = $('sort-days-desc');
  const sortDaysAsc = $('sort-days-asc');
  const presetPlInactive = $('preset-pl-inactive');
  const presetPlHigh = $('preset-pl-high');
  const presetPlCompliant = $('preset-pl-compliant');
  const presetPlAll = $('preset-pl-all');
  const resetViewFilters = $('reset-view-filters');
  const chipRisk = $('chip-risk');
  const chipWarn = $('chip-warn');
  const chipOk = $('chip-ok');
  const chipPlBad = $('chip-pl-bad');
  const chipPlWarn = $('chip-pl-warn');
  const chipPlOk = $('chip-pl-ok');
  const setRisk = $('set-risk');
  const setWarn = $('set-warn');
  const setManager = $('set-manager');
  const saveSettingsBtn = $('save-settings');
  const settingsNote = $('settings-note');
  const legRisk = $('leg-risk');
  const legWarn = $('leg-warn');
  const legPlWarn = $('leg-pl-warn');
  const legPlBad = $('leg-pl-bad');
  const plColToggle = $('pl-col-toggle');
  const colResetBtn = $('col-reset');

  let fileStore = { dnm: [], pl: [] };
  let dragColName = null;
  let resizeCol = null;
  let datasets = { dnm: null, pl: null };
  let activeView = 'dnm';
  let plSortMode = 'days-desc';
  let dnmHoursSort = 'asc';
  let state = null;
  let prefs = loadPrefs();
  let saveTimer = null;

  function defaultPrefs() {
    return {
      risk: 4, warn: 8, defaultManager: '', defaultLogin: '',
      lastPresetDnm: 'risk', lastPresetPl: 'inactive',
      activeView: 'dnm', plSortMode: 'days-desc', dnmHoursSort: 'asc', plColumnMode: 'focus',
      colLayout: { dnm: { order: [], widths: {} }, pl: { order: [], widths: {} } },
    };
  }

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      const p = raw ? { ...defaultPrefs(), ...JSON.parse(raw) } : defaultPrefs();
      p.risk = Math.max(0, Number(p.risk) || 4);
      p.warn = Math.max(p.risk, Number(p.warn) || 8);
      if (!p.colLayout) p.colLayout = defaultPrefs().colLayout;
      return p;
    } catch (_) {
      return defaultPrefs();
    }
  }

  function savePrefs() {
    prefs.risk = Math.max(0, Number(setRisk && setRisk.value) || 4);
    prefs.warn = Math.max(prefs.risk, Number(setWarn && setWarn.value) || 8);
    if (setManager) prefs.defaultManager = setManager.value;
    prefs.defaultLogin = fLogin.value;
    localStorage.setItem(LS_KEY, JSON.stringify(prefs));
    if (settingsNote) settingsNote.textContent = 'Saved.';
    updatePresetLabels();
    if (state) applyFilters();
  }

  function applyPrefsToUI() {
    if (setRisk) setRisk.value = prefs.risk;
    if (setWarn) setWarn.value = prefs.warn;
    if (setManager) setManager.value = prefs.defaultManager || '';
    plSortMode = prefs.plSortMode || 'days-desc';
    dnmHoursSort = prefs.dnmHoursSort || 'asc';
    setPlSortActive(plSortMode);
    setDnmHoursSortActive(dnmHoursSort);
    updatePresetLabels();
    updatePlColToggleUI();
    if (fLogin && !fLogin.value) fLogin.value = prefs.defaultLogin || '';
    if (fManager && !fManager.value) fManager.value = prefs.defaultManager || '';
  }

  function updatePresetLabels() {
    presetRisk.textContent = `At risk (≤ ${prefs.risk} hrs)`;
    presetWarn.textContent = `Warning (≤ ${prefs.warn} hrs)`;
    if (legRisk) legRisk.textContent = String(prefs.risk);
    if (legWarn) legWarn.textContent = String(prefs.warn);
    if (legPlWarn) legPlWarn.textContent = String(PL_ACTIVITY_COMPLIANT);
    if (legPlBad) legPlBad.textContent = String(PL_ACTIVITY_CRITICAL);
  }

  function normHeader(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  function findHeaderExact(headers, name) {
    const t = name.toLowerCase();
    return headers.findIndex((h) => String(h).trim().toLowerCase() === t);
  }

  function findHeaderCase(headers, name) {
    return headers.findIndex((h) => String(h).trim() === name);
  }

  function findCol(headers, keys) {
    const norms = headers.map(normHeader);
    for (const key of keys) {
      const i = norms.indexOf(normHeader(key));
      if (i !== -1) return i;
    }
    for (let i = 0; i < norms.length; i++) {
      for (const key of keys) {
        const nk = normHeader(key);
        if (!norms[i]) continue;
        if (norms[i] === nk || norms[i].includes(nk) || nk.includes(norms[i])) return i;
      }
    }
    return -1;
  }

  function cellText(v) {
    if (v === null || v === undefined) return '';
    return String(v).trim();
  }

  function esc(s) {
    return cellText(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function rowIsEmpty(row) {
    return !row.some((v) => cellText(v) !== '');
  }

  function numVal(v) {
    const s = cellText(v).replace(/,/g, '');
    if (!s || s === '#N/A') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  function compareValues(a, b, dir) {
    const sa = cellText(a);
    const sb = cellText(b);
    const na = Number(sa.replace(/,/g, ''));
    const nb = Number(sb.replace(/,/g, ''));
    const bothNum = sa !== '' && sb !== '' && !Number.isNaN(na) && !Number.isNaN(nb);
    let cmp = bothNum ? na - nb : sa.localeCompare(sb, undefined, { sensitivity: 'base', numeric: true });
    return dir === 'desc' ? -cmp : cmp;
  }

  function sheetToMatrix(ws) {
    const ref = ws['!ref'];
    if (!ref) return [];
    const range = XLSX.utils.decode_range(ref);
    const maxCol = range.e.c;
    const rows = [];
    let emptyStreak = 0;
    const HARD_CAP = 20000;
    for (let r = range.s.r; r <= range.e.r && r - range.s.r < HARD_CAP; r++) {
      const row = [];
      let hasVal = false;
      for (let c = range.s.c; c <= maxCol; c++) {
        const addr = XLSX.utils.encode_cell({ r, c });
        const cell = ws[addr];
        const v = cell ? (cell.w != null ? cell.w : cell.v) : '';
        row.push(v == null ? '' : v);
        if (cellText(v) !== '') hasVal = true;
      }
      if (!hasVal) {
        emptyStreak++;
        if (emptyStreak > 80 && rows.length > 0) break;
        continue;
      }
      emptyStreak = 0;
      rows.push(row);
    }
    return rows;
  }

  function filterRowsWithLogin(headers, dataRows) {
    const loginIdx = findCol(headers, LOGIN_KEYS);
    if (loginIdx < 0) return dataRows;
    return dataRows.filter((r) => cellText(r[loginIdx]) !== '');
  }

  function selectDisplayColumns(allHeaders, keyOrder) {
    const indices = [];
    const headers = [];
    const used = new Set();
    keyOrder.forEach((k) => {
      const idx = findCol(allHeaders, COL_KEYS[k] || [k]);
      if (idx >= 0 && !used.has(idx)) {
        used.add(idx);
        indices.push(idx);
        headers.push(allHeaders[idx]);
      }
    });
    return { indices, headers };
  }

  function selectDisplayColumnsFromHeaders(allHeaders, preferredNames) {
    const indices = [];
    const headers = [];
    const used = new Set();
    preferredNames.forEach((name) => {
      const idx = allHeaders.findIndex((h) => cellText(h).toLowerCase() === name.toLowerCase());
      if (idx >= 0 && !used.has(idx)) {
        used.add(idx);
        indices.push(idx);
        headers.push(allHeaders[idx]);
      }
    });
    return { indices, headers };
  }

  function buildPlDisplay(fullRows, mode) {
    if (mode === 'full') {
      return {
        headers: PL_HEADERS.slice(),
        allRows: fullRows,
        cols: colMap(PL_HEADERS),
      };
    }
    const { indices, headers } = selectDisplayColumnsFromHeaders(PL_HEADERS, PL_FOCUS_HEADER_ORDER);
    return {
      headers,
      allRows: projectRows(fullRows, indices),
      cols: colMap(headers),
    };
  }

  function updatePlColToggleUI() {
    if (!plColToggle) return;
    const focus = (prefs.plColumnMode || 'focus') === 'focus';
    plColToggle.textContent = focus ? 'Days up front' : 'All columns';
    plColToggle.classList.toggle('active', focus);
    plColToggle.title = focus
      ? 'Days Since Last Activity is column 2 (click for all columns including Emp ID)'
      : 'Showing all columns (click to put Days up front)';
    root.classList.toggle('pl-col-focus', focus && activeView === 'pl');
  }

  function setPlColumnMode(mode) {
    prefs.plColumnMode = mode === 'full' ? 'full' : 'focus';
    updatePlColToggleUI();
    refreshPlColumnLayout();
    try { localStorage.setItem(LS_KEY, JSON.stringify(prefs)); } catch (_) {}
  }

  function refreshPlColumnLayout() {
    if (!datasets.pl || !datasets.pl.fullAllRows) return;
    const disp = buildPlDisplay(datasets.pl.fullAllRows, prefs.plColumnMode || 'focus');
    datasets.pl.headers = disp.headers;
    datasets.pl.allRows = disp.allRows;
    datasets.pl.cols = disp.cols;
    datasets.pl.baseHeaders = disp.headers.slice();
    datasets.pl.baseRows = disp.allRows;
    if (activeView === 'pl') {
      state = datasets.pl;
      applyColLayoutToState(state);
      populateFilters(state.allRows, state.cols);
      applyFilters();
    }
  }

  function colLayoutKey(view) {
    return (view || activeView) === 'dnm' ? 'dnm' : 'pl';
  }

  function ensureColLayout(view, headers) {
    const key = colLayoutKey(view);
    if (!prefs.colLayout) prefs.colLayout = defaultPrefs().colLayout;
    if (!prefs.colLayout[key]) prefs.colLayout[key] = { order: [], widths: {} };
    const layout = prefs.colLayout[key];
    const order = layout.order.filter((h) => headers.includes(h));
    headers.forEach((h) => { if (!order.includes(h)) order.push(h); });
    layout.order = order;
    return layout;
  }

  function reorderHeadersRows(headers, rows, order) {
    const newHeaders = order.filter((h) => headers.includes(h));
    const newRows = rows.map((r) => newHeaders.map((h) => r[headers.indexOf(h)]));
    return { headers: newHeaders, rows: newRows };
  }

  function applyColLayoutToState(st) {
    if (!st) return;
    if (!st.baseHeaders) {
      st.baseHeaders = st.headers.slice();
      st.baseRows = st.allRows;
    }
    const layout = ensureColLayout(st.type, st.baseHeaders);
    const { headers, rows } = reorderHeadersRows(st.baseHeaders, st.baseRows, layout.order);
    st.headers = headers;
    st.allRows = rows;
    st.cols = colMap(headers);
  }

  function saveColLayout() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(prefs)); } catch (_) {}
  }

  function resetColLayout() {
    const key = colLayoutKey();
    if (prefs.colLayout && prefs.colLayout[key]) {
      prefs.colLayout[key] = { order: [], widths: {} };
    }
    saveColLayout();
    if (activeView === 'pl') refreshPlColumnLayout();
    else if (datasets[activeView]) {
      const ds = datasets[activeView];
      if (ds.baseHeaders) {
        ds.headers = ds.baseHeaders.slice();
        ds.allRows = ds.baseRows;
        ds.cols = colMap(ds.headers);
      }
      state = ds;
      applyColLayoutToState(state);
      applyFilters();
    }
  }

  function colWidthPx(name, view) {
    const layout = ensureColLayout(view, state ? state.headers : []);
    const w = layout.widths[name];
    return w && w >= 60 ? w : null;
  }

  function applyColWidths(headers, view) {
    let colgroup = table.querySelector('colgroup');
    if (!colgroup) {
      colgroup = document.createElement('colgroup');
      table.insertBefore(colgroup, thead);
    }
    const layout = ensureColLayout(view, headers);
    colgroup.innerHTML = headers.map((h) => {
      const w = layout.widths[h];
      return w && w >= 60 ? `<col style="width:${Math.round(w)}px">` : '<col>';
    }).join('');
  }

  function wireColumnControls(headers, view) {
    applyColWidths(headers, view);
    thead.querySelectorAll('th[data-col]').forEach((th) => {
      const name = th.dataset.col;
      const w = colWidthPx(name, view);
      if (w) th.style.width = w + 'px';

      const grip = th.querySelector('.col-drag');
      const resize = th.querySelector('.col-resize');
      const label = th.querySelector('.th-label');

      if (grip) {
        grip.onmousedown = (e) => e.stopPropagation();
        grip.ondragstart = (e) => {
          dragColName = name;
          e.dataTransfer.effectAllowed = 'move';
          try { e.dataTransfer.setData('text/plain', name); } catch (_) {}
        };
        grip.ondragend = () => { dragColName = null; };
      }

      th.ondragover = (e) => {
        if (!dragColName) return;
        e.preventDefault();
        th.classList.add('col-drop-target');
      };
      th.ondragleave = () => th.classList.remove('col-drop-target');
      th.ondrop = (e) => {
        e.preventDefault();
        th.classList.remove('col-drop-target');
        const from = dragColName || e.dataTransfer.getData('text/plain');
        const to = name;
        if (!from || from === to || !state) return;
        const layout = ensureColLayout(view, state.baseHeaders);
        const order = layout.order.slice();
        const fi = order.indexOf(from);
        const ti = order.indexOf(to);
        if (fi < 0 || ti < 0) return;
        order.splice(fi, 1);
        order.splice(ti, 0, from);
        layout.order = order;
        applyColLayoutToState(state);
        saveColLayout();
        applyFilters();
      };

      if (resize) {
        resize.onmousedown = (e) => {
          e.preventDefault();
          e.stopPropagation();
          const startX = e.clientX;
          const startW = th.offsetWidth;
          resizeCol = name;
          document.body.classList.add('col-resizing');
          function onMove(ev) {
            const w = Math.max(72, startW + ev.clientX - startX);
            ensureColLayout(view, headers).widths[name] = w;
            th.style.width = w + 'px';
            applyColWidths(headers, view);
          }
          function onUp() {
            document.body.classList.remove('col-resizing');
            resizeCol = null;
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            saveColLayout();
          }
          document.addEventListener('mousemove', onMove);
          document.addEventListener('mouseup', onUp);
        };
      }

      if (label) {
        label.onclick = (e) => {
          const sortKey = th.dataset.sort;
          if (!sortKey) return;
          e.stopPropagation();
          if (sortKey === 'pl-days') {
            setPlSortActive(plSortMode === 'days-desc' ? 'days-asc' : 'days-desc');
            setPlPresetActive('custom');
            applyFilters();
          }
        };
      }
    });
  }

  function projectRows(rows, indices) {
    return rows.map((r) => indices.map((i) => (r[i] != null ? r[i] : '')));
  }

  function parseWorkbook(buf, fileName) {
    const wb = XLSX.read(buf, { type: 'array', cellDates: true });
    const sheets = [];
    wb.SheetNames.forEach((sheetName) => {
      const matrix = sheetToMatrix(wb.Sheets[sheetName]);
      if (!matrix.length) return;
      const headers = matrix[0].map((h) => cellText(h));
      if (!detectType(headers, fileName) && !detectType(headers, sheetName)) return;
      let dataRows = matrix.slice(1).filter((r) => !rowIsEmpty(r));
      dataRows = filterRowsWithLogin(headers, dataRows);
      if (!dataRows.length) return;
      sheets.push({ headers, dataRows, fileName, sheetName });
    });
    if (!sheets.length) throw new Error('No DNM or PL data found in ' + fileName);
    return sheets;
  }

  function remapRow(row, srcHeaders, dstHeaders) {
    return dstHeaders.map((dh) => {
      const si = findCol(srcHeaders, [dh]);
      return si >= 0 && row[si] != null ? row[si] : '';
    });
  }

  function canonicalHeaders(sources) {
    let best = sources[0].headers;
    sources.forEach((s) => {
      if (s.headers.length > best.length) best = s.headers;
    });
    return best;
  }

  function sourceLabel(s) {
    return s.sheetName && s.sheetName !== 'Sheet1' ? `${s.fileName} [${s.sheetName}]` : s.fileName;
  }

  function combineDnmSources(sources) {
    if (!sources.length) return null;
    const headers = canonicalHeaders(sources);
    const loginIdx = findCol(headers, LOGIN_KEYS);
    const hoursIdx = findCol(headers, COL_KEYS.hours);
    const byLogin = new Map();

    sources.forEach((src) => {
      const srcLogin = findCol(src.headers, LOGIN_KEYS);
      const srcHours = findCol(src.headers, COL_KEYS.hours);
      src.dataRows.forEach((row) => {
        const login = pick(row, srcLogin);
        if (!login) return;
        const key = login.toLowerCase();
        const mapped = remapRow(row, src.headers, headers);
        const existing = byLogin.get(key);
        if (!existing) {
          byLogin.set(key, mapped);
          return;
        }
        if (hoursIdx >= 0 && srcHours >= 0) {
          const hNew = numVal(mapped[hoursIdx]);
          const hOld = numVal(existing[hoursIdx]);
          if (hNew != null && (hOld == null || hNew < hOld)) byLogin.set(key, mapped);
        }
      });
    });

    const labels = [...new Set(sources.map(sourceLabel))];
    return {
      headers,
      dataRows: Array.from(byLogin.values()),
      fileName: labels.length > 2 ? `${labels.length} sources` : labels.join(', '),
      sourceCount: sources.length,
    };
  }

  function mergePlRecord(existing, rec) {
    rec.permissions.forEach((p) => existing.permissions.add(p));
    rec.plStatuses.forEach((s) => existing.plStatuses.add(s));
    if (rec.days != null) {
      existing.days = existing.days == null ? rec.days : Math.max(existing.days, rec.days);
    }
    if (!existing.manager && rec.manager) existing.manager = rec.manager;
    if (!existing.area && rec.area) existing.area = rec.area;
    if (!existing.shift && rec.shift) existing.shift = rec.shift;
    if (!existing.emp && rec.emp) existing.emp = rec.emp;
  }

  function combinePlSources(sources) {
    if (!sources.length) return null;
    const merged = new Map();
    sources.forEach((src) => {
      aggregatePL(src).forEach((rec, key) => {
        const existing = merged.get(key);
        if (!existing) {
          merged.set(key, {
            login: rec.login,
            permissions: new Set(rec.permissions),
            plStatuses: new Set(rec.plStatuses),
            days: rec.days,
            manager: rec.manager,
            area: rec.area,
            shift: rec.shift,
            emp: rec.emp,
          });
          return;
        }
        mergePlRecord(existing, rec);
      });
    });
    const dataRows = Array.from(merged.values()).map((rec) => [
      rec.login,
      rec.manager,
      rec.area,
      rec.shift,
      rec.emp,
      Array.from(rec.permissions).sort().join('; '),
      Array.from(rec.plStatuses).sort().join('; '),
      rec.days != null ? rec.days : '',
    ]);
    const labels = [...new Set(sources.map(sourceLabel))];
    return {
      headers: PL_HEADERS,
      dataRows,
      fileName: labels.length > 2 ? `${labels.length} PL sources` : labels.join(', '),
      sourceCount: sources.length,
      preAggregated: true,
    };
  }

  function countSourceRows(sources) {
    return sources.reduce((n, s) => n + s.dataRows.length, 0);
  }

  function detectType(headers, fileName) {
    const hasLogin = findCol(headers, LOGIN_KEYS) >= 0;
    const hasHours = findCol(headers, COL_KEYS.hours) >= 0;
    const hasDays = findCol(headers, COL_KEYS.daysInactive) >= 0;
    const hasPermissionCol = findHeaderCase(headers, 'Permission') >= 0;
    const hasPlStatus = findHeaderCase(headers, 'PERMISSION') >= 0;

    if (hasHours && (findCol(headers, COL_KEYS.staffed) >= 0 || findCol(headers, COL_KEYS.status) >= 0)) {
      return 'dnm';
    }
    if (hasPermissionCol && hasDays) return 'pl';
    if (hasLogin && hasDays && hasPlStatus) return 'pl';

    const n = String(fileName || '').toLowerCase();
    if (/do\s*not\s*move|\bdnm\b/i.test(n) && hasLogin) return 'dnm';
    if (/permission\s*lost|^pl[\s._-]|\bpl\b|\d+\s*(?:to|t0)\s*\d+\s*days|90.*180|\b60\b.*\b89\b|associate_breakd/i.test(n)) {
      if (hasLogin || hasDays) return 'pl';
    }
    return null;
  }

  function pick(row, idx) {
    return idx >= 0 && row && row[idx] != null ? cellText(row[idx]) : '';
  }

  function aggregatePL(sheet) {
    const { headers, dataRows } = sheet;
    const c = {
      login: findCol(headers, LOGIN_KEYS),
      permission: findHeaderCase(headers, 'Permission'),
      plStatus: findHeaderCase(headers, 'PERMISSION'),
      days: findCol(headers, COL_KEYS.daysInactive),
      manager: findCol(headers, MANAGER_KEYS),
      area: findCol(headers, AREA_KEYS),
      shift: findCol(headers, COL_KEYS.shift),
      emp: findCol(headers, ['empid', 'emp id']),
    };
    const map = new Map();
    dataRows.forEach((row) => {
      const login = pick(row, c.login);
      if (!login) return;
      const key = login.toLowerCase();
      let rec = map.get(key);
      if (!rec) {
        rec = {
          login,
          permissions: new Set(),
          plStatuses: new Set(),
          days: null,
          manager: pick(row, c.manager),
          area: pick(row, c.area),
          shift: pick(row, c.shift),
          emp: pick(row, c.emp),
        };
        map.set(key, rec);
      }
      if (c.permission >= 0) {
        const p = pick(row, c.permission);
        if (p) rec.permissions.add(p);
      }
      if (c.plStatus >= 0) {
        const s = pick(row, c.plStatus);
        if (s) rec.plStatuses.add(s);
      }
      const d = numVal(row[c.days]);
      if (d != null) rec.days = rec.days == null ? d : Math.max(rec.days, d);
      if (!rec.manager) rec.manager = pick(row, c.manager);
      if (!rec.area) rec.area = pick(row, c.area);
      if (!rec.shift) rec.shift = pick(row, c.shift);
      if (!rec.emp) rec.emp = pick(row, c.emp);
    });
    return map;
  }

  function prepareDnm(sheet) {
    const fullHeaders = sheet.headers;
    const { indices, headers: displayHeaders } = selectDisplayColumns(fullHeaders, DNM_DISPLAY_KEYS);
    const { sorted: fullSorted, active } = sortRows(sheet.dataRows, fullHeaders, DNM_SORT_SPECS);
    const displaySource = projectRows(fullSorted, indices);
    const ds = {
      type: 'dnm',
      headers: displayHeaders,
      allRows: displaySource,
      baseHeaders: displayHeaders.slice(),
      baseRows: displaySource,
      fullHeaders,
      fullAllRows: fullSorted,
      fullCols: colMap(fullHeaders),
      active,
      cols: colMap(displayHeaders),
      fileName: sheet.fileName,
    };
    applyColLayoutToState(ds);
    return ds;
  }

  function plRowsFromSheet(sheet) {
    const map = aggregatePL(sheet);
    return Array.from(map.values()).map((rec) => [
      rec.login,
      rec.manager,
      rec.area,
      rec.shift,
      rec.emp,
      Array.from(rec.permissions).sort().join('; '),
      Array.from(rec.plStatuses).sort().join('; '),
      rec.days != null ? rec.days : '',
    ]);
  }

  function preparePl(sheet) {
    const rows = sheet.preAggregated ? sheet.dataRows : plRowsFromSheet(sheet);
    const { sorted, active } = sortRows(rows, PL_HEADERS, PL_SORT_BY_DAYS);
    const disp = buildPlDisplay(sorted, prefs.plColumnMode || 'focus');
    const ds = {
      type: 'pl',
      headers: disp.headers,
      allRows: disp.allRows,
      baseHeaders: disp.headers.slice(),
      baseRows: disp.allRows,
      fullHeaders: PL_HEADERS,
      fullAllRows: sorted,
      fullCols: colMap(PL_HEADERS),
      active,
      cols: disp.cols,
      fileName: sheet.fileName,
    };
    applyColLayoutToState(ds);
    return ds;
  }

  function resolveSortCols(headers, specs) {
    const cols = [];
    const used = new Set();
    for (const spec of specs) {
      const idx = findCol(headers, spec.keys);
      if (idx >= 0 && !used.has(idx)) {
        used.add(idx);
        cols.push({ idx, ...spec });
      }
    }
    return cols;
  }

  function sortRows(dataRows, headers, specs) {
    const active = resolveSortCols(headers, specs);
    const sorted = dataRows.slice().sort((ra, rb) => {
      for (const col of active) {
        const cmp = compareValues(ra[col.idx], rb[col.idx], col.dir);
        if (cmp !== 0) return cmp;
      }
      return 0;
    });
    return { sorted, active };
  }

  function colMap(headers) {
    const map = {};
    Object.keys(COL_KEYS).forEach((k) => { map[k] = findCol(headers, COL_KEYS[k]); });
    return map;
  }

  function uniqueValues(rows, idx) {
    if (idx < 0) return [];
    const set = new Set();
    rows.forEach((r) => {
      const v = cellText(r[idx]);
      if (v) set.add(v);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }

  function fillSelect(sel, values, allLabel) {
    const cur = sel.value;
    const list = values.slice();
    list.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    sel.innerHTML = `<option value="">${allLabel}</option>` +
      list.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
    if (list.includes(cur)) sel.value = cur;
  }

  function isDnmCompliant(row, cols) {
    if (cols.status < 0) return true;
    return /compliant/i.test(cellText(row[cols.status]));
  }

  function plActivityDays(row, cols) {
    return cols.daysInactive >= 0 ? numVal(row[cols.daysInactive]) : null;
  }

  function plActivityTier(days) {
    if (days == null) return 'unknown';
    if (days > PL_ACTIVITY_CRITICAL) return 'critical';
    if (days > PL_ACTIVITY_COMPLIANT) return 'noncompliant';
    return 'compliant';
  }

  function setPlSortActive(mode) {
    plSortMode = mode;
    sortDaysDesc.classList.toggle('active', mode === 'days-desc');
    sortDaysAsc.classList.toggle('active', mode === 'days-asc');
  }

  function setDnmHoursSortActive(mode) {
    dnmHoursSort = mode;
  }

  function sortForDisplay(rows, headers, cols, view, fullRows) {
    if (view === 'pl' && cols.daysInactive >= 0) {
      const specs = [{ keys: ['dayssincelastactivity', 'days since last activity'], dir: plSortMode === 'days-asc' ? 'asc' : 'desc', label: 'Days' }];
      return sortRows(rows, headers, specs).sorted;
    }
    if (view === 'dnm' && dnmHoursSort && state && state.fullCols && state.fullCols.hours >= 0 && fullRows) {
      const fc = state.fullCols.hours;
      const paired = rows.map((r, i) => ({ disp: r, full: fullRows[i] }));
      paired.sort((a, b) => compareValues(a.full[fc], b.full[fc], dnmHoursSort));
      return paired.map((p) => p.disp);
    }
    return rows;
  }

  function displaySortActive(view, cols) {
    if (view === 'pl' && cols.daysInactive >= 0) {
      return resolveSortCols(state.headers, [{
        keys: ['dayssincelastactivity', 'days since last activity'],
        dir: plSortMode === 'days-asc' ? 'asc' : 'desc',
        label: 'Days Inactive',
      }]);
    }
    if (view === 'dnm' && dnmHoursSort && cols.hours >= 0) {
      return resolveSortCols(state.headers, [{
        keys: ['hourstilpl3', 'hours til pl3'],
        dir: dnmHoursSort,
        label: 'Hours til PL3',
      }]);
    }
    return state.active;
  }

  function rowClass(row, cols, view) {
    if (view === 'dnm') {
      const hours = cols.hours >= 0 ? numVal(row[cols.hours]) : null;
      if (hours == null) return '';
      if (hours <= prefs.risk) return 'row-bad';
      if (hours <= prefs.warn) return 'row-warn';
      return '';
    }
    const days = plActivityDays(row, cols);
    if (days == null) return '';
    if (days > PL_ACTIVITY_CRITICAL) return 'row-bad';
    if (days > PL_ACTIVITY_COMPLIANT) return 'row-warn';
    return '';
  }

  function cellHeatClass(row, colIdx, cols, view) {
    if (view === 'dnm' && colIdx === cols.hours) {
      const h = numVal(row[colIdx]);
      if (h == null) return '';
      if (h <= prefs.risk) return 'cell-bad';
      if (h <= prefs.warn) return 'cell-warn';
      return 'cell-good';
    }
    if (view === 'pl' && colIdx === cols.daysInactive) {
      const tier = plActivityTier(plActivityDays(row, cols));
      if (tier === 'critical') return 'cell-bad';
      if (tier === 'noncompliant') return 'cell-warn';
      if (tier === 'compliant') return 'cell-good';
    }
    if (view === 'dnm' && colIdx === cols.status && cols.status >= 0) {
      if (!isDnmCompliant(row, cols)) return 'cell-warn';
    }
    return '';
  }

  function scheduleSaveFilters() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!state) return;
      const snap = {
        manager: fManager.value,
        area: fArea.value,
        shift: fShift.value,
        login: fLogin.value,
      };
      if (activeView === 'dnm') {
        prefs.lastPresetDnm = getActiveDnmPreset();
        snap.path = fPath.value;
        snap.status = fStatus.value;
        snap.staffed = fStaffed.value;
        snap.hoursMax = fHoursMax.value;
        snap.dnmCompliance = fDnmCompliance.value;
        prefs.filterSnapshotDnm = snap;
      } else {
        prefs.lastPresetPl = getActivePlPreset();
        snap.daysMin = fDaysMin.value;
        snap.daysMax = fDaysMax.value;
        snap.plCompliance = fPlCompliance.value;
        snap.plStatus = fPlStatus.value;
        prefs.plSortMode = plSortMode;
        prefs.filterSnapshotPl = snap;
      }
      prefs.dnmHoursSort = dnmHoursSort;
      prefs.defaultManager = fManager.value;
      prefs.defaultLogin = fLogin.value;
      prefs.activeView = activeView;
      localStorage.setItem(LS_KEY, JSON.stringify(prefs));
    }, 400);
  }

  function getActiveDnmPreset() {
    if (presetRisk.classList.contains('active')) return 'risk';
    if (presetWarn.classList.contains('active')) return 'warn';
    if (presetUnstaffed.classList.contains('active')) return 'unstaffed';
    if (presetAll.classList.contains('active')) return 'all';
    return 'custom';
  }

  function getActivePlPreset() {
    if (presetPlInactive.classList.contains('active')) return 'inactive';
    if (presetPlHigh.classList.contains('active')) return 'high';
    if (presetPlCompliant.classList.contains('active')) return 'compliant';
    if (presetPlAll.classList.contains('active')) return 'all';
    return 'custom';
  }

  function setDnmPresetActive(which) {
    [presetRisk, presetWarn, presetAll, presetUnstaffed].forEach((b) => b.classList.remove('active'));
    if (which === 'risk') presetRisk.classList.add('active');
    else if (which === 'warn') presetWarn.classList.add('active');
    else if (which === 'unstaffed') presetUnstaffed.classList.add('active');
    else if (which === 'all') presetAll.classList.add('active');
  }

  function setPlPresetActive(which) {
    [presetPlInactive, presetPlHigh, presetPlCompliant, presetPlAll].forEach((b) => b.classList.remove('active'));
    if (which === 'inactive') presetPlInactive.classList.add('active');
    else if (which === 'high') presetPlHigh.classList.add('active');
    else if (which === 'compliant') presetPlCompliant.classList.add('active');
    else if (which === 'all') presetPlAll.classList.add('active');
  }

  function applyFilters() {
    if (!state) return;
    const cols = state.cols;
    const filterCols = (activeView === 'dnm' && state.fullCols) ? state.fullCols : cols;
    const rows = state.allRows;
    const fullRows = state.fullAllRows || rows;

    const mgr = fManager.value;
    const area = fArea.value;
    const shift = fShift.value;
    const loginQ = fLogin.value.trim().toLowerCase();

    const filtered = [];
    const filteredFull = [];
    rows.forEach((row, idx) => {
      const fullRow = fullRows[idx] || row;
      if (mgr && cellText(row[cols.manager]) !== mgr) return;
      if (area && cellText(row[cols.area]) !== area) return;
      if (shift && cols.shift >= 0 && cellText(row[cols.shift]) !== shift) return;
      if (loginQ && cols.login >= 0 && !cellText(row[cols.login]).toLowerCase().includes(loginQ)) return;

      if (activeView === 'dnm') {
        const status = fStatus.value;
        const staffed = fStaffed.value;
        const hoursMaxRaw = fHoursMax.value.trim();
        const hoursMax = hoursMaxRaw === '' ? null : Number(hoursMaxRaw);
        const path = fPath.value;
        if (path && filterCols.path >= 0 && cellText(fullRow[filterCols.path]) !== path) return;
        if (status && filterCols.status >= 0 && cellText(fullRow[filterCols.status]) !== status) return;
        if (staffed && filterCols.staffed >= 0) {
          const s = cellText(fullRow[filterCols.staffed]).toLowerCase();
          if (staffed === 'yes' && s !== 'yes') return;
          if (staffed === 'no' && s !== 'no') return;
        }
        if (hoursMax != null && !Number.isNaN(hoursMax) && filterCols.hours >= 0) {
          const h = numVal(fullRow[filterCols.hours]);
          if (h == null || h > hoursMax) return;
        }
        const dnmComp = fDnmCompliance.value;
        if (dnmComp === 'compliant' && !isDnmCompliant(fullRow, filterCols)) return;
        if (dnmComp === 'noncompliant' && isDnmCompliant(fullRow, filterCols)) return;
      } else {
        const daysMinRaw = fDaysMin.value.trim();
        const daysMaxRaw = fDaysMax.value.trim();
        const daysMin = daysMinRaw === '' ? null : Number(daysMinRaw);
        const daysMax = daysMaxRaw === '' ? null : Number(daysMaxRaw);
        const plStatus = fPlStatus.value;
        const plComp = fPlCompliance.value;
        const days = plActivityDays(row, cols);

        if (plStatus && cols.plstatus >= 0 && cellText(row[cols.plstatus]) !== plStatus) return;
        if (daysMin != null && !Number.isNaN(daysMin)) {
          if (days == null || days < daysMin) return;
        }
        if (daysMax != null && !Number.isNaN(daysMax)) {
          if (days == null || days > daysMax) return;
        }
        if (plComp === 'compliant' && plActivityTier(days) !== 'compliant') return;
        if (plComp === 'noncompliant' && plActivityTier(days) === 'compliant') return;
        if (plComp === 'critical' && plActivityTier(days) !== 'critical') return;
      }
      filtered.push(row);
      filteredFull.push(fullRow);
    });

    const sorted = sortForDisplay(filtered, state.headers, cols, activeView, filteredFull);
    let pairs = filtered.map((row, i) => ({ disp: row, full: filteredFull[i] }));
    if (activeView === 'pl' && cols.daysInactive >= 0) {
      pairs.sort((a, b) => compareValues(
        a.disp[cols.daysInactive], b.disp[cols.daysInactive],
        plSortMode === 'days-asc' ? 'asc' : 'desc'));
    } else if (activeView === 'dnm' && state.fullCols && state.fullCols.hours >= 0) {
      const fc = state.fullCols.hours;
      pairs.sort((a, b) => compareValues(a.full[fc], b.full[fc], dnmHoursSort));
    }
    const sortedDisp = pairs.map((p) => p.disp);
    const sortedFull = pairs.map((p) => p.full);
    const activeCols = displaySortActive(activeView, cols);

    state.filteredRows = sortedDisp;
    state.filteredFullRows = sortedFull;
    renderTable(state.headers, sortedDisp, activeCols, cols, activeView, sortedFull);
    updateSummary(sortedDisp, cols, rows.length, sortedFull);
    scheduleSaveFilters();
  }

  function updateSummary(filtered, cols, total) {
    if (activeView === 'dnm') {
      let risk = 0, warn = 0, ok = 0;
      filtered.forEach((row) => {
        const h = cols.hours >= 0 ? numVal(row[cols.hours]) : null;
        if (h == null) return;
        if (h <= prefs.risk) risk++;
        else if (h <= prefs.warn) warn++;
        else ok++;
      });
      chipRisk.hidden = !risk;
      chipRisk.textContent = `${risk} at risk`;
      chipWarn.hidden = !warn;
      chipWarn.textContent = `${warn} warning`;
      chipOk.hidden = !ok;
      chipOk.textContent = `${ok} OK`;
      metaEl.innerHTML =
        `<span><strong>DNM</strong> — showing ${filtered.length} of ${total} AAs</span>` +
        (state.fileName ? `<span>${esc(state.fileName)}</span>` : '') +
        `<span>Sorted: ${dnmHoursSort === 'desc' ? 'highest → lowest' : 'lowest → highest'} hours · click Hours column to flip</span>` +
        `<span>Red ≤ ${prefs.risk} hrs · Yellow ≤ ${prefs.warn} hrs til PL3</span>`;
    } else {
      let bad = 0, warn = 0, ok = 0;
      filtered.forEach((row) => {
        const tier = plActivityTier(plActivityDays(row, cols));
        if (tier === 'critical') bad++;
        else if (tier === 'noncompliant') warn++;
        else if (tier === 'compliant') ok++;
      });
      chipPlBad.hidden = !bad;
      chipPlBad.textContent = `${bad} critical (> ${PL_ACTIVITY_CRITICAL}d)`;
      chipPlWarn.hidden = !warn;
      chipPlWarn.textContent = `${warn} non-compliant (> ${PL_ACTIVITY_COMPLIANT}d)`;
      chipPlOk.hidden = !ok;
      chipPlOk.textContent = `${ok} compliant (≤ ${PL_ACTIVITY_COMPLIANT}d)`;
      const sortLabel = plSortMode === 'days-asc' ? 'shortest → longest' : 'longest → shortest';
      metaEl.innerHTML =
        `<span><strong>Permission Lost</strong> — showing ${filtered.length} of ${total} AAs</span>` +
        (state.fileName ? `<span>${esc(state.fileName)}</span>` : '') +
        `<span>Sorted: ${sortLabel} · click Days column to flip</span>` +
        `<span>Red > ${PL_ACTIVITY_CRITICAL}d · Yellow > ${PL_ACTIVITY_COMPLIANT}d</span>`;
    }
  }

  function renderHeaderCell(h, i, cols, view, sortIdxs) {
    const isPlDays = view === 'pl' && i === cols.daysInactive;
    const isDnmHours = view === 'dnm' && i === cols.hours;
    let cls = sortIdxs.has(i) ? 'sort-col' : '';
    if (isPlDays || isDnmHours) cls += (cls ? ' ' : '') + 'th-sortable';

    let inner = esc(h);
    if (isPlDays) {
      const arrow = plSortMode === 'days-asc' ? '↑' : '↓';
      inner = `${esc(h)} <span class="sort-arrow" title="Click to sort">${arrow}</span>`;
    } else if (isDnmHours && dnmHoursSort) {
      const arrow = dnmHoursSort === 'asc' ? '↑' : '↓';
      inner = `${esc(h)} <span class="sort-arrow" title="Click to sort">${arrow}</span>`;
    }

    const sortKey = isPlDays ? 'pl-days' : (isDnmHours ? 'dnm-hours' : '');
    const dataAttr = sortKey ? ` data-sort="${sortKey}"` : '';
    const clsAttr = cls ? ` class="${cls.trim()}"` : '';
    return `<th${clsAttr}${dataAttr}>${inner}</th>`;
  }

  function renderTable(headers, rows, active, cols, view) {
    const sortIdxs = new Set(active.map((c) => c.idx));
    thead.innerHTML = '<tr>' + headers.map((h, i) => renderHeaderCell(h, i, cols, view, sortIdxs)).join('') + '</tr>';

    tbody.innerHTML = rows.map((row) => {
      const rc = rowClass(row, cols, view);
      const trCls = rc ? ` class="${rc}"` : '';
      return `<tr${trCls}>` + headers.map((_, i) => {
        let cls = sortIdxs.has(i) ? 'sort-col' : '';
        const heat = cellHeatClass(row, i, cols, view);
        if (heat) cls = cls ? cls + ' ' + heat : heat;
        if (i === cols.hours || i === cols.daysInactive) cls = (cls ? cls + ' ' : '') + 'num';
        const attr = cls ? ` class="${cls.trim()}"` : '';
        const val = row[i] != null ? row[i] : '';
        let display = esc(val);
        if (i === cols.hours) {
          const h = numVal(val);
          if (h != null) display = h.toFixed(2);
        }
        return `<td${attr}>${display}</td>`;
      }).join('') + '</tr>';
    }).join('');
  }

  function setDnmPreset(which) {
    setDnmPresetActive(which);
    fDnmCompliance.value = '';
    if (which === 'risk') {
      fHoursMax.value = String(prefs.risk);
      fStaffed.value = '';
    } else if (which === 'warn') {
      fHoursMax.value = String(prefs.warn);
      fStaffed.value = '';
    } else if (which === 'unstaffed') {
      fHoursMax.value = String(prefs.risk);
      fStaffed.value = 'no';
    } else if (which === 'all') {
      fHoursMax.value = '';
      fStaffed.value = '';
    }
    applyFilters();
  }

  function setPlPreset(which) {
    setPlPresetActive(which);
    fPlCompliance.value = '';
    fDaysMax.value = '';
    if (which === 'inactive') {
      fDaysMin.value = String(PL_ACTIVITY_COMPLIANT + 1);
      fPlCompliance.value = 'noncompliant';
      setPlSortActive('days-desc');
    } else if (which === 'high') {
      fDaysMin.value = String(PL_ACTIVITY_CRITICAL + 1);
      fPlCompliance.value = 'critical';
      setPlSortActive('days-desc');
    } else if (which === 'compliant') {
      fDaysMin.value = '';
      fDaysMax.value = String(PL_ACTIVITY_COMPLIANT);
      fPlCompliance.value = 'compliant';
      setPlSortActive('days-asc');
    } else if (which === 'all') {
      fDaysMin.value = '';
      setPlSortActive('days-desc');
    }
    applyFilters();
  }

  function resetDnmFilters() {
    fArea.value = '';
    fShift.value = '';
    fPath.value = '';
    fLogin.value = prefs.defaultLogin || '';
    fStatus.value = '';
    fDnmCompliance.value = '';
    fDaysMin.value = '';
    fDaysMax.value = '';
    fPlStatus.value = '';
    fPlCompliance.value = '';
    fManager.value = prefs.defaultManager || '';
    setDnmHoursSortActive(prefs.dnmHoursSort || 'asc');
    setDnmPreset(prefs.lastPresetDnm === 'custom' ? 'risk' : (prefs.lastPresetDnm || 'risk'));
  }

  function resetPlFilters() {
    fArea.value = '';
    fShift.value = '';
    fLogin.value = prefs.defaultLogin || '';
    fHoursMax.value = '';
    fPath.value = '';
    fStatus.value = '';
    fStaffed.value = '';
    fDnmCompliance.value = '';
    fManager.value = prefs.defaultManager || '';
    setPlSortActive(prefs.plSortMode || 'days-desc');
    setPlPreset(prefs.lastPresetPl === 'custom' ? 'inactive' : (prefs.lastPresetPl || 'inactive'));
  }

  function restoreFilterSnapshot() {
    const snap = activeView === 'dnm' ? prefs.filterSnapshotDnm : prefs.filterSnapshotPl;
    if (!snap) {
      fManager.value = prefs.defaultManager || '';
      fLogin.value = prefs.defaultLogin || '';
      if (activeView === 'dnm') setDnmPreset(prefs.lastPresetDnm || 'risk');
      else {
        setPlSortActive(prefs.plSortMode || 'days-desc');
        setPlPreset(prefs.lastPresetPl || 'inactive');
      }
      return;
    }
    fManager.value = snap.manager || prefs.defaultManager || '';
    fArea.value = snap.area || '';
    fShift.value = snap.shift || '';
    fLogin.value = snap.login || prefs.defaultLogin || '';
    if (activeView === 'dnm') {
      fPath.value = snap.path || '';
      fStatus.value = snap.status || '';
      fStaffed.value = snap.staffed || '';
      fHoursMax.value = snap.hoursMax || '';
      fDnmCompliance.value = snap.dnmCompliance || '';
      const p = prefs.lastPresetDnm || 'risk';
      if (p === 'custom') setDnmPresetActive('custom');
      else setDnmPresetActive(p);
    } else {
      fDaysMin.value = snap.daysMin || '';
      fDaysMax.value = snap.daysMax || '';
      fPlCompliance.value = snap.plCompliance || '';
      fPlStatus.value = snap.plStatus || '';
      setPlSortActive(prefs.plSortMode || 'days-desc');
      const p = prefs.lastPresetPl || 'inactive';
      if (p === 'custom') setPlPresetActive('custom');
      else setPlPresetActive(p);
    }
    applyFilters();
  }

  function allManagers() {
    const set = new Set();
    ['dnm', 'pl'].forEach((k) => {
      const ds = datasets[k];
      if (!ds || ds.cols.manager < 0) return;
      ds.allRows.forEach((r) => {
        const v = cellText(r[ds.cols.manager]);
        if (v) set.add(v);
      });
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }

  function populateFilters(rows, cols) {
    fillSelect(fManager, uniqueValues(rows, cols.manager), 'All managers');
    fillSelect(fArea, uniqueValues(rows, cols.area), 'All areas');
    fillSelect(fShift, uniqueValues(rows, cols.shift), 'All shifts');
    if (activeView === 'dnm') {
      fillSelect(fPath, uniqueValues(rows, cols.path), 'All paths');
      fillSelect(fStatus, uniqueValues(rows, cols.status), 'All statuses');
    } else {
      fillSelect(fPlStatus, uniqueValues(rows, cols.plstatus), 'All statuses');
    }
    if (setManager) {
      fillSelect(setManager, allManagers(), 'None — show everyone');
      setManager.value = prefs.defaultManager || '';
    }
    restoreFilterSnapshot();
  }

  function stampName(suffix) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const label = activeView === 'dnm' ? 'DNM' : 'PL';
    return `${label} ${suffix} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.xlsx`;
  }

  function setStatus(msg, kind) {
    statusEl.textContent = msg;
    statusEl.className = 'status' + (kind ? ' ' + kind : '');
  }

  function enableActions(on) {
    downloadBtn.disabled = !on;
    downloadAllBtn.disabled = !on;
    copyBtn.disabled = !on;
    printBtn.disabled = !on;
    clearBtn.disabled = !on;
  }

  function updateFileUI() {
    if (fileStore.dnm.length) {
      dropDnm.classList.add('loaded');
      tagDnm.hidden = false;
      const rows = countSourceRows(fileStore.dnm);
      tagDnm.textContent = `${fileStore.dnm.length} sheet(s) · ${rows} raw rows`;
    } else {
      dropDnm.classList.remove('loaded');
      tagDnm.hidden = true;
    }
    if (fileStore.pl.length) {
      dropPl.classList.add('loaded');
      tagPl.hidden = false;
      const rows = countSourceRows(fileStore.pl);
      tagPl.textContent = `${fileStore.pl.length} sheet(s) · ${rows} raw rows`;
    } else {
      dropPl.classList.remove('loaded');
      tagPl.hidden = true;
    }
  }

  function updateTabs() {
    const hasDnm = !!datasets.dnm;
    const hasPl = !!datasets.pl;
    tabDnm.disabled = !hasDnm;
    tabPl.disabled = !hasPl;
    countDnm.textContent = hasDnm ? datasets.dnm.allRows.length : '0';
    countPl.textContent = hasPl ? datasets.pl.allRows.length : '0';
    tabDnm.classList.toggle('active', activeView === 'dnm');
    tabPl.classList.toggle('active', activeView === 'pl');
    viewTabs.classList.toggle('show', hasDnm || hasPl);
  }

  function updateViewUI() {
    root.classList.remove('view-dnm', 'view-pl', 'pl-col-focus');
    root.classList.add(activeView === 'dnm' ? 'view-dnm' : 'view-pl');
    updatePlColToggleUI();
  }

  function switchView(view) {
    if (!datasets[view]) return;
    activeView = view;
    state = datasets[view];
    updateTabs();
    updateViewUI();
    results.classList.add('show');
    enableActions(true);
    populateFilters(state.allRows, state.cols);
  }

  function rebuildDatasets() {
    try {
      const combinedDnm = combineDnmSources(fileStore.dnm);
      const combinedPl = combinePlSources(fileStore.pl);
      datasets.dnm = combinedDnm ? prepareDnm(combinedDnm) : null;
      datasets.pl = combinedPl ? preparePl(combinedPl) : null;

      if (!datasets.dnm && !datasets.pl) {
        state = null;
        viewTabs.classList.remove('show');
        results.classList.remove('show');
        enableActions(false);
        setStatus('Drop DNM and/or PL files to get started.');
        return;
      }

      updateTabs();
      let view = prefs.activeView || 'dnm';
      if (view === 'dnm' && !datasets.dnm) view = 'pl';
      if (view === 'pl' && !datasets.pl) view = 'dnm';
      switchView(view);

      const parts = [];
      if (datasets.dnm) {
        parts.push(`DNM: ${datasets.dnm.allRows.length} AAs` +
          (fileStore.dnm.length > 1 ? ` from ${fileStore.dnm.length} sheets` : ''));
      }
      if (datasets.pl) {
        parts.push(`PL: ${datasets.pl.allRows.length} AAs` +
          (fileStore.pl.length > 1 ? ` from ${fileStore.pl.length} sheets` : ''));
      }
      setStatus('Loaded ' + parts.join(' · ') + ' — use tabs to switch views.', 'ok');
      if (settingsNote) settingsNote.textContent = '';
    } catch (err) {
      state = null;
      viewTabs.classList.remove('show');
      results.classList.remove('show');
      enableActions(false);
      setStatus('Error: ' + (err.message || err), 'err');
      console.error('[DNM+PL]', err);
    }
  }

  function loadFiles(fileList, slotHint) {
    const arr = Array.from(fileList).filter((f) => /\.xlsx?$/i.test(f.name));
    if (!arr.length) {
      setStatus('Please choose .xlsx or .xls files.', 'err');
      return;
    }

    setStatus(`Reading ${arr.length} file(s)…`);
    let pending = arr.length;
    const errors = [];
    let added = 0;

    function done() {
      pending--;
      if (pending > 0) return;
      updateFileUI();
      rebuildDatasets();
      if (errors.length && !added) {
        setStatus('Error: ' + errors.join(' · '), 'err');
      } else if (errors.length) {
        setStatus(`Loaded ${added} sheet(s) with warnings: ${errors.join(' · ')}`, 'ok');
      }
    }

    arr.forEach((file) => {
      const reader = new FileReader();
      reader.onload = function () {
        try {
          const sheets = parseWorkbook(reader.result, file.name);
          sheets.forEach((sheet) => {
            const type = detectType(sheet.headers, file.name)
              || detectType(sheet.headers, sheet.sheetName)
              || slotHint;
            if (!type) {
              errors.push(`${file.name}: not DNM or PL`);
              return;
            }
            fileStore[type].push(sheet);
            added++;
          });
        } catch (err) {
          errors.push(`${file.name}: ${err.message || err}`);
        }
        done();
      };
      reader.onerror = function () {
        errors.push(`${file.name}: could not read`);
        done();
      };
      reader.readAsArrayBuffer(file);
    });
  }

  function downloadRows(rows, suffix, hdrOverride) {
    if (!state) return;
    const hdr = hdrOverride || state.headers;
    const aoa = [hdr, ...rows];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, suffix === 'filtered' ? 'Filtered' : activeView.toUpperCase());
    const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    const blob = new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = stampName(suffix);
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function copyTable() {
    if (!state) return;
    const rows = state.filteredRows || [];
    const lines = [state.headers.join('\t')];
    rows.forEach((row) => {
      lines.push(state.headers.map((_, i) => cellText(row[i]).replace(/\t/g, ' ')).join('\t'));
    });
    navigator.clipboard.writeText(lines.join('\n')).then(() => {
      const prev = statusEl.textContent;
      setStatus(`Copied ${rows.length} rows to clipboard.`, 'ok');
      setTimeout(() => { if (state) setStatus(prev, 'ok'); }, 2000);
    }).catch(() => setStatus('Copy failed — use Download instead.', 'err'));
  }

  function clearAll() {
    fileStore = { dnm: [], pl: [] };
    datasets = { dnm: null, pl: null };
    state = null;
    fileDnm.value = '';
    filePl.value = '';
    updateFileUI();
    thead.innerHTML = '';
    tbody.innerHTML = '';
    metaEl.innerHTML = '';
    viewTabs.classList.remove('show');
    results.classList.remove('show');
    root.classList.remove('view-dnm', 'view-pl');
    enableActions(false);
    setStatus('Drop DNM and/or PL files to get started.');
  }

  function wireDrop(zone, input, hint) {
    zone.addEventListener('click', () => input.click());
    zone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
    });
    ['dragenter', 'dragover'].forEach((ev) => {
      zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('drag'); });
    });
    ['dragleave', 'drop'].forEach((ev) => {
      zone.addEventListener(ev, (e) => {
        e.preventDefault();
        zone.classList.remove('drag');
        if (ev === 'drop' && e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
          loadFiles(e.dataTransfer.files, hint);
        }
      });
    });
    input.addEventListener('change', () => {
      if (input.files && input.files.length) loadFiles(input.files, hint);
    });
  }

  applyPrefsToUI();
  updatePresetLabels();
  wireDrop(dropDnm, fileDnm, 'dnm');
  wireDrop(dropPl, filePl, 'pl');

  tabDnm.addEventListener('click', () => switchView('dnm'));
  tabPl.addEventListener('click', () => switchView('pl'));

  [fManager, fArea, fShift, fPath, fStatus, fStaffed, fPlStatus, fDnmCompliance, fPlCompliance].forEach((el) => {
    el.addEventListener('change', () => {
      if (activeView === 'dnm') setDnmPresetActive('custom');
      else setPlPresetActive('custom');
      applyFilters();
    });
  });
  fLogin.addEventListener('input', () => {
    if (activeView === 'dnm') setDnmPresetActive('custom');
    else setPlPresetActive('custom');
    applyFilters();
  });
  fHoursMax.addEventListener('input', () => { setDnmPresetActive('custom'); applyFilters(); });
  fDaysMin.addEventListener('input', () => { setPlPresetActive('custom'); applyFilters(); });
  fDaysMax.addEventListener('input', () => { setPlPresetActive('custom'); applyFilters(); });

  sortDaysDesc.addEventListener('click', () => {
    setPlSortActive('days-desc');
    applyFilters();
  });
  sortDaysAsc.addEventListener('click', () => {
    setPlSortActive('days-asc');
    applyFilters();
  });

  if (plColToggle) {
    plColToggle.addEventListener('click', () => {
      const next = (prefs.plColumnMode || 'focus') === 'focus' ? 'full' : 'focus';
      setPlColumnMode(next);
    });
  }

  thead.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (!th) return;
    if (th.dataset.sort === 'pl-days') {
      setPlSortActive(plSortMode === 'days-desc' ? 'days-asc' : 'days-desc');
      setPlPresetActive('custom');
      applyFilters();
    } else if (th.dataset.sort === 'dnm-hours') {
      setDnmHoursSortActive(dnmHoursSort === 'asc' ? 'desc' : 'asc');
      setDnmPresetActive('custom');
      applyFilters();
    }
  });

  presetRisk.addEventListener('click', () => setDnmPreset('risk'));
  presetWarn.addEventListener('click', () => setDnmPreset('warn'));
  presetAll.addEventListener('click', () => setDnmPreset('all'));
  presetUnstaffed.addEventListener('click', () => setDnmPreset('unstaffed'));
  resetViewFilters.addEventListener('click', () => {
    if (activeView === 'dnm') resetDnmFilters();
    else resetPlFilters();
  });
  presetPlInactive.addEventListener('click', () => setPlPreset('inactive'));
  presetPlHigh.addEventListener('click', () => setPlPreset('high'));
  presetPlCompliant.addEventListener('click', () => setPlPreset('compliant'));
  presetPlAll.addEventListener('click', () => setPlPreset('all'));
  if (saveSettingsBtn) saveSettingsBtn.addEventListener('click', savePrefs);
  downloadBtn.addEventListener('click', () => downloadRows(state.filteredRows, 'filtered'));
  downloadAllBtn.addEventListener('click', () => {
    if (!state) return;
    const hdr = state.fullHeaders || state.headers;
    const rows = state.fullAllRows || state.allRows;
    downloadRows(rows, 'full', hdr);
  });
  copyBtn.addEventListener('click', copyTable);
  printBtn.addEventListener('click', () => window.print());
  clearBtn.addEventListener('click', clearAll);

  }
  window.bootDnmSorter = bootDnmSorter;
  if (document.getElementById('dnmApp')) {
    var onDash = /fhnsquality\.html/i.test(location.pathname || location.href);
    bootDnmSorter({ embedded: onDash });
  }
})();
