'use strict';
/**
 * QMS dashboard — FRX, PPA, Defects/MR, and EPP by shift window.
 * Each shift pull creates one grouped job that all four open QMS tabs claim in parallel.
 */
(function (root) {
  var QMS = root.QmsShifts;
  var Reports = root.QmsReports;
  var REPORT_KINDS = Reports && Reports.REPORT_KINDS
    ? Reports.REPORT_KINDS.slice()
    : ['frx', 'qms-ppa', 'qms-mr', 'qms-epp'];
  var SHIFTS = QMS && QMS.SHIFTS ? QMS.SHIFTS.slice() : ['FHD', 'FHN', 'BHD', 'BHN'];

  var FALLBACK_DEFS = {
    frx: {
      kind: 'frx', label: 'FRX', title: 'Compliance Metrics — FRX',
      subtitle: 'Cartons processed vs non-compliant (freightLabel = MISSING)',
      url: 'https://quality-reports.apphub.example.org/reports/frx'
    },
    'qms-ppa': {
      kind: 'qms-ppa', label: 'PPA', title: 'Compliance Metrics — PPA',
      subtitle: 'Pallets processed vs non-compliant (message_sent = yes indicates alert sent)',
      url: 'https://quality-reports.apphub.example.org/reports/ppa'
    },
    'qms-mr': {
      kind: 'qms-mr', label: 'Defects', title: 'Defect Metrics — MR',
      subtitle: 'Multi-read, no-csX, and wrong-FRX defects across inbound FRX events',
      url: 'https://quality-reports.apphub.example.org/reports/mr'
    },
    'qms-epp': {
      kind: 'qms-epp', label: 'EPP', title: 'EPP Compliance',
      subtitle: 'Pallets processed with an ISA attached (target ≥ 95%)',
      url: 'https://quality-reports.apphub.example.org/reports/epp'
    }
  };

  var state = {
    kind: 'frx',
    view: 'ours',
    shift: 'FHN',
    shiftDay: null,
    met: false,
    lastData: null,
    activeGroupId: null,
    _pollTimer: null
  };

  function $(id) { return document.getElementById(id); }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fmt(value) {
    if (value == null || value === '') return '—';
    var number = Number(value);
    return Number.isFinite(number) ? number.toLocaleString('en-US') : String(value);
  }

  function pct(value) {
    if (value == null || value === '') return '—';
    var number = Number(value);
    return Number.isFinite(number) ? (Math.round(number * 100) / 100).toFixed(2) + '%' : '—';
  }

  function bridgeUrl() {
    if (typeof root.bridgeUrl === 'function') return root.bridgeUrl();
    return location.protocol === 'file:' ? 'http://127.0.0.1:4800' : '';
  }

  function definition(kind) {
    return (Reports && Reports.definition && Reports.definition(kind)) || FALLBACK_DEFS[kind] || FALLBACK_DEFS.frx;
  }

  function resolveDay() {
    return state.shiftDay || (QMS ? QMS.shiftDayISO() : '');
  }

  function resolveCode() {
    return (QMS && QMS.normalizeShift(state.shift)) || state.shift || 'FHN';
  }

  function mapFor(data, kind) {
    if (!data) return {};
    if (kind === 'qms-ppa') return data.qmsPpaByKey || {};
    if (kind === 'qms-mr') return data.qmsMrByKey || {};
    if (kind === 'qms-epp') return data.qmsEppByKey || {};
    return data.frxByKey || {};
  }

  function entryFor(data, kind, code, day) {
    return mapFor(data, kind)[day + '|' + code] || null;
  }

  function metricsOf(entry) {
    if (!entry) return null;
    var data = entry.data || entry;
    return data.metrics || data.kpis || null;
  }

  function queriedText(entry) {
    if (!entry) return '—';
    var data = entry.data || entry;
    if (data.queriedAt) return data.queriedAt;
    if (data.metrics && data.metrics.queriedAt) return data.metrics.queriedAt;
    var timestamp = entry.receivedAt || entry.timestamp || data.timestamp;
    if (!timestamp) return '—';
    try {
      return new Date(timestamp).toLocaleString([], {
        month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
        timeZone: 'America/Chicago', timeZoneName: 'short'
      });
    } catch (error) { return String(timestamp); }
  }

  function rangeText(win) {
    if (!win || !QMS) return '—';
    return QMS.rangeLabel(win) || QMS.humanRange(win) || '—';
  }

  function primaryMetric(kind, metrics) {
    if (!metrics) return { value: null, label: kind === 'qms-mr' ? 'Multi-read rate' : 'Compliance rate', inverse: kind === 'qms-mr' };
    if (kind === 'qms-mr') return { value: metrics.multiReadPct, label: 'Multi-read rate', inverse: true };
    if (kind === 'frx') return { value: metrics.compliancePct, label: 'Eligible rate', inverse: false };
    if (kind === 'qms-epp') return { value: metrics.compliancePct, label: 'EPP compliance', inverse: false };
    return { value: metrics.compliancePct, label: 'Compliance rate', inverse: false };
  }

  function scoreTone(kind, value) {
    var number = Number(value);
    if (value == null || value === '' || !Number.isFinite(number)) return 'nullish';
    if (kind === 'qms-mr') return number <= 1 ? 'good' : (number <= 2 ? 'amber' : 'bad');
    if (kind === 'qms-epp') return number >= 95 ? 'good' : (number >= 90 ? 'amber' : 'bad');
    return number >= 98 ? 'good' : (number >= 90 ? 'amber' : 'bad');
  }

  function kpiRow(label, value, tone, hint, sub) {
    return '<div class="qms-kpi">' +
      '<div class="qms-kpi-label">' + esc(label) +
        ' <span class="qms-info" title="' + esc(hint || label) + '">i</span></div>' +
      '<div class="qms-kpi-val ' + esc(tone || '') + '">' + esc(value) + '</div>' +
      (sub ? '<div class="qms-kpi-sub">' + esc(sub) + '</div>' : '') +
    '</div>';
  }

  function donutSvg(rate, centerLabel, goodLabel, badLabel) {
    var number = Number(rate);
    var valid = rate != null && rate !== '' && Number.isFinite(number);
    number = valid ? Math.max(0, Math.min(100, number)) : 0;
    var circumference = 2 * Math.PI * 54;
    var good = (number / 100) * circumference;
    var bad = circumference - good;
    return '<svg class="qms-donut" viewBox="0 0 140 140" aria-hidden="true">' +
        '<circle cx="70" cy="70" r="54" fill="none" stroke="currentColor" class="qms-donut-track" stroke-width="16"/>' +
        (valid ? '<circle cx="70" cy="70" r="54" fill="none" stroke="#22c55e" stroke-width="16"' +
          ' stroke-dasharray="' + good + ' ' + circumference + '" transform="rotate(-90 70 70)"/>' : '') +
        (valid && bad > 0.5 ? '<circle cx="70" cy="70" r="54" fill="none" stroke="#ef4444" stroke-width="16"' +
          ' stroke-dasharray="' + bad + ' ' + circumference + '" stroke-dashoffset="' + (-good) + '"' +
          ' transform="rotate(-90 70 70)"/>' : '') +
        '<text x="70" y="66" text-anchor="middle" class="qms-donut-pct">' + esc(valid ? pct(number) : '—') + '</text>' +
        '<text x="70" y="84" text-anchor="middle" class="qms-donut-sub">' + esc(centerLabel) + '</text>' +
      '</svg>' +
      '<div class="qms-legend"><div><span class="swatch good"></span> ' + esc(goodLabel) + '</div>' +
      '<div><span class="swatch bad"></span> ' + esc(badLabel) + '</div></div>';
  }

  function noData(kind) {
    var def = definition(kind);
    return '<div class="qms-empty"><strong>No ' + esc(def.label) + ' data for this shift yet.</strong>' +
      '<span>Keep its QMS report tab open with Tampermonkey v4.0+, then use one of the four Pull buttons.</span></div>';
  }

  function renderFrx(metrics, entry) {
    if (!metrics) return noData('frx');
    var rate = metrics.compliancePct;
    var grid = '<div class="qms-kpis-grid">' +
      kpiRow('Total Cartons', fmt(metrics.totalCartons), 'blue', 'All cartons processed in the selected window') +
      kpiRow('Total Eligible Cartons', fmt(metrics.totalEligible), 'blue', 'Palletized loads only', 'Palletized loads only') +
      kpiRow('Missing Labels', fmt(metrics.missingLabels), 'bad', 'freightLabel = MISSING') +
      kpiRow('Compliant', fmt(metrics.compliant), 'good', 'Eligible cartons with a freight label') +
      kpiRow('Eligible Rate', pct(rate), scoreTone('frx', rate), 'Compliant / eligible', 'Compliant / eligible') +
      '<div class="qms-kpi" aria-hidden="true"></div></div>' +
      '<p class="qms-queried">Queried: ' + esc(queriedText(entry)) + '</p>';
    return '<div class="qms-split"><div class="qms-kpis">' + grid + '</div><div class="qms-viz">' +
      donutSvg(rate, 'compliance', 'Compliant', 'Missing label') + '</div></div>';
  }

  function renderPpa(metrics, entry) {
    if (!metrics) return noData('qms-ppa');
    var rate = metrics.compliancePct;
    var grid = '<div class="qms-kpis-grid">' +
      kpiRow('Total Pallets', fmt(metrics.totalPallets), 'blue', 'Pallets processed in the selected window') +
      kpiRow('Compliant', fmt(metrics.compliant), 'good', 'Pallets without an alert') +
      kpiRow('Non-Compliant', fmt(metrics.nonCompliant), 'bad', 'message_sent = yes') +
      kpiRow('Compliance Rate', pct(rate), scoreTone('qms-ppa', rate), 'Compliant / total pallets') +
      '</div><p class="qms-queried">Queried: ' + esc(queriedText(entry)) + '</p>';
    return '<div class="qms-split"><div class="qms-kpis">' + grid + '</div><div class="qms-viz">' +
      donutSvg(rate, 'compliance', 'Compliant', 'Non-compliant') + '</div></div>';
  }

  function renderMr(metrics, entry) {
    if (!metrics) return noData('qms-mr');
    var grid = '<div class="qms-kpis-grid">' +
      kpiRow('Total Events', fmt(metrics.totalEvents), 'blue', 'All MR events in the selected window') +
      kpiRow('Judged Cartons', fmt(metrics.judgedCartons), 'blue', 'Cartons evaluated for wrong FRX') +
      kpiRow('Multi-Reads', fmt(metrics.multiReads), 'bad', 'Events with multiple reads') +
      kpiRow('Multi-Read Rate', pct(metrics.multiReadPct), scoreTone('qms-mr', metrics.multiReadPct), 'Multi-reads / total events') +
      kpiRow('No csX', fmt(metrics.noCsx), 'bad', 'Events missing csX') +
      kpiRow('No csX Rate', pct(metrics.noCsxPct), scoreTone('qms-mr', metrics.noCsxPct), 'No csX / total events') +
      kpiRow('Wrong FRX', fmt(metrics.wrongFrx), 'bad', 'Judged cartons assigned to the wrong FRX') +
      kpiRow('Wrong FRX Rate', pct(metrics.wrongFrxPct), scoreTone('qms-mr', metrics.wrongFrxPct), 'Wrong FRX / judged cartons') +
      kpiRow('Judged Coverage', pct(metrics.judgedCoveragePct), scoreTone('frx', metrics.judgedCoveragePct), 'Share of cartons that could be judged') +
      kpiRow('Could Not Be Judged', fmt(metrics.unjudgedCartons), 'amber', 'Cartons without enough information to judge') +
      '</div><p class="qms-queried">Queried: ' + esc(queriedText(entry)) + '</p>';
    var summary = '<div class="qms-defect-grid">' +
      '<div><span>Multi-read</span><strong class="' + scoreTone('qms-mr', metrics.multiReadPct) + '">' + esc(pct(metrics.multiReadPct)) + '</strong></div>' +
      '<div><span>No csX</span><strong class="' + scoreTone('qms-mr', metrics.noCsxPct) + '">' + esc(pct(metrics.noCsxPct)) + '</strong></div>' +
      '<div><span>Wrong FRX</span><strong class="' + scoreTone('qms-mr', metrics.wrongFrxPct) + '">' + esc(pct(metrics.wrongFrxPct)) + '</strong></div>' +
      '<small>Lower defect rates are better.</small></div>';
    return '<div class="qms-split"><div class="qms-kpis">' + grid + '</div><div class="qms-viz">' + summary + '</div></div>';
  }

  function renderEpp(metrics, entry) {
    if (!metrics) return noData('qms-epp');
    var rate = metrics.compliancePct;
    var grid = '<div class="qms-kpis-grid">' +
      kpiRow('Total Pallets', fmt(metrics.totalPallets), 'blue', 'Pallets processed in the selected window') +
      kpiRow('With ISA', fmt(metrics.withIsa), 'good', 'Pallets with an ISA attached') +
      kpiRow('Missing ISA', fmt(metrics.missingIsa), 'bad', 'Pallets without an ISA') +
      kpiRow('EPP Compliance', pct(rate), scoreTone('qms-epp', rate), 'With ISA / total pallets', 'Target ≥ 95%') +
      '</div><p class="qms-queried">Queried: ' + esc(queriedText(entry)) + '</p>';
    return '<div class="qms-split"><div class="qms-kpis">' + grid + '</div><div class="qms-viz">' +
      donutSvg(rate, 'EPP', 'With ISA', 'Missing ISA') + '</div></div>';
  }

  function renderReport(kind, metrics, entry) {
    if (kind === 'qms-ppa') return renderPpa(metrics, entry);
    if (kind === 'qms-mr') return renderMr(metrics, entry);
    if (kind === 'qms-epp') return renderEpp(metrics, entry);
    return renderFrx(metrics, entry);
  }

  function cornerDetails(kind, metrics) {
    var values;
    if (kind === 'frx') values = [
      ['Eligible', metrics && metrics.totalEligible, 'blue'],
      ['Missing', metrics && metrics.missingLabels, 'bad'],
      ['Compliant', metrics && metrics.compliant, 'good']
    ];
    else if (kind === 'qms-ppa') values = [
      ['Pallets', metrics && metrics.totalPallets, 'blue'],
      ['Non-comp', metrics && metrics.nonCompliant, 'bad'],
      ['Compliant', metrics && metrics.compliant, 'good']
    ];
    else if (kind === 'qms-mr') values = [
      ['Events', metrics && metrics.totalEvents, 'blue'],
      ['Multi-read', metrics && metrics.multiReads, 'bad'],
      ['No csX', metrics && metrics.noCsx, 'bad']
    ];
    else values = [
      ['Pallets', metrics && metrics.totalPallets, 'blue'],
      ['Missing ISA', metrics && metrics.missingIsa, 'bad'],
      ['With ISA', metrics && metrics.withIsa, 'good']
    ];
    return '<div class="qms-corner-kpis">' + values.map(function (item) {
      return '<div><span class="qms-kpi-label">' + esc(item[0]) + '</span>' +
        '<div class="qms-corner-kv ' + item[2] + '">' + esc(fmt(item[1])) + '</div></div>';
    }).join('') + '</div>';
  }

  function cornerCard(code, entry, day) {
    var metrics = metricsOf(entry);
    var primary = primaryMetric(state.kind, metrics);
    return '<article class="qms-corner">' +
      '<header><span class="qms-kpi-label">' + esc(QMS ? QMS.shiftLabel(code) : code) +
        ' <span class="qms-info" title="' + esc(code + ' · shift-day ' + day) + '">i</span></span>' +
        '<span class="qms-corner-code">' + esc(code) + '</span></header>' +
      '<div class="qms-corner-pct ' + scoreTone(state.kind, primary.value) + '">' + esc(pct(primary.value)) + '</div>' +
      '<div class="qms-kpi-sub">' + esc(primary.label) + '</div>' +
      cornerDetails(state.kind, metrics) +
      '<div class="qms-queried">Queried: ' + esc(queriedText(entry)) + ' · ' + esc(day) + '</div>' +
    '</article>';
  }

  function weekSundaysToShow(data, focusDay) {
    var map = mapFor(data, state.kind);
    var found = {};
    var focus = QMS.weekSundayIso(focusDay);
    if (focus) found[focus] = true;
    Object.keys(map).forEach(function (key) {
      var sunday = QMS.weekSundayIso(key.split('|')[0]);
      if (sunday) found[sunday] = true;
    });
    return Object.keys(found).sort().reverse().slice(0, 6);
  }

  function renderWeekMatrix(data) {
    if (!QMS) return '';
    var focusDay = resolveDay();
    var sundays = weekSundaysToShow(data, focusDay);
    var daysOfWeek = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var html = '<div class="qms-week-wrap"><div class="qms-week-head">' +
      '<span class="qms-kpi-label">Weekly history — ' + esc(definition(state.kind).label) + '</span>' +
      '<p class="qms-kpi-sub">FH works Sun–Wed · BH works Wed–Sat · Wednesday belongs to both halves.</p></div>';
    sundays.forEach(function (sunday) {
      var days = QMS.daysInWeek(sunday);
      html += '<div class="qms-week-block"><div class="qms-week-title"><span class="qms-kpi-label">Week of ' +
        esc(sunday) + '</span><span class="qms-week-owner">Wednesday <b>FH + BH</b></span></div>' +
        '<div class="qms-week-scroll"><table class="qms-week-table"><thead><tr><th>Day</th>' +
        SHIFTS.map(function (code) { return '<th>' + esc(code) + '</th>'; }).join('') +
        '</tr></thead><tbody>';
      days.forEach(function (day, index) {
        html += '<tr' + (day === focusDay ? ' class="focus"' : '') + '><td class="qms-week-day">' +
          esc(daysOfWeek[index]) + '<span>' + esc(day.slice(5)) + '</span>' +
          (index === 3 ? '<em>FH + BH</em>' : '') + '</td>';
        SHIFTS.forEach(function (code) {
          var scheduled = QMS.isShiftScheduled ? QMS.isShiftScheduled(code, day) : true;
          var entry = entryFor(data, state.kind, code, day);
          var primary = primaryMetric(state.kind, metricsOf(entry));
          var value = primary.value;
          var tone = value == null || value === '' ? 'empty' : scoreTone(state.kind, value);
          html += '<td class="qms-week-cell ' + tone + (scheduled ? '' : ' other') + '"' +
            ' data-qms-pick-day="' + esc(day) + '" data-qms-pick-shift="' + esc(code) + '"' +
            ' title="' + esc(day + ' · ' + code + (scheduled ? '' : ' · not scheduled')) + '">' +
            esc(pct(value)) + '</td>';
        });
        html += '</tr>';
      });
      html += '</tbody></table></div></div>';
    });
    return html + '</div>';
  }

  function renderAllFour(data) {
    var day = resolveDay();
    var html = '<div class="qms-all4"><div class="qms-corners">';
    SHIFTS.forEach(function (code) {
      html += cornerCard(code, entryFor(data, state.kind, code, day), day);
    });
    html += '</div><p class="qms-queried">Selected shift-day: <b>' + esc(day) +
      '</b> · Wednesday is shared by FH and BH.</p>' + renderWeekMatrix(data) + '</div>';
    return html;
  }

  function renderPullProgress(group) {
    var host = $('qmsPullProgress');
    if (!host) return;
    if (!group || !group.jobs) {
      host.innerHTML = '';
      return;
    }
    var jobs = REPORT_KINDS.map(function (kind) {
      var job = group.jobs[kind] || { status: 'pending', done: 0, total: 0 };
      var status = job.status || 'pending';
      var detail = status === 'error' && job.error
        ? job.error
        : ((job.done || 0) + '/' + (job.total || 0));
      return '<span class="qms-job ' + esc(status) + '" title="' + esc(job.error || '') + '">' +
        '<b>' + esc(definition(kind).label) + '</b> ' + esc(status) + ' ' + esc(detail) + '</span>';
    }).join('');
    host.innerHTML = '<div class="qms-pull-progress"><span>All-report pull · ' +
      esc(group.status || 'pending') + ' · ' + esc(group.completedReports || 0) + '/' +
      esc(group.totalReports || REPORT_KINDS.length) + '</span>' + jobs + '</div>';
  }

  function updateChrome() {
    var def = definition(state.kind);
    var code = resolveCode();
    var day = resolveDay();
    var win = QMS ? QMS.shiftWindow(code, day, state.met) : null;
    if ($('qmsTitle')) $('qmsTitle').textContent = def.title;
    if ($('qmsSub')) $('qmsSub').textContent = def.subtitle;
    if ($('qmsRangeLabel')) {
      $('qmsRangeLabel').textContent = rangeText(win);
      $('qmsRangeLabel').title = win && QMS ? QMS.humanRange(win) : '';
    }
    if ($('qmsOpenLink')) {
      $('qmsOpenLink').href = def.url;
      $('qmsOpenLink').textContent = 'Open QMS ' + def.label + ' ↗';
    }
    if ($('qmsSelectedShift')) $('qmsSelectedShift').textContent = (QMS ? QMS.shiftLabel(code) : code) + ' (' + code + ')';
    if ($('qmsAutoNote')) {
      $('qmsAutoNote').textContent = code === 'FHN'
        ? 'FHN is your default · Sun–Wed nights'
        : 'Viewing ' + (QMS ? QMS.shiftLabel(code) : code);
    }
    if ($('qmsWedNote')) {
      $('qmsWedNote').textContent = 'FH Sun–Wed · BH Wed–Sat · Wednesday belongs to both · Nights 19:00–05:30 (+1 day) · Days 07:00–17:30 CT';
    }
    document.querySelectorAll('[data-qms-kind]').forEach(function (button) {
      button.classList.toggle('active', button.getAttribute('data-qms-kind') === state.kind);
    });
    document.querySelectorAll('[data-qms-view]').forEach(function (button) {
      button.classList.toggle('active', button.getAttribute('data-qms-view') === state.view);
    });
    document.querySelectorAll('[data-qms-pull-shift]').forEach(function (button) {
      button.classList.toggle('active', button.getAttribute('data-qms-pull-shift') === code);
    });
  }

  function render(data) {
    if (data) state.lastData = data;
    updateChrome();
    renderPullProgress(state.lastData && state.lastData.pendingQmsPull);
    var host = $('qmsContent');
    if (!host) return;
    var day = resolveDay();
    var code = resolveCode();
    var entry = entryFor(state.lastData, state.kind, code, day);
    host.innerHTML = state.view === 'all4'
      ? renderAllFour(state.lastData)
      : renderReport(state.kind, metricsOf(entry), entry);
  }

  function setStatus(message) {
    if ($('qmsStatus')) $('qmsStatus').textContent = message || '';
  }

  function setPullButtonsDisabled(disabled) {
    document.querySelectorAll('[data-qms-pull-shift]').forEach(function (button) {
      button.disabled = !!disabled;
    });
  }

  function fetchData() {
    return fetch(bridgeUrl() + '/quality-data', { cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('quality-data ' + response.status);
      return response.json();
    });
  }

  function refresh() {
    setStatus('Refreshing…');
    return fetchData().then(function (data) {
      render(data);
      setStatus('Updated ' + new Date().toLocaleTimeString());
      return data;
    }).catch(function (error) {
      setStatus(error.message || 'Bridge offline');
      throw error;
    });
  }

  function waitForGroup(groupId, maxMs) {
    var started = Date.now();
    return new Promise(function (resolve, reject) {
      function tick() {
        fetchData().then(function (data) {
          state.lastData = data;
          var group = data.pendingQmsPull;
          render(data);
          if (!group || group.id !== groupId) {
            resolve({ data: data, group: group, replaced: true });
            return;
          }
          if (group.status === 'done' || group.status === 'partial') {
            resolve({ data: data, group: group });
            return;
          }
          if (Date.now() - started >= maxMs) {
            resolve({ data: data, group: group, timedOut: true });
            return;
          }
          state._pollTimer = setTimeout(tick, 1500);
        }).catch(reject);
      }
      state._pollTimer = setTimeout(tick, 800);
    });
  }

  function pullShift(code) {
    if (!QMS) return Promise.reject(new Error('qms-shifts.js failed to load'));
    code = QMS.normalizeShift(code);
    if (!code) return Promise.reject(new Error('Unknown shift'));
    state.shift = code;
    state.view = 'ours';
    updateChrome();
    render(state.lastData);
    var day = resolveDay();
    setPullButtonsDisabled(true);
    setStatus('Queuing all 4 reports for ' + code + '…');
    return fetch(bridgeUrl() + '/quality-cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'qms-pull',
        kinds: REPORT_KINDS,
        shiftDay: day,
        days: [day],
        corners: [code],
        met: !!state.met
      })
    }).then(function (response) {
      return response.json().then(function (body) { return { ok: response.ok, body: body }; });
    }).then(function (result) {
      if (!result.ok) throw new Error((result.body && result.body.error) || 'Pull request failed');
      var group = result.body.pendingQmsPull;
      state.activeGroupId = group && group.id;
      renderPullProgress(group);
      setStatus('Pulling FRX · PPA · Defects · EPP for ' + code + '…');
      return waitForGroup(state.activeGroupId, 150000);
    }).then(function (result) {
      render(result.data);
      var hits = REPORT_KINDS.filter(function (kind) {
        return !!entryFor(result.data, kind, code, day);
      }).length;
      if (result.replaced) setStatus('This pull was replaced by a newer request.');
      else if (result.timedOut) setStatus('Still waiting after 2½ minutes · ' + hits + '/4 reports saved. Keep all QMS tabs open.');
      else if (result.group && result.group.status === 'partial') setStatus('Pull finished with an error · ' + hits + '/4 reports saved. Hover the report status for details.');
      else setStatus('Pulled ' + hits + '/4 reports for ' + code + ' · ' + new Date().toLocaleTimeString());
      return result;
    }).catch(function (error) {
      var message = error.message || String(error);
      if (/unknown action/i.test(message)) message = 'Restart node server.js, then try the shift Pull button again.';
      setStatus(message);
      throw error;
    }).finally(function () {
      setPullButtonsDisabled(false);
    });
  }

  function openAllReports() {
    REPORT_KINDS.forEach(function (kind) {
      var url = definition(kind).url;
      var opened = root.open(url, '_blank', 'noopener');
      if (opened) opened.opener = null;
    });
  }

  function csvSpec(kind) {
    if (kind === 'qms-ppa') return {
      header: ['shift_day', 'shift', 'total_pallets', 'non_compliant', 'compliant', 'compliance_pct'],
      fields: ['totalPallets', 'nonCompliant', 'compliant', 'compliancePct']
    };
    if (kind === 'qms-mr') return {
      header: ['shift_day', 'shift', 'total_events', 'multi_reads', 'multi_read_pct', 'no_csx', 'no_csx_pct', 'wrong_frx', 'wrong_frx_pct', 'judged_cartons', 'judged_coverage_pct', 'unjudged_cartons'],
      fields: ['totalEvents', 'multiReads', 'multiReadPct', 'noCsx', 'noCsxPct', 'wrongFrx', 'wrongFrxPct', 'judgedCartons', 'judgedCoveragePct', 'unjudgedCartons']
    };
    if (kind === 'qms-epp') return {
      header: ['shift_day', 'shift', 'total_pallets', 'missing_isa', 'with_isa', 'compliance_pct'],
      fields: ['totalPallets', 'missingIsa', 'withIsa', 'compliancePct']
    };
    return {
      header: ['shift_day', 'shift', 'total_cartons', 'eligible_cartons', 'missing_labels', 'compliant', 'compliance_pct'],
      fields: ['totalCartons', 'totalEligible', 'missingLabels', 'compliant', 'compliancePct']
    };
  }

  function downloadCsv() {
    var spec = csvSpec(state.kind);
    var map = mapFor(state.lastData, state.kind);
    var lines = [spec.header.join(',')];
    Object.keys(map).sort().forEach(function (key) {
      var parts = key.split('|');
      var metrics = metricsOf(map[key]) || {};
      lines.push([parts[0], parts[1]].concat(spec.fields.map(function (field) {
        return metrics[field] == null ? '' : metrics[field];
      })).join(','));
    });
    var blob = new Blob([lines.join('\n') + '\n'], { type: 'text/csv' });
    var anchor = document.createElement('a');
    anchor.href = URL.createObjectURL(blob);
    anchor.download = state.kind.replace(/^qms-/, '') + '-by-shift.csv';
    anchor.click();
    URL.revokeObjectURL(anchor.href);
  }

  function uploadCsv(file) {
    if (!file) return;
    var kind = state.kind;
    setStatus('Importing ' + definition(kind).label + ' CSV…');
    file.text().then(function (text) {
      return fetch(bridgeUrl() + '/metrics-ingest/' + kind, {
        method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: text
      });
    }).then(function (response) {
      return response.json().then(function (body) { return { ok: response.ok, body: body }; });
    }).then(function (result) {
      if (!result.ok) throw new Error((result.body && result.body.error) || 'Upload failed');
      setStatus('Imported ' + ((result.body.import && result.body.import.merged) || 0) + ' row(s)');
      return fetchData();
    }).then(render).catch(function (error) {
      setStatus(error.message || String(error));
    });
  }

  function onMatrixClick(event) {
    var cell = event.target && event.target.closest && event.target.closest('[data-qms-pick-day]');
    if (!cell) return;
    state.shiftDay = cell.getAttribute('data-qms-pick-day') || resolveDay();
    state.shift = cell.getAttribute('data-qms-pick-shift') || resolveCode();
    state.view = 'ours';
    if ($('qmsShiftDay')) $('qmsShiftDay').value = state.shiftDay;
    render(state.lastData);
  }

  /** Compatibility hook used by the host page; FHN remains intentionally pinned as the default. */
  function syncAutoFromClock() {
    if (!state.shiftDay && QMS) {
      state.shiftDay = QMS.shiftDayISO();
      if ($('qmsShiftDay')) $('qmsShiftDay').value = state.shiftDay;
      return true;
    }
    return false;
  }

  function bind() {
    if (!QMS || !$('qmsPanel')) {
      if ($('qmsContent')) $('qmsContent').innerHTML = '<p class="note">QMS shift rules failed to load.</p>';
      return;
    }
    syncAutoFromClock();
    if ($('qmsShiftDay')) {
      $('qmsShiftDay').value = resolveDay();
      $('qmsShiftDay').addEventListener('change', function () {
        state.shiftDay = $('qmsShiftDay').value || QMS.shiftDayISO();
        render(state.lastData);
      });
    }
    if ($('qmsMet')) $('qmsMet').addEventListener('change', function () {
      state.met = !!$('qmsMet').checked;
      render(state.lastData);
    });
    document.querySelectorAll('[data-qms-kind]').forEach(function (button) {
      button.addEventListener('click', function () {
        state.kind = button.getAttribute('data-qms-kind');
        render(state.lastData);
      });
    });
    document.querySelectorAll('[data-qms-view]').forEach(function (button) {
      button.addEventListener('click', function () {
        state.view = button.getAttribute('data-qms-view');
        render(state.lastData);
      });
    });
    document.querySelectorAll('[data-qms-pull-shift]').forEach(function (button) {
      button.addEventListener('click', function () {
        pullShift(button.getAttribute('data-qms-pull-shift')).catch(function () {});
      });
    });
    if ($('qmsOpenAll')) $('qmsOpenAll').addEventListener('click', openAllReports);
    if ($('qmsDownload')) $('qmsDownload').addEventListener('click', downloadCsv);
    if ($('qmsRefresh')) $('qmsRefresh').addEventListener('click', function () { refresh().catch(function () {}); });
    if ($('qmsContent')) $('qmsContent').addEventListener('click', onMatrixClick);
    var file = $('qmsCsvFile');
    if (file) file.addEventListener('change', function () {
      uploadCsv(file.files && file.files[0]);
      file.value = '';
    });
    var drop = $('qmsDrop');
    if (drop) {
      ['dragenter', 'dragover'].forEach(function (name) {
        drop.addEventListener(name, function (event) { event.preventDefault(); drop.classList.add('drag'); });
      });
      ['dragleave', 'drop'].forEach(function (name) {
        drop.addEventListener(name, function (event) { event.preventDefault(); drop.classList.remove('drag'); });
      });
      drop.addEventListener('drop', function (event) {
        var incoming = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
        if (incoming) uploadCsv(incoming);
      });
      drop.addEventListener('click', function () { if (file) file.click(); });
    }
    updateChrome();
  }

  root.QmsCompliancePage = {
    bind: bind,
    render: render,
    refresh: refresh,
    pull: function () { return pullShift(resolveCode()); },
    pullShift: pullShift,
    openAllReports: openAllReports,
    syncAutoFromClock: syncAutoFromClock,
    tickAuto: syncAutoFromClock,
    state: state
  };
})(typeof window !== 'undefined' ? window : globalThis);
