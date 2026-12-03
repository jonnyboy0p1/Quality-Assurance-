// ==UserScript==
// @name         PS Piles
// @namespace    site1-quality
// @version      1.17.3
// @description  By Day pile tracker on count-portal with optional Roster roster staffing. Pulls counts, ranks movers, and plans PS coverage.
// @author       Jonathan Roa
// @match        https://count-portal.corp.example.com/*/icqa/piles*
// @match        https://roster.example.net/roster/* /* @public-omit-line */
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      hooks.slack.com
// @run-at       document-start
// ==/UserScript==

/*
 * Standalone: install it in Tampermonkey, open the count-portal piles page and click
 * the "PS Piles" button. See README.md for setup, testing and release steps.
 *
 * Public build (Counts, Shift Handoff, Rank, Discrepancies, and Trend, any count-portal site):
 * node tools/build-public.js writes public/Piles.user.js.
 * @public-omit regions stay in this file and are left out of that one.
 *
 * Counts come straight off count-portal: the script reads the Reporting screen's
 * audit links, fetches each completed report and condenses it into the same
 * seven areas the By Day sheet uses. Everything is stored in Tampermonkey's own
 * storage (GM_setValue), so it survives clearing site data and is invisible to
 * the page.
 *
 * Sheets are keyed by date + shift code (FHD/FHN/BHD/BHN) so every shift can run
 * this at once without stepping on each other.
 */

(function () {
  'use strict';

  /* ==================== site schedule ====================
     The settings most likely to need changing if the site's schedule changes.
     Times are Central, in minutes after midnight. */
  // Crews: Front Half works Sun-Tue, Back Half Thu-Sat, and Wednesday alternates
  // weekly. This is a Sunday whose week gives Wednesday to Back Half; if the
  // Wednesday rotation flips, set it to any Sunday of a BH-Wednesday week.
  var CREW_WEEK_ANCHOR = Date.UTC(2026, 8, 20);
  var DAY_START = 7 * 60, NIGHT_START = 19 * 60;        // 07:00 and 19:00 shift changes
  var DAY_EOS = 17 * 60 + 30, NIGHT_EOS = 5 * 60 + 30;  // standard planning cutoffs
  var MET_EXTRA = 60;                                   // MET extends the cutoff by 1 hour
  var OPS_STAFF_LEAD = 60;                              // minutes left needed for a PS headcount
  // Sites offered in the header's Site list, first one the default. The choice only labels
  // the title and shared snapshots; counts always come from the count-portal page that is open.
  var SITES = ['SITE1'];
  /* @public-omit:start Slack posting goes through SITE1's local sender. */
  /* ---- Slack posting (edit these lines, save, reload the Piles page) ----
     Two ways to post, and the webhook wins when both are set:
       · SLACK_WEBHOOK: a Slack Incoming Webhook or Workflow Builder "From a webhook" URL
         (https://hooks.slack.com/...). Posts show under the app or workflow's name. The
         Tampermonkey menu's "Slack webhook URL" sets it too; the line below wins over it.
         Workflow Builder shows a variable as plain text (no *bold*, no ``` blocks), so a
         workflow URL (/triggers/ or /workflows/) gets the post in pieces, and the workflow's
         "Send a message" step does the formatting. Add these Text variables to the webhook
         step: title, summary, pile_title, pile_count, areas_title, areas. Then lay out the
         message like this, using the editor's Bold and Code block buttons:
             [Bold] {{title}}
             {{summary}}
             [Bold] {{pile_title}}
             [Code block] {{pile_count}}
             [Bold] {{areas_title}}
             [Code block] {{areas}}
         (A `text` variable still gets the whole post, for an older one-variable workflow.)
       · PILES_SENDER_KEY: the local Orcha sender (Start PS Piles Sender.cmd). Posts show as
         you, with Orcha's "Sent via Orcha on behalf of ..." footer.
     C1 (SOS) posts the handoff from the previous shift; C2+ post the count table.
     Only ONE computer per shift should be set up to post, or the channel gets duplicates.
     With neither set, automatic posting stays off; the Copy for Slack commands still work.
     Both are private: paste them into your installed copy only, and never commit them. */
  var SLACK_WEBHOOK = '';
  var SLACK_POST = true; // false turns automatic posting off on this computer
  var PILES_SENDER_URL = 'http://127.0.0.1:17843';
  // Private pairing key for the local sender. The repo copy stays blank: paste the key into
  // your installed copy only, and never commit it.
  var PILES_SENDER_KEY = '';
  /* @public-omit:end */

  /* ==================== constants ==================== */
  // Storage keys keep the original "bydaytm-" prefix; renaming it would orphan saved history.
  var NS = 'bydaytm-';
  var PREFIX = NS + 'piles-';
  var BUILD = '1.17.3 beta'; // Keep in step with @version above; ui-theme.spec.js checks it.
  var HOST_ID = 'pspiles-host';
  var MARKER_ID = 'pspiles-launcher-marker';
  var LEGACY_HOST_ID = 'bydaytm-host';
  var LEGACY_GUARD_ID = 'pspiles-legacy-guard';
  var CREEP = 75; // piles come in 75-unit steps; one step up = "creep starting"
  var K_MULTI_OPEN = NS + 'multi-open';
  var K_CUSTOM = NS + 'custom-areas',   K_CHART  = NS + 'chart-sel',
      K_CHGSORT = NS + 'chg-sort',
      K_SITE   = NS + 'site',           K_WHO     = NS + 'who',
      K_SHIFT  = NS + 'shift-code',     K_AUTO    = NS + 'autopull',
      K_OPEN   = NS + 'panel-open',      K_THEME   = NS + 'theme',
      K_PAGE   = NS + 'active-page',     K_COUNTS_COLLAPSED = NS + 'counts-collapsed',
      K_MINIMIZED = NS + 'minimized',    K_POSITION = NS + 'window-position',
      K_OPS_COLLAPSED = NS + 'ops-collapsed', K_SIZE = NS + 'window-size',
      K_PALETTE = NS + 'palette',
      K_SLACK_URL = NS + 'slack-webhook', K_SLACK_ON = NS + 'slack-enabled';

  var DEFAULT_AREAS = ['Transfer Out Dock', 'EOL', 'Inbound Dock', 'Jackpot', 'RME Amnesty',
                       'RPND', 'Sort'];
  var SHIFT_CODES = ['FHD', 'FHN', 'BHD', 'BHN'];
  var SHIFT_LABEL = { FHD: 'FH Days', FHN: 'FH Nights', BHD: 'BH Days', BHN: 'BH Nights' };
  var MAX_AUDIT = 6;
  var FETCH_TIMEOUT_MS = 15000; // give up on one count-portal request after this long
  var HISTORY_PARALLEL = 4;    // history reports read at once
  var HISTORY_REPAINT_MS = 1500; // how often a running history pull repaints the panel
  var LANDING_REUSE_MS = 5000; // background reads started together share one Reporting screen
  var FULL_READ_MS = 600000;   // background checks re-read every finished count this often
  var POLL_MS = 120000;   // re-check the site for new counts every 2 min
  var OPS_CLOCK_MS = 60000; // keep the planner countdown and staffing current

  /* @public-omit:start */
  var ROSTER_HC_MAX_AGE_MS = 15 * 60000;
  var ROSTER_BOARD_SECTIONS = {
    'ib-ibd': [{ area: 'Inbound Dock', section: 'problemsolve', key: 'ib-ibd' }],
    'ib-rpnd': [{ area: 'RPND', section: 'problemsolve', key: 'ib-rpnd' },
      { area: 'Jackpot', section: 'jp', key: 'ib-rpnd-jp' }],
    'ib-iq': [{ area: 'RME Amnesty', section: 'amnesty', key: 'ib-iq-amnesty' }],
    'ob-fluid': [{ area: 'Transfer Out Dock', section: 'problemsolve', key: 'ob-fluid' }],
    'ob-obd': [{ area: 'EOL', section: 'problemsolve', key: 'ob-obd' }],
    'ob-uis': [{ area: 'Sort', section: 'problemsolve', key: 'ob-uis' }]
  };
  var ROSTER_AREA_BOARD = {
    'Inbound Dock': 'ib-ibd', RPND: 'ib-rpnd', 'Transfer Out Dock': 'ob-fluid',
    EOL: 'ob-obd', Sort: 'ob-uis', Jackpot: 'ib-rpnd-jp', 'RME Amnesty': 'ib-iq-amnesty'
  };


  /* @public-omit:end */
  /* ==================== GM storage ==================== */
  function gGet(k, fallback) {
    try {
      var v = GM_getValue(k, null);
      return (v === null || v === undefined) ? fallback : JSON.parse(v);
    } catch (e) { return fallback; }
  }
  // Keys whose last save failed. The status line says so instead of claiming the sheet is saved.
  var unsaved = {};
  function gSet(k, v) {
    try {
      GM_setValue(k, JSON.stringify(v));
      delete unsaved[k];
    } catch (e) {
      if (!unsaved[k]) log('Could not save ' + k + ': ' + e.message);
      unsaved[k] = true;
    }
  }
  function gDel(k) { try { GM_deleteValue(k); } catch (e) {} }
  function gKeys() { try { return GM_listValues() || []; } catch (e) { return []; } }

  /* ==================== utils ==================== */
  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fmt(n) { return Number(n).toLocaleString('en-US'); }
  function normName(s) { return String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function normHeader(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
  function num(s) {
    if (s === null || s === undefined) return null;
    var m = String(s).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : null;
  }
  function log(m) { try { console.log('[PS Piles] ' + m); } catch (e) {} }

  function isNightCode(c) { return /N$/.test(c || ''); }
  function dayNightOf(c) { return isNightCode(c) ? 'Nights' : 'Days'; }
  function normAuditShift(s) { return /night/i.test(String(s || '')) ? 'Nights' : 'Days'; }

  /* ==================== sheet state ==================== */
  var curDate = null;
  var curCode = 'FHN';
  var lastLiveShift = null;
  var dayData = { config: { counts: 5 }, areas: {} };
  var readOnly = false;
  // Planner edits not yet applied with Build plan, keyed by control; null when
  // the controls show the saved plan. opsGoalHtml is the last area-goal markup rendered.
  var opsDraft = null, opsGoalHtml = null;
  var OPS_DRAFT_CONTROLS = '#opsTarget, #opsTiming, #opsThroughput, #opsIbThroughput, .ops-area-goal, .ops-area-role';
  var roSheets = null;
  /* @public-omit:start */
  var roIntegrityAudits = null, roIntegrityHandoffs = null;
  /* @public-omit:end */

  function dayKey(d, c) { return PREFIX + d + '~' + c; }
  function locKey(d, c) { return NS + 'locrows-' + d + '~' + c; }
  function defaultConfig(code) {
    return { counts: 4 };
  }

  function slotTotalOf(cfg) { return Math.min(MAX_AUDIT, Math.max(2, Number(cfg.counts) || 5)); }
  function slotLabelOf(cfg, i) {
    i = Number(i);
    if (i === 1) return 'SOS';
    if (cfg.counts === 2 && i === 2) return '2nd';
    if (i === cfg.counts) return 'EOS';
    return ['2nd', '3rd', '4th', '5th'][i - 2] || (i + 'th');
  }
  function slotLabel(i) { return slotLabelOf(dayData.config, i); }
  function slotIds() {
    var n = slotTotalOf(dayData.config), out = [];
    for (var i = 1; i <= n; i++) out.push(String(i));
    return out;
  }
  function deltaPairs() {
    var ids = slotIds(), out = [];
    for (var i = 0; i < ids.length - 1; i++) out.push([ids[i], ids[i + 1]]);
    return out;
  }

  function customAreas() { return gGet(K_CUSTOM, []) || []; }
  function allAreas() {
    var out = DEFAULT_AREAS.concat(customAreas());
    Object.keys((dayData && dayData.areas) || {}).forEach(function (a) {
      if (out.indexOf(a) === -1) out.push(a);
    });
    return out;
  }
  function val(a, s) {
    var row = dayData.areas[a];
    if (!row || row[s] === undefined || row[s] === null || row[s] === '') return null;
    var n = Number(row[s]);
    return isNaN(n) ? null : n;
  }
  function areaHasData(a) { return slotIds().some(function (s) { return val(a, s) !== null; }); }
  function activeAreas() {
    var withData = allAreas().filter(areaHasData);
    var ordered = DEFAULT_AREAS.filter(function (a) { return withData.indexOf(a) !== -1; });
    withData.forEach(function (a) { if (ordered.indexOf(a) === -1) ordered.push(a); });
    return ordered;
  }
  function editableAreas() {
    var out = activeAreas().slice();
    allAreas().forEach(function (a) { if (out.indexOf(a) === -1) out.push(a); });
    return out;
  }
  function displayAreas() { return readOnly ? activeAreas() : editableAreas(); }

  function trimSlotsBeyondConfig(d) {
    var max = slotTotalOf(d.config);
    Object.keys(d.areas || {}).forEach(function (a) {
      Object.keys(d.areas[a]).forEach(function (s) { if (Number(s) > max) delete d.areas[a][s]; });
      if (!Object.keys(d.areas[a]).length) delete d.areas[a];
    });
  }
  function ensureCapacity(d) {
    var maxN = 0;
    Object.keys(d.areas).forEach(function (a) {
      Object.keys(d.areas[a]).forEach(function (s) { maxN = Math.max(maxN, Number(s) || 0); });
    });
    var configured = slotTotalOf(d.config);
    if (maxN > configured && maxN <= MAX_AUDIT) configured = maxN;
    d.config.counts = configured;
  }
  function normalizeOpsPlan(plan) {
    plan = plan || {};
    var target = Number(plan.target);
    var throughput = Number(plan.throughput);
    var ibThroughput = Number(plan.ibThroughput);
    var timing = ['now', 'eos', 'next'].indexOf(plan.timing) !== -1 || /^c[1-6]$/.test(plan.timing)
      ? plan.timing : 'eos';
    var plannerShift = plan.plannerShift === 'days' || plan.plannerShift === 'nights' ? plan.plannerShift : null;
    var areaTargets = {};
    Object.keys(plan.areaTargets || {}).forEach(function (area) {
      var value = Number(plan.areaTargets[area]);
      if (isFinite(value) && value >= 0) areaTargets[area] = Math.round(value);
    });
    var areaRoles = {};
    Object.keys(plan.areaRoles || {}).forEach(function (area) {
      if (plan.areaRoles[area] === 'IB' || plan.areaRoles[area] === 'OB') areaRoles[area] = plan.areaRoles[area];
    });
    return {
      target: isFinite(target) && target > 0 ? Math.round(target) : null,
      timing: timing,
      throughput: isFinite(throughput) && throughput > 0 ? throughput : 750,
      ibThroughput: isFinite(ibThroughput) && ibThroughput > 0 ? ibThroughput : 108,
      plannerShift: plannerShift,
      met: plan.met === true,
      areaTargets: areaTargets,
      areaRoles: areaRoles
    };
  }
  function normalizeSheet(d, code) {
    if (!d) d = {};
    if (!d.config) d.config = defaultConfig(code);
    if (!d.areas) d.areas = {};
    // Older sheets could have a MET flag and one extra slot. Drop that legacy
    // slot while keeping the ordinary count columns intact.
    if (d.config.met) {
      var legacyCounts = Math.min(MAX_AUDIT, Math.max(2, Number(d.config.counts) || 5));
      Object.keys(d.areas).forEach(function (a) {
        Object.keys(d.areas[a]).forEach(function (s) {
          if (Number(s) > legacyCounts) delete d.areas[a][s];
        });
      });
    }
    d.config = { counts: Math.min(MAX_AUDIT, Math.max(2, Number(d.config.counts) || 5)) };
    d.opsPlan = normalizeOpsPlan(d.opsPlan);
    ensureCapacity(d);
    trimSlotsBeyondConfig(d);
    return d;
  }
  function roSheetFor(date, code) {
    var hit = (roSheets || []).filter(function (s) {
      return s.date === date && s.shift === code;
    })[0];
    return hit ? { config: hit.config, areas: hit.areas, locRows: hit.locRows, opsPlan: hit.opsPlan,
      countTimes: hit.countTimes,
      discrepancyReviews: hit.discrepancyReviews
    } : null;
  }
  function loadDay() {
    compactSelectedArea = null;
    extraOpenAreas = [];
    compactDetailFull = false;
    opsDraft = opsGoalHtml = null;
    dayData = normalizeSheet(readOnly ? roSheetFor(curDate, curCode)
                                      : gGet(dayKey(curDate, curCode), null), curCode);
  }
  function saveDay() {
    if (readOnly) return;
    trimSlotsBeyondConfig(dayData);
    gSet(dayKey(curDate, curCode), dayData);
    refreshSavedDays();
    updateStatus();
  }
  function loadLocStore(date, code) {
    if (readOnly) {
      var sh = roSheetFor(date, code);
      return (sh && sh.locRows) || {};
    }
    return gGet(locKey(date, code), {}) || {};
  }

  /* ==================== UI shell (shadow DOM) ====================
     Everything lives inside a shadow root so the host page's Bootstrap cannot
     restyle the panel, and the panel cannot touch the page. */
  var host = null, root = null, panelOpen = false, compactSelectedArea = null, compactDetailFull = false;
  function $(id) { return root ? root.getElementById(id) : null; }
  var pageThemeMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  var pageThemeListening = false;
  function syncPageTheme(theme) {
    var dark = theme === 'dark' || (theme !== 'light' && pageThemeMedia && pageThemeMedia.matches);
    if (dark) document.documentElement.setAttribute('data-pspiles-page-theme', 'dark');
    else document.documentElement.removeAttribute('data-pspiles-page-theme');
  }
  function installPageThemeStyles() {
    if (document.getElementById('pspiles-page-theme')) return;
    var style = document.createElement('style');
    style.id = 'pspiles-page-theme';
    // The --pspiles-page-* colors are set by a color theme (see applyPalette); Classic leaves
    // them unset and gets the fallbacks.
    style.textContent = [
      // The PS Piles launcher: Classic keeps its inline navy and orange. A color theme gives it
      // the theme's dark header gradient and a glow that breathes in its accent; Prismatic's
      // gradient also drifts and its glow cycles through cyan, violet and pink.
      'html[data-pspiles-page-palette] #pspiles-launcher { background:var(--pspiles-page-grad) !important;',
      '  color:var(--pspiles-page-title) !important; border:1px solid var(--pspiles-page-accent) !important;',
      '  font-family:Bahnschrift,"Segoe UI",Arial,sans-serif !important; letter-spacing:.04em;',
      '  animation:pspiles-launch-glow 2.8s ease-in-out infinite; }',
      'html[data-pspiles-page-palette="prismatic"] #pspiles-launcher {',
      '  background:linear-gradient(100deg,#253867,#493B7A 25%,#713D82 50%,#884672 75%,#253867) 0 0/300% 100% !important;',
      '  animation:pspiles-launch-prism 6s linear infinite; }',
      'html[data-pspiles-page-palette] #pspiles-launcher:hover { filter:brightness(1.15); }',
      '@keyframes pspiles-launch-glow {',
      '  0%, 100% { box-shadow:0 2px 8px rgba(0,0,0,.3), 0 0 5px 0 var(--pspiles-page-accent); }',
      '  50% { box-shadow:0 2px 8px rgba(0,0,0,.3), 0 0 16px 3px var(--pspiles-page-accent); } }',
      '@keyframes pspiles-launch-prism {',
      '  0%, 100% { background-position:0 0; box-shadow:0 2px 8px rgba(0,0,0,.3), 0 0 14px 2px #74D5F2; }',
      '  33% { box-shadow:0 2px 8px rgba(0,0,0,.3), 0 0 14px 2px #B186E8; }',
      '  50% { background-position:100% 0; }',
      '  66% { box-shadow:0 2px 8px rgba(0,0,0,.3), 0 0 14px 2px #EFB2E2; } }',
      '@media (prefers-reduced-motion: reduce) { html[data-pspiles-page-palette] #pspiles-launcher {',
      '  animation:none; box-shadow:0 2px 8px rgba(0,0,0,.3), 0 0 10px 1px var(--pspiles-page-accent) !important; } }',
      'html[data-pspiles-page-theme="dark"] { color-scheme: dark; }',
      'html[data-pspiles-page-theme="dark"] body { background:var(--pspiles-page-bg,#12161c) !important; color:var(--pspiles-page-ink,#e6eaf0) !important; }',
      'html[data-pspiles-page-theme="dark"] .well,',
      'html[data-pspiles-page-theme="dark"] .modal-content,',
      'html[data-pspiles-page-theme="dark"] .popover,',
      'html[data-pspiles-page-theme="dark"] .list-group-item { background:var(--pspiles-page-card,#1a2029) !important; color:var(--pspiles-page-ink,#e6eaf0) !important; border-color:var(--pspiles-page-line,#2b323d) !important; }',
      'html[data-pspiles-page-theme="dark"] .form-control,',
      'html[data-pspiles-page-theme="dark"] .btn-default,',
      'html[data-pspiles-page-theme="dark"] .dropdown-menu,',
      'html[data-pspiles-page-theme="dark"] .datepicker { background:var(--pspiles-page-head,#232a35) !important; color:var(--pspiles-page-ink,#e6eaf0) !important; border-color:var(--pspiles-page-line,#3b4553) !important; }',
      'html[data-pspiles-page-theme="dark"] .dropdown-menu > li > a,',
      'html[data-pspiles-page-theme="dark"] .datepicker table { color:var(--pspiles-page-ink,#e6eaf0) !important; }',
      'html[data-pspiles-page-theme="dark"] .dropdown-menu > li > a:hover,',
      'html[data-pspiles-page-theme="dark"] .dropdown-menu > li > a:focus,',
      'html[data-pspiles-page-theme="dark"] .datepicker table tr td:hover { background:var(--pspiles-page-hover,#344153) !important; color:#fff !important; }',
      'html[data-pspiles-page-theme="dark"] .container-fluid a:not(.btn) { color:var(--pspiles-page-accent,#7aa5f8); }',
      'html[data-pspiles-page-theme="dark"] .container-fluid table,',
      'html[data-pspiles-page-theme="dark"] .modal-content table { color:var(--pspiles-page-ink,#e6eaf0); border-color:var(--pspiles-page-line,#3b4553); }',
      'html[data-pspiles-page-theme="dark"] .table-striped > tbody > tr:nth-of-type(odd),',
      'html[data-pspiles-page-theme="dark"] .table-hover > tbody > tr:hover { background:var(--pspiles-page-head,#232a35) !important; }',
      'html[data-pspiles-page-theme="dark"] .table > thead > tr > th,',
      'html[data-pspiles-page-theme="dark"] .table > tbody > tr > td,',
      'html[data-pspiles-page-theme="dark"] .table > tbody > tr > th { border-color:var(--pspiles-page-line,#3b4553); }',
      'html[data-pspiles-page-theme="dark"] #area-breakdown .subrow .sub-table { background:var(--pspiles-page-card,#1a2029) !important; color:var(--pspiles-page-ink,#e6eaf0) !important; border-color:var(--pspiles-page-line,#3b4553) !important; }',
      'html[data-pspiles-page-theme="dark"] #area-breakdown .subrow .sub-table > thead > tr > th { background:var(--pspiles-page-head,#232a35) !important; color:var(--pspiles-page-ink,#e6eaf0) !important; border-color:var(--pspiles-page-line,#3b4553) !important; }',
      'html[data-pspiles-page-theme="dark"] hr { border-color:var(--pspiles-page-line,#3b4553); }',
      // FC+ Prismatic uses a darker field, a raised neutral button, and its purple
      // primary gradient. Keep audit success/warning buttons in their status colors.
      'html[data-pspiles-page-theme="dark"][data-pspiles-page-palette="prismatic"] .navbar { background:var(--pspiles-page-card) !important; color:var(--pspiles-page-ink) !important; border-color:var(--pspiles-page-line) !important; }',
      'html[data-pspiles-page-theme="dark"][data-pspiles-page-palette="prismatic"] .navbar a:not(.btn) { color:var(--pspiles-page-ink) !important; }',
      'html[data-pspiles-page-theme="dark"][data-pspiles-page-palette="prismatic"] .form-control,',
      'html[data-pspiles-page-theme="dark"][data-pspiles-page-palette="prismatic"] .dropdown-menu,',
      'html[data-pspiles-page-theme="dark"][data-pspiles-page-palette="prismatic"] .datepicker { background:var(--pspiles-page-field) !important; border-color:var(--pspiles-page-line2) !important; }',
      'html[data-pspiles-page-theme="dark"][data-pspiles-page-palette="prismatic"] .btn-default { background:var(--pspiles-page-raised) !important; border-color:var(--pspiles-page-line2) !important; }',
      'html[data-pspiles-page-theme="dark"][data-pspiles-page-palette="prismatic"] .btn-primary,',
      'html[data-pspiles-page-theme="dark"][data-pspiles-page-palette="prismatic"] .btn-info { background:linear-gradient(110deg,var(--pspiles-page-fill),var(--pspiles-page-fillHi)) !important; border-color:var(--pspiles-page-fill) !important; color:var(--pspiles-page-onFill) !important; }'
    ].join('\n');
    document.head.appendChild(style);
    if (pageThemeMedia && !pageThemeListening) {
      var onSchemeChange = function () {
        if (gGet(K_THEME, 'system') === 'system') syncPageTheme('system');
      };
      if (pageThemeMedia.addEventListener) pageThemeMedia.addEventListener('change', onSchemeChange);
      else if (pageThemeMedia.addListener) pageThemeMedia.addListener(onSchemeChange);
      pageThemeListening = true;
    }
  }
  function applyTheme(theme) {
    theme = theme === 'light' || theme === 'dark' ? theme : 'system';
    syncPageTheme(theme);
    var wrap = $('wrap'), button = $('themeToggle');
    if (wrap) wrap.setAttribute('data-theme', theme);
    if (button) {
      var label = 'Mode: ' + theme.charAt(0).toUpperCase() + theme.slice(1) + ' — click to switch';
      button.textContent = '◐';
      button.title = label;
      button.setAttribute('aria-label', label);
    }
  }
  function cycleTheme() {
    var current = gGet(K_THEME, 'system');
    var next = current === 'system' ? 'dark' : (current === 'dark' ? 'light' : 'system');
    gSet(K_THEME, next);
    applyTheme(next);
  }

  /* ==================== color themes ====================
     Classic is the original PS Piles blue. The rest are FC+'s Destiny 2 palettes: Prismatic
     and the five subclasses, each with a light and a dark set, so the ◐ button still picks
     the mode. Status colors keep their meaning in every theme (red grew, green cleared,
     yellow flat, orange stale) but take the theme's tint; MET and the Rank medals do not change. */
  // Destiny glyphs are the original geometric marks FC+ draws (none are game assets);
  // Classic's is a paint palette.
  var PALETTES = [
    { id: 'classic', name: 'Classic', glyph: '<path d="M12 3a9 9 0 1 0 0 18c1 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.4-1.1a1.6 1.6 0 0 1 1.2-2.7H16a5 5 0 0 0 5-5c0-4.2-4-7.6-9-7.6Z"/><circle cx="7.5" cy="11.5" r=".6"/><circle cx="10.5" cy="7.5" r=".6"/><circle cx="15.5" cy="8" r=".6"/>',
      light: { grad: 'linear-gradient(100deg,#eef1f5,#dbe5f7)', title: '#2563eb' },
      dark: { grad: 'linear-gradient(100deg,#232a35,#26344d)', title: '#7aa5f8' } },
    { id: 'prismatic', name: 'Prismatic', glyph: '<path d="M12 2 22 12 12 22 2 12Z"/><path d="M12 6v12M6 12h12"/>',
      light: { bg: '#F8F5FC', card: '#FFFDFF', ink: '#2D2341', muted: '#665A79', line: '#E2D8EF', head: '#F1EAF8',
        hover: '#EEE2FA', accent: '#62378A', fill: '#70419A', fillHi: '#59327F', onFill: '#FFFFFF', title: '#3D2864',
        grad: 'linear-gradient(100deg,#E0F1FC 0%,#E9E7FA 34%,#F3DFF2 68%,#FBE5EF 100%)' },
      dark: { bg: '#11101F', card: '#1C192B', ink: '#F4EFFB', muted: '#9E93BA', line: '#403551', head: '#272039',
        field: '#171528', raised: '#2B2441', line2: '#5D4A70',
        hover: '#34264D', accent: '#EFB2E2', fill: '#7D3C9F', fillHi: '#683187', onFill: '#FFFFFF', title: '#F9D6F4',
        grad: 'linear-gradient(100deg,#253867 0%,#493B7A 34%,#713D82 68%,#884672 100%)' } },
    { id: 'void', name: 'Void', glyph: '<circle cx="12" cy="12" r="3.3"/><path d="M4 6.5a10 10 0 0 1 16 0M20 17.5a10 10 0 0 1-16 0"/>',
      light: { bg: '#F7F4FC', card: '#FFFDFF', ink: '#172332', muted: '#536579', line: '#DCCDEB', head: '#F0EAF9',
        hover: '#EADCF8', accent: '#62328E', fill: '#7541A8', fillHi: '#5F2F92', onFill: '#FFFFFF', title: '#39205F',
        grad: 'linear-gradient(100deg,#DFD0F5,#EDE1FB 52%,#F4EAFB)' },
      dark: { bg: '#151020', card: '#21182F', ink: '#E8EAED', muted: '#9AA5B2', line: '#4C3860', head: '#2B203D',
        hover: '#3C2852', accent: '#D6B7FA', fill: '#B186E8', fillHi: '#C9A1F3', onFill: '#170C24', title: '#F4DFFF',
        grad: 'linear-gradient(100deg,#302051,#503274 52%,#392557)' } },
    { id: 'solar', name: 'Solar', glyph: '<circle cx="12" cy="12" r="4"/><path d="M12 1v3M12 20v3M1 12h3M20 12h3M4.2 4.2l2.2 2.2M17.6 17.6l2.2 2.2M19.8 4.2l-2.2 2.2M6.4 17.6l-2.2 2.2"/>',
      light: { bg: '#FFF8F1', card: '#FFFEFB', ink: '#172332', muted: '#536579', line: '#EBD6C0', head: '#FFF0DF',
        hover: '#FFE6C9', accent: '#844008', fill: '#98500F', fillHi: '#7E3D00', onFill: '#FFFFFF', title: '#5A2F0B',
        grad: 'linear-gradient(100deg,#FFE3BD,#FFD3A0 52%,#FFEBD1)' },
      dark: { bg: '#21150F', card: '#2D1C14', ink: '#E8EAED', muted: '#9AA5B2', line: '#5B3A24', head: '#3A2417',
        hover: '#57331B', accent: '#FFC47A', fill: '#F0A64A', fillHi: '#FFC16B', onFill: '#241408', title: '#FFE4BD',
        grad: 'linear-gradient(100deg,#5D2918,#87421E 52%,#643019)' } },
    { id: 'arc', name: 'Arc', glyph: '<path d="M13 2 5 13h6l-1 9 9-12h-6l1-8Z"/>',
      light: { bg: '#F2FAFC', card: '#FDFFFF', ink: '#172332', muted: '#536579', line: '#C9E1EB', head: '#E8F6FB',
        hover: '#D4EFF9', accent: '#005B78', fill: '#006684', fillHi: '#00516C', onFill: '#FFFFFF', title: '#144158',
        grad: 'linear-gradient(100deg,#CCECF8,#DCF8FC 52%,#C6EAF5)' },
      dark: { bg: '#0D1B27', card: '#142636', ink: '#E8EAED', muted: '#9AA5B2', line: '#2E5065', head: '#1B3448',
        hover: '#275271', accent: '#A0E9FF', fill: '#60CDEE', fillHi: '#8CE1F7', onFill: '#06232F', title: '#E1F7FF',
        grad: 'linear-gradient(100deg,#123D5A,#1A5C7A 52%,#244D75)' } },
    { id: 'strand', name: 'Strand', glyph: '<path d="M2 6c5-4 5 4 10 0s5 4 10 0M2 12c5-4 5 4 10 0s5 4 10 0M2 18c5-4 5 4 10 0s5 4 10 0"/>',
      light: { bg: '#F2FAF3', card: '#FDFFFD', ink: '#172332', muted: '#536579', line: '#C9DFC8', head: '#E7F4E9',
        hover: '#D3ECD8', accent: '#215C37', fill: '#286B40', fillHi: '#1C5733', onFill: '#FFFFFF', title: '#245338',
        grad: 'linear-gradient(100deg,#D6F0D8,#E2F7E0 52%,#CDEAD7)' },
      dark: { bg: '#0D1D19', card: '#152A22', ink: '#E8EAED', muted: '#9AA5B2', line: '#315944', head: '#1B382A',
        hover: '#2A593C', accent: '#9AF0B6', fill: '#62D58D', fillHi: '#8AE4AB', onFill: '#082316', title: '#E2F8E8',
        grad: 'linear-gradient(100deg,#1B4B35,#2B6E49 52%,#1E5045)' } },
    { id: 'stasis', name: 'Stasis', glyph: '<path d="M12 2v20M2 12h20M5 5l14 14M19 5 5 19"/><path d="M10 4l2-2 2 2M10 20l2 2 2-2M4 10l-2 2 2 2M20 10l2 2-2 2"/>',
      light: { bg: '#F4F8FD', card: '#FDFFFF', ink: '#172332', muted: '#536579', line: '#CCDCEB', head: '#EBF2FB',
        hover: '#DDEBFA', accent: '#285189', fill: '#2F5C9A', fillHi: '#244B82', onFill: '#FFFFFF', title: '#25466F',
        grad: 'linear-gradient(100deg,#DCE7FA,#ECF5FF 52%,#D4E8F7)' },
      dark: { bg: '#101927', card: '#192539', ink: '#E8EAED', muted: '#9AA5B2', line: '#38536E', head: '#223551',
        hover: '#335678', accent: '#BBE2FF', fill: '#86BFF0', fillHi: '#A5D5FA', onFill: '#0A2034', title: '#E5F4FF',
        grad: 'linear-gradient(100deg,#263D64,#355A81 52%,#244970)' } }
  ];
  // Status fills are each status color mixed into the theme's card color (22% light, 26% dark),
  // so a red cell reads plum in Void and warm in Solar. The text colors are Classic's; Prismatic
  // brings FC+'s own mint, gold and pink. Keys: good = cleared, ok = flat (yellow),
  // warn = stale (orange), bad = grew.
  var STATUS_MIX = { light: 0.22, dark: 0.26 };
  var STATUS_TONES = {
    fill: { good: '#2E9D62', ok: '#E5B000', warn: '#EC7A1E', bad: '#D93A52' },
    ink: { light: { good: '#14652f', ok: '#7a5a00', warn: '#8a4200', bad: '#971f1f' },
      dark: { good: '#8fd9a5', ok: '#e8c96a', warn: '#f0a868', bad: '#f09a9a' } }
  };
  var PRISMATIC_TONES = {
    fill: { good: '#3CC79A', ok: '#E6B830', warn: '#F0743A', bad: '#E0507A' },
    ink: { light: { good: '#216B4C', ok: '#805116', warn: '#8E4318', bad: '#A5384C' },
      dark: { good: '#69DCAA', ok: '#F0C578', warn: '#F5A985', bad: '#F18D9F' } }
  };
  // `share` of color a, the rest b.
  function mixHex(a, b, share) {
    var x = parseInt(a.slice(1), 16), y = parseInt(b.slice(1), 16), out = '#';
    [16, 8, 0].forEach(function (shift) {
      var v = Math.round(((x >> shift) & 255) * share + ((y >> shift) & 255) * (1 - share));
      out += (v < 16 ? '0' : '') + v.toString(16);
    });
    return out;
  }
  var PAGE_PALETTE_KEYS = ['bg', 'card', 'head', 'line', 'hover', 'ink', 'accent',
    'field', 'raised', 'line2', 'fill', 'fillHi', 'onFill', 'title', 'grad'];
  function paletteById(id) {
    for (var i = 0; i < PALETTES.length; i++) if (PALETTES[i].id === id) return PALETTES[i];
    return PALETTES[0];
  }
  function glyphSvg(path) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + '</svg>';
  }
  // One rule for light (Light, or System on a light device) and one for dark, the same way
  // the base theme switches.
  function schemeCss(wrap, inner, light, dark) {
    return '.wrap' + wrap + inner + ' { ' + light + ' }\n' +
      '.wrap' + wrap + '[data-theme="dark"]' + inner + ' { ' + dark + ' }\n' +
      '@media (prefers-color-scheme: dark) { .wrap' + wrap + '[data-theme="system"]' + inner + ' { ' + dark + ' } }';
  }
  function paletteCss() {
    function vars(p, mode) {
      var s = p[mode], tones = p.id === 'prismatic' ? PRISMATIC_TONES : STATUS_TONES;
      var status = ['good', 'ok', 'warn', 'bad'].map(function (key) {
        return '--' + key + '-bg:' + mixHex(tones.fill[key], s.card, STATUS_MIX[mode]) +
          '; --' + key + '-ink:' + tones.ink[mode][key];
      }).join('; ');
      return '--bg:' + s.bg + '; --card:' + s.card + '; --ink:' + s.ink + '; --muted:' + s.muted +
        '; --line:' + s.line + '; --head-bg:' + s.head + '; --accent:' + s.accent + '; --accent-fill:' + s.fill +
        '; --accent-fill-hi:' + s.fillHi + '; --on-accent:' + s.onFill + '; --title:' + s.title + '; --head-grad:' + s.grad +
        '; ' + status + ';';
    }
    function swatch(s) { return '--swatch:' + s.grad + '; --swatch-ink:' + s.title + ';'; }
    return PALETTES.map(function (p) {
      var rules = [schemeCss('', ' .palette-item[data-palette="' + p.id + '"]', swatch(p.light), swatch(p.dark))];
      if (p.id !== 'classic') rules.push(schemeCss('[data-palette="' + p.id + '"]', '', vars(p, 'light'), vars(p, 'dark')));
      return rules.join('\n');
    }).join('\n');
  }
  function syncPagePalette(palette) {
    var html = document.documentElement, style = html.style;
    if (palette.id === 'classic') html.removeAttribute('data-pspiles-page-palette');
    else html.setAttribute('data-pspiles-page-palette', palette.id);
    PAGE_PALETTE_KEYS.forEach(function (key) {
      if (palette.id === 'classic' || !palette.dark[key]) style.removeProperty('--pspiles-page-' + key);
      else style.setProperty('--pspiles-page-' + key, palette.dark[key]);
    });
  }
  function applyPalette(id) {
    var palette = paletteById(id), wrap = $('wrap'), button = $('paletteToggle');
    syncPagePalette(palette);
    if (wrap) {
      if (palette.id === 'classic') wrap.removeAttribute('data-palette');
      else wrap.setAttribute('data-palette', palette.id);
    }
    if (button) {
      button.innerHTML = glyphSvg(palette.glyph);
      button.title = 'Color theme: ' + palette.name;
      button.setAttribute('aria-label', button.title);
    }
    if (root) Array.prototype.forEach.call(root.querySelectorAll('.palette-item'), function (item) {
      item.setAttribute('aria-checked', String(item.getAttribute('data-palette') === palette.id));
    });
  }
  function paletteMenuOpen() {
    var menu = $('paletteMenu');
    return !!menu && !menu.hidden;
  }
  function setPaletteMenu(open) {
    var menu = $('paletteMenu'), button = $('paletteToggle');
    if (!menu || paletteMenuOpen() === open) return;
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (open) (menu.querySelector('.palette-item[aria-checked="true"]') || menu.querySelector('.palette-item')).focus();
  }
  function wirePaletteMenu() {
    var menu = $('paletteMenu'), button = $('paletteToggle');
    menu.innerHTML = '<div class="palette-head" role="presentation">Color theme</div>' +
      PALETTES.map(function (p, i) {
        return (i === 1 ? '<div class="palette-sep" role="separator"></div>' : '') +
          '<button type="button" class="palette-item" role="menuitemradio" aria-checked="false" data-palette="' +
          p.id + '"><span class="palette-swatch">' + glyphSvg(p.glyph) + '</span>' + esc(p.name) + '</button>';
      }).join('');
    button.addEventListener('click', function () { setPaletteMenu(!paletteMenuOpen()); });
    menu.addEventListener('click', function (event) {
      var item = event.target.closest('.palette-item');
      if (!item) return;
      gSet(K_PALETTE, item.getAttribute('data-palette'));
      applyPalette(item.getAttribute('data-palette'));
      setPaletteMenu(false);
      button.focus();
    });
    menu.addEventListener('keydown', function (event) {
      var items = Array.prototype.slice.call(menu.querySelectorAll('.palette-item'));
      var at = items.indexOf(root.activeElement), last = items.length - 1, next = -1;
      if (event.key === 'ArrowDown') next = at < last ? at + 1 : 0;
      else if (event.key === 'ArrowUp') next = at > 0 ? at - 1 : last;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = last;
      else if (event.key === 'Tab') { event.preventDefault(); setPaletteMenu(false); button.focus(); return; }
      if (next < 0) return;
      event.preventDefault();
      items[next].focus();
    });
    // Any click outside the menu closes it, whether in the window or on the page behind it.
    window.addEventListener('pointerdown', function (event) {
      if (!paletteMenuOpen()) return;
      var path = event.composedPath ? event.composedPath() : [];
      if (path.indexOf(menu) < 0 && path.indexOf(button) < 0) setPaletteMenu(false);
    }, true);
    applyPalette(gGet(K_PALETTE, 'classic'));
  }
  function normalizedPage(page) {
    /* @public-omit:start */
    if (page === 'integrity') return page;
    /* @public-omit:end */
    if (page === 'rank' || page === 'discrepancies') return page;
    return page === 'handoff' || page === 'trend' ? page : 'counts';
  }
  function activePage() {
    var wrap = $('wrap');
    return normalizedPage(wrap ? wrap.getAttribute('data-page') : 'counts');
  }
  function applyPage(page, remember) {
    page = normalizedPage(page);
    var wrap = $('wrap');
    if (wrap) wrap.setAttribute('data-page', page);
    Array.prototype.forEach.call(root.querySelectorAll('.app-page'), function (panel) {
      var on = panel.getAttribute('data-page-view') === page;
      panel.hidden = !on;
    });
    Array.prototype.forEach.call(root.querySelectorAll('#pageTabs button[data-page]'), function (button) {
      var on = button.getAttribute('data-page') === page;
      button.classList.toggle('active', on);
      button.setAttribute('aria-selected', on ? 'true' : 'false');
      button.setAttribute('tabindex', on ? '0' : '-1');
    });
    if (remember !== false) gSet(K_PAGE, page);
    keepWindowOnscreen();
    renderActivePage();
  }
  function applyCountsCollapsed(collapsed, remember) {
    collapsed = !!collapsed;
    var wrap = $('wrap'), page = $('countsPage');
    if (wrap) {
      wrap.setAttribute('data-counts-collapsed', collapsed ? 'true' : 'false');
      wrap.setAttribute('data-compact', collapsed ? 'true' : 'false');
    }
    if (page) page.setAttribute('data-collapsed', collapsed ? 'true' : 'false');
    Array.prototype.forEach.call(root.querySelectorAll('.expand-toggle'), function (button) {
      var label = button.getAttribute('data-expand-label') || 'details';
      button.textContent = (collapsed ? 'Expand ' : 'Collapse ') + label;
      button.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    });
    if (remember !== false) gSet(K_COUNTS_COLLAPSED, collapsed);
    restoreWindowSize();
    keepWindowOnscreen();
    renderActivePage();
    // An area opened in the compact list is already open in the full table; bring it into view.
    var openArea = !collapsed && root.querySelector('#dayTable tr.area-open-row');
    if (openArea && openArea.scrollIntoView) openArea.scrollIntoView({ block: 'nearest' });
  }
  function toggleCountsCollapsed() {
    var wrap = $('wrap');
    applyCountsCollapsed(!wrap || wrap.getAttribute('data-compact') !== 'true');
  }
  function applyOpsPlannerCollapsed(collapsed, remember) {
    var planner = $('opsPlanner'), button = $('opsPlannerToggle');
    collapsed = !!collapsed;
    if (planner) planner.setAttribute('data-collapsed', collapsed ? 'true' : 'false');
    if (button) {
      button.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      button.title = collapsed ? 'Expand operations target' : 'Collapse operations target';
    }
    if (remember !== false) gSet(K_OPS_COLLAPSED, collapsed);
    keepWindowOnscreen();
  }
  function toggleOpsPlanner() {
    var planner = $('opsPlanner');
    applyOpsPlannerCollapsed(!planner || planner.getAttribute('data-collapsed') !== 'true');
  }
  function applyMinimizedState(minimized) {
    var wrap = $('wrap'), button = $('minimizePanel');
    minimized = !!minimized;
    if (wrap) wrap.setAttribute('data-minimized', minimized ? 'true' : 'false');
    if (button) {
      button.innerHTML = minimized ? '&#9633;' : '&minus;';
      button.title = minimized ? 'Restore window' : 'Minimize window';
      button.setAttribute('aria-label', button.title);
    }
    keepWindowOnscreen();
    if (!minimized) renderActivePage();
  }
  function toggleMinimized() {
    var minimized = $('wrap').getAttribute('data-minimized') !== 'true';
    gSet(K_MINIMIZED, minimized);
    applyMinimizedState(minimized);
  }
  function keepWindowOnscreen() {
    var wrap = $('wrap');
    if (!wrap || !wrap.style.left) return;
    var rect = wrap.getBoundingClientRect();
    var vw = document.documentElement.clientWidth || window.innerWidth;
    var vh = document.documentElement.clientHeight || window.innerHeight;
    var x = Math.min(Math.max(8, rect.left), Math.max(8, vw - rect.width - 8));
    var y = Math.min(Math.max(8, rect.top), Math.max(8, vh - rect.height - 8));
    wrap.style.left = Math.round(x) + 'px';
    wrap.style.top = Math.round(y) + 'px';
    wrap.style.right = 'auto';
  }
  function applyWindowPosition(position) {
    var wrap = $('wrap');
    if (!wrap || !position || !isFinite(position.x) || !isFinite(position.y)) return;
    wrap.style.left = Number(position.x) + 'px';
    wrap.style.top = Number(position.y) + 'px';
    wrap.style.right = 'auto';
    keepWindowOnscreen();
  }
  function saveWindowPosition() {
    var wrap = $('wrap');
    if (!wrap) return;
    var rect = wrap.getBoundingClientRect();
    gSet(K_POSITION, { x: Math.round(rect.left), y: Math.round(rect.top) });
  }
  function windowSizeMode() {
    return $('wrap').getAttribute('data-compact') === 'true' ? 'compact' : 'expanded';
  }
  function applyWindowSize(size) {
    var wrap = $('wrap');
    if (!wrap) return;
    if (!size || !isFinite(size.width) || !isFinite(size.height)) {
      wrap.removeAttribute('data-sized');
      wrap.style.removeProperty('--window-width');
      wrap.style.removeProperty('--window-height');
      return;
    }
    var maxWidth = Math.max(1, window.innerWidth - 16);
    var maxHeight = Math.max(1, window.innerHeight - 16);
    wrap.style.setProperty('--window-width', Math.min(maxWidth, Math.max(360, size.width)) + 'px');
    wrap.style.setProperty('--window-height', Math.min(maxHeight, Math.max(280, size.height)) + 'px');
    wrap.setAttribute('data-sized', 'true');
    keepWindowOnscreen();
  }
  function restoreWindowSize() {
    applyWindowSize((gGet(K_SIZE, {}) || {})[windowSizeMode()]);
  }
  function wireWindowResize() {
    var grip = $('resizeGrip'), wrap = $('wrap'), resize = null;
    function saveSize() {
      var sizes = gGet(K_SIZE, {}) || {}, rect = wrap.getBoundingClientRect();
      sizes[windowSizeMode()] = { width: Math.round(rect.width), height: Math.round(rect.height) };
      gSet(K_SIZE, sizes);
      saveWindowPosition();
    }
    grip.addEventListener('pointerdown', function (event) {
      if (event.button !== 0) return;
      var rect = wrap.getBoundingClientRect();
      resize = { x: event.clientX, y: event.clientY, width: rect.width, height: rect.height };
      wrap.style.left = rect.left + 'px';
      wrap.style.top = rect.top + 'px';
      wrap.style.right = 'auto';
      grip.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    grip.addEventListener('pointermove', function (event) {
      if (!resize) return;
      var rect = wrap.getBoundingClientRect();
      applyWindowSize({
        width: Math.min(window.innerWidth - rect.left - 8, resize.width + event.clientX - resize.x),
        height: Math.min(window.innerHeight - rect.top - 8, resize.height + event.clientY - resize.y)
      });
    });
    function finishResize() {
      if (!resize) return;
      resize = null;
      saveSize();
    }
    grip.addEventListener('pointerup', finishResize);
    grip.addEventListener('lostpointercapture', finishResize);
    function resetSize() {
      var sizes = gGet(K_SIZE, {}) || {};
      delete sizes[windowSizeMode()];
      gSet(K_SIZE, sizes);
      restoreWindowSize();
      keepWindowOnscreen();
    }
    grip.addEventListener('dblclick', resetSize);
    grip.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === 'Home') { event.preventDefault(); resetSize(); return; }
      var dx = event.key === 'ArrowRight' ? 20 : (event.key === 'ArrowLeft' ? -20 : 0);
      var dy = event.key === 'ArrowDown' ? 20 : (event.key === 'ArrowUp' ? -20 : 0);
      if (!dx && !dy) return;
      event.preventDefault();
      var rect = wrap.getBoundingClientRect();
      applyWindowSize({ width: rect.width + dx, height: rect.height + dy });
      saveSize();
    });
    window.addEventListener('resize', function () { restoreWindowSize(); keepWindowOnscreen(); });
  }
  function wireWindowMovement() {
    var bar = root.querySelector('.top'), wrap = $('wrap');
    if (!bar || !wrap) return;
    var drag = null, frame = 0, pending = null;
    function interactive(target) {
      return target.closest && target.closest('button, input, select, label, a, .palette-menu');
    }
    function paintDrag() {
      frame = 0;
      if (!pending) return;
      wrap.style.left = pending.x + 'px';
      wrap.style.top = pending.y + 'px';
      wrap.style.right = 'auto';
      keepWindowOnscreen();
      pending = null;
    }
    bar.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0 || interactive(ev.target)) return;
      var rect = wrap.getBoundingClientRect();
      drag = { px: ev.clientX, py: ev.clientY, x: rect.left, y: rect.top };
      wrap.style.transition = 'none';
      ev.preventDefault();
    });
    window.addEventListener('pointermove', function (ev) {
      if (!drag) return;
      pending = { x: Math.round(drag.x + ev.clientX - drag.px), y: Math.round(drag.y + ev.clientY - drag.py) };
      if (!frame) frame = window.requestAnimationFrame(paintDrag);
    });
    window.addEventListener('pointerup', function () {
      if (!drag) return;
      if (frame) { window.cancelAnimationFrame(frame); frame = 0; paintDrag(); }
      drag = null;
      wrap.style.transition = '';
      keepWindowOnscreen();
      saveWindowPosition();
    });
    bar.addEventListener('dblclick', function (ev) {
      if (!interactive(ev.target)) toggleMinimized();
    });
    window.addEventListener('resize', function () { keepWindowOnscreen(); saveWindowPosition(); });
  }
  var pageDirty = { handoff: true, /* @public-omit:start */ integrity: true, /* @public-omit:end */ rank: true, trend: true, trendFull: true };
  function renderActivePage() {
    var wrap = $('wrap');
    if (!wrap || !curDate || wrap.getAttribute('data-minimized') === 'true') return;
    var page = activePage(), compact = wrap.getAttribute('data-compact') === 'true';
    if (page === 'handoff' && pageDirty.handoff) {
      buildHandoff();
      pageDirty.handoff = false;
    /* @public-omit:start */
    } else if (page === 'integrity' && pageDirty.integrity) {
      buildIntegrity();
      pageDirty.integrity = false;
    /* @public-omit:end */
    } else if (page === 'rank' && pageDirty.rank) {
      buildShiftStandings();
      pageDirty.rank = false;
    } else if (page === 'discrepancies') {
      buildDiscrepancies();
    } else if (page === 'trend') {
      if (pageDirty.trend) {
        buildTrendSnapshot();
        pageDirty.trend = false;
      }
      if (!compact && pageDirty.trendFull) {
        buildChange();
        buildChart();
        pageDirty.trendFull = false;
      }
    }
  }
  function refreshAnalysisWhenVisible() {
    pageDirty.handoff = true;
    /* @public-omit:start */
    pageDirty.integrity = true;
    /* @public-omit:end */
    pageDirty.rank = true;
    pageDirty.trend = true;
    pageDirty.trendFull = true;
    renderActivePage();
  }

  var CSS = [
    ':host {',
    '  --bg:#f6f7f9; --card:#fff; --ink:#1a222d; --muted:#5b6675;',
    '  --line:#e3e7ec; --head-bg:#eef1f5; --accent:#2563eb; --control-scheme:light;',
    '  --good-bg:#e3f4e8; --good-ink:#14652f;',
    '  --ok-bg:#fff5db; --ok-ink:#7a5a00;',
    '  --warn-bg:#ffe9d6; --warn-ink:#8a4200;',
    '  --bad-bg:#fde5e5; --bad-ink:#971f1f;',
    '  --met-line:#cb3746; --met-head:#fff4f4; --met-clock:#fde8eb; --met-ink:#a21b2c;',
    '  all: initial;',
    '}',
    '.wrap[data-theme="dark"] {',
    '    --bg:#12161c; --card:#1a2029; --ink:#e6eaf0; --muted:#9aa5b2;',
    '    --line:#2b323d; --head-bg:#232a35; --accent:#7aa5f8; --control-scheme:dark;',
    '    --good-bg:#17321f; --good-ink:#8fd9a5;',
    '    --ok-bg:#3a3013; --ok-ink:#e8c96a;',
    '    --warn-bg:#3d2712; --warn-ink:#f0a868;',
    '    --bad-bg:#3d1a1a; --bad-ink:#f09a9a;',
    '    --met-line:#b9444f; --met-head:#2b1f27; --met-clock:#3b1b22; --met-ink:#ffb3b7;',
    '}',
    '@media (prefers-color-scheme: dark) { .wrap[data-theme="system"] {',
    '  --bg:#12161c; --card:#1a2029; --ink:#e6eaf0; --muted:#9aa5b2;',
    '  --line:#2b323d; --head-bg:#232a35; --accent:#7aa5f8; --control-scheme:dark;',
    '  --good-bg:#17321f; --good-ink:#8fd9a5; --ok-bg:#3a3013; --ok-ink:#e8c96a;',
    '  --warn-bg:#3d2712; --warn-ink:#f0a868; --bad-bg:#3d1a1a; --bad-ink:#f09a9a;',
    '  --met-line:#b9444f; --met-head:#2b1f27; --met-clock:#3b1b22; --met-ink:#ffb3b7;',
    '} }',
    '*, *::before, *::after { box-sizing: border-box; }',
    '[hidden] { display: none !important; }',
    '.wrap {',
    '  position: fixed; top: 14px; right: 14px; z-index: 2147483000;',
    '  width: min(1280px, calc(100vw - 28px)); max-height: calc(100vh - 28px);',
    '  background: var(--bg); color: var(--ink); overflow:hidden; display:flex; flex-direction:column;',
    '  border: 1px solid var(--line); border-radius: 13px;',
    '  box-shadow: 0 14px 38px rgba(15,23,42,.24);',
    '  font: 14px/1.45 -apple-system, "Inter", "Segoe UI", Roboto, Helvetica, Arial, sans-serif;',
    '  transition: none;',
    '}',
    '.wrap[data-compact="true"] { width: min(520px, calc(100vw - 28px)); }',
    '.wrap[data-sized="true"] { width:var(--window-width); height:var(--window-height); max-height:calc(100vh - 16px); }',
    '.wrap[data-minimized="true"] { width:min(400px,calc(100vw - 16px)); height:auto; max-height:64px; overflow:hidden; }',
    '.wrap[data-minimized="true"] main, .wrap[data-minimized="true"] footer { display:none; }',
    '.wrap[data-minimized="true"] .top { border-bottom:0; }',
    '.wrap[data-minimized="true"] .top-row, .wrap[data-minimized="true"] .theme-btn,',
    '.wrap[data-minimized="true"] .resize-grip { display:none; }',
    '.top {',
    '  position: relative; flex:none; z-index: 5; background: var(--card);',
    '  border-bottom: 1px solid var(--line); padding: 10px 12px; container-type:inline-size;',
    '  cursor:move; user-select:none; touch-action:none;',
    '}',
    '.top button, .top input, .top select, .top label { cursor:auto; user-select:auto; touch-action:auto; }',
    /* Title, countdown and window buttons share the top line, countdown in the middle. */
    '.top-bar { display:grid; grid-template-columns:1fr auto 1fr; align-items:center; gap:8px; }',
    '.top h1 { margin: 0; font-size: 16px; line-height: 1.2; font-weight: 750; white-space:nowrap; }',
    '.window-ctl { display:flex; gap:6px; justify-self:end; }',
    '.top-row { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:10px 14px; margin-top:8px; }',
    '.top .sub { color: var(--muted); font-size: 11px; margin: 0; }',
    /* Container widths here are the header's content box: the window less 26px of border and padding.
       Too narrow to center the countdown without cutting the title: shorten the title instead. */
    '@container (max-width:430px) { .top-bar { grid-template-columns:minmax(0,1fr) auto auto; }',
    '  .top h1 { overflow:hidden; text-overflow:ellipsis; } }',
    '.header-clock { display:inline-flex; align-items:center; gap:5px; flex:none; padding:3px 7px;',
    '  border:1px solid var(--line); border-radius:6px; background:var(--head-bg); font-size:11px; line-height:1.2; }',
    '.header-clock span { color:var(--muted); font-size:9px; }',
    '.header-clock b { font-variant-numeric:tabular-nums; white-space:nowrap; }',
    '.wrap[data-met="true"] { border-color:var(--met-line); }',
    '.wrap[data-met="true"] .top { background:var(--met-head); border-bottom-color:var(--met-line); }',
    '.wrap[data-met="true"] .header-clock { background:var(--met-clock); border-color:var(--met-line); color:var(--met-ink); }',
    '.wrap[data-met="true"] .header-clock span { color:var(--met-ink); }',
    '.sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }',
    '.topctl { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }',
    '.topctl label { display:flex; align-items:center; gap:6px; font-size: 12px; color: var(--muted); }',
    '.topctl select { flex:1 1 auto; min-width:0; }',
    /* On a line of its own the control row spreads across the window instead of bunching up on the left. */
    '@container (max-width:800px) { .topctl { flex:1 1 100%; } .topctl > label { flex:1 1 96px; min-width:0; }',
    '  .topctl > label + label { flex-basis:132px; } .topctl > .btn { flex:1 1 84px; } }',
    /* Too narrow for all four on one line: two rows of two rather than one stray button. */
    '@container (max-width:425px) { .topctl > label, .topctl > label + label, .topctl > .btn { flex-basis:40%; } }',
    'main { max-width:none; min-height:0; flex:1 1 auto; overflow:auto; margin:0; padding:0; scrollbar-width:none; }',
    /* Scrolling stays; the classic bar (white track, arrows) does not. */
    '.wrap, .wrap * { scrollbar-width:none; }',
    '.wrap *::-webkit-scrollbar { width:0; height:0; display:none; }',
    '.page-tabs { display:flex; gap:2px; align-items:center; padding:8px 10px 0;',
    '  background:var(--card); border-bottom:1px solid var(--line); overflow:hidden; }',
    '.page-tab { appearance:none; border:1px solid transparent; border-bottom:3px solid transparent;',
    '  background:transparent; color:var(--muted); padding:8px 3px 9px; cursor:pointer;',
    '  flex:1 1 auto; min-width:0; white-space:normal; overflow-wrap:anywhere;',
    '  font:inherit; font-size:12px; font-weight:700; line-height:1.2; border-radius:8px 8px 0 0; }',
    '.page-tab:hover { color:var(--ink); background:var(--head-bg); }',
    '.page-tab.active { color:var(--accent); border-bottom-color:var(--accent); background:var(--bg); }',
    '.app-page[hidden] { display:none !important; }',
    '#discrepanciesPage { padding:10px; container-type:inline-size; }',
    '.discrepancy-controls { display:flex; flex-wrap:wrap; gap:6px; align-items:flex-end; margin:8px 0; }',
    '.discrepancy-controls label { display:grid; gap:3px; color:var(--muted); font-size:11px; }',
    '#discrepancyLater:disabled { cursor:default; opacity:.5; }',
    '.discrepancy-controls .live-pull-btn { height:auto; padding:7px 12px; }',
    '.discrepancy-controls input, .discrepancy-controls select, .discrepancy-form select, .discrepancy-form textarea { background:var(--bg); color:var(--ink); border:1px solid var(--line); border-radius:6px; padding:6px; min-width:0; font:inherit; }',
    '.discrepancy-summary { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:6px; margin:8px 0; }',
    '.audit-stat { appearance:none; min-width:0; padding:9px; background:var(--head-bg); color:var(--muted); border:1px solid var(--line); border-radius:8px; font:inherit; font-size:11px; text-align:left; cursor:pointer; }',
    '.audit-stat b { display:block; font-size:18px; margin-bottom:3px; color:var(--ink); }',
    '.audit-stat[aria-pressed="true"] { border-color:var(--accent); color:var(--ink); }',
    '.audit-stat:focus-visible, .audit-row:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }',
    '.audit-stat[data-audit-filter="open"]:not([data-count="0"]) b { color:var(--warn-ink); }',
    '.audit-head, .audit-row { display:grid; grid-template-columns:minmax(0,1.5fr) minmax(0,1.2fr) minmax(0,1.5fr) minmax(0,2fr) 118px; gap:10px; align-items:center; }',
    '.audit-head { padding:6px 13px 2px; color:var(--muted); font-size:10px; } .audit-head > :last-child { text-align:right; }',
    '.audit-sort { appearance:none; padding:2px 6px; margin:-2px -6px; border:1px solid transparent; border-radius:5px; background:transparent; color:inherit; font:inherit; cursor:pointer; }',
    '.audit-sort:hover, .audit-sort:focus-visible { border-color:var(--accent); color:var(--ink); outline:0; }',
    '.audit-sort i { font-style:normal; } .audit-sort:not([data-gap-order=""]) { color:var(--accent); font-weight:750; }',
    '.audit-day { margin:10px 0 3px; color:var(--muted); font-size:11px; }',
    '.audit-item { border:1px solid var(--line); border-left:3px solid var(--line); border-radius:6px; margin:4px 0; background:var(--card); overflow:hidden; }',
    '.audit-item[data-status="open"] { border-left-color:var(--severity-ink); }',
    '.audit-item[data-status="done"] { border-left-color:var(--good-ink); }',
    '.audit-item[data-status="wait"] { border-left-style:dashed; }',
    '.audit-row { padding:8px 10px; cursor:pointer; font-size:12px; list-style:none; } .audit-row::-webkit-details-marker { display:none; }',
    '.audit-row:hover, .audit-item[open] > .audit-row { background:var(--head-bg); }',
    '.audit-row > * { min-width:0; overflow-wrap:anywhere; }',
    '.audit-shifts small, .audit-where { color:var(--muted); font-size:11px; } .audit-shifts small, .audit-where span { display:block; }',
    '.audit-counts i { color:var(--muted); font-style:normal; }',
    '.audit-counts .audit-times { display:block; color:var(--muted); font-size:11px; font-weight:400; }',
    '.audit-gap { display:flex; align-items:center; gap:8px; }',
    '.audit-gap b { min-width:54px; text-align:right; white-space:nowrap; color:var(--muted); font-weight:400; }',
    '.audit-gap:not([data-severity="none"]) b { color:var(--severity-ink); font-size:13px; font-weight:750; }',
    '.audit-bar { position:relative; flex:1; height:8px; border-radius:4px; background:var(--head-bg); }',
    '.audit-row:hover .audit-bar, .audit-item[open] .audit-bar { background:var(--card); }',
    '.audit-bar::after { content:""; position:absolute; left:50%; top:-3px; bottom:-3px; width:1px; background:var(--muted); }',
    '.audit-bar i { position:absolute; top:0; bottom:0; border-radius:4px; background:var(--severity-ink); }',
    '.audit-status { justify-self:end; border:1px solid transparent; border-radius:5px; padding:3px 6px; font-size:10px; font-weight:750; white-space:nowrap; color:var(--muted); background:var(--head-bg); }',
    '.audit-status[data-status="open"] { color:var(--warn-ink); background:var(--warn-bg); }',
    '.audit-status[data-status="done"] { color:var(--good-ink); background:var(--good-bg); }',
    '.audit-status[data-status="wait"] { background:transparent; border:1px dashed var(--line); }',
    '@container (max-width:760px) { .audit-head, .audit-bar { display:none; } .audit-row { grid-template-columns:minmax(0,1fr) auto auto; gap:4px 8px; }',
    '  .audit-gap { grid-column:2; grid-row:1; } .audit-gap b { min-width:0; } .audit-status { grid-column:3; grid-row:1; }',
    '  .audit-counts { grid-column:1/-1; grid-row:2; } .audit-where { grid-column:1/-1; grid-row:3; } .audit-where:empty { display:none; } }',
    '@container (max-width:460px) { .discrepancy-summary { grid-template-columns:repeat(2,minmax(0,1fr)); } }',
    '.discrepancy-record { padding:10px; border-top:1px solid var(--line); }',
    '.discrepancy-record p { font-size:11px; margin:5px 0; }',
    '.discrepancy-record .audit-areas { font-size:12px; margin:0; max-width:620px; }',
    '.audit-areas th, .audit-areas td { border-width:0 0 1px; padding:6px 8px; background:transparent; }',
    '.audit-areas th:first-child { text-align:left; } .audit-areas thead th { color:var(--muted); font-size:10px; font-weight:400; vertical-align:bottom; }',
    '.audit-areas thead small { display:block; font-size:10px; }',
    '.audit-areas .audit-location td { color:var(--muted); font-size:11px; padding-top:3px; padding-bottom:3px; } .audit-areas .audit-location td:first-child { padding-left:22px; }',
    '.audit-areas tfoot th, .audit-areas tfoot td { border-width:2px 0 0; font-weight:750; }',
    '.discrepancy-record table.audit-areas td[data-severity] { background:transparent; }',
    '.audit-areas td[data-severity="none"] { color:var(--muted); }',
    '.discrepancy-record .tablewrap { margin:8px 0; max-width:100%; }',
    '.discrepancy-record table, #discrepancyDirections table { font-size:11px; color:var(--ink); }',
    '.shift-cards { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:6px; margin:8px 0; }',
    '.shift-card { padding:9px; background:var(--head-bg); border:1px solid var(--line); border-radius:8px; font-size:11px; min-width:0; }',
    '.shift-card[data-lead="true"] { border-color:var(--bad-ink); }',
    '.shift-card h4 { display:flex; justify-content:space-between; align-items:center; gap:6px; margin:0 0 6px; font-size:13px; }',
    '.shift-card dl { margin:0; } .shift-card dl > div { display:flex; justify-content:space-between; gap:8px; padding:4px 0; border-top:1px solid var(--line); }',
    '.shift-card dt { color:var(--muted); } .shift-card dd { margin:0; text-align:right; }',
    '@container (max-width:900px) { .shift-cards { grid-template-columns:repeat(2,minmax(0,1fr)); } }',
    '@container (max-width:460px) { .shift-cards { grid-template-columns:1fr; } }',
    '.discrepancy-verdict { margin:8px 0; padding:9px; background:var(--head-bg); border:1px solid var(--line); border-left:3px solid var(--accent); border-radius:8px; font-size:12px; }',
    '#discrepanciesPage > .note { margin-bottom:8px; font-size:12px; } #discrepanciesPage > .note:empty { margin:0; }',
    /* Sub-tabs inside Discrepancies: the handoff list, patterns for the period, and every saved month. */
    '.sub-tabs { display:flex; gap:3px; margin:8px 0; padding:3px; background:var(--head-bg); border:1px solid var(--line); border-radius:9px; }',
    '.sub-tab { appearance:none; flex:1 1 0; min-width:0; border:0; border-radius:7px; background:transparent; color:var(--muted);',
    '  padding:7px 6px; cursor:pointer; font:inherit; font-size:12px; font-weight:700; line-height:1.2; }',
    '.sub-tab:hover { color:var(--ink); }',
    '.sub-tab.active { background:var(--card); color:var(--accent); box-shadow:0 0 0 1px var(--line); }',
    '.sub-tab:focus-visible { outline:2px solid var(--accent); outline-offset:1px; }',
    '#discrepanciesPage[data-view="months"] #discrepancyPeriodControls, #discrepanciesPage[data-view="months"] #discrepancyCoverage,',
    '#discrepanciesPage[data-view="months"] #copyDiscrepancyRecap, #discrepanciesPage[data-view="quarters"] #discrepancyPeriodControls,',
    '#discrepanciesPage[data-view="quarters"] #discrepancyCoverage, #discrepanciesPage[data-view="quarters"] #copyDiscrepancyRecap { display:none; }',
    '.quarter-rank { list-style:none; margin:8px 0; padding:0; display:grid; gap:6px; }',
    '.quarter-rank li { display:grid; grid-template-columns:44px minmax(0,1fr); gap:10px; align-items:start; padding:9px 10px;',
    '  background:var(--card); border:1px solid var(--line); border-left:3px solid var(--severity-ink); border-radius:8px; font-size:12px; }',
    '.quarter-rank .severity-badge { font-size:12px; text-align:center; padding:4px 0; }',
    '.quarter-rank h4 { margin:0; font-size:13px; } .quarter-rank h4 span { color:var(--muted); font-size:11px; font-weight:400; }',
    '.quarter-rank p { margin:3px 0 0; color:var(--muted); }',
    '.quarter-biggest { appearance:none; display:block; width:100%; margin-top:6px; padding:6px 8px; text-align:left; cursor:pointer;',
    '  background:var(--head-bg); color:var(--ink); border:1px solid var(--line); border-radius:6px; font:inherit; font-size:11px; }',
    '.quarter-biggest:hover { border-color:var(--accent); } .quarter-biggest:focus-visible { outline:2px solid var(--accent); outline-offset:1px; }',
    '.quarter-biggest b { color:var(--severity-ink); }',
    '.discrepancy-view .note { margin:8px 0; font-size:12px; } .discrepancy-view > .note:empty { margin:0; }',
    '.discrepancy-subhead { margin:14px 0 0; color:var(--muted); font-size:12px; font-weight:400; } .discrepancy-subhead b { color:var(--ink); }',
    '#discrepancyMonthlyTable table { font-size:11px; color:var(--ink); }',
    '#discrepancyMonthlyTable th, #discrepancyMonthlyTable td { padding:5px 6px; }',
    '#discrepancyMonthlyTable th:first-child { text-align:left; }',
    '#discrepancyMonthlyTable small { display:block; color:var(--muted); font-size:10px; }',
    '#discrepancyMonthlyTable td[data-top="month"] { background:var(--warn-bg); color:var(--warn-ink); }',
    '#discrepancyMonthlyTable td[data-top="all"] { background:var(--bad-bg); color:var(--bad-ink); }',
    '#discrepancyMonthlyTable td[data-top] small { color:inherit; }',
    '#discrepancyMonthlyTable tfoot th, #discrepancyMonthlyTable tfoot td { border-top:2px solid var(--line); }',
    '#discrepancyMonthlyTable .monthly-gap td { text-align:center; color:var(--muted); font-style:italic; }',
    '.monthly-cell { appearance:none; border:0; background:none; padding:0; color:inherit; font:inherit; text-align:right; cursor:pointer; }',
    '.monthly-cell b { text-decoration:underline; }',
    '.monthly-cell:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }',
    '.discrepancy-record .discrepancy-source { margin:9px 0 3px; font-size:12px; color:var(--muted); } .discrepancy-source > b { color:var(--ink); }',
    '.discrepancy-source[data-gain="true"]:not([data-source="unclear"]) > b { color:var(--bad-ink); }',
    '.discrepancy-record th, .discrepancy-record td { padding:5px 6px; }',
    '.discrepancy-form { display:flex; flex-wrap:wrap; gap:7px; align-items:flex-end; margin-top:8px; }',
    '.discrepancy-form label { display:grid; gap:4px; font-size:11px; min-width:0; }',
    '.discrepancy-form .discrepancy-why { flex:1 1 260px; }',
    '.discrepancy-form textarea { width:100%; box-sizing:border-box; min-height:55px; resize:vertical; }',
    '.discrepancy-form .review-state { width:100%; font-size:11px; color:var(--muted); }',
    '#discrepanciesPage [data-severity="red"] { --severity-ink:var(--bad-ink); --severity-bg:var(--bad-bg); }',
    '#discrepanciesPage [data-severity="yellow"] { --severity-ink:var(--ok-ink); --severity-bg:var(--ok-bg); }',
    '#discrepanciesPage [data-severity="orange"] { --severity-ink:var(--warn-ink); --severity-bg:var(--warn-bg); }',
    '#discrepanciesPage [data-severity="none"] { --severity-ink:var(--muted); --severity-bg:var(--head-bg); }',
    '.severity-badge { display:inline-block; color:var(--severity-ink,var(--muted)); background:var(--severity-bg,var(--head-bg)); border-radius:5px; padding:3px 5px; font-size:10px; font-weight:750; }',
    '.discrepancy-record td[data-severity]:not([data-severity="none"]) { color:var(--severity-ink); background:var(--severity-bg); font-weight:700; }',
    '.discrepancy-record .discrepancy-audits { margin:6px 0 2px; }',
    '.discrepancy-details > summary, .discrepancy-locations > summary { padding:7px 0; cursor:pointer; color:var(--accent); font-size:11px; }',
    '.page-head { display:flex; gap:12px; align-items:flex-start; justify-content:space-between; }',
    '.page-head .note { margin-bottom:0; }',
    '#twoOpenToggle { margin-left:auto; } #twoOpenToggle[aria-pressed="true"] { border-color:var(--accent,currentColor); }',
    'section {',
    '  background: var(--card); border: 0; border-radius: 0;',
    '  padding: 10px 12px 12px; margin: 0;',
    '}',
    'h2 { margin: 0 0 2px; font-size: 17px; }',
    'h3 { margin: 22px 0 8px; font-size: 15px; }',
    '.note { margin: 0 0 14px; color: var(--muted); font-size: 13px; }',
    '.tablewrap { overflow-x: auto; }',
    'table { border-collapse: collapse; width: 100%; font-size: 13.5px; }',
    'th, td { border: 1px solid var(--line); padding: 7px 12px; text-align: right; white-space: nowrap; }',
    'th { background: var(--head-bg); font-weight: 700; }',
    'tr.head th:first-child, td.text, td:first-child { text-align: left; }',
    'th.empty, td.empty { background: transparent; }',
    'td.num { font-variant-numeric: tabular-nums; }',
    '.legend { display: flex; gap: 14px; flex-wrap: wrap; align-items: center;',
    '  color: var(--muted); font-size: 12.5px; margin: 0 0 14px; }',
    '.legend span { display: inline-flex; align-items: center; gap: 6px; }',
    '.legend i { width: 12px; height: 12px; border-radius: 3px; display: inline-block; }',
    'footer { flex:none; text-align:center; color:var(--muted); font-size:10.5px; padding:7px 25px 9px; background:var(--card); }',
    '.resize-grip { position:absolute; right:1px; bottom:1px; z-index:6; width:23px; height:23px;',
    '  border:0; border-radius:5px; background:transparent; color:var(--muted); cursor:nwse-resize; touch-action:none; padding:0; font-size:19px; }',
    '.resize-grip:hover, .resize-grip:focus-visible { color:var(--accent); background:var(--head-bg); }',
    'a { color: var(--accent); }',
    /* controls */
    '.ctl { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin: 4px 0 10px; }',
    '.ctl label, .ctl-label { font-size: 13.5px; font-weight: 600; color: var(--muted);',
    '  display: inline-flex; align-items: center; gap: 6px; }',
    'input, select, button { font: inherit; }',
    '.ctl input, .ctl select, .topctl input, .topctl select {',
    '  padding: 7px 10px; border: 1px solid var(--line); border-radius: 8px;',
    '  background: var(--card); color: var(--ink); font-size: 13.5px;',
    '}',
    '.ctl .note { margin: 0; }',
    '.pullrow { border-top: 1px dashed var(--line); padding-top: 9px; }',
    '.pull-hint { margin: 4px 0 0; font-weight: 600; font-size: 13px; flex-basis: 100%; }',
    '.pull-hint.warn { color: var(--bad-ink); }',
    '.pull-hint.ok { color: var(--good-ink); }',
    '.btn {',
    '  padding: 7px 12px; border: 1px solid var(--line); border-radius: 8px;',
    '  background: var(--head-bg); color: var(--ink); cursor: pointer; font-size: 13.5px; font-weight: 600;',
    '}',
    '.btn:hover { border-color: var(--accent); color: var(--accent); }',
    '.btn:disabled { cursor:wait; opacity:.78; }',
    '.btn.danger:hover { border-color: #c33; color: #c33; }',
    '.btn.primary { border-color: var(--accent); color: var(--accent); }',
    '.theme-btn { min-width:32px; }',
    '.window-btn { width:32px; min-width:32px; height:31px; padding:0; font-size:17px; line-height:1; }',
    '.live-pull-btn { min-width:82px; height:31px; padding:0 10px; white-space:nowrap;',
    '  border-color:var(--accent); background:var(--accent); color:#fff; }',
    '.live-pull-btn:hover { color:#fff; filter:brightness(1.08); }',
    '.live-pull-btn[data-state="pulling"] { background:var(--head-bg); color:var(--muted); border-color:var(--line); }',
    '.live-pull-btn[data-state="ok"] { background:#157347; border-color:#157347; color:#fff; }',
    '.live-pull-btn[data-state="warn"] { background:#9a6700; border-color:#9a6700; color:#fff; }',
    '.header-met-btn { height:31px; padding:0 9px; white-space:nowrap; }',
    '.header-met-btn[aria-pressed="true"], #opsMetToggle[aria-pressed="true"] { background:#b42335; border-color:#b42335; color:#fff; }',
    '.header-met-btn[aria-pressed="true"]:hover { color:#fff; filter:brightness(1.08); }',
    '.collapse-btn { background:#18283d; color:#fff; border-color:#18283d; white-space:nowrap; }',
    '.collapse-btn:hover { color:#fff; border-color:var(--accent); }',
    '.dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; background: #9aa5b2; }',
    '.dot.on { background: #34a853; }',
    '.dot.off { background: #d93025; }',
    /* data health + operations target */
    '.data-health { display:flex; gap:5px 9px; align-items:center; flex-wrap:wrap; margin:8px 0 9px;',
    '  padding:7px 9px; border:1px solid transparent; border-radius:9px; background:var(--good-bg);',
    '  color:var(--good-ink); font-size:10.5px; font-weight:750; }',
    '.data-health.warn { background:var(--ok-bg); color:var(--ok-ink); }',
    '.data-health.stale { background:var(--warn-bg); color:var(--warn-ink); }',
    '.data-health .health-dot { width:7px; height:7px; border-radius:50%; background:currentColor; flex:none; }',
    '.data-health .health-sep { opacity:.45; }',
    '.ops-planner { border:1px solid var(--line); border-radius:10px; background:var(--bg); margin:0 0 10px; overflow:hidden; }',
    '.ops-planner-head { appearance:none; width:100%; border:0; background:transparent; color:inherit; cursor:pointer;',
    '  display:flex; justify-content:space-between; align-items:center; gap:10px; padding:9px 10px; text-align:left; font:inherit; }',
    '.ops-planner-head:hover { background:var(--head-bg); }',
    '.ops-planner-head b { display:block; font-size:13px; }',
    '.ops-planner-head span { display:block; color:var(--muted); font-size:10px; margin-top:1px; }',
    '.ops-planner-head .ops-planner-state { display:flex; align-items:center; gap:8px; flex:none; max-width:46%; margin:0; }',
    '.ops-planner-state b { color:var(--accent); font-size:11px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
    '.ops-planner-state .chevron { color:var(--muted); font-size:18px; line-height:1; margin:0; transition:transform .12s ease; }',
    '.ops-planner[data-collapsed="false"] .ops-planner-state .chevron { transform:rotate(90deg); }',
    '.ops-planner[data-collapsed="true"] .ops-planner-body { display:none; }',
    '.ops-planner-body { border-top:1px solid var(--line); }',
    '.ops-controls { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:7px; padding:9px 10px; }',
    '.ops-field { min-width:0; color:var(--muted); font-size:9.5px; font-weight:700; }',
    '.ops-field input, .ops-field select { display:block; width:100%; margin-top:3px; padding:6px 7px;',
    '  border:1px solid var(--line); border-radius:7px; background:var(--card); color:var(--ink); font-size:11px; }',
    '.ops-area-goals { margin:0 10px 9px; border:1px solid var(--line); border-radius:8px; background:var(--card); font-size:10px; }',
    '.ops-area-goals summary { cursor:pointer; padding:7px 9px; font-weight:750; }',
    '.ops-area-goals p { margin:0; padding:0 9px 7px; color:var(--muted); }',
    '.ops-area-goal-list { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:6px; padding:0 9px 9px; }',
    '.ops-area-goal-list label { color:var(--muted); font-weight:700; }',
    '.ops-area-goal-list input, .ops-area-goal-list select { display:block; width:100%; margin-top:3px; padding:5px 6px; border:1px solid var(--line);',
    '  border-radius:6px; background:var(--bg); color:var(--ink); font-size:11px; }',
    '.ops-actions { display:flex; flex-wrap:wrap; gap:6px; padding:0 10px 10px; }',
    '.ops-actions .btn { padding:6px 9px; font-size:11px; }',
    '.ops-actions .copy { margin-left:auto; }',
    '.ops-empty { border-top:1px solid var(--line); padding:9px 10px; color:var(--muted); font-size:11px; }',
    '.ops-results { border-top:1px solid var(--line); }',
    '.ops-result-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px; padding:9px 10px 7px; }',
    '.ops-result { min-width:0; border:1px solid var(--line); border-radius:8px; background:var(--card); padding:6px 7px; }',
    '.ops-result span { display:block; color:var(--muted); font-size:9px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
    '.ops-result b { display:block; font-size:14px; font-variant-numeric:tabular-nums; margin-top:1px; }',
    '.ops-result.bad { border-color:var(--bad-ink); box-shadow:0 0 9px rgba(220,38,38,.28); }',
    '.ops-result.bad b { color:var(--bad-ink); }',
    '.ops-result.good b { color:var(--good-ink); }',
    '.ops-staff { display:flex; align-items:center; gap:9px; margin:0 10px 8px; padding:8px 9px;',
    '  border-radius:8px; background:var(--head-bg); }',
    '.ops-staff > b { font-size:18px; white-space:nowrap; }',
    '.ops-staff div { min-width:0; }',
    '.ops-staff div b { display:block; font-size:11px; }',
    '.ops-staff span { display:block; color:var(--muted); font-size:9.5px; }',
    '.ops-zone-status { margin:-3px 10px 9px; color:var(--muted); font-size:9.5px; }',
    '.ops-focus { padding:0 10px 9px; }',
    '.ops-focus-title { display:flex; justify-content:space-between; color:var(--muted); font-size:9.5px;',
    '  font-weight:750; text-transform:uppercase; letter-spacing:.04em; margin-bottom:3px; }',
    '.ops-focus-row { display:grid; grid-template-columns:minmax(0,1fr) 110px; gap:8px; align-items:center;',
    '  min-height:32px; margin-top:4px; padding:5px 7px; border:1px solid var(--line); border-radius:7px; font-size:10.5px; }',
    '.ops-focus-row.urgent { border-color:var(--bad-ink); background:var(--bad-bg); }',
    '.ops-focus-row.first { box-shadow:0 0 12px rgba(220,38,38,.42), inset 3px 0 0 var(--bad-ink); }',
    '.ops-focus-row .name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:700; }',
    '.ops-focus-row .priority-label { display:block; color:var(--bad-ink); font-size:9px; font-weight:800; text-transform:uppercase; }',
    '.ops-focus-row .progress { display:block; color:var(--muted); font-size:9px; }',
    '.ops-focus-row .cut { text-align:right; color:var(--bad-ink); font-weight:750; font-variant-numeric:tabular-nums; }',
    '.ops-focus-row .area-staff { display:block; font-size:11px; font-weight:800; }',
    '.ops-focus-row .pile-cut { display:block; font-size:9px; }',
    '.ops-focus-row .ops-zone-hc { grid-column:1 / -1; color:var(--ink); font-size:9px; }',
    '.ops-focus-row.hold .cut { color:var(--good-ink); }',
    '.ops-side-summary { margin:0 10px 9px; padding:8px 9px; border:1px solid var(--line); border-radius:8px; background:var(--card); font-size:10px; }',
    '.ops-side-summary > b { display:block; font-size:11px; margin-bottom:4px; }',
    '.ops-side-row { padding:4px 0; border-top:1px solid var(--line); }',
    '.ops-side-row strong { display:block; color:var(--bad-ink); }',
    '.ops-side-row span { display:block; color:var(--muted); font-size:9.5px; }',
    '.ops-side-row .ops-move { color:var(--ink); font-weight:700; }',
    '.ops-side-details { border-top:1px solid var(--line); padding-top:5px; }',
    '.ops-side-details summary { color:var(--accent); font-size:10px; font-weight:700; cursor:pointer; }',
    '.ops-side-details summary:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }',
    '.ops-side-details .ops-location-group { padding-top:6px; }',
    '.ops-side-details .ops-location-group strong { display:block; font-size:10px; }',
    '.ops-side-details .ops-location-detail { display:block; color:var(--muted); font-size:9.5px; padding:2px 0; }',
    '.ops-side-details p { margin:5px 0 0; color:var(--muted); font-size:9px; }',
    '.ops-progress { padding:0 10px 9px; color:var(--good-ink); font-size:10px; }',
    '.ops-plan-note { padding:7px 10px; border-top:1px solid var(--line); color:var(--muted); font-size:9.5px; }',
    /* compact primary window */
    '.compact-overview { display:none; margin: 10px -12px -12px; }',
    '.compact-snapshot { display:none; }',
    '.wrap[data-compact="true"] .compact-snapshot { display:block; }',
    '.wrap[data-compact="true"] .full-detail { display:none; }',
    '#countsPage[data-collapsed="true"] .counts-full { display:none; }',
    '#countsPage[data-collapsed="true"] .compact-overview { display:block; }',
    '.compact-empty { margin: 12px; }',
    '.compact-total { display:flex; align-items:baseline; gap:8px; padding:11px 12px;',
    '  border-top:1px solid var(--line); border-bottom:1px solid var(--line); }',
    '.compact-total span { color:var(--muted); font-size:12px; }',
    '.compact-total b { font-size:18px; font-variant-numeric:tabular-nums; }',
    '.compact-total .net { margin-left:auto; font-size:13px; }',
    '.compact-total .net.up { color:var(--bad-ink); }',
    '.compact-total .net.down { color:var(--good-ink); }',
    '.compact-total .net.flat { color:var(--ok-ink); }',
    '.compact-list { border-bottom:1px solid var(--line); }',
    '.compact-row { display:grid; grid-template-columns:minmax(0,1fr) 64px 142px;',
    '  gap:8px; align-items:center; min-height:54px; padding:7px 12px; border:0;',
    '  border-bottom:1px solid var(--line); width:100%; background:transparent; color:inherit;',
    '  text-align:left; cursor:pointer; font:inherit; }',
    '.compact-row:hover, .compact-row[aria-expanded="true"] { background:var(--head-bg); }',
    '.compact-row:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }',
    '.compact-row:last-child { border-bottom:0; }',
    '.compact-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:700; }',
    '.compact-chevron { display:inline-block; margin-right:5px; color:var(--muted); }',
    '.compact-row[aria-expanded="true"] .compact-chevron { transform:rotate(90deg); }',
    '.compact-spark svg { display:block; width:60px; height:20px; overflow:visible; }',
    '.compact-metric { text-align:right; font-variant-numeric:tabular-nums; }',
    '.compact-metric b { display:block; font-size:15px; }',
    '.compact-metric small { display:block; font-size:10px; line-height:1.2; font-weight:700; }',
    '.compact-row.up .compact-spark, .compact-row.up small { color:var(--bad-ink); }',
    '.compact-row.down .compact-spark, .compact-row.down small { color:var(--good-ink); }',
    '.compact-row.flat .compact-spark, .compact-row.flat small { color:var(--muted); }',
    '.compact-area-detail { padding:10px 12px 13px; border-bottom:1px solid var(--line); background:var(--card); }',
    '.compact-area-head { display:flex; justify-content:space-between; align-items:baseline; gap:8px;',
    '  flex-wrap:wrap; margin-bottom:8px; font-size:12px; }',
    '.compact-area-head span { color:var(--muted); }',
    '.compact-area-scroll { overflow-x:auto; max-width:100%; border:1px solid var(--line); border-radius:7px; }',
    '.compact-area-table { width:100%; border-collapse:collapse; font-size:11px; }',
    '.compact-area-table.full { min-width:1040px; }',
    '.compact-area-table th, .compact-area-table td { padding:6px 7px; border-right:1px solid var(--line);',
    '  border-bottom:1px solid var(--line); white-space:nowrap; text-align:right; color:var(--ink); }',
    '.compact-area-table th:first-child, .compact-area-table th:nth-child(2),',
    '.compact-area-table td:first-child, .compact-area-table td:nth-child(2) { text-align:left; }',
    '.compact-area-table th:first-child, .compact-area-table td:first-child { position:sticky; left:0;',
    '  min-width:110px; width:110px; background:var(--card); z-index:1; }',
    '.compact-area-table th:nth-child(2), .compact-area-table td:nth-child(2) { position:sticky; left:110px;',
    '  min-width:150px; width:150px; background:var(--card); z-index:1; }',
    '.compact-area-table:not(.full) th:nth-child(2), .compact-area-table:not(.full) td:nth-child(2) {',
    '  min-width:110px; width:auto; white-space:normal; }',
    '.compact-area-table th:first-child, .compact-area-table th:nth-child(2) { background:var(--head-bg); z-index:2; }',
    '.compact-area-table td.move-up { color:var(--bad-ink); background:var(--bad-bg); font-weight:750; }',
    '.compact-area-table td.move-down { color:var(--good-ink); background:var(--good-bg); font-weight:750; }',
    '.compact-area-table tr:last-child td { border-bottom:0; }',
    '.compact-area-empty { margin:0; color:var(--muted); font-size:12px; }',
    '.compact-area-compare { margin:0 0 7px; color:var(--muted); font-size:10px; }',
    '.compact-area-foot { display:flex; flex-wrap:wrap; align-items:center; gap:4px 10px; margin:6px 0 0; color:var(--muted); font-size:10px; }',
    '.compact-area-toggle { appearance:none; border:0; background:none; padding:0; color:var(--accent);',
    '  font:inherit; font-weight:700; text-decoration:underline; cursor:pointer; }',
    '.compact-area-toggle:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }',
    '#countsPage[data-collapsed="true"] .compact-list { max-height:420px; overflow:auto; }',
    /* compact handoff + trend snapshots */
    '.snapshot-card { border:1px solid var(--line); border-radius:10px; overflow:hidden; background:var(--bg); }',
    '.snapshot-eyebrow, .snapshot-section-label { color:var(--muted); font-size:11px; font-weight:750;',
    '  letter-spacing:.045em; text-transform:uppercase; }',
    '.snapshot-eyebrow { padding:10px 12px 3px; }',
    '.handoff-flow { display:grid; grid-template-columns:minmax(0,1fr) 26px minmax(0,1fr);',
    '  gap:6px; align-items:center; padding:5px 12px 10px; }',
    '.handoff-number span { display:block; color:var(--muted); font-size:10.5px; }',
    '.handoff-number b { display:block; font-size:20px; font-variant-numeric:tabular-nums; }',
    '.handoff-number.to { text-align:right; }',
    '.handoff-arrow { text-align:center; color:var(--muted); font-size:18px; }',
    '.gap-total { display:flex; justify-content:space-between; align-items:center; padding:9px 12px;',
    '  border-top:1px solid var(--line); font-size:12px; }',
    '.gap-total b { font-size:15px; font-variant-numeric:tabular-nums; }',
    '.snapshot-section-label { margin:13px 1px 5px; }',
    '.snapshot-movers { border-top:1px solid var(--line); }',
    '.snapshot-mover { display:grid; grid-template-columns:minmax(0,1fr) auto 70px; gap:8px;',
    '  align-items:center; min-height:42px; padding:6px 2px; border-bottom:1px solid var(--line); font-size:12px; }',
    '.snapshot-mover:last-child { border-bottom:0; }',
    '.snapshot-mover .name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:700; }',
    '.snapshot-mover .fromto { color:var(--muted); font-variant-numeric:tabular-nums; }',
    '.snapshot-mover .delta { text-align:right; font-weight:750; font-variant-numeric:tabular-nums; }',
    '.snapshot-mover .up, .gap-total .up, .projection-kpis .up { color:var(--bad-ink); }',
    '.snapshot-mover .down, .gap-total .down, .projection-kpis .down { color:var(--good-ink); }',
    '.snapshot-mover .flat, .gap-total .flat, .projection-kpis .flat { color:var(--ok-ink); }',
    '.projection-kpis { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:7px; margin-bottom:10px; }',
    '.projection-kpi { border:1px solid var(--line); border-radius:9px; padding:8px 9px; min-width:0; background:var(--bg); }',
    '.projection-kpi span { display:block; color:var(--muted); font-size:10px; white-space:nowrap; }',
    '.projection-kpi b { display:block; margin-top:2px; font-size:16px; font-variant-numeric:tabular-nums; }',
    '.snapshot-chart { border:1px solid var(--line); border-radius:10px; padding:8px; background:var(--bg); }',
    '.snapshot-chart svg { display:block; width:100%; height:150px; }',
    '.snapshot-chart-legend { display:flex; justify-content:center; gap:12px; flex-wrap:wrap;',
    '  color:var(--muted); font-size:10px; margin-top:2px; }',
    '.snapshot-chart-legend span { display:inline-flex; align-items:center; gap:4px; }',
    '.snapshot-chart-legend i { width:7px; height:7px; border-radius:50%; display:inline-block; }',
    '.forecast-card { margin-top:10px; }',
    '.forecast-trend { margin:10px 0 0; }',
    '.forecast-target { padding:0 12px 8px; color:var(--muted); font-size:12px; }',
    '.forecast-baseline { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:7px; padding:0 12px 9px; }',
    '.forecast-baseline-item { border:1px solid var(--line); border-radius:8px; padding:7px 8px; background:var(--bg); min-width:0; }',
    '.forecast-baseline-item span { display:block; color:var(--muted); font-size:10px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
    '.forecast-baseline-item b { display:block; margin-top:2px; font-size:14px; font-variant-numeric:tabular-nums; }',
    '.forecast-baseline-item.result { grid-column:span 2; }',
    '.forecast-card .projection-kpis { padding:0 12px; }',
    // Inside the bordered card the movers line up with its 12px inset, not the card edge.
    '.forecast-card .snapshot-section-label { margin:12px 12px 5px; }',
    '.forecast-card .snapshot-mover { padding:6px 12px; }',
    '.count-forecast-grid { grid-template-columns:repeat(4,minmax(0,1fr)); }',
    '.forecast-ops { margin:1px 12px 9px; padding:8px 9px; border:1px solid var(--line); border-radius:9px; background:var(--head-bg); }',
    '.forecast-ops-head { display:flex; justify-content:space-between; gap:8px; align-items:baseline; margin-bottom:5px; }',
    '.forecast-ops-head span { color:var(--muted); font-size:10px; font-weight:750; text-transform:uppercase; letter-spacing:.04em; }',
    '.forecast-ops-head b { font-size:13px; }',
    '.forecast-ops-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px; }',
    '.forecast-ops-grid span { display:block; color:var(--muted); font-size:9px; }',
    '.forecast-ops-grid b { display:block; font-size:12px; margin-top:1px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.trend-ops-target { margin-top:0; border-top:1px solid var(--line); border-radius:0 0 9px 9px; }',
    '.trend-ops-target .snapshot-section-label { margin:10px 0 5px; padding:0; }',
    '.trend-ops-pace-grid { padding:0 12px 8px; }',
    '.trend-ops-pace-grid .projection-kpi { position:relative; }',
    '.trend-ops-pace-grid .pace-note { display:block; margin-top:3px; font-size:9px; font-weight:650; font-variant-numeric:tabular-nums; }',
    '.trend-ops-pace-grid .pace-note.on { color:var(--good-ink); }',
    '.trend-ops-pace-grid .pace-note.behind { color:var(--bad-ink); }',
    '.trend-ops-pace-grid .pace-note.pending { color:var(--muted); }',
    '.trend-ops-note { margin:0; padding:0 12px 10px; color:var(--muted); font-size:10px; line-height:1.35; }',
    '.forecast-meta { padding:9px 12px; border-top:1px solid var(--line); color:var(--muted); font-size:11px; }',
    '.standings { margin:10px 0 14px; border:1px solid var(--line); border-radius:10px; overflow:hidden; background:var(--bg); }',
    '.standings-head { display:flex; justify-content:space-between; align-items:center; gap:8px; padding:10px 11px 5px; flex-wrap:wrap; }',
    '.standings-head h3 { margin:0; font-size:14px; }',
    '.standings-controls { display:flex; align-items:center; gap:5px; flex-wrap:wrap; max-width:100%; }',
    '.standings-controls select, .standings-controls input { min-width:0; max-width:132px; padding:4px 5px; border:1px solid var(--line); border-radius:6px; background:var(--card); color:var(--ink); font-size:11px; }',
    '.standings-controls.standings-primary { width:100%; gap:6px; align-items:flex-end; }',
    '.rank-field { display:flex; flex-direction:column; gap:2px; min-width:0; flex:0 0 128px; color:var(--muted); font-size:9px; }',
    '.rank-field.week-field { flex-basis:172px; }',
    '.rank-field input, .rank-field select { width:100%; max-width:none; height:29px; color-scheme:var(--control-scheme); }',
    '.standings-primary .btn { height:29px; padding:4px 8px; font-size:11px; white-space:nowrap; }',
    '.standings-secondary { padding:0 8px 4px; }',
    '.standings-secondary select { max-width:160px; color-scheme:var(--control-scheme); }',
    '.history-progress-line { display:flex; align-items:center; gap:8px; } .history-progress-line p { flex:1; min-width:0; }',
    '.history-progress-line .btn { padding:5px 8px; font-size:11px; }',
    '.history-controls { display:flex; gap:6px; align-items:center; flex-wrap:wrap; margin:8px 0; }',
    '.history-controls label { color:var(--muted); font-size:11px; }',
    '.history-controls input, .history-controls select { min-width:0; max-width:148px; background:var(--card); color:var(--ink); border:1px solid var(--line); border-radius:6px; padding:6px; font:inherit; font-size:11px; color-scheme:var(--control-scheme); }',
    '.history-controls select { max-width:160px; font-size:11px; padding:6px; }',
    '.history-controls .history-picker { display:inline-flex; align-items:center; gap:5px; min-width:0; }',
    '.history-controls .btn { font-size:11px; padding:7px 9px; }',
    '.history-progress { padding:9px 10px; border:1px solid var(--line); border-radius:8px; background:var(--head-bg); margin:8px 0; }',
    '.history-progress progress { width:100%; height:6px; accent-color:var(--accent); display:block; margin-top:7px; }',
    '.history-progress p { margin:0; color:var(--muted); font-size:11px; line-height:1.4; overflow-wrap:anywhere; }',
    '.standings-note { margin:0; padding:3px 11px 9px; color:var(--muted); font-size:10.5px; line-height:1.4; }',
    '.standing-row { border-top:1px solid var(--line); padding:10px 11px; }',
    '.standing-top { display:flex; align-items:center; gap:8px; }',
    '.standing-open { width:100%; border:0; padding:0; background:transparent; color:inherit; text-align:left; font:inherit; cursor:pointer; }',
    '.standing-open:hover .standing-name, .standing-open:focus-visible .standing-name { color:var(--accent); }',
    '.standing-open:disabled { cursor:default; }',
    '.standing-metrics { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:6px; margin:8px 0; }',
    '.standing-metrics > div { background:var(--head-bg); padding:7px; border-radius:7px; min-width:0; }',
    '.standing-metrics span { display:block; color:var(--muted); font-size:10px; }',
    '.standing-metrics b { display:block; font-size:15px; margin-top:3px; font-variant-numeric:tabular-nums; }',
    '.building-standings { padding:0 11px 10px; } .building-standings h4 { font-size:12px; margin:1px 0 5px; }',
    '.standings-leaders { display:grid; gap:5px; margin-top:8px; font-size:11px; line-height:1.4; }',
    '.standing-rank { display:flex; align-items:center; justify-content:center; flex:none; width:28px; height:28px; border-radius:8px; background:var(--head-bg); font-size:13px; font-weight:800; }',
    '.standing-row[data-place="1"] .standing-rank { background:var(--good-bg); color:var(--good-ink); }',
    '.standing-row[data-place="4"] .standing-rank { background:var(--bad-bg); color:var(--bad-ink); }',
    '.standing-name { flex:1; font-size:13px; }',
    '.standing-result { text-align:right; font-size:15px; font-weight:800; font-variant-numeric:tabular-nums; }',
    '.standing-result small { display:block; color:var(--muted); font-size:10px; font-weight:500; }',
    '.standing-row .cleared { color:var(--good-ink); } .standing-row .added { color:var(--bad-ink); }',
    '.standing-counts, .standing-sample { margin-top:5px; font-size:10.5px; color:var(--muted); line-height:1.4; }',
    '.standing-drivers { display:grid; gap:3px; margin-top:7px; font-size:11px; line-height:1.4; }',
    '.standing-drivers b { font-weight:650; }',
    '.standing-detail { margin-top:7px; } .standing-detail summary { cursor:pointer; font-size:10.5px; color:var(--accent); }',
    '.standing-detail .tablewrap { margin-top:7px; } .standing-detail table { font-size:11px; color:var(--ink); }',
    '.standing-detail td, .standing-detail th { padding:5px 6px; }',
    /* Compact Rank overview; container queries follow the floating window, not the browser. */
    '#rankPage { container-type:inline-size; padding:8px 10px; }',
    '#rankPage .page-head { position:relative; align-items:center; flex-wrap:wrap; } #rankPage h2 { font-size:16px; }',
    '#historyTools { font-size:11px; margin:0; } #historyTools > summary { color:var(--accent); cursor:pointer; padding:5px 8px; border:1px solid var(--line); border-radius:7px; }',
    '#historyTools[open] { width:100%; } #historyTools[open] > summary { position:absolute; top:0; right:0; width:max-content; }',
    '#rankPage .history-note { padding:0 0 5px; font-size:10px; }',
    '#rankPage .history-progress { margin:6px 0; padding:6px 8px; }',
    '#rankPage .standings { margin:6px 0 0; }',
    '#rankPage .standings-head { padding:6px 8px; } #rankPage .standings-head h3 { display:none; }',
    '#rankPage .standings-note { font-size:10px; padding:0 8px 5px; }',
    '#rankPage .building-standings { padding:4px 8px 6px; border-top:1px solid var(--line); }',
    '#rankPage .building-standings h4 { font-size:10px; margin:0; color:var(--muted); }',
    '#rankPage .building-standings .standing-metrics { margin:3px 0; gap:5px; }',
    '#rankPage .building-standings .standing-metrics > div { padding:4px 6px; }',
    '#rankPage .building-standings .standing-metrics span { font-size:9px; }',
    '#rankPage .building-standings .standing-metrics b { font-size:14px; margin-top:0; }',
    '#rankPage .building-standings .standing-sample { margin-top:2px; font-size:9px; }',
    '#rankPage .standings-leaders { display:flex; gap:4px 12px; flex-wrap:wrap; margin-top:3px; font-size:9px; }',
    '#standingsRows { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:7px; padding:7px 8px; }',
    '#standingsRows .standing-row { border:1px solid var(--line); border-radius:9px; padding:0; min-width:0; background:var(--card); overflow:hidden; }',
    '#standingsRows .standing-open { display:block; padding:8px; height:100%; }',
    '#standingsRows .standing-open:hover, #standingsRows .standing-open:focus-visible { background:var(--head-bg); outline:2px solid var(--accent); outline-offset:-2px; }',
    '#standingsRows .standing-top { gap:6px; } #standingsRows .standing-name { font-size:12px; }',
    '#standingsRows .standing-rank { width:22px; height:22px; font-size:11px; border-radius:6px; }',
    '#standingsRows .standing-row[data-place="1"] .standing-rank { background:#d2b355; color:#241b04; }',
    '#standingsRows .standing-row[data-place="2"] .standing-rank { background:#b7c0cd; color:#18212e; }',
    '#standingsRows .standing-row[data-place="3"] .standing-rank { background:#bd916e; color:#251509; }',
    '#standingsRows .standing-result { display:block; text-align:left; font-size:18px; margin:3px 0; line-height:1.1; }',
    '#standingsRows .standing-result small { display:inline; font-size:9px; margin-left:5px; }',
    '#standingsRows .standing-counts, #standingsRows .standing-sample { display:block; font-size:9.5px; line-height:1.3; margin-top:3px; }',
    '#standingsRows .standing-drivers { display:grid; font-size:10px; line-height:1.3; margin-top:4px; gap:2px; }',
    '#standingsRows .standing-drivers > span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }',
    '.standing-view-link { display:block; color:var(--accent); font-size:9px; margin-top:4px; }',
    '.podium { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:5px; align-items:end; padding:5px 8px 0; }',
    '.podium-place { border:1px solid var(--line); border-radius:7px 7px 0 0; padding:5px; min-width:0; text-align:center; }',
    '.podium-place[data-place="1"] { background:#d2b355; color:#241b04; min-height:78px; }',
    '.podium-place[data-place="2"] { background:#b7c0cd; color:#18212e; min-height:63px; }',
    '.podium-place[data-place="3"] { background:#bd916e; color:#251509; min-height:54px; }',
    '.podium-place[data-empty="true"] { background:var(--head-bg); color:var(--muted); }',
    '.podium-place > b { display:block; font-size:15px; line-height:1.2; }',
    '.podium-place > small { font-size:9px; }',
    '.podium-member { display:block; width:100%; border:0; background:transparent; color:inherit; cursor:pointer; font:inherit; font-size:10px; padding:2px 0; border-radius:3px; }',
    '.podium-member:focus-visible { outline:2px solid var(--accent); } .podium-member:hover { background:rgba(255,255,255,.15); }',
    '.podium-member strong, .podium-member span { display:block; } .podium-member span { font-size:9px; }',
    '.podium-empty { color:var(--muted); font-size:10px; margin:5px 8px; }',
    '.generation-context { margin:6px 8px 0; font-size:11px; color:var(--muted); }',
    '.generation-context[data-impact="growth"] { color:var(--bad-ink); font-weight:700; }',
    '.standing-why { display:block; margin-top:5px; padding:5px 6px; border-radius:5px; background:var(--head-bg); font-size:10px; line-height:1.4; color:var(--ink); }',
    '#shiftStandings[data-rank-by="generated"] [data-place="1"] { --rank-ink:var(--bad-ink); --rank-bg:var(--bad-bg); }',
    '#shiftStandings[data-rank-by="generated"] [data-place="2"] { --rank-ink:var(--warn-ink); --rank-bg:var(--warn-bg); }',
    '#shiftStandings[data-rank-by="generated"] [data-place="3"] { --rank-ink:var(--ok-ink); --rank-bg:var(--ok-bg); }',
    '#shiftStandings[data-rank-by="generated"] [data-place="4"] { --rank-ink:var(--good-ink); --rank-bg:var(--good-bg); }',
    '#shiftStandings[data-rank-by="generated"] #standingsRows .standing-row[data-place]:not([data-place=""]) { border-color:var(--rank-ink); box-shadow:inset 3px 0 0 var(--rank-ink); }',
    '#shiftStandings[data-rank-by="generated"] #standingsRows .standing-rank { background:var(--rank-bg,var(--head-bg)); color:var(--rank-ink,var(--muted)); }',
    '#shiftStandings[data-rank-by="generated"] .podium-place[data-empty="false"] { background:var(--rank-bg); color:var(--rank-ink); border-color:var(--rank-ink); }',
    '#shiftStandings[data-rank-by="generated"] .podium-place[data-empty="true"] { background:var(--head-bg); color:var(--muted); }',
    '#shiftStandings[data-rank-by="generated"] .standings-leader-generated[data-impact="growth"] { color:var(--bad-ink); }',
    '#standingsDetail { padding:8px; } #standingsDetail h3 { margin:8px 0; font-size:15px; }',
    '#standingsDetail .tablewrap { margin-top:8px; } #standingsDetail table { font-size:11px; color:var(--ink); }',
    '#standingsDetail th, #standingsDetail td { padding:5px; }',
    '#standingsDetail .cleared { color:var(--good-ink); } #standingsDetail .added { color:var(--bad-ink); }',
    '#rankDashboard, #rankShare { padding:12px; }',
    '.rank-section-title { display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin:4px 0 10px; }',
    '.rank-section-title h3 { margin:0; font-size:15px; } .rank-section-title small { color:var(--muted); }',
    '.rank-hero { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:9px; }',
    '.rank-hero-card { border:1px solid var(--line); border-radius:10px; background:var(--head-bg); padding:12px; min-width:0; }',
    '.rank-hero-card[data-tone="good"] { box-shadow:inset 3px 0 0 var(--good-ink); }',
    '.rank-hero-card[data-tone="bad"] { box-shadow:inset 3px 0 0 var(--bad-ink); }',
    '.rank-hero-card .rank-kicker { display:block; color:var(--muted); font-size:10px; text-transform:uppercase; letter-spacing:.08em; font-weight:750; }',
    '.rank-hero-card strong { display:block; font-size:18px; line-height:1.25; margin:7px 0 3px; }',
    '.rank-hero-card .rank-number { font-size:25px; font-weight:850; line-height:1.1; font-variant-numeric:tabular-nums; }',
    '.rank-hero-card[data-tone="good"] .rank-number { color:var(--good-ink); }',
    '.rank-hero-card[data-tone="bad"] .rank-number { color:var(--bad-ink); }',
    '.rank-hero-card small { display:block; color:var(--muted); line-height:1.4; }',
    '.rank-hero-card .rank-concern { margin-top:6px; color:var(--ink); } .rank-hero-card .rank-concern b { color:var(--muted); }',
    '.rank-analysis { display:grid; grid-template-columns:minmax(0,1.5fr) minmax(240px,1fr); gap:10px; margin:12px 0; }',
    '.rank-panel { border:1px solid var(--line); border-radius:10px; background:var(--card); padding:12px; min-width:0; }',
    '.rank-panel h4 { margin:0 0 4px; font-size:12px; } .rank-panel p { color:var(--muted); font-size:10px; margin:0 0 8px; }',
    '.rank-axis { display:grid; gap:7px; margin-top:10px; }',
    '.rank-axis-row { display:grid; grid-template-columns:75px minmax(0,1fr) 82px; gap:7px; align-items:center; font-size:10px; }',
    '.rank-axis-track { height:13px; background:linear-gradient(to right,var(--head-bg) 49.6%,var(--line) 49.6%,var(--line) 50.4%,var(--head-bg) 50.4%); border-radius:4px; overflow:hidden; position:relative; }',
    '.rank-axis-bar { position:absolute; height:100%; min-width:2px; border-radius:3px; }',
    '.rank-axis-bar[data-side="good"] { left:50%; background:var(--good-ink); }',
    '.rank-axis-bar[data-side="bad"] { right:50%; background:var(--bad-ink); }',
    '.rank-axis-value { text-align:right; font-weight:750; font-variant-numeric:tabular-nums; }',
    '.rank-month-select { display:flex; align-items:center; gap:7px; flex-wrap:wrap; margin:0 0 8px; font-size:11px; }',
    '.rank-month-select select { padding:5px 7px; color:var(--ink); background:var(--head-bg); border:1px solid var(--line); border-radius:6px; }',
    '.rank-month-row { display:grid; grid-template-columns:75px minmax(0,1fr) 72px; gap:7px; align-items:center; margin:5px 0; font-size:10px; }',
    '.rank-month-track { background:var(--head-bg); height:7px; border-radius:5px; overflow:hidden; }',
    '.rank-month-fill { display:block; height:100%; background:var(--accent); border-radius:5px; }',
    '#rankCrewRows { display:grid; gap:6px; }',
    '.rank-crew-open { display:grid; width:100%; grid-template-columns:25px minmax(90px,1fr) repeat(3,minmax(70px,1fr)) 28px; gap:7px; align-items:center; text-align:left; padding:10px; background:var(--card); color:var(--ink); border:1px solid var(--line); border-radius:8px; cursor:pointer; font:inherit; }',
    '.rank-crew-open:hover, .rank-crew-open:focus-visible { outline:2px solid var(--accent); }',
    '.rank-crew-open:disabled { opacity:.62; cursor:default; }',
    '.rank-crew-open b { font-size:12px; } .rank-crew-open span { font-size:11px; } .rank-crew-open small { display:block; color:var(--muted); font-size:9px; }',
    '.rank-crew-open .rank-pos { color:var(--muted); font-weight:800; } .rank-crew-open .rank-net[data-impact="good"] { color:var(--good-ink); }',
    '.rank-crew-open .rank-net[data-impact="bad"] { color:var(--bad-ink); }',
    '#rankShare { border-top:1px solid var(--line); background:var(--head-bg); }',
    '.rank-share-intro { color:var(--muted); font-size:11px; margin:0 0 10px; }',
    '#rankShareCard { background:var(--card); border:1px solid var(--line); border-radius:11px; padding:15px; max-width:760px; }',
    '.rank-share-brand { color:var(--accent); text-transform:uppercase; letter-spacing:.1em; font-size:10px; font-weight:800; }',
    '#rankShareCard h4 { font-size:18px; margin:6px 0; }',
    '.rank-share-stats { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px; margin:10px 0; }',
    '.rank-share-stats div { background:var(--head-bg); border-radius:7px; padding:9px; font-size:11px; }',
    '.rank-share-stats b { display:block; margin-top:4px; font-size:14px; }',
    '.rank-share-facts { display:grid; gap:5px; font-size:11px; line-height:1.4; }',
    '.rank-share-facts b { color:var(--muted); }',
    '.rank-share-note { color:var(--muted); font-size:9px; margin:10px 0 0; }',
    '.rank-share-actions { display:flex; gap:7px; margin-top:10px; flex-wrap:wrap; }',
    '#rankClassicDetails { border-top:1px solid var(--line); padding-top:3px; }',
    '#rankClassicDetails > summary { cursor:pointer; color:var(--accent); font-size:11px; padding:8px 12px; }',
    '#standingsOverview:has(#rankClassicDetails[open]) #rankDashboard, #standingsOverview:has(#rankClassicDetails[open]) #rankShare { display:none; }',
    '@container (max-width:790px) { .rank-analysis { grid-template-columns:1fr; } .rank-crew-open { grid-template-columns:22px 1fr 1fr 22px; } .rank-crew-open .rank-sos, .rank-crew-open .rank-eos { display:none; } }',
    '@container (max-width:550px) { .rank-hero { grid-template-columns:1fr; } .rank-share-stats { grid-template-columns:1fr; } }',
    '@container (min-width:850px) { #standingsRows { grid-template-columns:repeat(4,minmax(0,1fr)); } .podium { max-width:650px; margin:0 auto; } }',
    /* By Day table */
    '#dayTable td.cellin { padding: 0; }',
    '#dayTable input {',
    '  width: 96px; border: 1px solid transparent; background: transparent; color: inherit;',
    '  text-align: right; font-size: 13.5px; padding: 5px 8px; border-radius: 6px;',
    '}',
    '#dayTable input:hover { border-color: var(--line); }',
    '#dayTable input:focus { outline: none; border-color: var(--accent); background: var(--bg); }',
    '#dayTable input:disabled { color: var(--ink); opacity: 1; }',
    '#dayTable input::-webkit-outer-spin-button, #dayTable input::-webkit-inner-spin-button',
    '  { -webkit-appearance: none; margin: 0; }',
    '#dayTable input[type=number] { -moz-appearance: textfield; appearance: textfield; }',
    'tr.totals td { background: var(--head-bg); font-weight: 700; }',
    'td.d-up, tr.totals td.d-up { background: var(--bad-bg); color: var(--bad-ink); font-weight: 600; }',
    'td.d-down, tr.totals td.d-down { background: var(--good-bg); color: var(--good-ink); font-weight: 600; }',
    'td.d-flat, tr.totals td.d-flat { background: var(--ok-bg); color: var(--ok-ink); font-weight: 600; }',
    '#dayTable td.cellin .indelta {',
    '  text-align: right; font-size: 11px; font-weight: 600;',
    '  padding: 0 9px 3px; min-height: 14px; line-height: 1.2;',
    '}',
    '#dayTable td.cellin .container-detail {',
    '  text-align:right; font-size:10px; font-weight:600; opacity:.82; white-space:normal;',
    '  padding:0 9px 4px; min-height:14px; line-height:1.2; max-width:190px; margin-left:auto;',
    '}',
    '#dayTable td.area-cell { padding: 0; }',
    '.area-open { display:flex; align-items:center; gap:6px; width:100%; padding:7px 12px; border:0;',
    '  background:none; color:inherit; font:inherit; text-align:left; cursor:pointer; }',
    '.area-open:hover, .area-open[aria-expanded="true"] { color:var(--accent); }',
    '.area-open:focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }',
    '.area-open .chev { color:var(--muted); font-weight:700; transition:transform .15s; }',
    '.area-open[aria-expanded="true"] .chev { transform:rotate(90deg); color:var(--accent); }',
    '#dayTable tr.area-open-row > td.area-cell { background:var(--head-bg); box-shadow:inset 3px 0 0 var(--accent); }',
    '#dayTable td.loc-detail-cell { padding:10px 12px 12px; background:var(--head-bg); text-align:left; white-space:normal; }',
    '.loc-detail-head { display:flex; flex-wrap:wrap; justify-content:space-between; align-items:baseline;',
    '  gap:4px 10px; margin-bottom:5px; font-size:12.5px; }',
    '.loc-detail-head a { color:var(--accent); font-size:11.5px; font-weight:700; }',
    '.loc-detail-note { margin:0 0 7px; color:var(--muted); font-size:11px; line-height:1.4; }',
    '.loc-detail-note b { color:var(--ink); }',
    '.loc-detail-scroll { overflow-x:auto; max-width:100%; border:1px solid var(--line); border-radius:7px; background:var(--card); }',
    '.loc-table { width:100%; border-collapse:collapse; font-size:12px; }',
    '.loc-table th, .loc-table td { padding:5px 9px; border:0; border-right:1px solid var(--line);',
    '  border-bottom:1px solid var(--line); vertical-align:top; color:var(--ink); }',
    '.loc-table th:last-child, .loc-table td:last-child { border-right:0; }',
    '.loc-table tbody tr:last-child td { border-bottom:0; }',
    '.loc-table th.text, .loc-table td.text { text-align:left; }',
    '.loc-table .lv { display:block; font-weight:700; font-variant-numeric:tabular-nums; }',
    '.loc-table .ld { display:block; font-size:10.5px; font-weight:700; font-variant-numeric:tabular-nums; }',
    '.loc-table .lc { display:block; max-width:160px; margin-left:auto; font-size:9.5px; font-weight:600;',
    '  opacity:.82; white-space:normal; }',
    '.loc-table td.move-up { color:var(--bad-ink); background:var(--bad-bg); }',
    '.loc-table td.move-down { color:var(--good-ink); background:var(--good-bg); }',
    '.loc-table td.empty { color:var(--muted); }',
    '.loc-table tr.loc-empty td { color:var(--muted); }',
    '.loc-table tr.loc-focus td:first-child { box-shadow:inset 3px 0 0 var(--bad-ink); }',
    '.loc-tag { display:inline-block; margin-left:6px; padding:1px 6px; border-radius:9px; font-size:9.5px;',
    '  font-weight:800; color:var(--bad-ink); background:var(--bad-bg); vertical-align:1px; }',
    '.loc-share { min-width:72px; }',
    '.loc-share-bar { display:block; height:5px; margin-top:4px; border-radius:3px; background:var(--line); overflow:hidden; }',
    '.loc-share-bar i { display:block; height:100%; background:var(--accent); }',
    '.loc-detail-foot { margin:6px 0 0; font-size:10.5px; }',
    '#dayTable td.coltotal .sv { display: block; }',
    '#dayTable td.coltotal .sd { display: block; font-size: 11px; line-height: 1.25; }',
    'td.rmcell { border-left: none; width: 30px; text-align: center; }',
    '.rmbtn { border: none; background: none; color: var(--muted); cursor: pointer;',
    '  font-size: 15px; padding: 2px 6px; border-radius: 5px; }',
    '.rmbtn:hover { color: #c33; background: var(--head-bg); }',
    /* chart */
    '.chartwrap { display: flex; gap: 22px; align-items: flex-start; flex-wrap: wrap; }',
    '.chartbox { flex: 1 1 640px; min-width: 320px; }',
    '.chartlegend { flex: 0 0 248px; display: flex; flex-direction: column; gap: 10px;',
    '  font-size: 13px; padding: 14px; border: 1px solid var(--line); border-radius: 12px; background: var(--card); }',
    '.chartlegend .entry { display: flex; align-items: flex-start; gap: 8px; line-height: 1.35;',
    '  cursor: pointer; border-radius: 6px; padding: 4px 6px; margin: -4px -6px; }',
    '.chartlegend .entry i { width: 12px; height: 12px; border-radius: 3px; display: inline-block;',
    '  flex: none; margin-top: 3px; }',
    '.chartlegend .entry small { color: var(--muted); }',
    '.chartlegend .entry:hover { background: var(--head-bg); }',
    '.chartlegend .entry.dim { opacity: .38; }',
    '.chartlegend .entry.sel { background: var(--head-bg); }',
    '.chartlegend .legend-head { font-size: 11.5px; color: var(--muted); margin-bottom: 2px; }',
    '.legend-reset { color: var(--accent); cursor: pointer; text-decoration: underline; }',
    /* trend chips */
    '.chip { background: rgba(255,255,255,.14); border-radius: 4px; padding: 2px 8px; white-space: nowrap; }',
    '.chip.up { background: var(--bad-bg); color: var(--bad-ink); }',
    '.chip.down { background: var(--good-bg); color: var(--good-ink); }',
    '.chip.flat { background: var(--ok-bg); color: var(--ok-ink); }',
    /* kpis */
    '.kpi { background: var(--head-bg); border-radius: 8px; padding: 8px 14px; }',
    '.kpi b { display: block; font-size: 19px; line-height: 1.2; }',
    '.kpi span { color: var(--muted); font-size: 12px; }',
    '.summary-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));',
    '  gap: 10px; margin: 12px 0 16px; }',
    '.summary-strip .kpi { border: 1px solid var(--line); background: var(--card); min-height: 66px; }',
    '.summary-strip .kpi.hot { background: var(--bad-bg); color: var(--bad-ink); border-color: transparent; }',
    '.summary-strip .kpi.good { background: var(--good-bg); color: var(--good-ink); border-color: transparent; }',
    '.summary-strip .kpi.neutral { background: var(--head-bg); }',
    '.summary-strip .kpi span { color: inherit; opacity: .72; }',
    '.empty-state { border: 1px dashed var(--line); background: var(--bg); border-radius: 10px;',
    '  padding: 10px 12px; color: var(--muted); margin: 8px 0 12px; font-size: 13px; }',
    '.empty-state b { color: var(--ink); }',
    /* share */
    '.sharebox { border: 2px dashed var(--line); border-radius: 12px; padding: 14px 16px;',
    '  margin: 0 0 18px; background: var(--bg); }',
    '.sharebox.drag { border-color: var(--accent); background: var(--head-bg); }',
    '.share-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; align-items: center; }',
    '.share-status { font-size: 13px; }',
    '.share-status.ok { color: var(--good-ink); font-weight: 600; }',
    '.share-status.warn { color: var(--warn-ink); font-weight: 600; }',
    '.share-status.bad { color: var(--bad-ink); font-weight: 600; }',
    '.ro-banner { background: var(--ok-bg); color: var(--ok-ink); border-radius: 10px;',
    '  padding: 10px 14px; margin: 0 0 16px; font-size: 13.5px; font-weight: 600;',
    '  display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }',
    '.ro-banner .btn { background: var(--card); }',
    /* shift handoff */
    '.integrity-kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(125px,1fr)); gap:8px; margin:9px 0 14px; }',
    '.integrity-kpi { border:1px solid var(--line); background:var(--card); border-radius:8px; padding:9px; min-width:0; }',
    '.integrity-kpi small { display:block; color:var(--muted); font-size:10px; }',
    '.integrity-kpi b { display:block; font-size:16px; margin-top:3px; overflow-wrap:anywhere; }',
    '.integrity-section { border:1px solid var(--line); background:var(--card); border-radius:9px; padding:10px; margin:10px 0; }',
    '.integrity-section h3 { margin:0 0 7px; font-size:14px; }',
    '.integrity-section p { margin:5px 0; font-size:12px; }',
    '.integrity-controls { display:flex; flex-wrap:wrap; gap:7px; align-items:end; }',
    '.integrity-controls label { display:flex; flex-direction:column; gap:2px; color:var(--muted); font-size:10px; min-width:95px; flex:1; }',
    '.integrity-controls input, .integrity-controls select, .integrity-controls textarea { width:100%; box-sizing:border-box; background:var(--bg); color:var(--ink); border:1px solid var(--line); border-radius:5px; padding:6px; font:inherit; font-size:12px; }',
    '.integrity-controls textarea { min-height:48px; }',
    '.integrity-status { font-weight:700; } .integrity-status.CRITICAL { color:var(--bad-ink); }',
    '.integrity-status.UNRESOLVED { color:var(--warn-ink); } .integrity-status.RECONCILED { color:var(--good-ink); }',
    '.integrity-timeline button { width:100%; text-align:left; background:transparent; color:var(--ink); border:0; padding:5px; cursor:pointer; }',
    '.integrity-chart { width:100%; height:130px; background:var(--head-bg); border-radius:7px; margin:7px 0; }',
    '.integrity-chart circle { cursor:pointer; fill:var(--accent); }',
    '#integrityPage { container-type:inline-size; }',
    '.integrity-hero { display:grid; grid-template-columns:minmax(0,1.2fr) minmax(0,1.3fr) minmax(0,1fr); gap:14px; align-items:center; border:1px solid var(--line); background:var(--card); border-radius:9px; padding:12px; margin:9px 0; }',
    '.integrity-hero-main small, .integrity-hero-main span { display:block; color:var(--muted); font-size:12px; }',
    '.integrity-hero-main b { display:block; font-size:30px; line-height:1.15; font-variant-numeric:tabular-nums; }',
    '.integrity-hero .handoff-flow { margin:0; }',
    '.integrity-verdict { text-align:right; } .integrity-verdict small { display:block; margin-top:5px; color:var(--muted); font-size:11px; }',
    '.integrity-chip { display:inline-block; padding:4px 10px; border-radius:999px; font-size:12px; font-weight:750; background:var(--head-bg); color:var(--ink); }',
    '.integrity-chip.CRITICAL { background:var(--bad-bg); color:var(--bad-ink); } .integrity-chip.UNRESOLVED { background:var(--warn-bg); color:var(--warn-ink); }',
    '.integrity-chip.REVIEW { background:var(--ok-bg); color:var(--ok-ink); } .integrity-chip.RECONCILED { background:var(--good-bg); color:var(--good-ink); }',
    // Change colors are a warm/cool pair checked for color-vision separation in both themes.
    '.integrity-change { --gap-up:#971f1f; --gap-down:#2563eb; }',
    '.wrap[data-theme="dark"] .integrity-change { --gap-up:#d65f5f; --gap-down:#5a8ff0; }',
    '@media (prefers-color-scheme: dark) { .wrap[data-theme="system"] .integrity-change { --gap-up:#d65f5f; --gap-down:#5a8ff0; } }',
    '.integrity-area-row, .integrity-area-head { display:grid; grid-template-columns:minmax(90px,150px) minmax(100px,140px) minmax(0,1fr) 62px 40px; gap:10px; align-items:center; font-size:12px; }',
    '.integrity-area-head { color:var(--muted); font-size:10.5px; padding-bottom:4px; }',
    '.integrity-area-row { padding:6px 0; border-top:1px solid var(--line); } .integrity-area-row:hover { background:var(--head-bg); }',
    '.integrity-area-row .counts, .integrity-area-row .share, .integrity-area-head .counts, .integrity-area-head .share, .integrity-area-head .delta { text-align:right; font-variant-numeric:tabular-nums; }',
    '.integrity-area-row .counts, .integrity-area-row .share { color:var(--muted); }',
    '.integrity-area-row .delta { text-align:right; font-weight:700; font-variant-numeric:tabular-nums; }',
    '.integrity-area-row .track { position:relative; height:14px; }',
    '.integrity-area-row .track::before { content:""; position:absolute; left:var(--zero); top:0; bottom:0; width:1px; background:var(--muted); opacity:.55; }',
    '.integrity-area-row .bar { position:absolute; top:3px; height:8px; min-width:2px; }',
    '.integrity-area-row[data-direction="up"] .bar { left:var(--zero); background:var(--gap-up); border-radius:0 4px 4px 0; }',
    '.integrity-area-row[data-direction="down"] .bar { right:calc(100% - var(--zero)); background:var(--gap-down); border-radius:4px 0 0 4px; }',
    '.integrity-area-row[data-direction="flat"] .bar { display:none; }',
    '.track-key { display:flex; justify-content:space-between; gap:8px; } .track-key span { display:inline-flex; align-items:center; gap:5px; }',
    '.track-key i { width:8px; height:8px; border-radius:2px; display:inline-block; } .track-key i.up { background:var(--gap-up); } .track-key i.down { background:var(--gap-down); }',
    '.integrity-steps { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin:4px 0 8px; }',
    '.integrity-step { border:1px solid var(--line); border-radius:8px; padding:7px 10px; background:var(--bg); min-width:0; }',
    '.integrity-step small { display:block; color:var(--muted); font-size:10px; } .integrity-step b { display:block; font-size:15px; font-variant-numeric:tabular-nums; }',
    '.integrity-step.result { border-color:var(--accent); } .integrity-op { color:var(--muted); font-size:13px; }',
    'details.integrity-section > summary { cursor:pointer; color:var(--accent); font-size:12px; }',
    '@container (max-width:680px) { .integrity-hero { grid-template-columns:1fr; } .integrity-verdict { text-align:left; }',
    '  .integrity-area-row, .integrity-area-head { grid-template-columns:minmax(80px,120px) minmax(0,1fr) 62px; } .integrity-area-row .counts, .integrity-area-row .share, .integrity-area-head .counts, .integrity-area-head .share { display:none; } }',
    '.integrity-explorer-chart { height:170px !important; }',
    '.integrity-explorer-chart text { fill:var(--muted); font-size:10px; }',
    '.handoff { border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px;',
    '  margin: 0 0 14px; background: var(--card); }',
    '.handoff-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap;',
    '  font-weight: 700; font-size: 14.5px; margin: 0 0 2px; }',
    '.handoff-head .chip { font-size: 12.5px; padding: 3px 9px; }',
    '.handoff .gapline { color: var(--muted); font-size: 12.5px; margin: 0 0 10px; }',
    '.handoff .gapline b { color: var(--ink); }',
    '.handoff .arrow { color: var(--muted); font-weight: 400; }',
    '.readonly .hide-ro { display: none !important; }',
    'code { background: var(--head-bg); border-radius: 4px; padding: 1px 5px; font-size: .92em; }',
    /* Color themes: the menu, then what a Destiny palette changes beyond the colors that
       paletteCss() sets. Classic has no data-palette, so none of the [data-palette] rules apply to it. */
    '.window-ctl { position:relative; }',
    '.palette-btn svg { display:block; width:17px; height:17px; margin:auto; }',
    '.palette-menu { position:absolute; top:calc(100% + 6px); right:0; z-index:20; width:190px; padding:5px;',
    '  background:var(--card); color:var(--ink); border:1px solid var(--line); border-radius:10px;',
    '  box-shadow:0 12px 30px rgba(15,23,42,.28); cursor:auto; }',
    '.palette-head { margin:3px 7px 5px; color:var(--muted); font-size:10.5px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; }',
    '.palette-sep { height:1px; margin:4px 3px; background:var(--line); }',
    '.top .palette-item { appearance:none; display:flex; align-items:center; gap:9px; width:100%; padding:5px 7px;',
    '  border:0; border-radius:7px; background:transparent; color:var(--ink); font:inherit; font-size:12.5px;',
    '  font-weight:600; text-align:left; cursor:pointer; }',
    '.palette-item:hover, .palette-item:focus-visible { background:var(--head-bg); outline:0; }',
    '.palette-item:focus-visible { box-shadow:inset 0 0 0 2px var(--accent); }',
    '.palette-item[aria-checked="true"] { color:var(--accent); font-weight:750; }',
    '.palette-item[aria-checked="true"]::after { content:"✓"; margin-left:auto; }',
    '.palette-swatch { display:inline-flex; align-items:center; justify-content:center; flex:none; width:34px; height:22px;',
    '  border:1px solid var(--line); border-radius:6px; background:var(--swatch); color:var(--swatch-ink); }',
    '.palette-swatch svg { width:14px; height:14px; }',
    '.wrap[data-minimized="true"] .palette-menu { display:none; }',
    /* Destiny palettes also bring FC+\'s type: a technical UI face and a Futura-like display face. */
    '.wrap[data-palette] { font-family:"Neue Haas Grotesk Text Pro", Bahnschrift, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }',
    '.wrap[data-palette] :is(h1, h2, h3, h4) { font-family:"Futura PT", Futura, "Century Gothic", "Tw Cen MT", Arial, sans-serif; letter-spacing:.035em; }',
    /* MET keeps its red header in every palette. */
    '.wrap[data-palette]:not([data-met="true"]) .top { background:var(--head-grad); }',
    '.wrap[data-palette]:not([data-met="true"]) :is(.top h1, .top .sub, .topctl label) { color:var(--title); }',
    // Pull live tracks its state; Pull month and Pull quarter have none and are always idle.
    '.wrap[data-palette] .live-pull-btn:is([data-state="idle"], :not([data-state])) { background:linear-gradient(110deg,var(--accent-fill),var(--accent-fill-hi));',
    '  border-color:var(--accent-fill); color:var(--on-accent); }',
    '.wrap[data-palette] .collapse-btn { background:var(--head-grad); border-color:var(--line); color:var(--title); }',
    '.wrap[data-palette] .collapse-btn:hover { border-color:var(--accent); }',
    '@media (max-width: 760px) {',
    '  .top { padding: 10px 14px; } main { padding: 14px; }',
    '  .summary-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }',
    '  .ops-controls { grid-template-columns:repeat(2,minmax(0,1fr)); }',
    '}'
  ].join('\n');

  var MARKUP = [
    '<div class="wrap" id="wrap" data-theme="system" data-page="counts" data-compact="false" data-counts-collapsed="false" data-minimized="false">',
    '  <div class="top">',
    '    <div class="top-bar">',
    '      <h1 id="brandTitle">PILES — BY DAY</h1>',
    '      <div class="header-clock" id="headerClock" role="timer" aria-label="Time remaining until EOS"><span id="clockCutoffLabel">EOS</span><b id="opsTimeRemaining">--</b><small class="sr-only" id="opsTimerMeta"></small></div>',
    '      <div class="window-ctl">',
    '        <button type="button" class="btn theme-btn window-btn palette-btn" id="paletteToggle" aria-haspopup="menu" aria-expanded="false" aria-controls="paletteMenu" title="Color theme" aria-label="Color theme"></button>',
    '        <button type="button" class="btn theme-btn window-btn" id="themeToggle" title="Switch light and dark mode" aria-label="Switch light and dark mode">◐</button>',
    '        <button type="button" class="btn window-btn" id="minimizePanel" title="Minimize window" aria-label="Minimize window">&minus;</button>',
    '        <button type="button" class="btn window-btn" id="closePanel" title="Close (Esc)" aria-label="Close window">&times;</button>',
    '        <div class="palette-menu" id="paletteMenu" role="menu" aria-label="Color theme" hidden></div>',
    '      </div>',
    '    </div>',
    '    <div class="top-row">',
    '      <p class="sub" id="brandSub"></p>',
    '      <div class="topctl">',
    '        <label>Site <select id="cfgSite" title="Labels the title and shared snapshots"></select></label>',
    '        <label>Shift <select id="shiftCode"></select></label>',
    '        <button type="button" class="btn live-pull-btn hide-ro" id="livePull" data-state="idle" title="Pull current shift counts live" aria-label="Pull current shift counts live">&#8635; Pull live</button>',
    '        <button type="button" class="btn header-met-btn hide-ro" id="headerMetToggle" aria-pressed="false" title="Extend this shift\'s EOS by one hour" aria-label="Toggle MET for this shift">MET: Off</button>',
    '      </div>',
    '    </div>',
    '  </div>',
    '  <main>',
    '    <div id="roBanner" class="ro-banner" hidden></div>',
    '    <nav class="page-tabs" id="pageTabs" role="tablist" aria-label="Piles views">',
    '      <button type="button" class="page-tab active" data-page="counts" role="tab" aria-selected="true">Counts</button>',
    '      <button type="button" class="page-tab" data-page="handoff" role="tab" aria-selected="false">Shift Handoff</button>',
    /* @public-omit:start */
    '      <button type="button" class="page-tab" data-page="integrity" role="tab" aria-selected="false">Handoff Integrity</button>',
    /* @public-omit:end */
    '      <button type="button" class="page-tab" data-page="rank" role="tab" aria-selected="false">Rank</button>',
    '      <button type="button" class="page-tab" data-page="discrepancies" role="tab" aria-selected="false">Discrepancies</button>',
    '      <button type="button" class="page-tab" data-page="trend" role="tab" aria-selected="false">Trend &amp; Projection</button>',
    '    </nav>',
    '    <section class="app-page" id="countsPage" data-page-view="counts" data-collapsed="false">',
    '      <div class="page-head">',
    '        <h2>Piles — By Day</h2>',
    '        <button type="button" class="btn collapse-btn" id="twoOpenToggle" aria-pressed="true" title="Keep several areas expanded at once, like Count Portal, to compare their physical locations">Multi-open: on</button>',
    '        <button type="button" class="btn collapse-btn expand-toggle" id="countsCollapse" data-expand-label="counts" aria-expanded="true">Collapse counts</button>',
    '      </div>',
    '      <div id="dataHealthStrip" class="data-health warn"><span class="health-dot"></span><span>Waiting for count data</span></div>',
    '      <div id="opsPlanner" class="ops-planner" data-collapsed="true">',
    '        <button type="button" class="ops-planner-head" id="opsPlannerToggle" aria-expanded="false">',
    '          <span><b>Operations target</b><span>Set the pile goal and get staffing plus focus recommendations.</span></span>',
    '          <span class="ops-planner-state"><b id="opsPlannerSummary">Not set</b><span class="chevron" aria-hidden="true">&#8250;</span></span>',
    '        </button>',
    '        <div class="ops-planner-body" id="opsPlannerBody">',
    '        <div class="ops-controls">',
    '          <label class="ops-field">Target piles<input type="number" id="opsTarget" min="1" step="25" placeholder="e.g. 6000"></label>',
    '          <label class="ops-field">Target timing<select id="opsTiming"><option value="now">Now</option><option value="eos">Current EOS</option><option value="next">Next-shift SOS</option><option value="c1">C1</option><option value="c2">C2</option><option value="c3">C3</option><option value="c4">C4</option><option value="c5">C5</option><option value="c6">C6</option></select></label>',
    '          <label class="ops-field">OB piles / PS / hour<input type="number" id="opsThroughput" min="1" step="25" value="750"></label>',
    '          <label class="ops-field">IB piles / PS / hour<input type="number" id="opsIbThroughput" min="1" step="1" value="108"></label>',
    '        </div>',
    '        <details class="ops-area-goals" id="opsAreaGoals"><summary>Area goals &amp; PS teams</summary>',
    '          <p>Set optional pile ceilings and assign IB or OB PS to flexible areas. Jackpot includes ATAC and defaults to OB until changed.</p>',
    '          <div class="ops-area-goal-list" id="opsAreaGoalList"></div></details>',
    '        <div class="ops-actions">',
    '          <button type="button" class="btn primary hide-ro" id="applyOpsTarget">Build plan</button>',
    '          <button type="button" class="btn hide-ro" id="resetOpsTarget">Clear</button>',
    '          <button type="button" class="btn hide-ro" id="opsShiftToggle">Dayshift</button>',
    '          <button type="button" class="btn hide-ro" id="opsMetToggle" aria-pressed="false">MET: Off</button>',
    '          <button type="button" class="btn copy" id="copyOpsPlan" hidden>Copy plan</button>',
    '        </div>',
    '        <div id="opsSuggestions" class="ops-empty">Add a target to generate a shift-ready action plan.</div>',
    '        </div>',
    '      </div>',
    '      <div id="compactOverview" class="compact-overview compact-snapshot"></div>',
    '      <div class="counts-full">',
    '        <div id="daySummary" class="summary-strip"></div>',
    '        <div class="ctl">',
    '          <label>Date <input type="date" id="dayDate"></label>',
    '          <label>Counts <select id="cfgCounts">',
    '            <option value="2">2</option><option value="3">3</option><option value="4">4</option>',
    '            <option value="5">5</option><option value="6">6</option></select></label>',
    '          <select id="savedDays" title="Jump to a saved sheet"></select>',
    '          <button type="button" class="btn danger hide-ro" id="resetDay">Reset this sheet</button>',
    '          <span class="note" id="dayStatus"></span>',
    '        </div>',
    '        <div class="ctl hide-ro">',
    '          <label>Add area <input type="text" id="newArea" size="18" placeholder="e.g. Pack Singles"></label>',
    '          <button type="button" class="btn" id="addAreaBtn">Add</button>',
    '          <span class="note">Areas with no numbers stay hidden. Added areas get an &times;.</span>',
    '        </div>',
    '        <div class="ctl pullrow hide-ro">',
    '          <span class="ctl-label"><span class="dot off" id="pullDot"></span> From this site:</span>',
    '          <select id="pullSlot" title="Which count to pull"></select>',
    '          <button type="button" class="btn" id="pullBtn">Pull into slot</button>',
    '          <button type="button" class="btn primary" id="pullAllBtn">Pull all counts</button>',
    '          <button type="button" class="btn" id="pullHandoffBtn"',
    '            title="Also fetch the shift before and after, so the handoff lines up">Pull shift handoff</button>',
    '          <label class="ctl-label" title="Re-check the site for new counts every 2 minutes">',
    '            <input type="checkbox" id="autoPull"> Auto-pull</label>',
    '          <p class="note pull-hint" id="pullHint"></p>',
    '        </div>',
    '        <div class="tablewrap"><table id="dayTable"></table></div>',
    '        <h3>Share this shift</h3>',
    '        <div class="sharebox" id="shareBox">',
    '          <p class="note" style="margin:0">Export a <code>.json</code> snapshot, or copy a read-only link for anyone who has this script. Drop a snapshot file here to load it.</p>',
    '          <div class="share-actions">',
    '            <button type="button" class="btn primary" id="exportOne">Export this sheet</button>',
    '            <button type="button" class="btn" id="exportAll">Export all my sheets</button>',
    '            <button type="button" class="btn" id="copyLink">Copy read-only link</button>',
    '            <button type="button" class="btn" id="snapBrowse">Open a snapshot&hellip;</button>',
    '            <label class="ctl-label">Your name <input type="text" id="cfgWho" size="12" placeholder="optional"></label>',
    '            <span class="share-status" id="shareStatus"></span>',
    '          </div>',
    '        </div>',
    '      </div>',
    '    </section>',
    '    <section class="app-page" id="handoffPage" data-page-view="handoff" hidden>',
    '      <div class="page-head">',
    '        <h2>Shift Handoff</h2>',
    '        <button type="button" class="btn collapse-btn expand-toggle" id="handoffExpand" data-expand-label="details" aria-expanded="true">Collapse details</button>',
    '      </div>',
    '      <div id="handoffSnapshot" class="compact-snapshot"></div>',
    '      <div id="forecastSnapshot"></div>',
    '      <div id="handoffTables" class="full-detail"></div>',
    '    </section>',

  /* @public-omit:start */
    '    <section class="app-page" id="integrityPage" data-page-view="integrity" hidden>',
    '      <div class="page-head"><h2>Handoff Integrity</h2></div>',
    '      <p class="note">Verified Area Breakdown adjusted totals. Gaps describe count changes; they do not assign blame.</p>',
    '      <div id="integritySummary"></div>',
    '      <div class="integrity-section"><h3>Discrepancy by day, week &amp; shift</h3>',
    '        <div class="integrity-controls">',
    '          <label>Period<select id="integrityReviewPeriod"><option value="week">Week · Sunday–Saturday</option><option value="day">Day</option></select></label>',
    '          <label>Date<input type="date" id="integrityReviewDate"></label>',
    '          <label>Shift<select id="integrityReviewShift"><option value="all">All shifts</option><option value="FHD">FH Days</option><option value="FHN">FH Nights</option><option value="BHD">BH Days</option><option value="BHN">BH Nights</option></select></label>',
    '          <label>Shift role<select id="integrityReviewRole"><option value="either">Outgoing or incoming</option><option value="outgoing">Outgoing</option><option value="incoming">Incoming</option></select></label>',
    '          <button type="button" class="btn hide-ro" id="integrityPullPeriod">Pull selected day/week</button>',
    '        </div><p id="integrityPullStatus" role="status" class="note"></p><p id="integrityReviewCoverage" class="note"></p>',
    '        <div id="integrityReviewSummary"></div><div id="integrityReviewChart"></div>',
    '        <h3>By day</h3><div id="integrityReviewDaily"></div>',
    '        <h3>By week</h3><div id="integrityReviewWeekly"></div>',
    '        <h3>By shift</h3><div id="integrityReviewShifts"></div>',
    '        <h3>Handoffs in selected period</h3><div id="integrityReviewRecords"></div>',
    '      </div>',
    '      <div class="integrity-section"><h3>Movement / reconciliation event</h3>',
    '        <div class="integrity-controls hide-ro">',
    '          <label>Time<input type="datetime-local" id="integrityEventTime"></label>',
    '          <label>Area<select id="integrityEventArea"></select></label>',
    '          <label>Destination area<select id="integrityEventToArea"></select></label>',
    '          <label>Type<select id="integrityEventType"><option>DOWNSTACK_ADDED</option><option>INBOUND_GENERATED</option><option>PROCESSED</option><option>TRANSFERRED_OUT</option><option>AREA_TRANSFER</option><option>CONSOLIDATED</option><option>RECLASSIFIED</option><option>RECOUNT</option><option>AUDIT_CORRECTION</option><option>OTHER</option></select></label>',
    '          <label>Amount<input type="number" id="integrityEventAmount" step="1"></label>',
    '          <label>Owner<input type="text" id="integrityEventOwner"></label>',
    '          <label>Source / reference<input type="text" id="integrityEventSource"></label>',
    '          <label style="flex-basis:100%">Notes<textarea id="integrityEventNotes"></textarea></label>',
    '          <button type="button" class="btn primary" id="integrityAddEvent">Add event</button>',
    '        </div><p id="integrityEventStatus" role="status"></p><div id="integrityEvents"></div></div>',
    '      <div class="integrity-section"><h3>Audit correction / timestamp</h3>',
    '        <p class="note">Every edit adds a revision. Original source values remain in the history.</p>',
    '        <div class="integrity-controls hide-ro">',
    '          <label>Audit<select id="integrityCorrectionAudit"></select></label>',
    '          <label>Area<select id="integrityCorrectionArea"></select></label>',
    '          <label>Corrected adjusted count<input type="number" id="integrityCorrectionValue" min="0" step="1"></label>',
    '          <label>Completed time<input type="datetime-local" id="integrityCorrectionTime"></label>',
    '          <label>Completed <input type="checkbox" id="integrityCorrectionComplete"></label>',
    '          <label>Owner<input type="text" id="integrityCorrectionOwner"></label>',
    '          <label style="flex-basis:100%">Reason<textarea id="integrityCorrectionReason"></textarea></label>',
    '          <button type="button" class="btn" id="integritySaveCorrection">Save revision</button>',
    '        </div><p id="integrityCorrectionStatus" role="status"></p><div id="integrityAuditHistory"></div></div>',
    '      <details class="integrity-section"><summary>Threshold settings</summary><div id="integritySettings"></div></details>',
    '      <div class="integrity-section"><h3>Historical shift comparison</h3><div id="integrityComparison"></div></div>',
    '      <div class="integrity-section"><h3>Audit timeline</h3><div id="integrityTimeline"></div><div id="integrityTimelineDetail"></div></div>',
    '    </section>',
  /* @public-omit:end */
    '    <section class="app-page" id="rankPage" data-page-view="rank" hidden>',
    '      <div class="page-head"><h2>Rank</h2>',
    '      <details id="historyTools" class="hide-ro"><summary>More history</summary>',
    '      <div class="history-controls hide-ro">',
    '        <label for="historyPreset">Range</label><select id="historyPreset" aria-label="History range">',
    '          <option value="thisWeek">This week</option><option value="lastWeek">Last week</option>',
    '          <option value="selectedWeek">Selected week</option><option value="thisMonth">This month</option>',
    '          <option value="months2">Last 2 months</option><option value="months3">Last 3 months</option>',
    '          <option value="months4">Last 4 months</option><option value="selectedMonth">Selected month</option></select>',
    '        <label class="history-picker" id="historyWeekPicker" hidden>Week of <input type="date" id="historyWeek" aria-label="Date within week to pull"></label>',
    '        <label class="history-picker" id="historyMonthPicker" hidden>Month <input type="month" id="historyMonth" aria-label="Month to pull"></label>',
    '        <button type="button" class="btn primary" id="pullHistoryRange">Pull / Update</button>',
    '      </div>',
    '      <p class="standings-note history-note" id="historyRangeLabel"></p>',
    '      <p class="standings-note history-note">Checks for new counts; keeps saved counts and manual corrections. Last 2/3/4 months includes this month.</p>',
    '      </details>',
    '      </div>',
    '      <div class="history-progress hide-ro" id="historyProgress" hidden>',
    '        <div class="history-progress-line"><p id="historyStatus" role="status" aria-live="polite" data-state="idle"></p><button type="button" class="btn" id="cancelHistory" hidden>Cancel</button></div>',
    '        <progress id="historyMeter" value="0" max="1" aria-label="Historical reports checked" hidden></progress>',
    '      </div>',
    '      <div class="standings" id="shiftStandings">',
    '        <div class="standings-head"><h3>Shift standings</h3><div class="standings-controls standings-primary">',
    '          <label class="rank-field">Month<select id="standingsMonth" aria-label="Comparison month"></select></label>',
    '          <label class="rank-field week-field">Week<select id="standingsWeek" aria-label="Week within comparison month"></select></label>',
    '          <label class="rank-field">Date<input type="date" id="standingsDate" aria-label="Date within comparison period"></label>',
    '          <button type="button" class="btn primary hide-ro" id="pullStandingsWeek">Pull week</button>',
    '          <button type="button" class="btn live-pull-btn hide-ro" id="pullStandingsMonth">Pull month</button>',
    '        </div></div>',
    '        <div class="standings-controls standings-secondary"><select id="standingsRankBy" aria-label="Rank shifts by"><option value="total">Rank: Total cleared</option><option value="average">Rank: Avg cleared</option><option value="generated">Rank: PS generated</option></select></div>',
    '        <p class="standings-note" id="standingsCoverage"></p>',
    '        <div id="standingsOverview">',
    '          <div id="rankDashboard">',
    '            <div class="rank-section-title"><h3 id="rankGlanceTitle">Week at a glance</h3><small id="rankWeekRange"></small></div>',
    '            <div class="rank-hero"><div id="rankWeekLeader" class="rank-hero-card" data-tone="good"></div><div id="rankMonthLeader" class="rank-hero-card" data-tone="good"></div><div id="rankGeneratedLeader" class="rank-hero-card" data-tone="bad"></div></div>',
    '            <div class="rank-analysis"><div class="rank-panel"><h4 id="rankAxisTitle">Weekly net pile movement</h4><p>Right of center = net cleared. Left = net added. Complete shifts only.</p><div id="rankWeekAxis" class="rank-axis"></div></div>',
    '              <div class="rank-panel"><h4>Monthly average cleared</h4><label class="rank-month-select">Compare month <select id="rankShareMonth" aria-label="Monthly average comparison month"></select></label><div id="rankMonthBars"></div></div></div>',
    '            <div class="rank-section-title"><h3>All four crews</h3><small>Open a crew for area detail and handoffs</small></div><div id="rankCrewRows"></div>',
    '          </div>',
    '          <section id="rankShare" aria-labelledby="rankShareHeading"><div class="rank-section-title"><h3 id="rankShareHeading">Piles group chat update</h3><small>Ready to copy or save</small></div>',
    '            <p class="rank-share-intro">A concise update built from completed counts. Review it before posting to the group chat.</p><div id="rankShareCard"></div>',
    '            <div class="rank-share-actions"><button type="button" class="btn primary" id="copyRankShare">Copy chat text</button><button type="button" class="btn" id="saveRankSharePng">Save card PNG</button></div></section>',
    '          <details id="rankClassicDetails"><summary>Detailed rankings and metrics</summary><div class="building-standings" id="buildingStandings"></div><div id="standingsPodium" aria-label="Top three shift places"></div><div id="standingsRows"></div></details>',
    '        </div>',
    '        <div id="standingsDetail" hidden><button type="button" class="btn" id="rankReturn">&larr; Back to tiles</button><div id="standingsDetailBody"></div></div>',
    '      </div>',
    '    </section>',
    '    <section class="app-page" id="discrepanciesPage" data-page-view="discrepancies" data-view="handoffs" hidden>',
    '      <div class="page-head"><h2>Shift-to-shift audit</h2><button type="button" class="btn" id="copyDiscrepancyRecap">Copy team recap</button></div>',
    '      <nav class="sub-tabs" id="discrepancyViews" role="tablist" aria-label="Discrepancy views">',
    '        <button type="button" class="sub-tab active" data-view="handoffs" role="tab" aria-selected="true">Handoffs</button>',
    '        <button type="button" class="sub-tab" data-view="patterns" role="tab" aria-selected="false">Patterns by shift</button>',
    '        <button type="button" class="sub-tab" data-view="months" role="tab" aria-selected="false">By shift and month</button>',
    '        <button type="button" class="sub-tab" data-view="quarters" role="tab" aria-selected="false">Quarter rank</button>',
    '      </nav>',
    '      <div class="discrepancy-controls" id="discrepancyPeriodControls">',
    '        <label>Month<select id="discrepancyMonth" aria-label="Discrepancy month"></select></label>',
    '        <label>Week<select id="discrepancyWeek" aria-label="Week within discrepancy month"></select></label>',
    '        <label>Date<input type="date" id="discrepancyDate" aria-label="Date within discrepancy week"></label>',
    '        <button type="button" class="btn" id="discrepancyEarlier">‹ Previous week</button>',
    '        <button type="button" class="btn" id="discrepancyLater">Next week ›</button>',
    '        <button type="button" class="btn primary hide-ro" id="pullDiscrepancies">Pull week</button>',
    '        <button type="button" class="btn live-pull-btn hide-ro" id="pullDiscrepancyMonth">Pull month</button>',
    '        <button type="button" class="btn hide-ro" id="cancelDiscrepancies" hidden>Cancel pull</button>',
    '      </div>',
    '      <p class="note" id="discrepancyCoverage" title="Dates belong to the outgoing shift. Saturday Nights includes next Sunday SOS. A change is the building total, an area or a location. Gap colors: orange from 1,500, yellow from 3,000, red from 5,000."></p><p class="note" id="discrepancyPullStatus" role="status" aria-live="polite"></p>',
    '      <div class="discrepancy-view" data-view="handoffs" role="tabpanel">',
    '      <div class="discrepancy-summary" id="discrepancySummary" role="group" aria-label="Show handoffs by status"></div>',
    '      <div class="discrepancy-controls">',
    '        <label>Shift<select id="discrepancyShiftFilter"><option value="all">All shifts</option><option value="FHD">FH Days</option><option value="FHN">FH Nights</option><option value="BHD">BH Days</option><option value="BHN">BH Nights</option></select></label>',
    '        <label>Order<select id="discrepancyOrder"><option value="time">Shift to shift</option><option value="gap-desc">Gap: highest to lowest</option><option value="gap-asc">Gap: lowest to highest</option><option value="size">Largest change first</option></select></label>',
    '      </div><p class="note" id="discrepancyLedgerNote" role="status" aria-live="polite"></p>',
    '      <div id="discrepancyLedger"></div>',
    '      </div>',
    '      <div class="discrepancy-view" id="discrepancyPatterns" data-view="patterns" role="tabpanel" hidden>',
    '        <p class="discrepancy-verdict" id="discrepancyVerdict"></p>',
    '        <div id="discrepancyCrews" class="shift-cards"></div>',
    '        <h3 class="discrepancy-subhead" id="discrepancyDirectionSummary"></h3>',
    '          <p class="note">Gap is the next shift’s SOS minus the outgoing shift’s EOS. Piles that appear in between improve both shifts’ rank; the count before EOS and the count after SOS show whose number moved alone. A handoff direction that keeps adding piles is where counts disagree. A cause shift is assigned only with a saved explanation.</p>',
    '          <div id="discrepancyDirections" class="tablewrap"></div>',
    '      </div>',
    '      <div class="discrepancy-view" id="discrepancyMonthly" data-view="months" role="tabpanel" hidden>',
    '        <p class="discrepancy-verdict" id="discrepancyMonthlyVerdict"></p>',
    '        <div id="discrepancyMonthlyTable" class="tablewrap"></div>',
    '        <p class="note">Every month with saved counts on this computer, newest first; a month that was never pulled is not listed. A discrepancy is a handoff with a change of 1,500 or more. It counts for both shifts in the handoff, in the month of the outgoing shift. Each figure is flagged handoffs out of those compared, with the piles of their largest changes added up. Orange: most that month. Red: most overall. Select a figure to list its handoffs.</p>',
    '      </div>',
    '      <div class="discrepancy-view" id="discrepancyQuarter" data-view="quarters" role="tabpanel" hidden>',
    '        <div class="discrepancy-controls"><label>Quarter<select id="discrepancyQuarterPick"></select></label>',
    '          <button type="button" class="btn live-pull-btn hide-ro" id="pullDiscrepancyQuarter">Pull quarter</button>',
    '          <button type="button" class="btn hide-ro" id="cancelDiscrepancyQuarter" hidden>Cancel pull</button></div>',
    '        <p class="discrepancy-verdict" id="discrepancyQuarterVerdict"></p>',
    '        <ol class="quarter-rank" id="discrepancyQuarterRank"></ol>',
    '        <p class="note">1st has the most discrepancies: flagged handoffs first, then piles. As in By shift and month, a handoff counts for both of its shifts, so the same handoff can be the biggest for two shifts. Select a biggest discrepancy to open it in Handoffs.</p>',
    '      </div>',
    '    </section>',

    '    <section class="app-page" id="trendPage" data-page-view="trend" hidden>',
    '      <div class="page-head">',
    '        <h2>Trend &amp; Projection</h2>',
    '        <button type="button" class="btn collapse-btn expand-toggle" id="trendExpand" data-expand-label="details" aria-expanded="true">Collapse details</button>',
    '      </div>',
    '      <div id="trendForecast" class="forecast-trend"></div>',
    '      <div id="trendSnapshot" class="compact-snapshot"></div>',
    '      <div class="full-detail">',
    '        <h3>Count-over-Count Progression</h3>',
    '        <div class="legend">',
    '          <span><i style="background:var(--bad-bg)"></i>increase (piles growing)</span>',
    '          <span><i style="background:var(--good-bg)"></i>decrease (piles cleared)</span>',
    '          <span><i style="background:var(--ok-bg)"></i>flat / creep starting (0 to +75)</span>',
    '        </div>',
    '        <div class="ctl">',
    '          <label>Sort <select id="chgSort">',
    '            <option value="worst">Rank — worst first (needs attention)</option>',
    '            <option value="best">Rank — best first</option>',
    '            <option value="area">Area order</option></select></label>',
    '        </div>',
    '        <div class="tablewrap"><table id="dayChange"></table></div>',
    '        <h3>Trend Lines &amp; Projection</h3>',
    '        <div id="areaChart"></div>',
    '      </div>',
    '    </section>',
    '  </main>',
    '  <footer>build v' + BUILD + ' · Jonathan Roa</footer>',
    '  <button type="button" class="resize-grip" id="resizeGrip" aria-label="Resize window" title="Drag to resize. Double-click to reset. Arrow keys resize; Enter resets.">◢</button>',
    '</div>'
  ].join('\n');

  /* ==================== rendering: By Day table ==================== */
  function syncConfigControls() {
    $('cfgCounts').value = String(dayData.config.counts);
    // Lowering Counts trims slots off the sheet — never let that happen to a
    // snapshot someone else sent.
    $('cfgCounts').disabled = readOnly;
    $('dayDate').disabled = readOnly;
  }

  function heatCls(d) { return d < 0 ? 'd-down' : (d <= CREEP ? 'd-flat' : 'd-up'); }
  function heatTitle(d) {
    if (d < 0) return 'Decrease — piles cleared';
    if (d === 0) return 'No change';
    if (d <= CREEP) return 'Creep starting (+' + fmt(d) + ')';
    return 'Increase — piles growing';
  }
  function deltaCellHtml(prev, cur) {
    if (prev === null || prev === undefined || cur === null || cur === undefined) {
      return '<td class="empty"></td>';
    }
    var d = cur - prev;
    return '<td class="num ' + heatCls(d) + '" title="' + heatTitle(d) + '">' +
           (d > 0 ? '+' : '') + fmt(d) + '</td>';
  }
  function firstLast(vals) {
    var fi = -1, li = -1;
    vals.forEach(function (v, i) { if (v !== null) { if (fi === -1) fi = i; li = i; } });
    return (fi === -1 || fi === li) ? null : { first: vals[fi], last: vals[li] };
  }

  function containerDetailsBySlot() {
    var out = {}, store = loadLocStore(curDate, curCode);
    Object.keys(store || {}).forEach(function (slot) {
      var entry = store[slot];
      if (!entry || !entry.hasContainerCounts || !entry.rows) return;
      var grouped = groupRowsByCondensedArea(entry.rows);
      out[slot] = {};
      Object.keys(grouped).forEach(function (area) {
        out[slot][area] = areaTotals(grouped[area]);
      });
    });
    return out;
  }
  function containerDetailText(totals) {
    if (!totals) return '';
    var parts = [];
    [
      ['pallets', 'Pallet'], ['carts', 'Cart'],
      ['totes', 'Tote'], ['cases', 'Case']
    ].forEach(function (item) {
      var n = Number(totals[item[0]]) || 0;
      if (n > 0) parts.push(fmt(n) + ' ' + item[1] + (n === 1 ? '' : 's'));
    });
    return parts.join(' · ');
  }

  /* ---------- expanded counts: physical locations behind an area ----------
     The same area the compact list has open (compactSelectedArea) opens here as
     a nested Count Portal style table: one row per physical location, one column per
     count, biggest piles first so the spots that need attention lead. */
  var locDetailShowEmpty = false;
  /** Physical locations of `area` across the counts in `ids`, biggest piles first. */
  function areaLocationMatrix(area, ids) {
    var store = loadLocStore(curDate, curCode), byKey = {}, order = [];
    var slots = ids.filter(function (slot) { return compactSourceRows(store[slot], area).length; });
    slots.forEach(function (slot) {
      var seen = {};
      compactSourceRows(store[slot], area).forEach(function (row) {
        // A location can be listed twice in one count; keep the copies apart.
        var base = normName(row.area) + '|' + normName(row.location || row.area);
        seen[base] = (seen[base] || 0) + 1;
        var key = base + '#' + seen[base];
        if (!byKey[key]) {
          byKey[key] = { area: row.area, location: row.location || row.area, rows: {} };
          order.push(key);
        }
        byKey[key].rows[slot] = row;
      });
    });
    var last = slots[slots.length - 1], areaLatest = 0;
    var locations = order.map(function (key) {
      var loc = byKey[key];
      loc.values = {};
      slots.forEach(function (slot) {
        var n = loc.rows[slot] ? Number(loc.rows[slot].total) : 0;
        loc.values[slot] = isFinite(n) ? n : 0;
      });
      loc.latest = last ? loc.values[last] : 0;
      loc.net = slots.length > 1 ? loc.latest - loc.values[slots[0]] : 0;
      loc.empty = slots.every(function (slot) { return !loc.values[slot]; });
      areaLatest += loc.latest;
      return loc;
    }).sort(function (a, b) { return b.latest - a.latest || b.net - a.net; });
    var top = locations[0] && locations[0].latest > 0 ? locations[0] : null;
    var grew = locations.filter(function (loc) { return loc.net > 0; })
      .sort(function (a, b) { return b.net - a.net; })[0] || null;
    return { slots: slots, last: last, locations: locations, areaLatest: areaLatest,
      top: top, grew: grew };
  }
  function areaLocationCell(loc, slot, previousSlot) {
    var v = loc.values[slot];
    if (v === undefined) return '<td class="num empty">&mdash;</td>';
    var row = loc.rows[slot], d = previousSlot ? v - loc.values[previousSlot] : 0;
    var cls = d > 0 ? ' move-up' : (d < 0 ? ' move-down' : '');
    var title = d ? ' title="' + esc(slotLabel(previousSlot) + ' ' + fmt(loc.values[previousSlot]) +
      ' → ' + slotLabel(slot) + ' ' + fmt(v)) + '"' : '';
    var parts = containerDetailText(row);
    return '<td class="num' + cls + '"' + title + '><span class="lv">' + fmt(v) + '</span>' +
      (d ? '<span class="ld">' + (d > 0 ? '+' : '') + fmt(d) + '</span>' : '') +
      (parts ? '<span class="lc">' + esc(parts) + '</span>' : '') + '</td>';
  }
  function areaLocationDetailHtml(area, ids) {
    var m = areaLocationMatrix(area, ids);
    var h = '<div class="loc-detail-head"><b>' + esc(area) + ' · physical locations</b>';
    if (m.last) h += '<a href="' + esc(reportUrl(curDate, dayNightOf(curCode), m.last)) +
      '" target="_blank" rel="noopener noreferrer">Open ' + esc(slotLabel(m.last)) + ' report ↗</a>';
    h += '</div>';
    if (!m.locations.length) {
      return h + '<p class="loc-detail-note">No Count Portal location detail for this area yet. ' +
        'Pull the counts from Count Portal to see its physical locations.</p>';
    }
    var holding = m.locations.filter(function (loc) { return loc.latest > 0; }).length;
    var emptyCount = m.locations.filter(function (loc) { return loc.empty; }).length;
    var focus = [];
    if (m.top) focus.push('Most piles: <b>' + esc(m.top.location) + '</b> ' + fmt(m.top.latest));
    if (m.grew) focus.push('Grew most: <b>' + esc(m.grew.location) + '</b> +' + fmt(m.grew.net));
    h += '<p class="loc-detail-note">' + holding + ' of ' + m.locations.length + ' location' +
      (m.locations.length === 1 ? '' : 's') + ' hold piles at ' + esc(slotLabel(m.last)) +
      (focus.length ? ' · ' + focus.join(' · ') : '') +
      (m.slots.length > 1 ? ' · Red: grew since the count before · Green: cleared' : '') + '</p>';
    var shown = locDetailShowEmpty ? m.locations : m.locations.filter(function (loc) { return !loc.empty; });
    var cols = ids.filter(function (slot) { return m.slots.indexOf(slot) !== -1; });
    h += '<div class="loc-detail-scroll"><table class="loc-table"><thead><tr>' +
      '<th class="text">Physical Area</th><th class="text">Physical Location</th>' +
      cols.map(function (slot) { return '<th>' + esc(slotLabel(slot)) + '</th>'; }).join('') +
      (cols.length > 1 ? '<th>Net</th>' : '') + '<th>Share</th></tr></thead><tbody>';
    shown.forEach(function (loc) {
      var tags = (loc === m.top ? '<span class="loc-tag">Most piles</span>' : '') +
        (loc === m.grew ? '<span class="loc-tag">Grew most</span>' : '');
      var share = m.areaLatest > 0 ? Math.round(100 * loc.latest / m.areaLatest) : 0;
      h += '<tr class="' + (loc === m.top || loc === m.grew ? 'loc-focus' : (loc.empty ? 'loc-empty' : '')) + '">' +
        '<td class="text">' + esc(loc.area) + '</td><td class="text">' + esc(loc.location) + tags + '</td>' +
        cols.map(function (slot, i) { return areaLocationCell(loc, slot, i ? cols[i - 1] : null); }).join('');
      if (cols.length > 1) h += '<td class="num' + (loc.net > 0 ? ' move-up' : (loc.net < 0 ? ' move-down' : '')) +
        '"><span class="lv">' + (loc.net > 0 ? '+' : '') + fmt(loc.net) + '</span></td>';
      h += '<td class="num loc-share"><span class="lv">' + share + '%</span>' +
        '<span class="loc-share-bar"><i style="width:' + share + '%"></i></span></td></tr>';
    });
    h += '</tbody></table></div>';
    if (emptyCount) h += '<p class="loc-detail-foot"><button type="button" class="compact-area-toggle loc-empty-toggle">' +
      (locDetailShowEmpty ? 'Hide empty locations' : 'Show ' + emptyCount + ' empty location' +
        (emptyCount === 1 ? '' : 's')) + '</button></p>';
    return h;
  }
  /** Draw (or clear) the location breakdown under the open area row of the expanded table. */
  function renderAreaLocationDetail() {
    var tbl = $('dayTable');
    if (!tbl) return;
    Array.prototype.forEach.call(tbl.querySelectorAll('tr.loc-detail-row'), function (tr) { tr.remove(); });
    var openAreas = tableOpenAreas(), ids = slotIds(), opened = [];
    Array.prototype.forEach.call(tbl.querySelectorAll('.area-open'), function (button) {
      var area = button.getAttribute('data-area'), on = openAreas.indexOf(area) !== -1;
      button.setAttribute('aria-expanded', on ? 'true' : 'false');
      button.closest('tr').classList.toggle('area-open-row', on);
      if (on) opened.push({ area: area, tr: button.closest('tr') });
    });
    opened.forEach(function (item) {
      item.tr.insertAdjacentHTML('afterend', '<tr class="loc-detail-row"><td class="loc-detail-cell" colspan="' +
        item.tr.children.length + '">' + areaLocationDetailHtml(item.area, ids) + '</td></tr>');
    });
    var toggle = $('twoOpenToggle');
    if (toggle) {
      toggle.setAttribute('aria-pressed', twoOpenAreas ? 'true' : 'false');
      toggle.textContent = twoOpenAreas ? 'Multi-open: on' : 'Multi-open: off';
    }
  }
  /** Areas open in the expanded table: the compact list's area plus (in multi-open mode) every other open one. */
  // On unless switched off. Kept in Tampermonkey storage like every other setting; a choice
  // an earlier build left in the page's localStorage is still honoured.
  var twoOpenAreas = gGet(K_MULTI_OPEN, null), extraOpenAreas = [];
  if (twoOpenAreas === null) {
    twoOpenAreas = true;
    try { twoOpenAreas = localStorage.getItem('psPilesTwoOpen') !== '0'; } catch (e) {}
  }
  function tableOpenAreas() {
    var list = twoOpenAreas ? extraOpenAreas.filter(function (a) { return a !== compactSelectedArea; }) : [];
    if (compactSelectedArea) list.push(compactSelectedArea);
    return list;
  }
  function toggleTwoOpen() {
    twoOpenAreas = !twoOpenAreas;
    gSet(K_MULTI_OPEN, twoOpenAreas);
    extraOpenAreas = [];
    renderAreaLocationDetail();
    keepWindowOnscreen();
  }
  function toggleTableArea(area) {
    var open = tableOpenAreas();
    if (open.indexOf(area) !== -1) {
      extraOpenAreas = extraOpenAreas.filter(function (a) { return a !== area; });
      if (compactSelectedArea === area) compactSelectedArea = extraOpenAreas.pop() || null;
    } else {
      if (twoOpenAreas && compactSelectedArea) {
        if (extraOpenAreas.indexOf(compactSelectedArea) === -1) extraOpenAreas.push(compactSelectedArea);
      } else extraOpenAreas = [];
      compactSelectedArea = area;
    }
    compactDetailFull = false;
    locDetailShowEmpty = false;
    recompute();
    keepWindowOnscreen();
  }

  function buildTable() {
    var tbl = $('dayTable');
    var custom = customAreas();
    var ids = slotIds();
    var areas = displayAreas();
    var hasCustom = !readOnly && areas.some(function (a) { return custom.indexOf(a) !== -1; });
    var store = loadLocStore(curDate, curCode);
    var h = '<tr class="head"><th>Area</th>';
    ids.forEach(function (s) { h += '<th>' + esc(slotLabel(s)) + '</th>'; });
    h += (hasCustom ? '<th></th>' : '') + '</tr>';
    areas.forEach(function (a) {
      var hasLocations = ids.some(function (s) { return compactSourceRows(store[s], a).length; });
      h += '<tr data-area="' + esc(a) + '">' + (hasLocations
        ? '<td class="text area-cell"><button type="button" class="area-open" data-area="' + esc(a) +
          '" aria-expanded="false" title="Show the physical locations behind ' + esc(a) + '">' +
          '<span class="chev" aria-hidden="true">›</span>' + esc(a) + '</button></td>'
        : '<td class="text">' + esc(a) + '</td>');
      ids.forEach(function (s) {
        var v = val(a, s);
        h += '<td class="cellin"><input type="number" min="0" step="1" inputmode="numeric"' +
             (readOnly ? ' disabled' : '') +
             ' data-area="' + esc(a) + '" data-slot="' + s + '" value="' + (v === null ? '' : v) + '">' +
             '<div class="indelta"></div><div class="container-detail"></div></td>';
      });
      if (hasCustom) {
        h += '<td class="rmcell">' + (custom.indexOf(a) !== -1
              ? '<button type="button" class="rmbtn" data-area="' + esc(a) + '" title="Remove area">&times;</button>'
              : '') + '</td>';
      }
      h += '</tr>';
    });
    h += '<tr class="totals"><td class="text">Total</td>';
    ids.forEach(function (s) { h += '<td class="num coltotal" data-slot="' + s + '"></td>'; });
    h += (hasCustom ? '<td class="rmcell"></td>' : '') + '</tr>';
    tbl.innerHTML = h;

    if (!readOnly) {
      Array.prototype.forEach.call(tbl.querySelectorAll('input'), function (inp) {
        inp.addEventListener('input', onCell);
      });
      Array.prototype.forEach.call(tbl.querySelectorAll('.rmbtn'), function (b) {
        b.addEventListener('click', function () { removeArea(b.getAttribute('data-area')); });
      });
    }
    recompute();
  }

  function onCell(e) {
    var a = e.target.getAttribute('data-area'), s = e.target.getAttribute('data-slot'), raw = e.target.value;
    if (!dayData.areas[a]) dayData.areas[a] = {};
    if (raw === '') {
      delete dayData.areas[a][s];
      if (!Object.keys(dayData.areas[a]).length) delete dayData.areas[a];
    } else {
      dayData.areas[a][s] = Number(raw);
    }
    saveDay();
    recompute();
  }

  function summaryKpi(label, value, cls) {
    return '<div class="kpi ' + (cls || '') + '"><b>' + esc(value) + '</b><span>' + esc(label) + '</span></div>';
  }
  function compactSparkHtml(values) {
    if (!values.length) return '';
    if (values.length === 1) values = [values[0], values[0]];
    var lo = Math.min.apply(null, values), hi = Math.max.apply(null, values), span = hi - lo;
    var points = values.map(function (v, i) {
      var x = 3 + 54 * i / (values.length - 1);
      var y = span ? 17 - 14 * (v - lo) / span : 10;
      return x.toFixed(1) + ',' + y.toFixed(1);
    }).join(' ');
    var last = points.split(' ').pop().split(',');
    return '<svg viewBox="0 0 60 20" aria-hidden="true">' +
      '<polyline points="' + points + '" fill="none" stroke="currentColor" stroke-width="2"/>' +
      '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="2.2" fill="currentColor"/></svg>';
  }
  function compactDetailNumber(value) {
    return value === null || value === undefined || value === '' || !isFinite(Number(value))
      ? '&mdash;' : fmt(value);
  }
  function compactSourceRows(entry, area) {
    var rows = (entry && entry.rows || []).filter(function (row) {
      return row.area && row.location && normName(row.location) !== normName(row.area) &&
        classifyLoc(row.area, row.location).group === area;
    });
    if (!rows.length) rows = (entry && entry.rows || []).filter(function (row) {
      return row.area && normName(row.area) === normName(area);
    });
    return rows;
  }
  function compactDetailValue(row, key) {
    if (!row) return null;
    return key === 'rawTotal' ? (row.rawTotal != null ? row.rawTotal : row.total) : row[key];
  }
  var COMPACT_DETAIL_COLUMNS = [
    ['totes', 'Totes'], ['cases', 'Cases'], ['packages', 'Packages'], ['carts', 'Carts'],
    ['cages', 'Cages'], ['pallets', 'Pallets'], ['units', 'Units'], ['rawTotal', 'Total'],
    ['psHc', 'PS HC'], ['psRate', 'PS Rate'], ['adjusted', 'Adjusted Total']
  ];
  /** How far a source value moved between two counts; 0 when either side is not a number. */
  function compactDetailChange(value, previous) {
    function known(v) { return v !== null && v !== undefined && v !== '' && isFinite(Number(v)); }
    return known(value) && known(previous) ? Number(value) - Number(previous) : 0;
  }
  function compactDetailCell(value, previous, previousSlot, slot, compare) {
    var change = compare ? compactDetailChange(value, previous) : 0, title = '';
    var direction = change > 0 ? 'move-up' : (change < 0 ? 'move-down' : '');
    if (direction) title = ' title="' + esc('Count ' + previousSlot + ': ' + fmt(previous) +
      ' → Count ' + slot + ': ' + fmt(value) + ' (' + (change > 0 ? '+' : '') + fmt(change) + ')') + '"';
    return '<td' + (direction ? ' class="' + direction + '"' : '') + title + '>' +
      compactDetailNumber(value) + '</td>';
  }
  function compactAreaDetailHtml(area, slot, previousSlot) {
    var store = loadLocStore(curDate, curCode), entry = store[slot];
    var previousEntry = previousSlot ? store[previousSlot] : null;
    var rows = compactSourceRows(entry, area), previousRows = compactSourceRows(previousEntry, area);
    function hasLocations(sourceRows) {
      return sourceRows.some(function (row) {
        return row.location && normName(row.location) !== normName(row.area);
      });
    }
    var sameDetailLevel = !rows.length || !previousRows.length ||
      hasLocations(rows) === hasLocations(previousRows);
    var compare = !!(previousSlot && entry && sameDetailLevel &&
      (previousRows.length || val(area, previousSlot) === 0));
    var previousByLocation = {}, pairs = [];
    function rowKey(row) { return normName(row.area) + '|' + normName(row.location || row.area); }
    if (compare) previousRows.forEach(function (row) {
      var key = rowKey(row);
      (previousByLocation[key] = previousByLocation[key] || []).push(row);
    });
    rows.forEach(function (row) {
      var key = rowKey(row), earlier = compare && previousByLocation[key] && previousByLocation[key].shift();
      pairs.push({ current: row, previous: earlier || null });
    });
    if (compare) Object.keys(previousByLocation).forEach(function (key) {
      previousByLocation[key].forEach(function (earlier) {
        var gone = { area: earlier.area,
          location: (earlier.location || earlier.area) + ' (not in current count)' };
        ['totes', 'cases', 'packages', 'carts', 'cages', 'pallets', 'units',
          'rawTotal', 'total', 'psHc', 'psRate', 'adjusted'].forEach(function (metric) {
          var oldValue = compactDetailValue(earlier, metric);
          if (oldValue !== null && oldValue !== undefined && oldValue !== '' && isFinite(Number(oldValue)))
            gone[metric] = 0;
        });
        pairs.push({ current: gone, previous: earlier });
      });
    });
    // The detail opens on what moved: locations and columns with no change since the
    // previous count are left out. With nothing to compare against, every location
    // stays and only the columns holding no piles are left out.
    function earlierValue(pair, key) { return pair.previous ? compactDetailValue(pair.previous, key) : 0; }
    function moved(pair, key) {
      return compactDetailChange(compactDetailValue(pair.current, key), earlierValue(pair, key)) !== 0;
    }
    function filled(pair, key) {
      var value = Number(compactDetailValue(pair.current, key));
      return isFinite(value) && value !== 0;
    }
    var changedPairs = compare ? pairs.filter(function (pair) {
      return COMPACT_DETAIL_COLUMNS.some(function (column) { return moved(pair, column[0]); });
    }) : pairs;
    var usedColumns = COMPACT_DETAIL_COLUMNS.filter(function (column) {
      return changedPairs.some(function (pair) { return (compare ? moved : filled)(pair, column[0]); });
    });
    if (!usedColumns.length) usedColumns = COMPACT_DETAIL_COLUMNS.filter(function (column) {
      return column[0] === 'rawTotal';
    });
    var trims = changedPairs.length < pairs.length || usedColumns.length < COMPACT_DETAIL_COLUMNS.length;
    var full = compactDetailFull || !trims;
    var shownPairs = full ? pairs : changedPairs, columns = full ? COMPACT_DETAIL_COLUMNS : usedColumns;
    var h = '<div class="compact-area-detail" id="compactAreaDetail"><div class="compact-area-head">' +
      '<b>' + esc(area) + ' · Count ' + esc(slot) + '</b>';
    if (entry && entry.rows && entry.rows.length) {
      h += '<a href="' + esc(reportUrl(curDate, dayNightOf(curCode), slot)) +
        '" target="_blank" rel="noopener noreferrer">Open original report ↗</a>';
    }
    h += '</div>';
    if (previousSlot) h += '<p class="compact-area-compare">' + (compare
      ? 'Compared with Count ' + esc(previousSlot) + (pairs.length ? ' · ' + changedPairs.length + ' of ' +
        pairs.length + ' location' + (pairs.length === 1 ? '' : 's') + ' changed' : '') +
        (changedPairs.length ? ' · Red: increased · Green: decreased' : '')
      : 'No comparable prior Count Portal location detail for Count ' + esc(previousSlot) +
        '; changes are not colored.') + '</p>';
    if (!pairs.length) {
      return h + '<p class="compact-area-empty">No Count Portal location detail for this count. ' +
        'Pull the count from Count Portal to see its physical locations.</p></div>';
    }
    if (shownPairs.length) {
      h += '<div class="compact-area-scroll"><table class="compact-area-table' + (full ? ' full' : '') +
        '"><thead><tr><th>Physical Area</th><th>Physical Location</th>' +
        columns.map(function (column) { return '<th>' + column[1] + '</th>'; }).join('') +
        '</tr></thead><tbody>';
      shownPairs.forEach(function (pair) {
        var row = pair.current;
        h += '<tr><td>' + esc(row.area) + '</td><td>' + esc(row.location) + '</td>' +
          columns.map(function (column) {
            return compactDetailCell(compactDetailValue(row, column[0]), earlierValue(pair, column[0]),
              previousSlot, slot, compare);
          }).join('') + '</tr>';
      });
      h += '</tbody></table></div>';
    } else {
      h += '<p class="compact-area-empty">Nothing changed since Count ' + esc(previousSlot) + '.</p>';
    }
    if (trims) {
      h += '<p class="compact-area-foot"><button type="button" class="compact-area-toggle" id="compactDetailToggle" aria-pressed="' +
        (full ? 'true' : 'false') + '">' + (full ? (compare ? 'Show changes only' : 'Hide empty columns')
          : 'Show full table') + '</button>' +
        (full ? '<span>Scroll the table sideways for all source columns.</span>' : '') + '</p>';
    }
    return h + '</div>';
  }
  function toggleCompactDetailFull() {
    var overview = $('compactOverview'), old = overview.querySelector('.compact-area-detail');
    var button = overview.querySelector('.compact-row[aria-expanded="true"]');
    if (!old || !button) return;
    compactDetailFull = !compactDetailFull;
    old.outerHTML = compactAreaDetailHtml(button.getAttribute('data-area'),
      button.getAttribute('data-slot'), button.getAttribute('data-prev-slot'));
    if ($('compactDetailToggle')) $('compactDetailToggle').focus();
    keepWindowOnscreen();
  }
  function toggleCompactArea(button) {
    var overview = $('compactOverview'), area = button.getAttribute('data-area');
    var wasOpen = compactSelectedArea === area;
    compactSelectedArea = wasOpen ? null : area;
    extraOpenAreas = [];
    compactDetailFull = false;
    Array.prototype.forEach.call(overview.querySelectorAll('.compact-row'), function (row) {
      row.setAttribute('aria-expanded', row === button && !wasOpen ? 'true' : 'false');
    });
    var old = overview.querySelector('.compact-area-detail');
    if (old) old.remove();
    if (!wasOpen) button.insertAdjacentHTML('afterend', compactAreaDetailHtml(area,
      button.getAttribute('data-slot'), button.getAttribute('data-prev-slot')));
    renderAreaLocationDetail();
    keepWindowOnscreen();
  }
  function renderCompactOverview(ids, colT, colAny) {
    var hostEl = $('compactOverview');
    if (!hostEl) return;
    var filled = ids.filter(function (s) { return colAny[s]; });
    if (!filled.length) {
      hostEl.innerHTML = '<div class="empty-state compact-empty"><b>No counts yet.</b> ' +
        'Expand counts to pull the site or type the first count.</div>';
      return;
    }
    var first = filled[0], latest = filled[filled.length - 1];
    var totalNet = colT[latest] - colT[first];
    var rows = activeAreas().map(function (area) {
      var samples = ids.map(function (s) { return { slot: s, value: val(area, s) }; })
                       .filter(function (sample) { return sample.value !== null; });
      var points = samples.map(function (sample) { return sample.value; });
      if (!points.length) return null;
      return { area: area, slot: samples[samples.length - 1].slot,
        previousSlot: samples.length > 1 ? samples[samples.length - 2].slot : '',
        latest: points[points.length - 1], net: points[points.length - 1] - points[0], points: points };
    }).filter(Boolean).sort(function (a, b) { return b.latest - a.latest; });

    var totalCls = totalNet > CREEP ? 'up' : (totalNet < 0 ? 'down' : 'flat');
    var h = '<div class="compact-total"><span>Total piles</span><b>' + fmt(colT[first]) + '</b>' +
      '<span>&rarr;</span><b>' + fmt(colT[latest]) + '</b><b class="net ' + totalCls + '">' +
      (totalNet > 0 ? '+' : '') + fmt(totalNet) + '</b></div><div class="compact-list">';
    rows.forEach(function (row) {
      var cls = row.net > CREEP ? 'up' : (row.net < 0 ? 'down' : 'flat');
      h += '<button type="button" class="compact-row ' + cls + '" data-area="' + esc(row.area) +
        '" data-slot="' + esc(row.slot) + '" data-prev-slot="' + esc(row.previousSlot) + '" aria-expanded="' +
        (compactSelectedArea === row.area ? 'true' : 'false') + '">' +
        '<div class="compact-name" title="' + esc(row.area) + '"><span class="compact-chevron" aria-hidden="true">›</span>' + esc(row.area) + '</div>' +
        '<div class="compact-spark">' + compactSparkHtml(row.points) + '</div>' +
        '<div class="compact-metric"><b>' + fmt(row.latest) + '</b><small>' +
        (row.net > 0 ? '+' : '') + fmt(row.net) + '</small></div></button>';
      if (compactSelectedArea === row.area) h += compactAreaDetailHtml(row.area, row.slot, row.previousSlot);
    });
    hostEl.innerHTML = h + '</div>';
  }
  function renderDaySummary(ids, colT, colAny) {
    var hostEl = $('daySummary');
    var filled = ids.filter(function (s) { return colAny[s]; });
    if (!filled.length) {
      hostEl.innerHTML = '<div class="empty-state"><b>No counts yet.</b> ' +
        'Hit <b>Pull all counts</b> to take them off the site, or just type the first one in.</div>';
      return;
    }
    var first = filled[0], latest = filled[filled.length - 1];
    var net = filled.length > 1 ? colT[latest] - colT[first] : 0;
    var trendClass = net > CREEP ? 'hot' : (net < 0 ? 'good' : 'neutral');
    var worst = null, best = null;
    activeAreas().forEach(function (a) {
      var fl = firstLast(ids.map(function (s) { return val(a, s); }));
      if (!fl) return;
      var d = fl.last - fl.first;
      if (d > 0 && (!worst || d > worst.net)) worst = { area: a, net: d };
      if (d < 0 && (!best || d < best.net)) best = { area: a, net: d };
    });
    var strip =
      summaryKpi('Latest count', slotLabel(latest), 'neutral') +
      summaryKpi('Total piles', fmt(colT[latest]), '') +
      summaryKpi('Shift net', (net > 0 ? '+' : '') + fmt(net), trendClass) +
      summaryKpi('Needs attention', worst ? worst.area + ' +' + fmt(worst.net) : 'None', worst ? 'hot' : 'neutral') +
      summaryKpi('Cleared most', best ? best.area + ' ' + fmt(best.net) : 'None', best ? 'good' : 'neutral');
    // What the shift before this one handed over, when we have their sheet.
    var inc = inboundHandoff();
    if (inc) {
      strip += summaryKpi('Inherited from ' + shiftName(inc.fromShift.code),
        (inc.delta > 0 ? '+' : '') + fmt(inc.delta),
        inc.delta > CREEP ? 'hot' : (inc.delta < 0 ? 'good' : 'neutral'));
    }
    hostEl.innerHTML = strip;
  }

  function latestPullTime() {
    var store = loadLocStore(curDate, curCode), latest = null;
    Object.keys(store || {}).forEach(function (slot) {
      var ts = store[slot] && store[slot].ts;
      var time = ts ? new Date(ts).getTime() : NaN;
      if (isFinite(time) && (latest === null || time > latest)) latest = time;
    });
    return latest;
  }
  function pullAgeText(time) {
    if (time === null) return 'Manual data';
    var mins = Math.max(0, Math.round((Date.now() - time) / 60000));
    if (mins < 1) return 'Pulled just now';
    if (mins < 60) return 'Pulled ' + mins + 'm ago';
    var hours = Math.floor(mins / 60), remainder = mins % 60;
    return 'Pulled ' + hours + 'h' + (remainder ? ' ' + remainder + 'm' : '') + ' ago';
  }
  function renderDataHealth(ids, colAny) {
    var el = $('dataHealthStrip');
    if (!el) return;
    var filled = ids.filter(function (slot) { return colAny[slot]; }).length;
    var complete = !!colAny[ids[ids.length - 1]];
    var lastPull = latestPullTime();
    var stale = lastPull !== null && Date.now() - lastPull > 15 * 60000;
    el.className = 'data-health' + (stale ? ' stale' : ((!complete || lastPull === null) ? ' warn' : ''));
    el.innerHTML = '<span class="health-dot"></span><span>' + filled + '/' + ids.length + ' counts</span>' +
      '<span class="health-sep">•</span><span>' + (complete ? 'EOS complete' : 'EOS pending') + '</span>' +
      '<span class="health-sep">•</span><span>' + esc(pullAgeText(lastPull)) + '</span>';
  }

  function opsTimingLabel(timing) {
    return /^c[1-6]$/.test(timing) ? timing.toUpperCase() :
      (timing === 'now' ? 'Now' : (timing === 'next' ? 'Next-shift SOS' : 'Current EOS'));
  }
  function centralTimeParts(now) {
    var parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(now || new Date());
    var out = {};
    parts.forEach(function (part) { if (part.type !== 'literal') out[part.type] = Number(part.value); });
    return out;
  }
  function clockLabel(minutes) {
    if (minutes <= 0) return 'Shift complete';
    var hours = Math.floor(minutes / 60), mins = minutes % 60;
    return String(hours).padStart(2, '0') + 'h ' + String(mins).padStart(2, '0') + 'm';
  }
  function timeOfDayLabel(minutes) {
    minutes = ((minutes % 1440) + 1440) % 1440;
    return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
  }
  function opsClockData(plan, now) {
    var mode = plan.plannerShift || (isNightCode(curCode) ? 'nights' : 'days');
    var nights = mode === 'nights';
    var current = centralTimeParts(now);
    var minute = current.hour * 60 + current.minute + current.second / 60;
    var start = nights ? NIGHT_START : DAY_START;
    var end = (nights ? NIGHT_EOS : DAY_EOS) + (plan.met ? MET_EXTRA : 0);
    var remaining = 0, state = 'complete';
    if (nights) {
      if (minute < end) {
        remaining = Math.ceil(end - minute);
        state = 'active';
      } else if (minute >= start) {
        remaining = Math.ceil(24 * 60 - minute + end);
        state = 'active';
      }
    } else if (minute < start) {
      remaining = end - start;
      state = 'before';
    } else if (minute < end) {
      remaining = Math.ceil(end - minute);
      state = 'active';
    }
    return {
      mode: mode,
      shiftLabel: nights ? 'Night shift' : 'Day shift',
      cutoffLabel: timeOfDayLabel(end),
      met: plan.met,
      state: state,
      remainingMinutes: remaining,
      remainingHours: remaining / 60,
      remainingLabel: clockLabel(remaining)
    };
  }
  function renderOpsClock(plan) {
    var clock = opsClockData(plan);
    $('wrap').setAttribute('data-met', clock.met ? 'true' : 'false');
    if ($('opsTimeRemaining')) $('opsTimeRemaining').textContent = clock.remainingLabel;
    if ($('opsTimerMeta')) {
      $('opsTimerMeta').textContent = clock.shiftLabel + ' · ' + (clock.met ? 'MET EOS ' : 'Standard EOS ') + clock.cutoffLabel +
        (clock.state === 'before' ? ' · starts ' + timeOfDayLabel(DAY_START) : '');
      $('headerClock').title = $('opsTimerMeta').textContent;
      $('headerClock').setAttribute('aria-label', clock.remainingLabel + ' · ' + $('opsTimerMeta').textContent);
      $('clockCutoffLabel').textContent = clock.met ? 'MET EOS' : 'EOS';
    }
    return clock;
  }
  function opsAreaReference(areas, currentValues) {
    var samples = [], previous = prevShiftOf(curDate, curCode);
    for (var i = 0; i < 14 && samples.length < 6; i++) {
      var info = findSheetFor(previous.date, previous.dayNight);
      var edge = info && sheetEdge(info, 'last');
      if (edge && edge.total > 0 && edge.slot === sheetSlots(info.data).slice(-1)[0]) samples.push(edge);
      previous = prevShiftOf(previous.date, codeFor(previous.date, previous.dayNight));
    }
    var reference = {}, recent = {};
    if (samples.length) {
      areas.forEach(function (area) {
        recent[area] = forecastMedian(samples.map(function (sample) {
          return Math.max(0, Number(sample.areas[area]) || 0);
        }));
        reference[area] = forecastMedian(samples.map(function (sample) {
          return Math.max(0, Number(sample.areas[area]) || 0) / sample.total;
        }));
      });
    } else {
      areas.forEach(function (area) { reference[area] = Math.max(0, Number(currentValues[area]) || 0); });
    }
    return { shares: reference, recent: recent, sampleCount: samples.length,
      label: samples.length > 1 ? 'recent ' + samples.length + ' completed shifts' :
        (samples.length ? 'previous shift EOS' : 'current pile mix') };
  }
  function opsFixedRoleForArea(area) {
    var name = normName(area);
    if (['inbounddock', 'ibdock', 'ibd', 'npc', 'rpnd', 'ppr'].some(function (prefix) {
      return name === prefix || name.indexOf(prefix) === 0;
    })) return 'IB';
    if (['transferoutdock', 'transferout', 'fluid', 'eol', 'uis', 'mansort', 'sort', 'roboticworkcells'].some(function (prefix) {
      return name === prefix || name.indexOf(prefix) === 0;
    })) return 'OB';
    return null;
  }
  function opsRoleForArea(area, plan) {
    return opsFixedRoleForArea(area) || (plan.areaRoles && plan.areaRoles[area]) ||
      (normName(area) === 'rmeamnesty' ? 'IB' : 'OB');
  }
  function opsRateForArea(area, plan) {
    return opsRoleForArea(area, plan) === 'IB' ? plan.ibThroughput : plan.throughput;
  }
  function opsStaffForWork(workHours, remainingHours) {
    return workHours > 0 ? (remainingHours > 0 ? Math.ceil(workHours / remainingHours) : null) : 0;
  }
  function opsStaffByRole(hours, remainingHours) {
    var ib = opsStaffForWork(hours.IB, remainingHours);
    var ob = opsStaffForWork(hours.OB, remainingHours);
    return { IB: ib, OB: ob, total: ib === null || ob === null ? null : ib + ob };
  }
  function opsRoleMixLabel(staff) {
    return staff.total === null ? '' : ' (' + staff.IB + ' IB, ' + staff.OB + ' OB)';
  }
  /* @public-omit:start */
  function opsRosterSnapshot(area) {
    var board = ROSTER_AREA_BOARD[area];
    var siteMatch = location.pathname.match(/^\/([a-z0-9]+)\/icqa\/piles/i);
    if (!board || !siteMatch || readOnly) return null;
    var snap = gGet(NS + 'roster-ps-' + siteMatch[1].toLowerCase() + '-' + board, null);
    var age = snap && Date.now() - Number(snap.capturedAt);
    return snap && snap.area === area && snap.date === curDate && snap.code === curCode &&
      isFinite(age) && age >= 0 && age <= ROSTER_HC_MAX_AGE_MS &&
      Number.isInteger(snap.staffed) && snap.staffed >= 0 ? snap : null;
  }
  /* @public-omit:start */
  /* @public-omit:end */

  function opsRosterLabel(area) {
    return area === 'Jackpot' ? 'Roster JP' : (area === 'RME Amnesty' ? 'Roster Amnesty' : 'Roster');
  }
  /* @public-omit:end */

  function opsStaffLabel(staff, role) {
    return staff === null ? 'No PS estimate' : staff + ' ' + (role ? role + ' ' : '') + 'PS';
  }
  function opsPlannedPsLabel(staff) { return staff === null ? 'No PS estimate' : staff + ' planned PS'; }
  /** Without a headcount the plan leads with the areas to staff first. */
  function opsFirstAreas(focus) {
    return focus.slice(0, 3).map(function (row) { return row.area; }).join(', ') +
      (focus.length > 3 ? ' +' + (focus.length - 3) + ' more' : '');
  }
  function opsNoHeadcountText(clock) {
    return clock.remainingMinutes > 0 ? clock.remainingLabel + ' left is too short for a PS headcount' :
      'Shift time has elapsed, so there is no PS headcount';
  }
  function opsMoveLabel(delta) {
    return delta > 0 ? 'Add ' + delta + ' PS' : (delta < 0 ? 'Reassign ' + (-delta) + ' PS' : 'Hold HC');
  }
  function opsSideMoveText(entry) {
    if (entry.currentHc === null) return 'Reported PS HC unavailable';
    if (entry.staff === null) return fmt(entry.currentHc) + ' reported PS · staffing deadline elapsed';
    return fmt(entry.currentHc) + ' reported PS → ' + opsPlannedPsLabel(entry.staff) + ' · ' + opsMoveLabel(entry.delta);
  }
  function opsLocationSide(location) {
    var east = /\beast\b/i.test(location || ''), west = /\bwest\b/i.test(location || '');
    return east && !west ? 'East' : (west && !east ? 'West' : 'Unassigned');
  }
  // Building zones listed after East and West; they are not part of the East/West comparison.
  var OPS_ZONES = ['MOB', 'Middle IBD', 'Unassigned'];
  function opsSideLabel(side) {
    return side === 'MOB' ? DEPT_MOB : (side === 'Unassigned' ? 'Other locations' : side);
  }
  /** The PS post a report location belongs to. Locations sharing a post are staffed together. */
  function opsPost(loc) {
    var location = loc.location || '', name = normName(location), side = opsLocationSide(location);
    if (name === 'polek9') return { label: 'West Robots / EOL', side: 'West' };
    if (name === 'roboticworkcells' || (side === 'Unassigned' && normName(loc.sourceArea || '') === 'roboticworkcells'))
      return { label: 'East EOL', side: 'East' };
    if (name === 'preppalletreceive' || name === 'ppr') return { label: 'East IBD', side: 'East' };
    if (side === 'Unassigned') {
      if (name === 'npcgarage' || name === 'middleibdock' || name === 'middleibd') side = 'Middle IBD';
      else if (classifyLoc(loc.sourceArea, location).dept === DEPT_MOB) side = 'MOB';
    }
    if (/^ms\s*lane/i.test(location)) return { label: 'Sort', side: side };
    var station = /^uis\s*stations?\s*(\d+)/i.exec(location);
    var first = station ? Number(station[1]) : 0;
    if (first >= 1 && first <= 43)
      return { label: first <= 26 ? 'UIS 5#' : (first <= 35 ? 'UIS 20#' : 'UIS ATR'), side: side };
    return { label: location, side: side };
  }
  function opsSideBreakdown(focus, latest, plan, remainingHours) {
    var sides = { East: { cut: 0, locations: [] }, West: { cut: 0, locations: [] } };
    OPS_ZONES.forEach(function (zone) { sides[zone] = { cut: 0, locations: [] }; });
    var detail = loadLocStore(curDate, curCode)[latest.slot];
    var groups = groupRowsByCondensedArea(detail && detail.rows);
    var byArea = {};
    Object.keys(groups).forEach(function (area) {
      if (!Object.prototype.hasOwnProperty.call(latest.areas, area)) return;
      var posts = {};
      byArea[area] = [];
      groups[area].forEach(function (loc) {
        var hc = loc.psHc === null || loc.psHc === undefined ? null : Number(loc.psHc);
        var total = Math.max(0, Number(loc.total) || 0);
        var post = opsPost(loc), key = post.side + '|' + post.label;
        var entry = posts[key];
        if (!entry) {
          entry = posts[key] = { area: area, post: post.label, sources: [], total: 0,
            role: opsRoleForArea(area, plan), rate: opsRateForArea(area, plan), cut: 0, fromReport: true,
            currentHc: 0 };
          sides[post.side].locations.push(entry);
          byArea[area].push(entry);
        }
        entry.sources.push({ location: loc.location, total: total });
        entry.total += total;
        entry.currentHc = entry.currentHc !== null && hc !== null && isFinite(hc) && hc >= 0
          ? entry.currentHc + hc : null;
      });
      byArea[area].forEach(function (entry) {
        var counted = entry.sources.filter(function (source) { return source.total > 0; });
        var names = (counted.length ? counted : entry.sources).map(function (source) { return source.location; })
          .sort(function (a, b) { return a.localeCompare(b, undefined, { numeric: true }); });
        entry.location = names.length === 1 && names[0] === entry.post ? entry.post :
          entry.post + ' (' + names.join(', ') + ')';
      });
    });
    focus.forEach(function (row) {
      var locations = (byArea[row.area] || []).filter(function (loc) { return loc.total > 0; });
      var reported = locations.reduce(function (sum, loc) { return sum + loc.total; }, 0);
      var latestCount = Math.max(0, Number(latest.areas[row.area]) || 0);
      var locatedCut = reported && latestCount
        ? Math.min(row.cut, Math.round(row.cut * Math.min(1, reported / latestCount))) : 0;
      var remaining = locatedCut;
      locations.forEach(function (loc, index) {
        var cut = index === locations.length - 1 ? remaining :
          Math.min(remaining, Math.round(locatedCut * loc.total / reported));
        remaining -= cut;
        loc.cut += cut;
      });
      if (row.cut > locatedCut) sides.Unassigned.locations.push({
        area: row.area, location: (row.area === 'RME Amnesty' ? 'Amnesty' : row.area) + ' (no location detail)', total: 0,
        role: row.role, rate: row.rate, cut: row.cut - locatedCut, currentHc: null, fromReport: false
      });
    });
    Object.keys(sides).forEach(function (side) {
      var entry = sides[side];
      entry.cut = entry.locations.reduce(function (sum, loc) { return sum + loc.cut; }, 0);
      entry.roleHours = { IB: 0, OB: 0 };
      entry.locations.forEach(function (loc) { entry.roleHours[loc.role] += loc.cut / loc.rate; });
      entry.workHours = entry.roleHours.IB + entry.roleHours.OB;
      entry.rotatingRoleStaff = opsStaffByRole(entry.roleHours, remainingHours);
      entry.locations.forEach(function (loc) {
        loc.staff = opsStaffForWork(loc.cut / loc.rate, remainingHours);
        loc.delta = loc.currentHc === null || loc.staff === null ? null : loc.staff - loc.currentHc;
      });
      entry.roleStaff = { IB: 0, OB: 0, total: 0 };
      entry.locations.forEach(function (loc) {
        if (loc.staff === null) { entry.roleStaff[loc.role] = null; return; }
        if (entry.roleStaff[loc.role] !== null) entry.roleStaff[loc.role] += loc.staff;
      });
      entry.roleStaff.total = entry.roleStaff.IB === null || entry.roleStaff.OB === null ? null :
        entry.roleStaff.IB + entry.roleStaff.OB;
      entry.staff = entry.roleStaff.total;
      var reportedLocations = entry.locations.filter(function (loc) { return loc.fromReport; });
      entry.currentHc = reportedLocations.length && reportedLocations.every(function (loc) { return loc.currentHc !== null; }) &&
        reportedLocations.length === entry.locations.length
        ? reportedLocations.reduce(function (sum, loc) { return sum + loc.currentHc; }, 0) : null;
      entry.delta = entry.currentHc === null || entry.staff === null ? null : entry.staff - entry.currentHc;
      entry.locations = entry.locations.filter(function (loc) { return loc.cut > 0 || loc.currentHc > 0; })
        .sort(function (a, b) { return b.cut - a.cut || a.location.localeCompare(b.location); });
    });
    return sides;
  }
  function opsPlanData(forecast) {
    var plan = normalizeOpsPlan(dayData.opsPlan);
    if (!plan.target) return null;
    var current = { date: curDate, code: curCode, data: dayData };
    var latest = sheetEdge(current, 'last');
    if (!latest) return { plan: plan, basis: null, gap: null, staff: null, focus: [] };
    var data = forecast === undefined ? forecastData() : forecast;
    var basis = latest.total, areaValues = latest.areas;
    var countTiming = /^c([1-6])$/.exec(plan.timing);
    if (countTiming) {
      var slot = countTiming[1];
      var selected = Number(slot) <= slotTotalOf(dayData.config) ? sheetColumn(dayData, slot) : null;
      if (!selected || (selected.total === 0 && dayData.historyReports && dayData.historyReports[slot]))
        return { plan: plan, basis: null, gap: null, staff: null, focus: [] };
      latest = { slot: slot, total: selected.total, areas: selected.areas };
      basis = selected.total;
      areaValues = selected.areas;
    } else if (plan.timing === 'eos' && data) {
      basis = data.currentEos;
      areaValues = {};
      data.rows.forEach(function (row) { areaValues[row.area] = row.base; });
    } else if (plan.timing === 'next' && data) {
      basis = data.dynamicBaseline;
      areaValues = {};
      data.rows.forEach(function (row) { areaValues[row.area] = row.predictions[0]; });
    }
    basis = Math.max(0, Math.round(Number(basis) || 0));
    var gap = Math.max(0, basis - plan.target);
    var areas = Object.keys(areaValues || {});
    Object.keys(plan.areaTargets).forEach(function (area) {
      if (areas.indexOf(area) === -1) areas.push(area);
    });
    var reference = opsAreaReference(areas, areaValues);
    var first = sheetColumn(dayData, '1');
    var latestAreas = latest.areas || {};
    var manualTotal = areas.reduce(function (sum, area) {
      return sum + (Object.prototype.hasOwnProperty.call(plan.areaTargets, area) ? plan.areaTargets[area] : 0);
    }, 0);
    var autoBudget = Math.max(0, plan.target - manualTotal);
    var autoWeight = areas.reduce(function (sum, area) {
      return sum + (Object.prototype.hasOwnProperty.call(plan.areaTargets, area) ? 0 : reference.shares[area] || 0);
    }, 0);
    var autoCurrent = areas.reduce(function (sum, area) {
      return sum + (Object.prototype.hasOwnProperty.call(plan.areaTargets, area) ? 0 : Math.max(0, Number(areaValues[area]) || 0));
    }, 0);
    var focus = areas.map(function (area) {
      var currentValue = Math.max(0, Number(areaValues[area]) || 0);
      var manual = Object.prototype.hasOwnProperty.call(plan.areaTargets, area);
      var weight = reference.shares[area] || 0;
      var desired = manual ? plan.areaTargets[area] :
        autoBudget * (autoWeight > 0 ? weight / autoWeight :
          (autoCurrent > 0 ? currentValue / autoCurrent : 0));
      var sinceSos = first && first.areas[area] !== undefined && latestAreas[area] !== undefined
        ? Number(latestAreas[area]) - Number(first.areas[area]) : null;
      var vsRecent = reference.sampleCount && latestAreas[area] !== undefined
        ? Math.round(Number(latestAreas[area]) - reference.recent[area]) : null;
      return { area: area, current: currentValue, desired: desired,
        raw: Math.max(0, currentValue - desired), manual: manual,
        sinceSos: sinceSos, vsRecent: vsRecent,
        cut: manual ? Math.max(0, Math.round(currentValue - desired)) : 0 };
    });
    var forced = focus.reduce(function (sum, row) { return sum + row.cut; }, 0);
    var remainingGap = Math.max(0, gap - forced);
    var candidates = focus.filter(function (row) { return !row.manual && row.current > 0; });
    if (!candidates.length) candidates = focus.filter(function (row) { return row.current > row.cut; });
    var weightTotal = candidates.reduce(function (sum, row) { return sum + row.raw; }, 0);
    var useRaw = weightTotal > 0;
    if (!useRaw) weightTotal = candidates.reduce(function (sum, row) { return sum + row.current - row.cut; }, 0);
    candidates.forEach(function (row, index) {
      var weight = useRaw ? row.raw : row.current - row.cut;
      var cut = index === candidates.length - 1 ? remainingGap :
        Math.round(Math.max(0, gap - forced) * weight / weightTotal);
      cut = Math.max(0, Math.min(remainingGap, row.current - row.cut, cut));
      row.cut += cut;
      remainingGap -= cut;
    });
    if (remainingGap) focus.forEach(function (row) {
      var extra = Math.min(remainingGap, row.current - row.cut);
      if (extra > 0) { row.cut += extra; remainingGap -= extra; }
    });
    var work = focus.reduce(function (sum, row) { return sum + row.cut; }, 0);
    var clock = opsClockData(plan);
    // Late in the shift a headcount measures the clock rather than the work (1,000+ PS with a
    // minute left), so none is given and the areas under the most pile pressure lead instead.
    var staffHours = clock.remainingMinutes >= OPS_STAFF_LEAD ? clock.remainingHours : 0;
    focus.forEach(function (row) {
      row.percent = work ? Math.round(row.cut * 100 / work) : 0;
      row.role = opsRoleForArea(row.area, plan);
      row.rate = opsRateForArea(row.area, plan);
      row.workHours = row.cut / row.rate;
      row.staff = opsStaffForWork(row.workHours, staffHours);
      row.pressure = Math.max(0, row.sinceSos || 0) + Math.max(0, row.vsRecent || 0);
    });
    var roleHours = { IB: 0, OB: 0 };
    focus.forEach(function (row) { roleHours[row.role] += row.workHours; });
    var workHours = roleHours.IB + roleHours.OB;
    var roleStaff = opsStaffByRole(roleHours, staffHours);
    var rotatingStaff = roleStaff.total;
    var progress = focus.filter(function (row) {
      return row.cut === 0 && (row.sinceSos < 0 || row.vsRecent < 0);
    }).sort(function (a, b) { return (a.sinceSos || 0) - (b.sinceSos || 0); });
    focus = focus.filter(function (row) { return row.cut > 0; })
      .sort(function (a, b) {
        return (staffHours ? 0 : b.pressure - a.pressure) ||
          b.workHours - a.workHours || b.cut - a.cut || a.area.localeCompare(b.area);
      });
    /* @public-omit:start */
    focus.forEach(function (row) { row.roster = opsRosterSnapshot(row.area); });
    var rosterCount = focus.filter(function (row) { return !!row.roster; }).length;
    /* @public-omit:end */
    var deployRoleStaff = { IB: 0, OB: 0, total: 0 };
    focus.forEach(function (row) {
      if (row.staff === null) { deployRoleStaff[row.role] = null; return; }
      if (deployRoleStaff[row.role] !== null) deployRoleStaff[row.role] += row.staff;
    });
    deployRoleStaff.total = deployRoleStaff.IB === null || deployRoleStaff.OB === null ? null :
      deployRoleStaff.IB + deployRoleStaff.OB;
    var staff = deployRoleStaff.total;
    var sides = opsSideBreakdown(focus, latest, plan, staffHours);
    return {
      plan: plan,
      timingLabel: opsTimingLabel(plan.timing),
      basis: basis,
      gap: gap,
      work: work,
      workHours: workHours,
      staff: staff,
      roleStaff: roleStaff,
      deployRoleStaff: deployRoleStaff,
      rotatingStaff: rotatingStaff,
      /* @public-omit:start */
      rosterCount: rosterCount,
      /* @public-omit:end */
      clock: clock,
      focus: focus,
      sides: sides,
      progress: progress,
      referenceLabel: reference.label
    };
  }
  function opsProgressText(row) {
    var parts = [];
    if (row.sinceSos < 0) parts.push('−' + fmt(-row.sinceSos) + ' since SOS');
    if (row.vsRecent < 0) parts.push('−' + fmt(-row.vsRecent) + ' vs recent EOS');
    return parts.join(' · ');
  }
  function opsPressureText(row) {
    var parts = [];
    if (row.sinceSos > 0) parts.push('+' + fmt(row.sinceSos) + ' since SOS');
    if (row.vsRecent > 0) parts.push('+' + fmt(row.vsRecent) + ' vs recent EOS');
    return parts.join(' · ');
  }
  function opsSideOrder(sides) {
    return sides.West.workHours > sides.East.workHours ? ['West', 'East'] : ['East', 'West'];
  }
  function opsSideSummaryHtml(data) {
    if (!data.work) return '';
    var sides = data.sides, known = sides.East.cut + sides.West.cut;
    var winner = sides.West.workHours > sides.East.workHours ? 'West' : 'East';
    var difference = Math.round(Math.abs(sides.West.workHours - sides.East.workHours) * 60);
    var heading = !known ? 'East/west detail unavailable for this count' :
      (difference ? winner + ' needs more PS time · +' + fmt(difference) + ' PS-min' :
        'East and West need equal identified PS time');
    var h = '<div class="ops-side-summary"><b>' + heading + '</b>';
    var detail = '', postCount = 0;
    opsSideOrder(sides).concat(OPS_ZONES).forEach(function (side) {
      var entry = sides[side];
      if (OPS_ZONES.indexOf(side) !== -1 && !entry.cut && !entry.locations.length) return;
      h += '<div class="ops-side-row"><strong>' + opsSideLabel(side) + ' · ' + opsPlannedPsLabel(entry.staff) +
        opsRoleMixLabel(entry.roleStaff) +
        ' · −' + fmt(entry.cut) + ' piles · ~' + fmt(Math.ceil(entry.workHours * 60)) + ' PS-min</strong>' +
        '<span class="ops-move">' + opsSideMoveText(entry) + '</span></div>';
      if (entry.locations.length) detail += '<div class="ops-location-group"><strong>' + opsSideLabel(side) + '</strong>';
      entry.locations.forEach(function (loc) {
        postCount++;
        detail += '<span class="ops-location-detail">' + esc(loc.location) + ' · ' + opsStaffLabel(loc.staff, loc.role) +
          ' · −' + fmt(loc.cut) + ' piles' + (loc.delta === null ? '' :
            ' · ' + fmt(loc.currentHc) + ' reported · ' + opsMoveLabel(loc.delta)) + '</span>';
      });
      if (entry.locations.length) detail += '</div>';
    });
    h += '<details class="ops-side-details"><summary>Location plan · ' + fmt(postCount) +
      ' PS post' + (postCount === 1 ? '' : 's') + '</summary>' + detail +
      '<p>Planned PS uses ' + fmt(data.plan.throughput) + ' OB and ' + fmt(data.plan.ibThroughput) +
      ' IB piles/PS/hour. Reassign figures compare only target-clearing work with PS HC in the latest report; confirm other duties before moving HC. Locations sharing a PS post are planned together. Only East and West are compared; ' + esc(DEPT_MOB) + ', Middle IBD and other locations are listed separately.</p></details></div>';
    return h;
  }
  function opsSuggestionsHtml(data) {
    if (!data) return '<div class="ops-empty">Add a target to generate a shift-ready action plan.</div>';
    if (data.basis === null) {
      var countTiming = /^c([1-6])$/.exec(data.plan.timing);
      if (countTiming) {
        var count = Number(countTiming[1]);
        return '<div class="ops-empty"><b>C' + count + ' count unavailable.</b> ' +
          (count > slotTotalOf(dayData.config) ? 'Set Counts to ' + count + ' or more, then pull or enter C' + count + '.' :
            'Pull or enter C' + count + ' to build this plan.') + '</div>';
      }
      return '<div class="ops-empty"><b>No count available yet.</b> Pull or enter a count to build the plan.</div>';
    }
    var met = data.work === 0;
    var h = '<div class="ops-results"><div class="ops-result-grid">' +
      '<div class="ops-result"><span>' + esc(data.timingLabel) + ' baseline</span><b>' + fmt(data.basis) + '</b></div>' +
      '<div class="ops-result"><span>Operations target</span><b>' + fmt(data.plan.target) + '</b></div>' +
      '<div class="ops-result ' + (met ? 'good' : 'bad') + '"><span>Required reduction</span><b>' +
      (met ? 'Target met' : fmt(data.work)) + '</b></div></div>' +
      (data.staff === null ?
        '<div class="ops-staff"><b>Staff first</b><div><b>' + esc(opsFirstAreas(data.focus)) +
        '</b><span>Closest to blowing up: most piles gained since SOS and held above recent EOS · ' +
        esc(opsNoHeadcountText(data.clock)) + ' · estimate only</span></div></div>' :
        '<div class="ops-staff"><b>' + opsStaffLabel(data.staff) +
        '</b><div><b>Deploy to ' + data.focus.length + ' area' + (data.focus.length === 1 ? '' : 's') +
        ' · ' + data.deployRoleStaff.IB + ' IB / ' + data.deployRoleStaff.OB + ' OB' +
        '</b><span>' + opsStaffLabel(data.rotatingStaff) + ' if rotated · OB ' + fmt(data.plan.throughput) +
        ' · IB ' + fmt(data.plan.ibThroughput) + ' piles / PS / hour × ' +
        esc(data.clock.remainingLabel) + ' remaining · estimate only</span></div></div>');
    /* @public-omit:start */
    h += '<div class="ops-zone-status">' + (data.rosterCount ?
      'Recent Roster roster HC available for ' + data.rosterCount + ' of ' + data.focus.length + ' priority areas.' :
      'No recent Roster roster HC. Area staffing still uses the pile target.') + '</div>';
    /* @public-omit:end */
    if (met) {
      h += '<div class="ops-focus"><div class="ops-focus-title"><span>Priority focus</span><span>Hold the line</span></div>' +
        '<div class="ops-focus-row hold"><span class="name">The active baseline and area goals are met.</span><span class="cut">0 to clear</span></div></div>';
    } else {
      h += '<div class="ops-focus"><div class="ops-focus-title"><span>Priority focus</span><span>' +
        (data.staff === null ? 'Team' : 'PS') + ' / reduction</span></div>';
      data.focus.forEach(function (row, index) {
        var trend = [opsPressureText(row), opsProgressText(row)].filter(Boolean).join(' · ');
        var zoneLine = '';
        /* @public-omit:start */
        if (row.roster) zoneLine = '<span class="ops-zone-hc">' + opsRosterLabel(row.area) + ': ' + fmt(row.roster.staffed) + ' staffed · ' +
          (row.staff === null ? 'deadline elapsed' : opsMoveLabel(row.staff - row.roster.staffed)) +
          ' for this pile target</span>';
        /* @public-omit:end */
        h += '<div class="ops-focus-row urgent' + (index === 0 ? ' first' : '') + '" data-area="' + esc(row.area) +
          '"><div><span class="priority-label">' + (index === 0 ? 'Start here' : 'Next focus') +
          '</span><span class="name" title="' + esc(row.area) + '">' + esc(row.area) +
          '</span><span class="progress">' + row.role + ' · ' + fmt(row.rate) + ' piles / PS / hour' +
          (trend ? ' · ' + esc(trend) : '') + '</span>' +
          '</div><span class="cut"><span class="area-staff">' + (row.staff === null ? 'Send ' + row.role + ' PS' : 'Assign ' + opsStaffLabel(row.staff, row.role)) +
          '</span><span class="pile-cut">−' + fmt(row.cut) + ' · ' + row.percent + '%</span></span>' +
          zoneLine + '</div>';
      });
      h += '</div>';
    }
    h += opsSideSummaryHtml(data);
    if (data.progress.length) {
      h += '<div class="ops-progress"><b>Progress already made</b> · ' + data.progress.slice(0, 3).map(function (row) {
        return esc(row.area) + ' ' + esc(opsProgressText(row));
      }).join(' · ') + '</div>';
    }
    var zoneRosterNote = '';
    /* @public-omit:start */
    zoneRosterNote = ' Roster JP reflects the RPND JP role, which may not cover all ATAC work; Roster Amnesty reflects the IQ Amnesty role.';
    /* @public-omit:end */
    h += '<div class="ops-plan-note">Priority is allocated from the ' + esc(data.referenceLabel) +
      ' and the active operations target. Area goals are fixed ceilings. IBD, RPND, NPC and PPR use the IB rate; Fluid, EOL, UIS and Mansort use OB. Set the assigned team for Jackpot (including ATAC) and other flexible areas under PS teams. Flexible areas use OB until changed, except RME Amnesty in Inbound Quality, which defaults to IB. ATAC may need extra time; its estimate uses the selected team’s standard rate. The headline is the sum of PS posts across red areas if staffed together. The rotating minimum lets PS move between areas assigned to the same team. With under ' + OPS_STAFF_LEAD +
      ' minutes left, or after the cutoff, there is no PS headcount: the areas to staff first are ordered by piles gained since SOS plus piles above their recent EOS level, then by PS time.' + zoneRosterNote +
      (data.work > data.gap ? ' Area goals require ' + fmt(data.work - data.gap) + ' more piles cleared than the overall target alone.' : '') +
      '</div></div>';
    return h;
  }
  function opsDraftKey(control) {
    return control.id ||
      (control.classList.contains('ops-area-role') ? 'role:' : 'goal:') + control.getAttribute('data-area');
  }
  function noteOpsDraft(event) {
    var control = event.target;
    if (readOnly || !control || !control.matches(OPS_DRAFT_CONTROLS)) return;
    if (!opsDraft) opsDraft = {};
    opsDraft[opsDraftKey(control)] = control.value;
  }
  // keepDraft is for background refreshes (recompute): controls the user has
  // edited but not applied keep what was typed. Every other caller shows the saved plan.
  function renderOpsPlanner(keepDraft) {
    var plan = normalizeOpsPlan(dayData.opsPlan);
    var target = $('opsTarget'), timing = $('opsTiming'), throughput = $('opsThroughput'), ibThroughput = $('opsIbThroughput');
    if (!target || !timing || !throughput || !ibThroughput) return;
    if (!keepDraft) opsDraft = opsGoalHtml = null;
    var draft = opsDraft || {};
    var savedValues = {
      opsTarget: String(plan.target || ''), opsTiming: plan.timing,
      opsThroughput: String(plan.throughput), opsIbThroughput: String(plan.ibThroughput)
    };
    [target, timing, throughput, ibThroughput].forEach(function (control) {
      if (!Object.prototype.hasOwnProperty.call(draft, control.id)) control.value = savedValues[control.id];
    });
    var goalList = $('opsAreaGoalList');
    if (goalList) {
      var edge = sheetEdge({ date: curDate, code: curCode, data: dayData }, 'last');
      var areas = edge ? Object.keys(edge.areas) : [];
      Object.keys(plan.areaTargets).forEach(function (area) {
        if (areas.indexOf(area) === -1) areas.push(area);
      });
      Object.keys(plan.areaRoles).forEach(function (area) {
        if (areas.indexOf(area) === -1) areas.push(area);
      });
      var goalHtml = areas.length ? areas.map(function (area) {
        var value = Object.prototype.hasOwnProperty.call(plan.areaTargets, area) ? plan.areaTargets[area] : '';
        var flexible = !opsFixedRoleForArea(area);
        var role = opsRoleForArea(area, plan);
        return '<label>' + esc(area) + (area === 'Jackpot' ? ' (incl. ATAC)' : '') +
          '<input type="number" class="ops-area-goal" data-area="' + esc(area) +
          '" min="0" step="25" placeholder="Auto" value="' + value + '"' + (readOnly ? ' disabled' : '') + '>' +
          (flexible ? '<select class="ops-area-role" data-area="' + esc(area) + '" aria-label="' + esc(area) +
            ' assigned PS team"' + (readOnly ? ' disabled' : '') + '><option value="OB"' + (role === 'OB' ? ' selected' : '') +
            '>OB PS' + (normName(area) === 'rmeamnesty' ? '' : ' (default)') + '</option><option value="IB"' +
            (role === 'IB' ? ' selected' : '') + '>IB PS' + (normName(area) === 'rmeamnesty' ? ' (default)' : '') + '</option></select>' : '') + '</label>';
      }).join('') : '<span class="ops-empty">Add a count to set area goals.</span>';
      // An unchanged list is left alone on a background refresh, so the live
      // controls keep their edits, focus and caret.
      if (goalHtml !== opsGoalHtml) {
        var active = root.activeElement;
        var activeKey = active && goalList.contains(active) ? opsDraftKey(active) : null;
        goalList.innerHTML = opsGoalHtml = goalHtml;
        Array.prototype.forEach.call(goalList.querySelectorAll(OPS_DRAFT_CONTROLS), function (control) {
          var key = opsDraftKey(control);
          if (Object.prototype.hasOwnProperty.call(draft, key)) control.value = draft[key];
          if (key === activeKey) control.focus();
        });
      }
    }
    [target, timing, throughput, ibThroughput].forEach(function (control) { control.disabled = readOnly; });
    ['opsMetToggle', 'headerMetToggle'].forEach(function (id) {
      var toggle = $(id);
      if (!toggle) return;
      toggle.textContent = plan.met ? 'MET: On' : 'MET: Off';
      toggle.setAttribute('aria-pressed', plan.met ? 'true' : 'false');
      toggle.disabled = readOnly;
    });
    var clock = renderOpsClock(plan);
    if ($('opsShiftToggle')) {
      $('opsShiftToggle').textContent = clock.mode === 'nights' ? 'Dayshift' : 'Nightshift';
      $('opsShiftToggle').title = 'Use the ' + (clock.mode === 'nights' ? 'Dayshift' : 'Nightshift') + ' planning schedule';
      $('opsShiftToggle').disabled = readOnly;
    }
    var data = opsPlanData();
    if ($('opsPlannerSummary')) {
      $('opsPlannerSummary').textContent = plan.target
        ? fmt(plan.target) + ' · ' + opsTimingLabel(plan.timing)
        : 'Not set';
    }
    $('opsSuggestions').className = data ? '' : 'ops-empty';
    $('opsSuggestions').innerHTML = opsSuggestionsHtml(data);
    $('copyOpsPlan').hidden = !data || data.basis === null;
  }
  function applyOpsPlan() {
    if (readOnly) return;
    var target = Number($('opsTarget').value), throughput = Number($('opsThroughput').value),
      ibThroughput = Number($('opsIbThroughput').value);
    if (!isFinite(target) || target <= 0 || !isFinite(throughput) || throughput <= 0 ||
        !isFinite(ibThroughput) || ibThroughput <= 0) {
      $('opsSuggestions').className = 'ops-empty';
      $('opsSuggestions').innerHTML = '<b>Check the plan inputs.</b> Target and both PS rates must be greater than zero.';
      return;
    }
    var areaTargets = {}, areaRoles = {}, invalidArea = false;
    Array.prototype.forEach.call(root.querySelectorAll('.ops-area-goal'), function (input) {
      if (input.value.trim() === '') return;
      var value = Number(input.value);
      if (!isFinite(value) || value < 0) { invalidArea = true; return; }
      areaTargets[input.getAttribute('data-area')] = Math.round(value);
    });
    Array.prototype.forEach.call(root.querySelectorAll('.ops-area-role'), function (input) {
      areaRoles[input.getAttribute('data-area')] = input.value;
    });
    var areaTotal = Object.keys(areaTargets).reduce(function (sum, area) { return sum + areaTargets[area]; }, 0);
    if (invalidArea || areaTotal > target) {
      $('opsSuggestions').className = 'ops-empty';
      $('opsSuggestions').innerHTML = '<b>Check the area goals.</b> They must be zero or higher and their total cannot exceed the operations target.';
      return;
    }
    var currentPlan = normalizeOpsPlan(dayData.opsPlan);
    dayData.opsPlan = normalizeOpsPlan({
      target: target,
      timing: $('opsTiming').value,
      throughput: throughput,
      ibThroughput: ibThroughput,
      plannerShift: currentPlan.plannerShift,
      met: currentPlan.met,
      areaTargets: areaTargets,
      areaRoles: areaRoles
    });
    saveDay();
    renderOpsPlanner();
    refreshAnalysisWhenVisible();
  }
  function resetOpsPlan() {
    if (readOnly) return;
    dayData.opsPlan = normalizeOpsPlan(null);
    saveDay();
    renderOpsPlanner();
    refreshAnalysisWhenVisible();
  }
  function toggleOpsMet() {
    if (readOnly) return;
    var plan = normalizeOpsPlan(dayData.opsPlan);
    plan.met = !plan.met;
    dayData.opsPlan = plan;
    saveDay();
    renderOpsPlanner();
    refreshAnalysisWhenVisible();
  }
  function toggleOpsShift() {
    if (readOnly) return;
    var plan = normalizeOpsPlan(dayData.opsPlan);
    var defaultMode = isNightCode(curCode) ? 'nights' : 'days';
    var currentMode = plan.plannerShift || defaultMode;
    var nextMode = currentMode === 'nights' ? 'days' : 'nights';
    plan.plannerShift = nextMode === defaultMode ? null : nextMode;
    dayData.opsPlan = plan;
    saveDay();
    renderOpsPlanner();
    refreshAnalysisWhenVisible();
  }
  function opsPlanText(data) {
    var lines = [
      'PS Piles operations plan — ' + (SHIFT_LABEL[curCode] || curCode) + ' · ' + curDate,
      data.timingLabel + ' baseline: ' + fmt(data.basis),
      'Target: ' + fmt(data.plan.target),
      'Required reduction: ' + fmt(data.work),
      data.staff === null ?
        'Staff first: ' + opsFirstAreas(data.focus) + ' (' + opsNoHeadcountText(data.clock) + ')' :
        'Deploy: ' + opsStaffLabel(data.staff) + opsRoleMixLabel(data.deployRoleStaff) + ' across ' + data.focus.length + ' areas\n' +
        'Rotating minimum: ' + opsStaffLabel(data.rotatingStaff) + opsRoleMixLabel(data.roleStaff),
      'Assumption: OB ' + fmt(data.plan.throughput) + ' and IB ' + fmt(data.plan.ibThroughput) + ' piles / PS / hour × ' +
        data.clock.remainingLabel + ' available (estimate only)',
      'IB: IBD, RPND, NPC, PPR. OB: Fluid, EOL, UIS, Mansort. Jackpot includes ATAC and uses the selected team; ATAC may need extra time.',
      'Priority focus:'
    ];
    if (data.work > data.gap) lines.push('Operations target gap: ' + fmt(data.gap) + ' (area goals require more)');
    if (!data.focus.length) lines.push('- Hold the line — target is met');
    data.focus.forEach(function (row) {
      var zoneNote = '';
      /* @public-omit:start */
      if (row.roster) zoneNote = ', ' + opsRosterLabel(row.area) + ' ' + fmt(row.roster.staffed) + ' staffed, ' +
        (row.staff === null ? 'deadline elapsed' : opsMoveLabel(row.staff - row.roster.staffed)) +
        ' for target-clearing work';
      /* @public-omit:end */
      lines.push('- ' + row.area + ': ' + (row.staff === null ? row.role + ' PS' : opsStaffLabel(row.staff, row.role)) +
        ', reduce about ' + fmt(row.cut) + ' piles (' + row.percent + '% of plan)' +
        (opsPressureText(row) ? ', ' + opsPressureText(row) : '') + zoneNote);
    });
    if (data.work) {
      var sides = data.sides, known = sides.East.cut + sides.West.cut;
      var winner = sides.West.workHours > sides.East.workHours ? 'West' : 'East';
      var difference = Math.round(Math.abs(sides.West.workHours - sides.East.workHours) * 60);
      lines.push('Building side (latest pulled location detail):');
      lines.push(!known ? 'East/west detail unavailable for this count.' :
        (difference ? winner + ' needs more PS time by ' + fmt(difference) + ' PS-min.' :
          'East and West need equal identified PS time.'));
      opsSideOrder(sides).concat(OPS_ZONES).forEach(function (side) {
        var entry = sides[side];
        if (OPS_ZONES.indexOf(side) !== -1 && !entry.cut && !entry.locations.length) return;
        lines.push('- ' + opsSideLabel(side) + ': ' + opsPlannedPsLabel(entry.staff) + opsRoleMixLabel(entry.roleStaff) + ', reduce about ' + fmt(entry.cut) +
          ' piles (~' + fmt(Math.ceil(entry.workHours * 60)) + ' PS-min)' +
          ', ' + opsSideMoveText(entry));
        entry.locations.forEach(function (loc) {
          lines.push('  - ' + loc.location + ': ' + opsStaffLabel(loc.staff, loc.role) +
            ', reduce about ' + fmt(loc.cut) + ' piles' +
            (loc.delta === null ? '' : ', ' + fmt(loc.currentHc) + ' reported, ' + opsMoveLabel(loc.delta)));
        });
      });
      lines.push('Area and side PS posts assume concurrent staffing; the rotating minimum lets PS move within the same assigned team. Reassign figures compare only target-clearing work with latest reported PS HC. Only East and West are compared; ' + DEPT_MOB + ', Middle IBD and other locations are listed separately.');
    }
    return lines.join('\n');
  }
  function copyOpsPlan() {
    var data = opsPlanData();
    if (!data || data.basis === null) return;
    var button = $('copyOpsPlan');
    try {
      GM_setClipboard(opsPlanText(data));
      button.textContent = 'Copied ✓';
      setTimeout(function () { if (button) button.textContent = 'Copy plan'; }, 1400);
    } catch (e) {
      window.prompt('Copy this operations plan:', opsPlanText(data));
    }
  }
  function refreshOpsTimer() {
    if (!panelOpen || !root || !curDate) return;
    syncLiveShift();
    var plan = normalizeOpsPlan(dayData.opsPlan);
    renderOpsClock(plan);
    if (plan.target && $('opsSuggestions')) {
      var data = opsPlanData();
      var detailsOpen = !!$('opsSuggestions').querySelector('.ops-side-details[open]');
      $('opsSuggestions').className = data ? '' : 'ops-empty';
      $('opsSuggestions').innerHTML = opsSuggestionsHtml(data);
      var details = $('opsSuggestions').querySelector('.ops-side-details');
      if (details) details.open = detailsOpen;
      $('copyOpsPlan').hidden = !data || data.basis === null;
      refreshAnalysisWhenVisible();
    }
  }

  function recompute() {
    var tbl = $('dayTable');
    var ids = slotIds();
    var containerDetails = containerDetailsBySlot();
    var colT = {}, colAny = {};
    ids.forEach(function (s) { colT[s] = 0; colAny[s] = false; });
    Array.prototype.forEach.call(tbl.querySelectorAll('tr[data-area]'), function (tr) {
      var a = tr.getAttribute('data-area');
      ids.forEach(function (s, i) {
        var v = val(a, s);
        if (v !== null) { colT[s] += v; colAny[s] = true; }
        var inp = tr.querySelector('input[data-slot="' + s + '"]');
        if (!inp) return;
        var td = inp.parentElement;
        var dv = td.querySelector('.indelta');
        var cv = td.querySelector('.container-detail');
        if (cv) cv.textContent = containerDetailText(containerDetails[s] && containerDetails[s][a]);
        var prev = i > 0 ? val(a, ids[i - 1]) : null;
        td.classList.remove('d-up', 'd-down', 'd-flat');
        if (v !== null && prev !== null) {
          var d = v - prev;
          td.classList.add(heatCls(d));
          td.title = heatTitle(d);
          if (dv) dv.textContent = (d > 0 ? '+' : '') + fmt(d);
        } else {
          td.removeAttribute('title');
          if (dv) dv.textContent = '';
        }
      });
    });
    ids.forEach(function (s, i) {
      var el = tbl.querySelector('.coltotal[data-slot="' + s + '"]');
      if (!el) return;
      el.classList.remove('d-up', 'd-down', 'd-flat');
      if (!colAny[s]) { el.innerHTML = ''; return; }
      var h = '<span class="sv">' + fmt(colT[s]) + '</span>';
      var prevId = i > 0 ? ids[i - 1] : null;
      if (prevId !== null && colAny[prevId]) {
        var d = colT[s] - colT[prevId];
        el.classList.add(heatCls(d));
        el.title = heatTitle(d);
        h += '<span class="sd">' + (d > 0 ? '+' : '') + fmt(d) + '</span>';
      }
      el.innerHTML = h;
    });
    renderDaySummary(ids, colT, colAny);
    renderDataHealth(ids, colAny);
    renderOpsPlanner(true);
    renderCompactOverview(ids, colT, colAny);
    renderAreaLocationDetail();
    refreshAnalysisWhenVisible();
  }

  function buildChange() {
    var ids = slotIds(), pairs = deltaPairs();
    var h = '<tr class="head"><th>Area</th>';
    pairs.forEach(function (pr) {
      h += '<th>' + esc(slotLabel(pr[0])) + ' &rarr; ' + esc(slotLabel(pr[1])) + '</th>';
    });
    h += '<th>Net</th><th>Rank</th></tr>';

    var rows = activeAreas().map(function (a) {
      var fl = firstLast(ids.map(function (s) { return val(a, s); }));
      return { a: a, net: fl ? fl.last - fl.first : null, fl: fl };
    });
    var ranked = rows.filter(function (r) { return r.net !== null; })
                     .sort(function (x, y) { return y.net - x.net; });
    var rank = {};
    ranked.forEach(function (r, i) {
      rank[r.a] = (i > 0 && r.net === ranked[i - 1].net) ? rank[ranked[i - 1].a] : i + 1;
    });
    var sortMode = gGet(K_CHGSORT, 'worst');
    if (sortMode === 'worst' || sortMode === 'best') {
      rows = rows.slice().sort(function (x, y) {
        if (x.net === null && y.net === null) return 0;
        if (x.net === null) return 1;
        if (y.net === null) return -1;
        return sortMode === 'worst' ? y.net - x.net : x.net - y.net;
      });
    }
    rows.forEach(function (r) {
      h += '<tr><td class="text">' + esc(r.a) + '</td>';
      pairs.forEach(function (pr) { h += deltaCellHtml(val(r.a, pr[0]), val(r.a, pr[1])); });
      h += r.fl ? deltaCellHtml(r.fl.first, r.fl.last) : '<td class="empty"></td>';
      h += '<td class="num">' + (rank[r.a] || '') + '</td></tr>';
    });
    var slotTotals = ids.map(function (s) {
      var t = 0, any = false;
      activeAreas().forEach(function (a) {
        var v = val(a, s);
        if (v !== null) { t += v; any = true; }
      });
      return any ? t : null;
    });
    h += '<tr class="totals"><td class="text">Total</td>';
    pairs.forEach(function (pr, i) { h += deltaCellHtml(slotTotals[i], slotTotals[i + 1]); });
    var tfl = firstLast(slotTotals);
    h += tfl ? deltaCellHtml(tfl.first, tfl.last) : '<td class="empty"></td>';
    h += '<td></td></tr>';
    $('dayChange').innerHTML = h;
  }

  /* ==================== Trend & Projection ==================== */
  var CHART_COLORS = ['#2563eb', '#dc2626', '#059669', '#d97706', '#7c3aed', '#0891b2',
                      '#be185d', '#65a30d', '#475569', '#b45309', '#0d9488', '#9333ea'];
  function chartSel() { return gGet(K_CHART, []) || []; }
  function toggleChartSel(area) {
    var sel = chartSel(), i = sel.indexOf(area);
    if (i === -1) sel.push(area); else sel.splice(i, 1);
    gSet(K_CHART, sel);
    buildChart();
  }
  var chartWired = false;
  function wireChartLegend(hostEl) {
    if (chartWired || !hostEl) return;
    chartWired = true;
    hostEl.addEventListener('click', function (ev) {
      if (ev.target.closest && ev.target.closest('.legend-reset')) {
        gSet(K_CHART, []); buildChart(); return;
      }
      var entry = ev.target.closest ? ev.target.closest('.entry[data-area]') : null;
      if (entry) toggleChartSel(entry.getAttribute('data-area'));
    });
  }

  function trendProjectionData() {
    var ids = slotIds(), n = ids.length, series = [];
    var pairs = forecastPairsFor({ date: curDate, code: curCode });
    activeAreas().forEach(function (a) {
      var pts = [];
      ids.forEach(function (s, i) {
        var v = val(a, s);
        if (v !== null) pts.push({ i: i, v: v });
      });
      if (!pts.length) return;
      // Match the remainder of earlier shifts to the latest actual count.
      // SOS therefore predicts the next three slots on a four-count sheet;
      // every new count replaces its forecast and resets the anchor.
      var proj = [], lastI = pts[pts.length - 1].i;
      if (lastI < n - 1) {
        for (var x = lastI + 1; x < n; x++) {
          var deltas = pairs.map(function (pair) {
            var start = sheetColumn(pair.target.data, ids[lastI]);
            var end = sheetColumn(pair.target.data, ids[x]);
            return start && end && isFinite(Number(start.areas[a])) && isFinite(Number(end.areas[a]))
              ? Number(end.areas[a]) - Number(start.areas[a]) : null;
          }).filter(function (v) { return v !== null; });
          var historical = forecastMedian(deltas);
          var slope = pts.length < 2 ? 0 :
            (pts[pts.length - 1].v - pts[pts.length - 2].v) /
            (pts[pts.length - 1].i - pts[pts.length - 2].i);
          var change = historical === null ? slope * (x - lastI) : historical;
          proj.push({ i: x, v: Math.max(0, Math.round(pts[pts.length - 1].v + change)) });
        }
      }
      series.push({ area: a, pts: pts, proj: proj });
    });
    series.forEach(function (s, i) {
      s.idx = i;
      s.color = CHART_COLORS[i % CHART_COLORS.length];
    });
    return { ids: ids, n: n, series: series, pairs: pairs };
  }

  function buildTrendSnapshot() {
    var hostEl = $('trendSnapshot');
    if (!hostEl || !curDate) return;
    var data = trendProjectionData(), ids = data.ids, n = data.n, series = data.series;
    buildTrendForecast(data);
    if (!series.length) {
      hostEl.innerHTML = '<div class="empty-state compact-empty"><b>No trend yet.</b> ' +
        'The projection appears after the first count.</div>';
      return;
    }

    var latestIndex = -1;
    for (var i = 0; i < n; i++) {
      if (series.some(function (s) { return s.pts.some(function (p) { return p.i === i; }); })) latestIndex = i;
    }
    var rows = series.map(function (s) {
      var latestPoint = null;
      s.pts.forEach(function (p) { if (p.i <= latestIndex) latestPoint = p; });
      latestPoint = latestPoint || s.pts[s.pts.length - 1];
      var finish = s.proj.length ? s.proj[s.proj.length - 1].v : s.pts[s.pts.length - 1].v;
      return {
        area: s.area, latest: latestPoint.v, finish: finish,
        delta: finish - latestPoint.v, series: s
      };
    });
    var latestTotal = rows.reduce(function (sum, row) { return sum + row.latest; }, 0);
    var projectedTotal = rows.reduce(function (sum, row) { return sum + row.finish; }, 0);
    var projectedChange = projectedTotal - latestTotal;
    var changeCls = projectedChange > CREEP ? 'up' : (projectedChange < 0 ? 'down' : 'flat');
    function signed(n2) { return (n2 > 0 ? '+' : '') + fmt(n2); }

    var picked = rows.slice().sort(function (a, b) { return b.latest - a.latest; }).slice(0, 3);
    var chartValues = [];
    picked.forEach(function (row) {
      row.series.pts.concat(row.series.proj).forEach(function (p) { chartValues.push(p.v); });
    });
    var lo = Math.min.apply(null, chartValues), hi = Math.max.apply(null, chartValues), span = hi - lo;
    var W = 430, H = 150, L = 12, R = 12, T = 12, B = 17;
    function X(i2) { return L + (W - L - R) * (n <= 1 ? 0.5 : i2 / (n - 1)); }
    function Y(v) { return T + (H - T - B) * (span ? 1 - (v - lo) / span : 0.5); }
    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Compact pile projection">';
    [0, 0.5, 1].forEach(function (part) {
      var gy = T + (H - T - B) * part;
      svg += '<line x1="' + L + '" y1="' + gy + '" x2="' + (W - R) + '" y2="' + gy + '" stroke="var(--line)"/>';
    });
    picked.forEach(function (row) {
      var s = row.series, actual = s.pts.map(function (p) { return X(p.i) + ',' + Y(p.v); }).join(' ');
      svg += '<polyline points="' + actual + '" fill="none" stroke="' + s.color + '" stroke-width="2.5"/>';
      s.pts.forEach(function (p) {
        svg += '<circle cx="' + X(p.i) + '" cy="' + Y(p.v) + '" r="2.7" fill="' + s.color + '"/>';
      });
      if (s.proj.length) {
        var start = s.pts[s.pts.length - 1];
        var projected = [start].concat(s.proj).map(function (p) { return X(p.i) + ',' + Y(p.v); }).join(' ');
        svg += '<polyline points="' + projected + '" fill="none" stroke="' + s.color +
          '" stroke-width="2.2" stroke-dasharray="6 5" opacity=".78"/>';
      }
    });
    svg += '<text x="' + L + '" y="' + (H - 2) + '" fill="var(--muted)" font-size="10">' +
      esc(slotLabel(ids[0])) + '</text><text x="' + (W - R) + '" y="' + (H - 2) +
      '" text-anchor="end" fill="var(--muted)" font-size="10">' + esc(slotLabel(ids[n - 1])) + '</text></svg>';

    var h = '<div class="projection-kpis">' +
      '<div class="projection-kpi"><span>Latest total</span><b>' + fmt(latestTotal) + '</b></div>' +
      '<div class="projection-kpi"><span>Projected EOS</span><b>' + fmt(projectedTotal) + '</b></div>' +
      '<div class="projection-kpi"><span>Projected change</span><b class="' + changeCls + '">' + signed(projectedChange) + '</b></div>' +
      '</div><div class="snapshot-chart">' + svg + '<div class="snapshot-chart-legend">';
    picked.forEach(function (row) {
      h += '<span><i style="background:' + row.series.color + '"></i>' + esc(row.area) + '</span>';
    });
    h += '</div></div><div class="snapshot-section-label">Projected EOS movers</div><div class="snapshot-movers">';
    rows.slice().sort(function (a, b) { return Math.abs(b.delta) - Math.abs(a.delta); }).slice(0, 3).forEach(function (row) {
      var cls = row.delta > CREEP ? 'up' : (row.delta < 0 ? 'down' : 'flat');
      h += '<div class="snapshot-mover"><div class="name" title="' + esc(row.area) + '">' + esc(row.area) + '</div>' +
        '<div class="fromto">' + fmt(row.latest) + ' &rarr; ' + fmt(row.finish) + '</div>' +
        '<div class="delta ' + cls + '">' + signed(row.delta) + '</div></div>';
    });
    hostEl.innerHTML = h + '</div>';
  }

  function buildChart() {
    var hostEl = $('areaChart');
    if (!hostEl || !curDate) return;
    var data = trendProjectionData(), ids = data.ids, n = data.n, series = data.series;

    if (!series.length) {
      hostEl.innerHTML = '<p class="note">No data on this sheet yet — the chart appears with the first count.</p>';
      return;
    }
    var sel = chartSel();
    var visible = sel.length ? series.filter(function (s) { return sel.indexOf(s.area) !== -1; }) : series;
    if (!visible.length) visible = series;
    var filtering = sel.length && visible.length < series.length;

    /* Counts are evenly spaced, each carrying its clock time: the real scrape
       time where we have one, otherwise an estimate across the shift.
       Days runs 07:00-19:00, Nights 19:00-07:00 (Central). */
    var startHour = isNightCode(curCode) ? 19 : 7, HOURS = 12;
    var locStore = loadLocStore(curDate, curCode);
    var actualTs = ids.map(function (s) {
      var e = locStore[s];
      if (!e || !e.ts) return null;
      return new Date(new Date(e.ts).toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    });
    function estHour(i) { return n === 1 ? HOURS / 2 : 0.75 + (HOURS - 1.5) * i / (n - 1); }
    function hourLabel(h) {
      h = ((Math.round(h) % 24) + 24) % 24;
      return (h % 12 === 0 ? 12 : h % 12) + ' ' + (h >= 12 ? 'PM' : 'AM');
    }

    var maxV = 0;
    visible.forEach(function (s) {
      s.pts.concat(s.proj).forEach(function (p) { if (p.v > maxV) maxV = p.v; });
    });
    if (maxV <= 0) maxV = 100;
    var step = Math.pow(10, Math.floor(Math.log(maxV) / Math.LN10));
    var top = Math.ceil(maxV * 1.12 / step) * step;

    var W = 980, H = 560, L = 74, R = 30, T = 28, B = 82;
    function X(i) { return L + (W - L - R) * (n === 1 ? 0.5 : i / (n - 1)); }
    function Y(v) { return T + (H - T - B) * (1 - v / top); }

    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:auto;font:12.5px sans-serif">';
    for (var g = 0; g <= 5; g++) {
      var gv = top * g / 5, gy = Y(gv);
      svg += '<line x1="' + L + '" y1="' + gy + '" x2="' + (W - R) + '" y2="' + gy +
             '" stroke="var(--line)" stroke-width="1"/>';
      svg += '<text x="' + (L - 10) + '" y="' + (gy + 4) + '" text-anchor="end" fill="var(--muted)">' +
             fmt(Math.round(gv)) + '</text>';
    }
    ids.forEach(function (s, i) {
      var cx = X(i), done = !!actualTs[i];
      svg += '<line x1="' + cx + '" y1="' + T + '" x2="' + cx + '" y2="' + (H - B) +
             '" stroke="var(--accent)" opacity="0.28"' + (done ? '' : ' stroke-dasharray="5 5"') + '/>';
      svg += '<text x="' + cx + '" y="' + (H - B + 22) + '" text-anchor="middle" font-weight="700" font-size="14" fill="' +
             (done ? 'var(--accent)' : 'var(--muted)') + '">' + esc(slotLabel(s)) + '</text>';
      var tstr;
      if (done) {
        var hm = actualTs[i];
        tstr = (hm.getHours() % 12 === 0 ? 12 : hm.getHours() % 12) + ':' +
               String(hm.getMinutes()).padStart(2, '0') + ' ' + (hm.getHours() >= 12 ? 'PM' : 'AM');
      } else {
        tstr = '~' + hourLabel(startHour + estHour(i)) + ' est';
      }
      svg += '<text x="' + cx + '" y="' + (H - B + 41) + '" text-anchor="middle" fill="var(--muted)" font-size="11.5">' +
             tstr + '</text>';
    });
    visible.forEach(function (s) {
      var si = s.idx, c = s.color;
      var d = s.pts.map(function (p, j) { return (j ? 'L' : 'M') + X(p.i) + ' ' + Y(p.v); }).join(' ');
      svg += '<path d="' + d + '" fill="none" stroke="' + c + '" stroke-width="3"/>';
      s.pts.forEach(function (p) {
        svg += '<circle cx="' + X(p.i) + '" cy="' + Y(p.v) + '" r="4.5" fill="' + c + '">' +
               '<title>' + esc(s.area) + ' — ' + esc(slotLabel(ids[p.i])) + ': ' + fmt(p.v) + '</title></circle>';
        if (p.v !== 0) {
          svg += '<text x="' + X(p.i) + '" y="' + (Y(p.v) + (si % 2 === 0 ? -10 : 17)) +
                 '" text-anchor="middle" font-size="10.5" font-weight="700" fill="' + c + '">' + fmt(p.v) + '</text>';
        }
      });
      if (s.proj.length) {
        var start = s.pts[s.pts.length - 1];
        var pd = 'M' + X(start.i) + ' ' + Y(start.v) +
                 s.proj.map(function (p) { return ' L' + X(p.i) + ' ' + Y(p.v); }).join('');
        svg += '<path d="' + pd + '" fill="none" stroke="' + c +
               '" stroke-width="2.5" stroke-dasharray="7 6" opacity="0.75"/>';
        s.proj.forEach(function (p, pi) {
          svg += '<circle cx="' + X(p.i) + '" cy="' + Y(p.v) + '" r="4.5" fill="var(--card)" stroke="' + c +
                 '" stroke-width="2.5"><title>' + esc(s.area) + ' — projected ' + esc(slotLabel(ids[p.i])) +
                 ': ~' + fmt(p.v) + '</title></circle>';
          if (pi === s.proj.length - 1 && p.v !== 0) {
            svg += '<text x="' + X(p.i) + '" y="' + (Y(p.v) + (si % 2 === 0 ? -10 : 17)) +
                   '" text-anchor="middle" font-size="10.5" font-weight="700" fill="' + c +
                   '" opacity="0.85">~' + fmt(p.v) + '</text>';
          }
        });
      }
    });
    svg += '</svg>';

    var lg = '<div class="chartlegend"><div class="legend-head">' +
      (filtering
        ? 'Showing ' + visible.length + ' of ' + series.length +
          ' · <span class="legend-reset">Show all</span>'
        : 'Click an area to filter') + '</div>';
    series.forEach(function (s) {
      var first = s.pts[0].v, last = s.pts[s.pts.length - 1].v, net = last - first;
      var finish = s.proj.length ? s.proj[s.proj.length - 1].v : null;
      var arrow = net > 0 ? '&#9650;' : (net < 0 ? '&#9660;' : '&#9654;');
      var col = net > CREEP ? 'var(--bad-ink)' : (net < 0 ? 'var(--good-ink)' : 'var(--ok-ink)');
      var on = sel.indexOf(s.area) !== -1;
      lg += '<span class="entry' + (filtering && !on ? ' dim' : '') + (on ? ' sel' : '') +
            '" data-area="' + esc(s.area) + '">' +
            '<i style="background:' + s.color + '"></i><span>' + esc(s.area) +
            ' <b style="color:' + col + '">' + arrow + ' ' + (net > 0 ? '+' : '') + fmt(net) + '</b>' +
            (finish !== null ? '<br><small>proj finish ~' + fmt(finish) + '</small>' : '') +
            '</span></span>';
    });
    lg += '</div>';
    hostEl.innerHTML = '<div class="chartwrap"><div class="chartbox">' + svg + '</div>' + lg + '</div>';
    wireChartLegend(hostEl);
  }

  /* ==================== location detail (Counts container counts) ==================== */
  var DEPT_MOB = 'MOB (Middle of Building)';
  var DEPT_OTHER = 'Other / Unassigned';

  function classifyLoc(area, loc) {
    var a = normName(area || ''), l = normName(loc || '');
    if (a === 'transferoutdock') return { dept: 'Transfer Out', group: 'Transfer Out Dock' };
    if (a === 'eol') return { dept: 'Transfer Out', group: 'EOL' };
    if (a === 'inbounddock') return { dept: 'IB Dock', group: 'Inbound Dock' };
    if (a === 'rmeamnesty') return { dept: 'Quality', group: 'RME Amnesty' };
    if (a === 'jackpot') return { dept: 'Exceptions', group: 'Jackpot' };
    if (a === 'rpnd') return { dept: DEPT_MOB, group: 'RPND' };
    if (a === 'sort') return { dept: DEPT_MOB, group: 'Sort' };
    if (a.indexOf('amnesty') !== -1 || l.indexOf('amnesty') !== -1 ||
        a === 'mainavenue' || a === 'mainave' || l.indexOf('mainave') !== -1)
      return { dept: 'Quality', group: 'RME Amnesty' };
    if (a === 'npc' || l.indexOf('npc') !== -1) return { dept: 'IB Dock', group: 'Inbound Dock' };
    if (a === 'atac' || l.indexOf('atac') !== -1) return { dept: 'Exceptions', group: 'Jackpot' };
    if (a === 'mansort' || l.indexOf('mansort') !== -1) return { dept: DEPT_MOB, group: 'Sort' };
    if (a === 'uis' || l.indexOf('uis') !== -1) return { dept: DEPT_MOB, group: 'Sort' };
    if (a === 'roboticworkcells') return { dept: 'Transfer Out', group: 'EOL' };
    if (a === 'transferout') {
      if (l.indexOf('fluid') !== -1) return { dept: 'Transfer Out', group: 'Transfer Out Dock' };
      return { dept: 'Transfer Out', group: 'EOL' };
    }
    if (l.indexOf('ibdock') !== -1) return { dept: 'IB Dock', group: 'Inbound Dock' };
    if (l.indexOf('jackpot') !== -1) return { dept: 'Exceptions', group: 'Jackpot' };
    if (l.indexOf('rpnd') !== -1) return { dept: DEPT_MOB, group: 'RPND' };
    return { dept: DEPT_OTHER, group: String(area || loc || 'Unknown').trim() };
  }

  function saveLocRows(date, code, slot, p, ts) {
    if (readOnly) return;
    if (!date || !code || !slot || !p || !p.areaRows || !p.areaRows.length) return;
    var rows = [];
    p.areaRows.forEach(function (r) {
      var v = (r.adjusted !== null && r.adjusted !== undefined) ? r.adjusted : r.total;
      if (v === null || v === undefined) return;
      rows.push({
        area: r.area, location: r.location, total: v, rawTotal: r.total, adjusted: r.adjusted,
        packages: r.packages, cages: r.cages, units: r.units, psHc: r.psHc, psRate: r.psRate,
        totes: r.totes != null ? r.totes : null,
        cases: r.cases != null ? r.cases : null,
        carts: r.carts != null ? r.carts : null,
        pallets: r.pallets != null ? r.pallets : null
      });
    });
    if (!rows.length) return;
    var key = locKey(date, code);
    var all = gGet(key, {});
    all[String(slot)] = {
      detailVersion: 2,
      ts: ts || new Date().toISOString(),
      rows: rows,
      hasContainerCounts: !!(p.hasContainerCounts || rows.some(function (r) {
        return r.totes != null || r.cases != null || r.carts != null || r.pallets != null;
      }))
    };
    gSet(key, all);
  }

  function groupRowsByCondensedArea(rows) {
    var byArea = {};
    (rows || []).forEach(function (r) {
      if (!r.area || !r.location || normName(r.location) === normName(r.area)) return;
      var c = classifyLoc(r.area, r.location);
      byArea[c.group] = byArea[c.group] || [];
      byArea[c.group].push({
        location: r.location || r.area, sourceArea: r.area,
        totes: r.totes, cases: r.cases, carts: r.carts, pallets: r.pallets, total: r.total,
        psHc: r.psHc
      });
    });
    return byArea;
  }
  function areaTotals(locRows) {
    var at = { totes: 0, cases: 0, carts: 0, pallets: 0, total: 0 };
    (locRows || []).forEach(function (r) {
      at.totes += (r.totes || 0); at.cases += (r.cases || 0);
      at.carts += (r.carts || 0); at.pallets += (r.pallets || 0);
      at.total += (r.total === null || r.total === undefined) ? 0 : r.total;
    });
    return at;
  }

  /* ==================== shift handoff ====================
     The shift chain runs Days(D) -> Nights(D) -> Days(D+1) -> Nights(D+1).
     Days is 07:00-19:00 and Nights 19:00-07:00 next day, so a night shift's
     neighbours are the same date's Days before it and the next date's Days
     after it. The handoff is that shift's last count vs the next shift's first
     count — what moved while nobody was counting. */

  function isoAddDays(iso, days) {
    var p = String(iso).split('-');
    var d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])));
    d.setUTCDate(d.getUTCDate() + days);
    return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') +
           '-' + String(d.getUTCDate()).padStart(2, '0');
  }
  /**
   * The week splits in two: Front Half works Sun-Tue, Back Half Thu-Sat, and
   * Wednesday (days and nights) alternates weekly, counted from
   * CREW_WEEK_ANCHOR (see "site schedule" at the top).
   * Night shifts before 07:00 retain the previous operational date, so the
   * Saturday-night crew does not flip until Sunday Days starts.
   */
  function crewHalfFor(iso) {
    var p = String(iso).split('-');
    var day = Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
    var weekday = new Date(day).getUTCDay();
    if (weekday < 3) return 'FH';
    if (weekday > 3) return 'BH';
    var week = Math.floor((day - CREW_WEEK_ANCHOR) / (7 * 24 * 60 * 60 * 1000));
    return ((week % 2) + 2) % 2 === 0 ? 'BH' : 'FH';
  }

  /**
   * One-time repair for sheets saved before v1.12.9, which credited whole
   * weeks to one crew half. Each sheet (and its location detail) moves to the
   * crew the split-week schedule gives its date. A sheet stays put when the
   * correct crew already has a sheet for that date, so nothing is overwritten.
   */
  var K_CREW_FIX = NS + 'crew-split-week-fixed';
  function fixCrewAssignments() {
    if (gGet(K_CREW_FIX, false)) return;
    function move(from, to) {
      var value = GM_getValue(from, null);
      if (value === null || GM_getValue(to, null) !== null) return false;
      GM_setValue(to, value);
      GM_deleteValue(from);
      return true;
    }
    try {
      var moved = 0;
      gKeys().forEach(function (k) {
        var m = k.indexOf(PREFIX) === 0 && /^(\d{4}-\d{2}-\d{2})~(FH|BH)([DN])$/.exec(k.slice(PREFIX.length));
        if (!m) return;
        var date = m[1], code = m[2] + m[3], right = crewHalfFor(date) + m[3];
        if (code === right || !move(dayKey(date, code), dayKey(date, right))) return;
        move(locKey(date, code), locKey(date, right));
        moved++;
      });
      if (moved) log('Moved ' + moved + ' saved sheet(s) to the split-week crew schedule.');
      gSet(K_CREW_FIX, true);
    } catch (e) { log('Crew schedule repair skipped: ' + e.message); }
  }
  function prevShiftOf(date, code) {
    return isNightCode(code)
      ? { date: date, dayNight: 'Days' }
      : { date: isoAddDays(date, -1), dayNight: 'Nights' };
  }
  function nextShiftOf(date, code) {
    return isNightCode(code)
      ? { date: isoAddDays(date, 1), dayNight: 'Days' }
      : { date: date, dayNight: 'Nights' };
  }
  function codeFor(date, dayNight) {
    return crewHalfFor(date) + (dayNight === 'Nights' ? 'N' : 'D');
  }

  /* @public-omit:start */
  /* ==================== handoff integrity engine ==================== */
  var INTEGRITY_AUDIT_PREFIX = NS + 'integrity-audit-';
  var INTEGRITY_HANDOFF_PREFIX = NS + 'integrity-handoff-';
  var INTEGRITY_SETTINGS_KEY = NS + 'integrity-settings';
  var INTEGRITY_BACKFILL_KEY = NS + 'integrity-backfill-index';
  var INTEGRITY_AREAS = ['Fluid Load', 'Inbound Dock', 'Jackpot', 'RME Amnesty Pallets',
    'RPND', 'Sort', 'Transfer Out Dock'];
  var INTEGRITY_DEFAULTS = { absoluteVariance: 1500, percentageVariance: 10,
    maximumInterval: 360, minimumInterval: 5, areaVariance: 500 };

  function integrityArea(name) {
    var n = normName(name);
    var aliases = {
      fluid: 'Fluid Load', fluidload: 'Fluid Load',
      ib: 'Inbound Dock', ibdock: 'Inbound Dock', inbounddock: 'Inbound Dock',
      jp: 'Jackpot', jackpot: 'Jackpot',
      amnesty: 'RME Amnesty Pallets', rmeamnesty: 'RME Amnesty Pallets',
      rmeamnestypallet: 'RME Amnesty Pallets', rmeamnestypallets: 'RME Amnesty Pallets',
      rpnd: 'RPND', sort: 'Sort',
      to: 'Transfer Out Dock', todock: 'Transfer Out Dock', transferoutdock: 'Transfer Out Dock'
    };
    return aliases[n] || null;
  }

  function integrityNormalizeAreas(source) {
    var areas = {}, issues = [];
    Object.keys(source || {}).forEach(function (name) {
      var area = integrityArea(name), value = Number(source[name]);
      if (!area) { issues.push('Unknown area: ' + name); return; }
      if (Object.prototype.hasOwnProperty.call(areas, area)) {
        issues.push('Duplicate canonical area: ' + area); return;
      }
      if (!isFinite(value) || value < 0 || source[name] === null || source[name] === '') {
        issues.push('Invalid Adjusted Total: ' + name); return;
      }
      areas[area] = value;
    });
    INTEGRITY_AREAS.forEach(function (area) {
      if (!Object.prototype.hasOwnProperty.call(areas, area)) issues.push('Missing area: ' + area);
    });
    return { areas: areas, issues: issues };
  }

  function integrityFromReport(report, date, code, slot, completed, timestamp) {
    var grouped = {}, source = {}, issues = [], reportedTotals = [];
    if (report.integrityAdjustedTotal !== null && report.integrityAdjustedTotal !== undefined) {
      reportedTotals.push(Number(report.integrityAdjustedTotal));
    }
    if (report.integrityAreaRows && report.integrityAreaRows.length) {
      report.integrityAreaRows.forEach(function (row) {
        var area = integrityArea(row.area);
        if (!area) { issues.push('Unknown area: ' + row.area); return; }
        if (Object.prototype.hasOwnProperty.call(source, area)) {
          issues.push('Duplicate canonical area: ' + area); return;
        }
        if (row.adjusted === null || row.adjusted === undefined || row.adjusted === '' ||
            !isFinite(Number(row.adjusted)) || Number(row.adjusted) < 0) {
          issues.push('Adjusted Total missing'); return;
        }
        source[area] = Number(row.adjusted);
      });
    } else (report.areaRows || []).forEach(function (row) {
      if (/^(total|grandtotal|pilestotal)$/.test(normName(row.area))) {
        if (row.adjusted !== null && row.adjusted !== undefined && isFinite(Number(row.adjusted))) {
          reportedTotals.push(Number(row.adjusted));
        }
        return;
      }
      var area = integrityArea(row.area);
      if (!area) {
        if ((!row.location || normName(row.location) === normName(row.area)) && Number(row.adjusted) > 0) {
          issues.push('Unknown area: ' + row.area);
        }
        return;
      }
      (grouped[area] = grouped[area] || []).push(row);
    });
    if (!report.integrityAreaRows || !report.integrityAreaRows.length) INTEGRITY_AREAS.forEach(function (area) {
      var rows = grouped[area] || [];
      if (!rows.length) { issues.push('Missing area: ' + area); return; }
      var subtotals = rows.filter(function (row) {
        return !row.location || normName(row.location) === normName(row.area);
      });
      if (subtotals.length > 1) { issues.push('Duplicate canonical area: ' + area); return; }
      var chosen = subtotals.length ? subtotals : rows;
      if (chosen.some(function (row) { return row.adjusted === null || row.adjusted === undefined ||
        row.adjusted === '' || !isFinite(Number(row.adjusted)) || Number(row.adjusted) < 0; })) {
        issues.push('Adjusted Total missing'); return;
      }
      source[area] = chosen.reduce(function (sum, row) { return sum + Number(row.adjusted); }, 0);
    });
    var normalized = integrityNormalizeAreas(source);
    issues = issues.concat(normalized.issues);
    var computedTotal = Object.keys(normalized.areas).reduce(function (sum, area) {
      return sum + normalized.areas[area];
    }, 0);
    if (reportedTotals.some(function (total) { return total !== reportedTotals[0]; })) {
      issues.push('AUDIT STRUCTURE MISMATCH');
    }
    return { auditId: date + '~' + code + '~' + slot, date: date, shift: code,
      auditNumber: String(slot), timestamp: timestamp || null, completed: completed === true,
      areas: normalized.areas, total: reportedTotals.length ? reportedTotals[0] : computedTotal,
      issues: Array.from(new Set(issues)) };
  }

  function integrityAuditIssues(audit, allowMissingTime) {
    var issues = (audit && audit.issues ? audit.issues.slice() : []);
    if (!audit) return ['Audit missing'];
    if (SHIFT_CODES.indexOf(audit.shift) === -1) issues.push('Invalid shift ID');
    if (!audit.completed) issues.push('Audit not marked complete');
    if ((!audit.timestamp && !allowMissingTime) || (audit.timestamp && !isFinite(Date.parse(audit.timestamp)))) {
      issues.push('Audit timestamp missing or invalid');
    }
    var normalized = integrityNormalizeAreas(audit.areas);
    issues = issues.concat(normalized.issues);
    var total = Number(audit.total);
    if (!isFinite(total) || total < 0 || audit.total === null) issues.push('Invalid audit total');
    else if (Object.keys(normalized.areas).reduce(function (sum, area) {
      return sum + normalized.areas[area];
    }, 0) !== total) issues.push('AUDIT STRUCTURE MISMATCH');
    return Array.from(new Set(issues));
  }

  function integrityPickAudit(audits, edge) {
    var valid = (audits || []).filter(function (audit) { return !integrityAuditIssues(audit, true).length; });
    var timed = valid.filter(function (audit) { return !!audit.timestamp; });
    if (timed.length) valid = timed;
    valid.sort(function (a, b) { return (timed.length ? Date.parse(a.timestamp) - Date.parse(b.timestamp) : 0) ||
      Number(a.auditNumber) - Number(b.auditNumber); });
    return valid.length ? valid[edge === 'last' ? valid.length - 1 : 0] : null;
  }

  function integritySettings() {
    var saved = gGet(INTEGRITY_SETTINGS_KEY, {}) || {}, settings = {};
    Object.keys(INTEGRITY_DEFAULTS).forEach(function (key) {
      var value = Number(saved[key]);
      settings[key] = isFinite(value) && value > 0 ? value : INTEGRITY_DEFAULTS[key];
    });
    return settings;
  }

  function integrityEventEffect(event) {
    var amount = Number(event.amount);
    if (!isFinite(amount)) return 0;
    if (event.eventType === 'DOWNSTACK_ADDED' || event.eventType === 'INBOUND_GENERATED') return Math.abs(amount);
    if (event.eventType === 'PROCESSED' || event.eventType === 'TRANSFERRED_OUT') return -Math.abs(amount);
    if (event.eventType === 'AREA_TRANSFER' || event.eventType === 'CONSOLIDATED' ||
      event.eventType === 'RECLASSIFIED') return 0;
    return amount;
  }

  function integrityEventAreaEffects(event) {
    var effects = {}, amount = Number(event.amount);
    if (!isFinite(amount)) return effects;
    if (event.eventType === 'AREA_TRANSFER' || event.eventType === 'CONSOLIDATED' ||
      event.eventType === 'RECLASSIFIED') {
      if (integrityArea(event.area) && integrityArea(event.toArea)) {
        effects[integrityArea(event.area)] = -Math.abs(amount);
        effects[integrityArea(event.toArea)] = Math.abs(amount);
      }
    } else if (integrityArea(event.area)) effects[integrityArea(event.area)] = integrityEventEffect(event);
    return effects;
  }

  function integrityCompute(outgoing, incoming, events, settings, building) {
    var result = { building: building || '', outgoingAuditId: outgoing && outgoing.auditId,
      incomingAuditId: incoming && incoming.auditId, outgoingShift: outgoing && outgoing.shift,
      incomingShift: incoming && incoming.shift, outgoingTimestamp: outgoing && outgoing.timestamp,
      incomingTimestamp: incoming && incoming.timestamp, outgoingTotal: outgoing && outgoing.total,
      incomingTotal: incoming && incoming.total, areas: [], topDrivers: [], knownAdds: 0,
      knownReductions: 0, expectedIncoming: null, unexplainedVariance: null,
      rawVariance: null, rawVariancePercent: null, elapsedMinutes: null, observedRate: null,
      reconciliationStatus: 'INSUFFICIENT_DATA', confidence: 'low', notes: '', issues: [] };
    result.issues = integrityAuditIssues(outgoing, true).map(function (issue) { return 'Outgoing: ' + issue; })
      .concat(integrityAuditIssues(incoming, true).map(function (issue) { return 'Incoming: ' + issue; }));
    if (result.issues.length) return result;
    var timed = !!outgoing.timestamp && !!incoming.timestamp;
    var elapsed = timed ? (Date.parse(incoming.timestamp) - Date.parse(outgoing.timestamp)) / 60000 : null;
    if (timed && (!isFinite(elapsed) || elapsed <= 0)) {
      result.issues.push('Outgoing timestamp must precede incoming timestamp'); return result;
    }
    if (!timed) result.issues.push('Source completion time unavailable; audit number used for ordering');
    var from = integrityNormalizeAreas(outgoing.areas).areas;
    var to = integrityNormalizeAreas(incoming.areas).areas;
    result.elapsedMinutes = elapsed;
    result.rawVariance = incoming.total - outgoing.total;
    result.rawVariancePercent = outgoing.total > 0 ? 100 * result.rawVariance / outgoing.total : null;
    result.observedRate = timed ? result.rawVariance * 60 / elapsed : null;
    var gross = 0;
    result.areas = INTEGRITY_AREAS.map(function (area) {
      var delta = to[area] - from[area]; gross += Math.abs(delta);
      return { area: area, outgoing: from[area], incoming: to[area], delta: delta };
    });
    if (result.areas.reduce(function (sum, row) { return sum + row.delta; }, 0) !== result.rawVariance) {
      result.issues.push('AUDIT STRUCTURE MISMATCH'); return result;
    }
    result.areas.forEach(function (row) { row.contributionPercent = gross ? 100 * Math.abs(row.delta) / gross : 0; });
    result.topDrivers = result.areas.slice().sort(function (a, b) { return Math.abs(b.delta) - Math.abs(a.delta); }).slice(0, 3);
    var areaEffects = {};
    (events || []).forEach(function (event) {
      var when = Date.parse(event.timestamp), effect = integrityEventEffect(event);
      if (!timed) {
        if (result.issues.indexOf('Movement events require source audit times') === -1) {
          result.issues.push('Movement events require source audit times');
        }
        return;
      }
      if (!isFinite(when) || when < Date.parse(outgoing.timestamp) || when > Date.parse(incoming.timestamp)) {
        if (result.issues.indexOf('Movement event outside audit interval ignored') === -1) {
          result.issues.push('Movement event outside audit interval ignored');
        }
        return;
      }
      if (effect > 0) result.knownAdds += effect;
      else result.knownReductions -= effect;
      var changes = integrityEventAreaEffects(event);
      Object.keys(changes).forEach(function (area) { areaEffects[area] = (areaEffects[area] || 0) + changes[area]; });
    });
    result.areas.forEach(function (row) {
      row.expected = row.outgoing + (areaEffects[row.area] || 0);
      row.unexplained = row.incoming - row.expected;
    });
    result.expectedIncoming = outgoing.total + result.knownAdds - result.knownReductions;
    result.unexplainedVariance = incoming.total - result.expectedIncoming;
    var cfg = settings || INTEGRITY_DEFAULTS, unexplained = Math.abs(result.unexplainedVariance);
    var percent = outgoing.total > 0 ? 100 * unexplained / outgoing.total : (unexplained ? Infinity : 0);
    var absHit = unexplained >= cfg.absoluteVariance, pctHit = percent >= cfg.percentageVariance;
    result.reconciliationStatus = !unexplained ? 'RECONCILED' :
      absHit && pctHit ? 'CRITICAL' : absHit || pctHit ? 'UNRESOLVED' : 'REVIEW';
    if (timed && (elapsed < cfg.minimumInterval || elapsed > cfg.maximumInterval)) {
      result.issues.push('Handoff interval outside configured range');
      if (result.reconciliationStatus === 'RECONCILED') result.reconciliationStatus = 'REVIEW';
    }
    if (result.areas.some(function (row) { return Math.abs(row.delta) >= cfg.areaVariance; })) {
      result.issues.push('Area variance threshold reached');
    }
    result.confidence = (events || []).length ? 'medium' : 'low';
    return result;
  }

  function integrityAuditKey(id) { return INTEGRITY_AUDIT_PREFIX + id; }
  function integrityCurrentAudit(record) {
    return record && record.revisions && record.revisions.length ? record.revisions[record.revisions.length - 1] : null;
  }
  function integrityCapture(audit, owner, reason) {
    var key = integrityAuditKey(audit.auditId), record = gGet(key, null);
    var prior = integrityCurrentAudit(record);
    var current = { auditId: audit.auditId, date: audit.date, shift: audit.shift,
      auditNumber: audit.auditNumber, timestamp: audit.timestamp, completed: audit.completed,
      total: audit.total, areas: audit.areas, issues: audit.issues || [] };
    var fields = ['timestamp', 'completed', 'total', 'areas', 'issues'];
    if (prior && fields.every(function (field) { return JSON.stringify(prior[field]) === JSON.stringify(current[field]); })) return record;
    var fromSource = owner === 'count-portal' || owner === 'source';
    // A re-read that only adds the photo time to an untimed source audit is not a correction.
    if (fromSource && prior && !prior.timestamp && current.timestamp &&
        (prior.owner === 'count-portal' || prior.owner === 'source') && fields.every(function (field) {
          return field === 'timestamp' || JSON.stringify(prior[field]) === JSON.stringify(current[field]);
        })) {
      prior.timestamp = current.timestamp;
      record.updatedAt = new Date().toISOString();
      gSet(key, record);
      return record;
    }
    if (fromSource && record && record.revisions.length) {
      var lastSource = record.revisions.slice().reverse().filter(function (revision) {
        return revision.owner === 'count-portal' || revision.owner === 'source';
      })[0];
      if (lastSource && fields.every(function (field) {
        return JSON.stringify(lastSource[field]) === JSON.stringify(current[field]);
      })) return record;
    }
    var now = new Date().toISOString();
    if (!record) record = { auditId: audit.auditId, createdAt: now, revisions: [] };
    current.capturedAt = now;
    current.owner = owner || 'source';
    current.reason = reason || (prior ? 'Source report changed on later pull' : 'Original source report');
    current.originalTotal = record.revisions.length ? record.revisions[0].total : current.total;
    current.differenceFromPrevious = prior ? current.total - prior.total : 0;
    record.revisions.push(current);
    record.updatedAt = now;
    gSet(key, record);
    return record;
  }

  function integrityAuditsFor(date, code) {
    if (readOnly) return (roIntegrityAudits || []).map(integrityCurrentAudit).filter(function (audit) {
      return audit && audit.date === date && audit.shift === code;
    });
    var prefix = INTEGRITY_AUDIT_PREFIX + date + '~' + code + '~';
    return gKeys().filter(function (key) { return key.indexOf(prefix) === 0; }).map(function (key) {
      return integrityCurrentAudit(gGet(key, null));
    }).filter(Boolean);
  }

  function integrityHandoffId(date, code) { return date + '~' + code; }
  function integrityHandoffKey(id) { return INTEGRITY_HANDOFF_PREFIX + id; }
  function integrityRebuildHandoff(date, code) {
    var next = nextShiftOf(date, code), nextCode = codeFor(next.date, next.dayNight);
    var id = integrityHandoffId(date, code), key = integrityHandoffKey(id);
    var record = readOnly ? (roIntegrityHandoffs || []).filter(function (r) { return r.handoffId === id; })[0] : gGet(key, null);
    var events = record && record.events || [];
    var outgoing = integrityPickAudit(integrityAuditsFor(date, code), 'last');
    var incoming = integrityPickAudit(integrityAuditsFor(next.date, nextCode), 'first');
    var computed = integrityCompute(outgoing, incoming, events, integritySettings(), gGet(K_SITE, ''));
    if (!record) record = { handoffId: id, date: date, outgoingShift: code,
      incomingShift: nextCode, createdAt: new Date().toISOString(), events: [], revisions: [] };
    computed.handoffId = id;
    computed.date = date;
    computed.outgoingShift = code;
    computed.incomingShift = nextCode;
    computed.notes = record.notes || '';
    // A revision is added only when the result changes. Older builds also stored the
    // result's JSON beside it as "signature"; that second copy is dropped as records are rewritten.
    var signature = JSON.stringify(computed), last = record.revisions[record.revisions.length - 1];
    if (!readOnly) {
      record.revisions.forEach(function (revision) {
        if (revision.signature === JSON.stringify(revision.result)) delete revision.signature;
      });
      if (!last || (last.signature || JSON.stringify(last.result)) !== signature) {
        record.revisions.push({ at: new Date().toISOString(), result: computed });
        record.updatedAt = new Date().toISOString();
      }
    }
    Object.assign(record, computed);
    if (!readOnly) gSet(key, record);
    return record;
  }

  function integrityAuditTimestamp(doc, auditDate, auditShift) {
    var node = doc.querySelector('[data-completed-at], [data-audit-completed-at], time[data-completed][datetime]');
    if (!node) {
      node = Array.prototype.filter.call(doc.querySelectorAll('time[datetime]'), function (time) {
        return /complet|submit/i.test((time.parentElement && time.parentElement.textContent) || '');
      })[0];
    }
    var raw = node && (node.getAttribute('datetime') || node.getAttribute('data-completed-at') ||
      node.getAttribute('data-audit-completed-at'));
    if (!raw) {
      var text = doc.body ? (doc.body.innerText || doc.body.textContent || '') : '';
      var match = text.match(/(?:completed|submitted)\s*(?:at|on|:)\s*(\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?)/i);
      raw = match && match[1];
      if (!raw) {
        match = text.match(/(?:completed|submitted)\s*(?:at|on|:)\s*(\d{1,2}:\d{2})\s*(AM|PM)?/i);
        if (match && /^\d{4}-\d{2}-\d{2}$/.test(auditDate || '')) {
          var hour = Number(match[1].split(':')[0]);
          if (match[2]) hour = hour % 12 + (/PM/i.test(match[2]) ? 12 : 0);
          var localDate = /night/i.test(auditShift || '') && hour < 7 ? isoAddDays(auditDate, 1) : auditDate;
          raw = localDate + 'T' + String(hour).padStart(2, '0') + ':' + match[1].split(':')[1];
        }
      }
    }
    if (!raw) return null;
    if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) return integrityInputTime(raw.replace(' ', 'T').slice(0, 16));
    if (!isFinite(Date.parse(raw))) return null;
    return new Date(raw).toISOString();
  }

  function integrityPatterns(records, auditRecords, settings, month) {
    var sorted = (records || []).filter(function (r) { return r.reconciliationStatus !== 'INSUFFICIENT_DATA' &&
      isFinite(Number(r.rawVariance)); }).slice().sort(function (a, b) { return b.date.localeCompare(a.date); });
    var cfg = settings || INTEGRITY_DEFAULTS;
    function summarize(label, subset, start, end) {
      var findings = [], nonzero = subset.filter(function (r) { return r.rawVariance !== 0; });
      var positive = nonzero.filter(function (r) { return r.rawVariance > 0; }).length;
      var negative = nonzero.length - positive;
      if (nonzero.length >= 3 && positive / nonzero.length >= 0.75) findings.push('Consistent positive EOS→SOS movement: ' + positive + '/' + nonzero.length);
      if (nonzero.length >= 3 && negative / nonzero.length >= 0.75) findings.push('Consistent negative EOS→SOS movement: ' + negative + '/' + nonzero.length);
      var areaCounts = {}, unresolved = {}, spikes = 0, collapses = 0;
      subset.forEach(function (r) {
        (r.areas || []).forEach(function (row) {
          if (Math.abs(row.delta) >= cfg.areaVariance) areaCounts[row.area] = (areaCounts[row.area] || 0) + 1;
        });
        if (r.reconciliationStatus === 'UNRESOLVED' || r.reconciliationStatus === 'CRITICAL') {
          ['outgoingShift', 'incomingShift'].forEach(function (role) {
            var key = r[role] + ' ' + (role === 'outgoingShift' ? 'outgoing' : 'incoming');
            unresolved[key] = (unresolved[key] || 0) + 1;
          });
        }
        if (r.reconciliationStatus === 'CRITICAL' && r.rawVariance > 0) spikes++;
        if (r.reconciliationStatus === 'CRITICAL' && r.rawVariance < 0) collapses++;
      });
      var areas = Object.keys(areaCounts).filter(function (area) { return areaCounts[area] >= 3; })
        .sort(function (a, b) { return areaCounts[b] - areaCounts[a]; });
      if (areas.length) findings.push('Recurring area discrepancies: ' + areas.slice(0, 3).map(function (area) {
        return area + ' (' + areaCounts[area] + ')';
      }).join(', '));
      var shifts = Object.keys(unresolved).filter(function (shift) { return unresolved[shift] >= 3; });
      if (shifts.length) findings.push('Repeated unresolved handoffs: ' + shifts.map(function (shift) {
        return shift + ' (' + unresolved[shift] + ')';
      }).join(', '));
      if (spikes || collapses) findings.push('Sudden spikes: ' + spikes + ' · collapses: ' + collapses);
      var relevant = (auditRecords || []).filter(function (record) {
        var audit = integrityCurrentAudit(record);
        return audit && audit.date >= start && audit.date <= end;
      });
      var correctionCount = relevant.reduce(function (sum, record) { return sum + Math.max(0, record.revisions.length - 1); }, 0);
      if (correctionCount) findings.push('Audit corrections: ' + correctionCount);
      var missingCount = relevant.filter(function (record) {
        return integrityAuditIssues(integrityCurrentAudit(record)).some(function (issue) { return /Missing area/.test(issue); });
      }).length;
      if (missingCount) findings.push('Missing areas in ' + missingCount + ' audit(s)');
      var byShift = {}, shortCount = 0;
      relevant.map(integrityCurrentAudit).filter(function (audit) { return audit.timestamp && isFinite(Date.parse(audit.timestamp)); })
        .forEach(function (audit) { (byShift[audit.date + '~' + audit.shift] = byShift[audit.date + '~' + audit.shift] || []).push(audit); });
      Object.keys(byShift).forEach(function (key) {
        var audits = byShift[key].sort(function (a, b) { return Date.parse(a.timestamp) - Date.parse(b.timestamp); });
        for (var i = 1; i < audits.length; i++) {
          if ((Date.parse(audits[i].timestamp) - Date.parse(audits[i - 1].timestamp)) / 60000 < cfg.minimumInterval) shortCount++;
        }
      });
      if (shortCount) findings.push('Short audit interval: ' + shortCount);
      return { label: label, count: subset.length, findings: findings };
    }
    var windows = [7, 14, 30].map(function (n) {
      var subset = sorted.slice(0, n);
      return summarize('Last ' + n, subset, subset.length ? subset[subset.length - 1].date : '9999-12-31',
        subset.length ? isoAddDays(subset[0].date, 1) : '0000-01-01');
    });
    var monthRows = sorted.filter(function (r) { return r.date.slice(0, 7) === month; });
    windows.push(summarize('Current month', monthRows, month + '-01', month + '-31'));
    return windows;
  }

  function integrityAggregate(records) {
    var valid = (records || []).filter(function (record) {
      return record.reconciliationStatus !== 'INSUFFICIENT_DATA' && isFinite(Number(record.rawVariance));
    });
    return {
      count: (records || []).length, valid: valid.length,
      insufficient: (records || []).length - valid.length,
      netVariance: valid.reduce(function (sum, record) { return sum + Number(record.rawVariance); }, 0),
      absoluteVariance: valid.reduce(function (sum, record) { return sum + Math.abs(Number(record.rawVariance)); }, 0),
      netUnexplained: valid.reduce(function (sum, record) { return sum + Number(record.unexplainedVariance || 0); }, 0),
      absoluteUnexplained: valid.reduce(function (sum, record) { return sum + Math.abs(Number(record.unexplainedVariance || 0)); }, 0),
      reconciled: valid.filter(function (record) { return record.reconciliationStatus === 'RECONCILED'; }).length,
      review: valid.filter(function (record) { return record.reconciliationStatus === 'REVIEW'; }).length,
      unresolved: valid.filter(function (record) { return record.reconciliationStatus === 'UNRESOLVED' ||
        record.reconciliationStatus === 'CRITICAL'; }).length
    };
  }

  function integrityReviewData(records, anchor, period, shift, role) {
    var weekday = new Date(anchor + 'T00:00:00Z').getUTCDay();
    var weekStart = isoAddDays(anchor, -weekday);
    var start = period === 'day' ? anchor : weekStart;
    var end = period === 'day' ? anchor : isoAddDays(weekStart, 6);
    function matches(record) {
      return shift === 'all' || !shift ||
        (role === 'outgoing' ? record.outgoingShift === shift :
          role === 'incoming' ? record.incomingShift === shift :
            record.outgoingShift === shift || record.incomingShift === shift);
    }
    var selected = (records || []).filter(function (record) {
      return record.date >= start && record.date <= end && matches(record);
    }).sort(function (a, b) { return a.date.localeCompare(b.date) || a.handoffId.localeCompare(b.handoffId); });
    var dates = {};
    selected.forEach(function (record) { (dates[record.date] = dates[record.date] || []).push(record); });
    var daily = Object.keys(dates).sort().map(function (date) {
      return Object.assign({ date: date, records: dates[date] }, integrityAggregate(dates[date]));
    });
    var weekly = [];
    for (var i = 7; i >= 0; i--) {
      var from = isoAddDays(weekStart, -7 * i), to = isoAddDays(from, 6);
      var weekRecords = (records || []).filter(function (record) {
        return record.date >= from && record.date <= to && matches(record);
      });
      weekly.push(Object.assign({ start: from, end: to, records: weekRecords }, integrityAggregate(weekRecords)));
    }
    var periodRecords = (records || []).filter(function (record) { return record.date >= start && record.date <= end; });
    var shifts = [];
    SHIFT_CODES.forEach(function (code) {
      ['outgoing', 'incoming'].forEach(function (side) {
        var shiftRecords = periodRecords.filter(function (record) {
          return record[side === 'outgoing' ? 'outgoingShift' : 'incomingShift'] === code;
        });
        shifts.push(Object.assign({ shift: code, role: side }, integrityAggregate(shiftRecords)));
      });
    });
    return { start: start, end: end, records: selected, totals: integrityAggregate(selected),
      daily: daily, weekly: weekly, shifts: shifts };
  }

  /** Rebuild the two handoffs a shift takes part in, without repainting. */
  function integrityRebuildAround(date, code) {
    integrityRebuildHandoff(date, code);
    var previous = prevShiftOf(date, code);
    integrityRebuildHandoff(previous.date, codeFor(previous.date, previous.dayNight));
    pageDirty.integrity = true;
  }
  function integritySyncAround(date, code) {
    integrityRebuildAround(date, code);
    renderActivePage();
  }

  function integrityEnsureHistoryRecords() {
    if (readOnly) return;
    var indexed = gGet(INTEGRITY_BACKFILL_KEY, {}) || {}, changed = false;
    savedSheets().forEach(function (id) {
      if (indexed[id]) return;
      var parts = id.split('~');
      if (SHIFT_CODES.indexOf(parts[1]) === -1) return;
      integrityRebuildHandoff(parts[0], parts[1]);
      indexed[id] = true;
      changed = true;
    });
    if (changed) gSet(INTEGRITY_BACKFILL_KEY, indexed);
  }
  /* @public-omit:end */

  // Count photo times. Shift Handoff and the live pull read the same photo stamps.
  function centralLocalInput(value) {
    if (!value || !isFinite(Date.parse(value))) return '';
    var parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric',
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(value));
    var p = {};
    parts.forEach(function (item) { p[item.type] = item.value; });
    return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute;
  }
  function centralInputTime(value) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value || '')) return null;
    var base = Date.parse(value + ':00Z');
    for (var i = 0; i < 2; i++) {
      var candidate = new Date(base + (i ? 6 : 5) * 3600000);
      if (centralLocalInput(candidate.toISOString()) === value) return candidate.toISOString();
    }
    return null;
  }

  // count-portal stamps every count photo in Central wall time ("2026-10-13 17:10:00"). The first
  // and last photo bracket the count and the header names who completed it. It keeps no
  // record of when Send Email was pressed, so the last photo is the closest "done" time.
  function centralStampIso(stamp) {
    if (!stamp) return null;
    var minute = centralInputTime(stamp.slice(0, 10) + 'T' + stamp.slice(11, 16));
    return minute ? new Date(Date.parse(minute) + Number(stamp.slice(17, 19) || 0) * 1000).toISOString() : null;
  }
  function reportCountTimes(doc) {
    var stamps = Array.prototype.map.call(doc.querySelectorAll('img[data-title]'), function (img) {
      return img.getAttribute('data-title');
    }).filter(function (stamp) { return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stamp); }).sort();
    var text = doc.body ? (doc.body.innerText || doc.body.textContent || '') : '';
    var by = text.match(/Audit\s+Is\s+Complete\s+by\s+([A-Za-z0-9._-]+)/i);
    return { start: centralStampIso(stamps[0]), end: centralStampIso(stamps[stamps.length - 1]),
      photos: stamps.length, by: by ? by[1] : null };
  }
  // Only finished reports: an open count's last photo keeps moving. History pulls read
  // only past or green reports, so they pass true.
  function saveCountTimes(sheet, slot, report, completed) {
    if (!completed || !report.countTimes) return;
    if (!sheet.countTimes) sheet.countTimes = {};
    sheet.countTimes[slot] = report.countTimes;
  }
  function countTimesOf(sheet, slot) {
    return (sheet && sheet.countTimes && sheet.countTimes[slot]) || null;
  }
  function countClock(iso) {
    if (!iso || !isFinite(Date.parse(iso))) return '';
    var p = centralTimeParts(new Date(iso));
    return String(p.hour).padStart(2, '0') + ':' + String(p.minute).padStart(2, '0');
  }
  // "counted 15:58–17:10 by adriaroo", or '' when the count has no photos or name.
  function countTimesText(times) {
    if (!times) return '';
    var span = times.end ? (times.start && times.start !== times.end ? countClock(times.start) + '–' : '') + countClock(times.end) : '';
    return [span ? 'counted ' + span : '', times.by ? 'by ' + times.by : ''].filter(Boolean).join(' ');
  }

  /* @public-omit:start */
  /* ==================== handoff integrity UI ==================== */
  var integritySelectedId = null;
  function integritySigned(value) { return value > 0 ? '+' + fmt(value) : fmt(value); }
  function integrityWhen(value) {
    return value && isFinite(Date.parse(value)) ? new Date(value).toLocaleString('en-US',
      { timeZone: 'America/Chicago', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : 'Time unavailable';
  }
  function integrityLocalInput(value) { return centralLocalInput(value); }
  function integrityInputTime(value) { return centralInputTime(value); }
  function integrityRecordList() {
    if (readOnly) return (roIntegrityHandoffs || []).slice().sort(function (a, b) { return b.date.localeCompare(a.date); });
    return gKeys().filter(function (key) { return key.indexOf(INTEGRITY_HANDOFF_PREFIX) === 0; })
      .map(function (key) { return gGet(key, null); }).filter(Boolean)
      .sort(function (a, b) { return b.date.localeCompare(a.date) || b.handoffId.localeCompare(a.handoffId); });
  }
  function integrityAuditList() {
    if (readOnly) return (roIntegrityAudits || []).slice();
    return gKeys().filter(function (key) { return key.indexOf(INTEGRITY_AUDIT_PREFIX) === 0; })
      .map(function (key) { return gGet(key, null); }).filter(Boolean);
  }
  function integrityKpi(label, value) {
    return '<div class="integrity-kpi"><small>' + esc(label) + '</small><b>' + esc(value) + '</b></div>';
  }
  // "2026-10-05~FHD~4" reads as "FH Days count 4 · 2026-10-05".
  function integrityAuditName(id, shift) {
    var parts = String(id || '').split('~');
    return parts.length === 3 ? shiftName(parts[1]) + ' count ' + parts[2] + ' · ' + parts[0] : shiftName(shift) + ' · no audit yet';
  }
  var INTEGRITY_UNTIMED = 'Source completion time unavailable; audit number used for ordering';
  // Stored issues stay as recorded; this is how the open handoff words them.
  function integrityIssueText(issue, record) {
    if (issue === 'Incoming: Audit missing') return 'Waiting for the first completed ' + shiftName(record.incomingShift) + ' audit';
    if (issue === 'Outgoing: Audit missing') return 'No completed ' + shiftName(record.outgoingShift) + ' audit saved for ' + record.date +
      '. Use Pull selected day/week below';
    if (issue === 'Area variance threshold reached') return 'At least one area changed by ' + fmt(integritySettings().areaVariance) + ' piles or more';
    return issue;
  }
  function integrityCurrentContexts() {
    var previous = prevShiftOf(curDate, curCode), prevCode = codeFor(previous.date, previous.dayNight);
    return [integrityRebuildHandoff(previous.date, prevCode), integrityRebuildHandoff(curDate, curCode)];
  }
  function integrityAreaOptions(selected) {
    return INTEGRITY_AREAS.map(function (area) {
      return '<option value="' + esc(area) + '"' + (area === selected ? ' selected' : '') + '>' + esc(area) + '</option>';
    }).join('');
  }
  function integrityBuildSettings() {
    var values = integritySettings(), labels = {
      absoluteVariance: 'Absolute variance', percentageVariance: 'Variance %',
      maximumInterval: 'Maximum gap (min)', minimumInterval: 'Minimum gap (min)',
      areaVariance: 'Area variance'
    };
    $('integritySettings').innerHTML = '<p class="note">Critical requires both total thresholds. Interval and area thresholds add review signals.</p>' +
      '<div class="integrity-controls hide-ro">' + Object.keys(labels).map(function (key) {
        return '<label>' + esc(labels[key]) + '<input type="number" min="1" step="1" data-setting="' + key +
          '" value="' + values[key] + '"></label>';
      }).join('') + '<button type="button" class="btn" id="integritySaveSettings">Save thresholds</button></div>';
  }
  function integrityBuildAuditHistory() {
    var records = integrityAuditList().filter(function (record) {
      var a = integrityCurrentAudit(record);
      if (!a) return false;
      var next = nextShiftOf(curDate, curCode), prior = prevShiftOf(curDate, curCode);
      return (a.date === curDate && a.shift === curCode) ||
        (a.date === prior.date && a.shift === codeFor(prior.date, prior.dayNight)) ||
        (a.date === next.date && a.shift === codeFor(next.date, next.dayNight));
    }).sort(function (a, b) { return a.auditId.localeCompare(b.auditId); });
    var selector = $('integrityCorrectionAudit'), chosen = selector.value;
    selector.innerHTML = records.map(function (record) {
      var a = integrityCurrentAudit(record);
      return '<option value="' + esc(record.auditId) + '">' + esc(a.shift + ' ' + a.date + ' #' + a.auditNumber) + '</option>';
    }).join('');
    if (records.some(function (record) { return record.auditId === chosen; })) selector.value = chosen;
    $('integrityAuditHistory').innerHTML = records.length ? '<div class="tablewrap"><table><tr class="head"><th>Audit</th><th>Original</th><th>Current</th><th>Δ from original</th><th>Revisions</th><th>Latest correction</th></tr>' +
      records.map(function (record) {
        var original = record.revisions[0], latest = integrityCurrentAudit(record);
        return '<tr><td>' + esc(latest.shift + ' ' + latest.date + ' #' + latest.auditNumber) + '</td><td class="num">' +
          fmt(original.total) + '</td><td class="num">' + fmt(latest.total) + '</td><td class="num">' +
          integritySigned(latest.total - original.total) + '</td><td class="num">' +
          record.revisions.length + '</td><td>' + esc(record.revisions.length > 1 ?
            latest.owner + ' · ' + latest.reason + ' · ' + integrityWhen(latest.capturedAt) : 'Original') +
          '</td></tr>';
      }).join('') + '</table></div>' : '<p class="note">No source audit snapshots for this shift or its neighbors.</p>';
    integrityFillCorrection();
  }
  function integrityFillCorrection() {
    var record = gGet(integrityAuditKey($('integrityCorrectionAudit').value), null);
    var audit = integrityCurrentAudit(record);
    var area = $('integrityCorrectionArea').value || INTEGRITY_AREAS[0];
    $('integrityCorrectionArea').innerHTML = integrityAreaOptions(area);
    $('integrityCorrectionValue').value = audit && audit.areas[area] != null ? audit.areas[area] : '';
    $('integrityCorrectionTime').value = audit ? integrityLocalInput(audit.timestamp) : '';
    $('integrityCorrectionComplete').checked = audit ? audit.completed : false;
  }
  function integrityBuildComparison(records) {
    var crews = [];
    SHIFT_CODES.forEach(function (code) {
      ['outgoingShift', 'incomingShift'].forEach(function (role) {
        var subset = records.filter(function (record) { return record[role] === code &&
          record.reconciliationStatus !== 'INSUFFICIENT_DATA'; });
        var values = subset.map(function (record) { return Math.abs(record.rawVariance); }).sort(function (a, b) { return a - b; });
        var resolved = subset.filter(function (record) { return record.reconciliationStatus === 'RECONCILED'; }).length;
        var unresolved = subset.filter(function (record) { return record.reconciliationStatus === 'UNRESOLVED' ||
          record.reconciliationStatus === 'CRITICAL'; }).length;
        crews.push({ code: code, role: role === 'outgoingShift' ? 'Handed off' : 'Received',
          total: subset.length, resolved: resolved, unresolved: unresolved,
          mean: values.length ? Math.round(values.reduce(function (a, b) { return a + b; }, 0) / values.length) : null,
          median: values.length ? (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2 : null,
          largest: values.length ? values[values.length - 1] : null });
      });
    });
    var patterns = integrityPatterns(records, integrityAuditList(), integritySettings(), curDate.slice(0, 7));
    $('integrityComparison').innerHTML = '<div class="tablewrap"><table><tr class="head"><th>Shift</th><th>Role</th><th>Handoffs</th><th>Reconciled</th><th>Unresolved</th><th>Avg |Δ|</th><th>Median |Δ|</th><th>Largest |Δ|</th><th>Reconciliation %</th></tr>' +
      crews.map(function (c) { return '<tr><td>' + esc(shiftName(c.code)) + '</td><td>' + esc(c.role) +
        '</td><td class="num">' + c.total +
        '</td><td class="num">' + c.resolved + '</td><td class="num">' + c.unresolved + '</td><td class="num">' +
        (c.mean === null ? '—' : fmt(c.mean)) + '</td><td class="num">' + (c.median === null ? '—' : fmt(c.median)) +
        '</td><td class="num">' + (c.largest === null ? '—' : fmt(c.largest)) + '</td><td class="num">' +
        (c.total ? (100 * c.resolved / c.total).toFixed(1) + '%' : '—') + '</td></tr>'; }).join('') +
      '</table></div><h3>Rolling patterns</h3>' + patterns.map(function (window) {
        return '<p><b>' + esc(window.label + ' (' + window.count + ')') + '</b>: ' +
          esc(window.findings.length ? window.findings.join(' · ') : 'No repeated signal detected') + '</p>';
      }).join('');
  }
  // The reader's question is "what changed, and where": one row per area,
  // largest change first, with the change drawn either side of a zero line.
  function integrityAreaChartHtml(record) {
    if (!record.areas.length) return '<div class="integrity-section"><h3>Change by area</h3><p class="note">Appears when both source audits are valid.</p></div>';
    var rows = record.areas.slice().sort(function (x, y) { return Math.abs(y.delta) - Math.abs(x.delta) || x.area.localeCompare(y.area); });
    // One scale for both directions; the zero line sits where the largest drop ends.
    var most = Math.max.apply(null, rows.map(function (row) { return row.delta; }).concat([0]));
    var least = Math.min.apply(null, rows.map(function (row) { return row.delta; }).concat([0]));
    var span = most - least || 1, zero = (100 * -least / span).toFixed(2);
    var out = shiftName(record.outgoingShift), inn = shiftName(record.incomingShift);
    return '<div class="integrity-section integrity-change" style="--zero:' + zero + '%"><h3>Change by area</h3>' +
      '<div class="integrity-area-head"><span>Area</span><span class="counts">' + esc(out + ' → ' + inn) +
      '</span><span class="track-key"><span><i class="down"></i>Fewer piles</span><span>More piles<i class="up"></i></span></span>' +
      '<span class="delta">Change</span><span class="share" title="This area’s share of all the change, up or down">Share</span></div>' +
      rows.map(function (row) {
        var direction = row.delta > 0 ? 'up' : row.delta < 0 ? 'down' : 'flat';
        var text = row.area + ': ' + fmt(row.outgoing) + ' handed off by ' + out + ', ' + fmt(row.incoming) + ' at ' + inn + ' start, ' +
          integritySigned(row.delta) + ' change';
        return '<div class="integrity-area-row" data-area="' + esc(row.area) + '" data-direction="' + direction + '" title="' + esc(text) +
          '" aria-label="' + esc(text) + '"><span class="area">' + esc(row.area) + '</span><span class="counts">' + fmt(row.outgoing) + ' → ' + fmt(row.incoming) +
          '</span><span class="track"><span class="bar" style="width:' + (100 * Math.abs(row.delta) / span).toFixed(2) + '%"></span></span><span class="delta">' +
          integritySigned(row.delta) + '</span><span class="share">' + row.contributionPercent.toFixed(0) + '%</span></div>';
      }).join('') + '</div>';
  }
  var INTEGRITY_STATUS_TEXT = { CRITICAL: 'Critical', UNRESOLVED: 'Unresolved', REVIEW: 'Review',
    RECONCILED: 'Reconciled', INSUFFICIENT_DATA: 'Waiting for audits' };
  function integrityStatusWhy(record) {
    var cfg = integritySettings(), limits = fmt(cfg.absoluteVariance) + ' piles and ' + cfg.percentageVariance + '%';
    return { CRITICAL: 'Unexplained gap is over both limits: ' + limits,
      UNRESOLVED: 'Unexplained gap is over one of the limits: ' + limits,
      REVIEW: 'Unexplained gap is under both limits: ' + limits,
      RECONCILED: 'Counts match after recorded movements',
      INSUFFICIENT_DATA: 'Both completed seven-area audits are needed' }[record.reconciliationStatus] || '';
  }
  // The headline: who started with how much more or less than was handed off.
  function integrityHeroHtml(record) {
    var out = shiftName(record.outgoingShift), inn = shiftName(record.incomingShift), status = record.reconciliationStatus;
    var verdict = '<div class="integrity-verdict"><span class="integrity-chip ' + esc(status) + '">' + esc(INTEGRITY_STATUS_TEXT[status] || status) +
      '</span><small>' + esc(integrityStatusWhy(record)) + '</small></div>';
    if (record.rawVariance === null) return '<div class="integrity-hero"><div class="integrity-hero-main"><small>' + esc(out + ' → ' + inn) +
      '</small><b>—</b><span>No comparison yet</span></div>' + verdict + '</div>';
    var gap = record.rawVariance;
    return '<div class="integrity-hero"><div class="integrity-hero-main"><small>' + esc(inn + ' started with') + '</small><b>' +
      esc(integritySigned(gap) + (record.rawVariancePercent === null ? '' : ' (' + record.rawVariancePercent.toFixed(2) + '%)')) + '</b><span>' +
      esc((gap > 0 ? 'more piles than ' : gap < 0 ? 'fewer piles than ' : 'the same piles as ') + out + ' handed off') + '</span></div>' +
      '<div class="handoff-flow"><div class="handoff-number"><span>' + esc(integrityAuditName(record.outgoingAuditId, record.outgoingShift)) +
      '</span><b>' + fmt(record.outgoingTotal) + '</b></div><div class="handoff-arrow">&rarr;</div><div class="handoff-number to"><span>' +
      esc(integrityAuditName(record.incomingAuditId, record.incomingShift)) + '</span><b>' + fmt(record.incomingTotal) + '</b></div></div>' + verdict + '</div>';
  }

  function integrityReviewMetric(value, count) { return count ? integritySigned(value) : '—'; }
  function integrityReviewTable(rows, dateKey) {
    if (!rows.length) return '<p class="note">No handoffs in this selection.</p>';
    return '<div class="tablewrap"><table><tr class="head"><th>' + (dateKey === 'date' ? 'Day' : 'Week') +
      '</th><th>Handoffs</th><th>Net Δ</th><th>Total |Δ|</th><th>Unexplained</th><th>Unresolved</th><th>Insufficient</th></tr>' +
      rows.map(function (row) {
        var label = dateKey === 'date' ? row.date : row.start + ' → ' + row.end;
        return '<tr><td>' + esc(label) + '</td><td class="num">' + row.valid + '</td><td class="num">' +
          integrityReviewMetric(row.netVariance, row.valid) + '</td><td class="num">' +
          (row.valid ? fmt(row.absoluteVariance) : '—') + '</td><td class="num">' +
          integrityReviewMetric(row.netUnexplained, row.valid) + '</td><td class="num">' +
          row.unresolved + '</td><td class="num">' + row.insufficient + '</td></tr>';
      }).join('') + '</table></div>';
  }
  function integrityReviewChart(data, period) {
    var items = period === 'day' ? data.records.map(function (record) {
      return { label: record.outgoingShift + ' → ' + record.incomingShift,
        value: record.rawVariance, valid: record.reconciliationStatus !== 'INSUFFICIENT_DATA' };
    }) : data.daily.map(function (day) {
      return { label: day.date.slice(5), value: day.netVariance, valid: day.valid > 0 };
    });
    if (!items.some(function (item) { return item.valid; })) return '<p class="note">No valid handoffs to chart for this selection.</p>';
    var max = Math.max.apply(null, items.filter(function (item) { return item.valid; })
      .map(function (item) { return Math.abs(item.value); }).concat([1]));
    var width = 540 / Math.max(items.length, 1);
    var bars = items.map(function (item, i) {
      if (!item.valid) return '';
      var height = Math.max(2, 62 * Math.abs(item.value) / max);
      var x = 34 + i * width + width * 0.24, y = item.value >= 0 ? 75 - height : 75;
      var color = item.value > 0 ? 'var(--bad-ink)' : item.value < 0 ? 'var(--good-ink)' : 'var(--muted)';
      return '<rect x="' + x + '" y="' + y + '" width="' + Math.max(8, width * 0.52) +
        '" height="' + height + '" rx="3" fill="' + color + '"><title>' +
        esc(item.label + ' · ' + integritySigned(item.value)) + '</title></rect>' +
        '<text x="' + (x + Math.max(8, width * 0.52) / 2) + '" y="' +
        (item.value >= 0 ? y - 4 : y + height + 12) + '" text-anchor="middle">' +
        esc(integritySigned(item.value)) + '</text>' +
        '<text x="' + (x + Math.max(8, width * 0.52) / 2) + '" y="160" text-anchor="middle">' +
        esc(item.label) + '</text>';
    }).join('');
    return '<div class="snapshot-chart"><svg class="integrity-explorer-chart" viewBox="0 0 600 170" role="img" aria-label="Signed handoff discrepancy chart">' +
      '<line x1="20" y1="75" x2="585" y2="75" stroke="var(--muted)" stroke-width="1"></line>' + bars +
      '</svg><div class="snapshot-chart-legend"><span><i style="background:var(--bad-ink)"></i>Increase</span>' +
      '<span><i style="background:var(--good-ink)"></i>Decrease</span></div></div>';
  }
  function integrityBuildExplorer() {
    var dateInput = $('integrityReviewDate');
    if (!dateInput) return;
    if (!dateInput.value) dateInput.value = curDate;
    var date = validCalendarDate(dateInput.value) ? dateInput.value : curDate;
    if (date !== dateInput.value) dateInput.value = date;
    var period = $('integrityReviewPeriod').value;
    var shift = $('integrityReviewShift').value, role = $('integrityReviewRole').value;
    var data = integrityReviewData(integrityRecordList(), date, period, shift, role);
    $('integrityReviewCoverage').textContent = data.start + ' → ' + data.end +
      ' · Dates belong to the outgoing shift · Adjusted Total audits only. Shift comparison below shows all four crews for this period.';
    $('integrityReviewSummary').innerHTML = '<div class="integrity-kpis">' +
      integrityKpi('Valid handoffs', data.totals.valid) +
      integrityKpi('Net discrepancy', integrityReviewMetric(data.totals.netVariance, data.totals.valid)) +
      integrityKpi('Total absolute discrepancy', data.totals.valid ? fmt(data.totals.absoluteVariance) : '—') +
      integrityKpi('Net unexplained', integrityReviewMetric(data.totals.netUnexplained, data.totals.valid)) +
      integrityKpi('Unresolved / critical', data.totals.unresolved) +
      integrityKpi('Insufficient data', data.totals.insufficient) + '</div>';
    $('integrityReviewChart').innerHTML = integrityReviewChart(data, period);
    $('integrityReviewDaily').innerHTML = integrityReviewTable(data.daily, 'date');
    $('integrityReviewWeekly').innerHTML = integrityReviewTable(data.weekly, 'week');
    $('integrityReviewShifts').innerHTML = '<div class="tablewrap"><table><tr class="head"><th>Shift</th><th>Role</th><th>Handoffs</th><th>Net Δ</th><th>Total |Δ|</th><th>Unexplained</th><th>Unresolved</th><th>Insufficient</th></tr>' +
      data.shifts.map(function (row) {
        return '<tr><td>' + esc(shiftName(row.shift)) + '</td><td>' + esc(row.role) +
          '</td><td class="num">' + row.valid + '</td><td class="num">' +
          integrityReviewMetric(row.netVariance, row.valid) + '</td><td class="num">' +
          (row.valid ? fmt(row.absoluteVariance) : '—') + '</td><td class="num">' +
          integrityReviewMetric(row.netUnexplained, row.valid) + '</td><td class="num">' +
          row.unresolved + '</td><td class="num">' + row.insufficient + '</td></tr>';
      }).join('') + '</table></div>';
    $('integrityReviewRecords').innerHTML = data.records.length ? data.records.map(function (record) {
      var valid = record.reconciliationStatus !== 'INSUFFICIENT_DATA';
      return '<details><summary>' + esc(record.date + ' · ' + shiftName(record.outgoingShift) + ' → ' +
        shiftName(record.incomingShift) + ' · ' + (valid ? integritySigned(record.rawVariance) : 'Insufficient data') +
        ' · ' + record.reconciliationStatus) + '</summary><p>Outgoing ' +
        (valid ? fmt(record.outgoingTotal) : '—') + ' → incoming ' + (valid ? fmt(record.incomingTotal) : '—') +
        ' · Elapsed ' + (valid ? record.elapsedMinutes + ' min' : '—') +
        ' · Unexplained ' + (valid ? integritySigned(record.unexplainedVariance) : '—') + '</p><p>' +
        esc(valid ? record.topDrivers.map(function (row) { return row.area + ' ' + integritySigned(row.delta); }).join(' · ') :
          record.issues.join(' · ')) + '</p></details>';
    }).join('') : '<p class="note">No handoff records match this period and shift.</p>';
  }
  function integrityBuildTimeline() {
    var records = integrityAuditList().map(integrityCurrentAudit).filter(function (audit) {
      return !integrityAuditIssues(audit).length;
    }).sort(function (a, b) { return Date.parse(a.timestamp) - Date.parse(b.timestamp); });
    var selected = $('integrityTimelineArea') && $('integrityTimelineArea').value || 'total';
    var values = records.map(function (audit) { return selected === 'total' ? audit.total : audit.areas[selected]; });
    var low = values.length ? Math.min.apply(null, values) : 0, high = values.length ? Math.max.apply(null, values) : 1;
    var range = Math.max(1, high - low);
    var points = values.map(function (value, i) {
      return { x: 25 + (records.length === 1 ? 275 : 550 * i / (records.length - 1)),
        y: 105 - 80 * (value - low) / range };
    });
    var svg = records.length ? '<svg class="integrity-chart" viewBox="0 0 600 130" role="img" aria-label="Audit pile timeline">' +
      '<polyline fill="none" stroke="var(--accent)" stroke-width="2" points="' +
      points.map(function (point) { return point.x + ',' + point.y; }).join(' ') + '"></polyline>' +
      points.map(function (point, i) {
        return '<circle data-audit="' + esc(records[i].auditId) + '" cx="' + point.x + '" cy="' + point.y +
          '" r="5"><title>' + esc(integrityWhen(records[i].timestamp) + ' · ' + fmt(values[i])) + '</title></circle>';
      }).join('') + '</svg>' : '';
    $('integrityTimeline').innerHTML = '<label class="note">Series <select id="integrityTimelineArea"><option value="total">Total piles</option>' +
      integrityAreaOptions(selected) + '</select></label>' + svg + '<div class="integrity-timeline">' +
      records.map(function (audit, i) {
        var prior = records[i - 1], value = selected === 'total' ? audit.total : audit.areas[selected];
        var priorValue = prior ? (selected === 'total' ? prior.total : prior.areas[selected]) : null;
        return '<button type="button" data-audit="' + esc(audit.auditId) + '">' + esc(integrityWhen(audit.timestamp) +
          ' · ' + audit.shift + ' #' + audit.auditNumber + ' · ' + fmt(value) +
          (priorValue === null ? '' : ' · ' + integritySigned(value - priorValue))) + '</button>';
      }).join('') + '</div>';
    if (!records.length) $('integrityTimeline').innerHTML += '<p class="note">No valid timestamped audits yet.</p>';
  }
  function integrityTimelineDetail(id) {
    var rows = integrityAuditList().map(integrityCurrentAudit).filter(function (audit) {
      return !integrityAuditIssues(audit).length;
    }).sort(function (a, b) { return Date.parse(a.timestamp) - Date.parse(b.timestamp); });
    var index = rows.findIndex(function (audit) { return audit.auditId === id; });
    if (index < 0) return;
    var current = rows[index], prior = rows[index - 1], gap = prior ?
      Math.round((Date.parse(current.timestamp) - Date.parse(prior.timestamp)) / 60000) : null;
    var transition = prior && (prior.date !== current.date || prior.shift !== current.shift);
    var handoff = transition && integrityRecordList().filter(function (record) {
      return record.outgoingAuditId === prior.auditId && record.incomingAuditId === current.auditId;
    })[0];
    var events = handoff ? handoff.events : [];
    var pair = prior && integrityCompute(prior, current, events, integritySettings(), gGet(K_SITE, ''));
    $('integrityTimelineDetail').innerHTML = '<div class="integrity-section"><b>' + esc(current.shift + ' #' + current.auditNumber) +
      '</b><p>Previous: ' + esc(prior ? prior.shift + ' #' + prior.auditNumber + ' · ' + fmt(prior.total) : 'None') +
      ' · New: ' + fmt(current.total) + ' · Elapsed: ' + (gap === null ? '—' : gap + ' min') +
      ' · Change: ' + (pair ? integritySigned(pair.rawVariance) : '—') +
      (transition ? ' · Shift transition: ' + esc(prior.shift + ' → ' + current.shift) : '') + '</p>' +
      (pair ? '<p>Movements entered: ' + events.length + ' · Expected: ' + fmt(pair.expectedIncoming) +
        ' · Actual: ' + fmt(pair.incomingTotal) + ' · Unexplained: ' + integritySigned(pair.unexplainedVariance) +
        '</p><p>Top areas: ' + esc(pair.topDrivers.map(function (row) {
          return row.area + ' ' + integritySigned(row.delta) + ' (' + row.contributionPercent.toFixed(1) + '%)';
        }).join(' · ')) + '</p>' : '') + '</div>';
  }
  function buildIntegrity() {
    if (!$('integritySummary') || !curDate) return;
    integrityEnsureHistoryRecords();
    var contexts = integrityCurrentContexts(), records = integrityRecordList();
    if (!integritySelectedId || !contexts.some(function (r) { return r.handoffId === integritySelectedId; })) {
      integritySelectedId = contexts[0].handoffId;
    }
    var record = contexts.filter(function (r) { return r.handoffId === integritySelectedId; })[0];
    var selector = '<div class="integrity-controls">' + contexts.map(function (r, i) {
      return '<button type="button" class="btn' + (r.handoffId === integritySelectedId ? ' primary' : '') +
        '" data-integrity-handoff="' + esc(r.handoffId) + '">' + (i ? 'Handed off: ' : 'Received: ') +
        esc(shiftName(r.outgoingShift) + ' → ' + shiftName(r.incomingShift)) + '</button>';
    }).join('') + '</div>';
    var timed = record.elapsedMinutes !== null, compared = record.rawVariance !== null;
    var issues = record.issues.filter(function (issue) { return issue !== INTEGRITY_UNTIMED; })
      .map(function (issue) { return integrityIssueText(issue, record); });
    var content = selector + integrityHeroHtml(record);
    if (timed) content += '<div class="integrity-kpis">' + integrityKpi('Time between audits', record.elapsedMinutes + ' min') +
      integrityKpi('Rate', integritySigned(Math.round(record.observedRate)) + ' piles/hour') + '</div>';
    content += integrityAreaChartHtml(record);
    function step(label, value, result) {
      return '<div class="integrity-step' + (result ? ' result' : '') + '"><small>' + label + '</small><b>' + value + '</b></div>';
    }
    function sign(text) { return '<span class="integrity-op">' + text + '</span>'; }
    content += '<div class="integrity-section"><h3>Does it add up?</h3>' + (compared ? '<div class="integrity-steps">' +
      step('Handed off', fmt(record.outgoingTotal)) + sign('+') + step('Recorded additions', fmt(record.knownAdds)) + sign('−') +
      step('Recorded reductions', fmt(record.knownReductions)) + sign('=') + step('Expected at start', fmt(record.expectedIncoming)) +
      sign('vs') + step('Actual at start', fmt(record.incomingTotal)) + sign('→') +
      step('Unexplained', integritySigned(record.unexplainedVariance), true) + '</div><p class="note">' +
      (record.events.length ? record.events.length + ' movement event' + (record.events.length === 1 ? '' : 's') + ' recorded for this handoff.' :
        'No movement events recorded, so the whole gap is unexplained. Add downstack, processed or transfer events below to account for it.') + '</p>' : '') +
      '<p class="note">Source audits: ' +
      esc(integrityAuditName(record.outgoingAuditId, record.outgoingShift) + (record.outgoingTimestamp ? ' at ' + integrityWhen(record.outgoingTimestamp) : '') +
        ' → ' + integrityAuditName(record.incomingAuditId, record.incomingShift) + (record.incomingTimestamp ? ' at ' + integrityWhen(record.incomingTimestamp) : '')) + '</p>' +
      (compared && !timed ? '<p class="note">count-portal does not show when an audit was completed, so time between audits and hourly rate are left out. ' +
        'Counts are compared in order: last outgoing audit, then first incoming audit. Enter a completed time under Audit correction / timestamp to add them.</p>' : '') +
      (issues.length ? '<p class="note">' + esc(issues.join(' · ')) + '</p>' : '') + '</div>';
    if (record.areas.length) content += '<details class="integrity-section"><summary>Full area table</summary>' +
      '<div class="tablewrap"><table><tr class="head"><th>Area</th><th>Outgoing</th><th>Incoming</th><th>Δ</th><th>Expected</th><th>Unexplained</th><th>Contribution</th></tr>' +
      record.areas.map(function (row) { return '<tr><td>' + esc(row.area) + '</td><td class="num">' + fmt(row.outgoing) +
        '</td><td class="num">' + fmt(row.incoming) + '</td><td class="num">' + integritySigned(row.delta) +
        '</td><td class="num">' + fmt(row.expected) + '</td><td class="num">' + integritySigned(row.unexplained) +
        '</td><td class="num">' + row.contributionPercent.toFixed(1) + '%</td></tr>'; }).join('') + '</table></div></details>';
    $('integritySummary').innerHTML = content;
    $('integrityEventArea').innerHTML = integrityAreaOptions($('integrityEventArea').value);
    $('integrityEventToArea').innerHTML = '<option value="">None</option>' + integrityAreaOptions($('integrityEventToArea').value);
    $('integrityEvents').innerHTML = record.events.length ? '<div class="tablewrap"><table><tr class="head"><th>Time</th><th>Area</th><th>Type</th><th>Amount</th><th>Owner</th><th>Notes / source</th></tr>' +
      record.events.map(function (event) { return '<tr><td>' + esc(integrityWhen(event.timestamp)) + '</td><td>' + esc(event.area) +
        '</td><td>' + esc(event.eventType) + '</td><td class="num">' + integritySigned(integrityEventEffect(event)) +
        '</td><td>' + esc(event.owner) + '</td><td>' + esc(event.notes + (event.source ? ' · ' + event.source : '')) + '</td></tr>'; }).join('') +
      '</table></div>' : '<p class="note">No movement events recorded.</p>';
    integrityBuildAuditHistory();
    integrityBuildSettings();
    integrityBuildExplorer();
    integrityBuildComparison(records);
    integrityBuildTimeline();
  }



  /* @public-omit:end */
  /** A saved sheet for that date + Days/Nights, whichever crew half ran it. */
  function findSheetFor(date, dayNight) {
    var sfx = dayNight === 'Nights' ? 'N' : 'D';
    var pref = crewHalfFor(date) + sfx;
    var cands = [pref, (pref.slice(0, 2) === 'FH' ? 'BH' : 'FH') + sfx];
    for (var i = 0; i < cands.length; i++) {
      var d = readOnly ? roSheetFor(date, cands[i]) : gGet(dayKey(date, cands[i]), null);
      if (d && d.areas && Object.keys(d.areas).length) {
        return { date: date, code: cands[i], data: normalizeSheet(d, cands[i]) };
      }
    }
    return null;
  }

  function sheetSlots(sheet) {
    var n = slotTotalOf(sheet.config), out = [];
    for (var i = 1; i <= n; i++) out.push(String(i));
    return out;
  }
  function sheetColumn(sheet, slot) {
    var col = {}, any = false, total = 0;
    Object.keys(sheet.areas || {}).forEach(function (a) {
      var v = sheet.areas[a][slot];
      if (v === undefined || v === null || v === '') return;
      var n = Number(v);
      if (isNaN(n)) return;
      col[a] = n; total += n; any = true;
    });
    return any ? { areas: col, total: total } : null;
  }
  /** First or last count that actually has numbers — not just the slot labelled SOS/EOS. */
  function sheetEdge(info, which) {
    var sheet = info.data;
    var slots = sheetSlots(sheet);
    var order = which === 'first' ? slots : slots.slice().reverse();
    var skippedUnverifiedZero = false;
    for (var i = 0; i < order.length; i++) {
      var c = sheetColumn(sheet, order[i]);
      if (!c) continue;
      // Older direct history pulls could save a zero-filled, unsubmitted report
      // as the last count. Keep that data, but do not call it a verified EOS.
      if (which === 'last' && c.total === 0 && sheet.historyReports &&
          sheet.historyReports[order[i]]) {
        skippedUnverifiedZero = true;
        continue;
      }
      var locs = readOnly ? (sheet.locRows || {}) : (gGet(locKey(info.date, info.code), {}) || {});
      var e = locs[order[i]];
      return {
        slot: order[i], label: skippedUnverifiedZero ? 'EOS' : slotLabelOf(sheet.config, order[i]),
        areas: c.areas, total: c.total, ts: (e && e.ts) || null, times: countTimesOf(sheet, order[i])
      };
    }
    return null;
  }

  function historyEosSlot(info) {
    var total = slotTotalOf(info.data.config), blank = [];
    for (var n = total; n >= 1; n--) {
      var column = sheetColumn(info.data, String(n));
      if (column && column.total === 0 && info.data.historyReports && info.data.historyReports[n]) blank.push(n);
      else if (column || !blank.length) return { slot: String(n), blank: blank.reverse() };
    }
    return { slot: String(total), blank: [] };
  }

  function gapText(fromTs, toTs) {
    if (!fromTs || !toTs) return '';
    var mins = Math.round((new Date(toTs).getTime() - new Date(fromTs).getTime()) / 60000);
    if (!isFinite(mins) || mins <= 0) return '';
    var h = Math.floor(mins / 60), m = mins % 60;
    return (h ? h + 'h ' : '') + m + 'm';
  }

  function handoffBetween(fromInfo, toInfo) {
    if (!fromInfo || !toInfo) return null;
    var from = sheetEdge(fromInfo, 'last');
    var to = sheetEdge(toInfo, 'first');
    if (!from || !to) return null;
    var seen = {};
    Object.keys(from.areas).forEach(function (a) { seen[a] = 1; });
    Object.keys(to.areas).forEach(function (a) { seen[a] = 1; });
    var ordered = DEFAULT_AREAS.filter(function (a) { return seen[a]; });
    Object.keys(seen).sort().forEach(function (a) {
      if (ordered.indexOf(a) === -1) ordered.push(a);
    });
    var rows = ordered.map(function (a) {
      var f = from.areas[a], t = to.areas[a];
      return {
        area: a,
        from: f === undefined ? null : f,
        to: t === undefined ? null : t,
        delta: (f === undefined || t === undefined) ? null : t - f
      };
    });
    // The gap runs from EOS done to SOS done (last photos); pull times only when a count has none.
    var fromDone = from.times && from.times.end, toDone = to.times && to.times.end;
    return {
      fromShift: fromInfo, toShift: toInfo, from: from, to: to,
      rows: rows, delta: to.total - from.total,
      gap: fromDone && toDone ? gapText(fromDone, toDone) : gapText(from.ts, to.ts)
    };
  }

  function shiftName(code) { return SHIFT_LABEL[code] || code; }
  function trendChipCls(d) { return d < 0 ? 'down' : (d <= CREEP ? 'flat' : 'up'); }

  /** The handoff into the open sheet, for the summary strip. */
  function inboundHandoff() {
    if (!curDate) return null;
    var p = prevShiftOf(curDate, curCode);
    return handoffBetween(findSheetFor(p.date, p.dayNight),
                          { date: curDate, code: curCode, data: dayData });
  }

  function handoffBlockHtml(h, kind) {
    var fromName = shiftName(h.fromShift.code), toName = shiftName(h.toShift.code);
    var title = kind === 'in'
      ? 'Inherited from ' + esc(fromName)
      : 'Handed off to ' + esc(toName);
    var d = h.delta;
    var html = '<div class="handoff"><div class="handoff-head">' + title +
      '<span class="chip ' + trendChipCls(d) + '">' + (d > 0 ? '+' : '') + fmt(d) + '</span></div>';
    function when(times) {
      var text = countTimesText(times);
      return text ? ' <span class="count-times">(' + esc(text) + ')</span>' : '';
    }
    html += '<p class="gapline">' + esc(fromName) + ' ' + esc(h.fromShift.date) +
      ' finished ' + esc(h.from.label) + ' at <b>' + fmt(h.from.total) + '</b>' + when(h.from.times) + ' ' +
      '<span class="arrow">&rarr;</span> ' + esc(toName) + ' ' + esc(h.toShift.date) +
      ' started ' + esc(h.to.label) + ' at <b>' + fmt(h.to.total) + '</b>' + when(h.to.times) +
      (h.gap ? ' · ' + esc(h.gap) + ' apart' : '') +
      ' · <b>' + (d > 0 ? '+' : '') + fmt(d) + '</b> in the gap.</p>';
    html += '<div class="tablewrap"><table><tr class="head"><th>Area</th>' +
      '<th>' + esc(fromName) + ' ' + esc(h.from.label) + '</th>' +
      '<th>' + esc(toName) + ' ' + esc(h.to.label) + '</th><th>Change</th></tr>';
    h.rows.forEach(function (r) {
      html += '<tr><td class="text">' + esc(r.area) + '</td>' +
        '<td class="num">' + (r.from === null ? '–' : fmt(r.from)) + '</td>' +
        '<td class="num">' + (r.to === null ? '–' : fmt(r.to)) + '</td>' +
        deltaCellHtml(r.from, r.to) + '</tr>';
    });
    html += '<tr class="totals"><td class="text">Total</td>' +
      '<td class="num">' + fmt(h.from.total) + '</td>' +
      '<td class="num">' + fmt(h.to.total) + '</td>' +
      deltaCellHtml(h.from.total, h.to.total) + '</tr></table></div></div>';
    return html;
  }

  function handoffSnapshotHtml(h, kind) {
    var fromName = shiftName(h.fromShift.code), toName = shiftName(h.toShift.code);
    var title = kind === 'in' ? 'Inherited from ' + fromName : 'Handed off to ' + toName;
    function signed(n) { return (n > 0 ? '+' : '') + fmt(n); }
    var cls = trendChipCls(h.delta);
    function done(times) { var at = countClock(times && times.end); return at ? ' · done ' + at : ''; }
    var html = '<div class="snapshot-card"><div class="snapshot-eyebrow">' + esc(title) + '</div>' +
      '<div class="handoff-flow"><div class="handoff-number"><span>' + esc(fromName + ' ' + h.fromShift.date + ' ' + h.from.label + done(h.from.times)) +
      '</span><b>' + fmt(h.from.total) + '</b></div><div class="handoff-arrow">&rarr;</div>' +
      '<div class="handoff-number to"><span>' + esc(toName + ' ' + h.toShift.date + ' ' + h.to.label + done(h.to.times)) + '</span><b>' +
      fmt(h.to.total) + '</b></div></div><div class="gap-total"><span>Total moved in the gap</span>' +
      '<b class="' + cls + '">' + signed(h.delta) + '</b></div></div>' +
      '<div class="snapshot-section-label">Biggest movers</div><div class="snapshot-movers">';
    h.rows.slice().map(function (row) {
      var from = row.from === null ? 0 : row.from;
      var to = row.to === null ? 0 : row.to;
      return { area: row.area, from: row.from, to: row.to, delta: to - from };
    }).sort(function (a, b) {
      return Math.abs(b.delta) - Math.abs(a.delta);
    }).slice(0, 5).forEach(function (row) {
      var rowCls = trendChipCls(row.delta);
      html += '<div class="snapshot-mover"><div class="name" title="' + esc(row.area) + '">' +
        esc(row.area) + '</div><div class="fromto">' +
        (row.from === null ? '–' : fmt(row.from)) + ' &rarr; ' +
        (row.to === null ? '–' : fmt(row.to)) + '</div><div class="delta ' + rowCls + '">' +
        signed(row.delta) + '</div></div>';
    });
    return html + '</div>';
  }

  function pendingHandoffHtml(fromInfo, toInfo, kind, compact) {
    var from = fromInfo.data ? sheetEdge(fromInfo, 'last') : null;
    var to = toInfo.data ? sheetEdge(toInfo, 'first') : null;
    if (!from && !to) return '';
    var fromName = shiftName(fromInfo.code), toName = shiftName(toInfo.code);
    var title = kind === 'in' ? 'Inherited from ' + fromName : 'Handing off to ' + toName;
    var fromLabel = fromName + ' ' + fromInfo.date + ' ' + (from ? from.label : 'EOS');
    var toLabel = toName + ' ' + toInfo.date + ' ' + (to ? to.label : 'SOS');
    var incoming = kind === 'in' && from && !to
      ? forecastTransitionFromEdge(from, { date: toInfo.date, code: toInfo.code }) : null;
    var predicted = incoming ? ' · Predicted SOS ' + fmt(incoming.total) : '';
    if (compact) {
      return '<div class="snapshot-card"><div class="snapshot-eyebrow">' + esc(title) + '</div>' +
        '<div class="handoff-flow"><div class="handoff-number"><span>' + esc(fromLabel) +
        '</span><b>' + (from ? fmt(from.total) : 'Not available') +
        '</b></div><div class="handoff-arrow">&rarr;</div>' +
        '<div class="handoff-number to"><span>' + esc(toLabel) +
        '</span><b>' + (to ? fmt(to.total) : 'Awaiting first count') +
        '</b></div></div>' + (incoming ? '<div class="forecast-meta">' + esc(predicted.slice(3)) +
        ' · ' + esc(incoming.confidence) + '</div>' : '') + '</div>';
    }
    return '<div class="handoff"><div class="handoff-head">' + esc(title) + '</div>' +
      '<p class="gapline">' + esc(fromLabel) + ': <b>' +
      (from ? fmt(from.total) : 'Not available') + '</b> &rarr; ' + esc(toLabel) +
      ': <b>' + (to ? fmt(to.total) : 'Awaiting first count') +
      '</b>' + esc(predicted) + '. The handoff difference will appear when both counts are available.</p></div>';
  }

  function forecastStoredInfo(date, code) {
    var raw = readOnly ? roSheetFor(date, code) : gGet(dayKey(date, code), null);
    if (!raw || !raw.areas || !Object.keys(raw.areas).length) return null;
    return { date: date, code: code, data: normalizeSheet(raw, code) };
  }


  /* ==================== weekly / monthly crew comparison ==================== */
  var standingsPeriod = 'week', standingsAnchor = null, standingsRankBy = 'total';
  var standingsSelectedCode = null, standingsData = null;
  var rankShareMonth = null, rankMonthSynced = null, rankShareText = '', rankShareModel = null;

  function validCalendarDate(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return false;
    var parsed = new Date(date + 'T00:00:00Z');
    return isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
  }

  function standingsMonthWeeks(month) {
    var bounds = standingsRange(month + '-01', 'month'), weeks = [];
    for (var start = standingsRange(bounds.start, 'week').start; start <= bounds.end; start = isoAddDays(start, 7)) {
      weeks.push({ start: start, end: isoAddDays(start, 6) });
    }
    return weeks;
  }

  function calendarLabel(date, monthOnly) {
    return new Date(date + 'T00:00:00Z').toLocaleDateString('en-US', monthOnly
      ? { timeZone: 'UTC', month: 'long', year: 'numeric' }
      : { timeZone: 'UTC', month: 'short', day: 'numeric' });
  }

  function calendarMonthOptions(anchor) {
    var month = anchor.slice(0, 7), months = {}, now = centralTimeParts();
    var cursor = new Date(now.year + '-' + String(now.month).padStart(2, '0') + '-01T00:00:00Z');
    // Recent calendar months, every older saved month, and any month chosen through Date.
    for (var i = 0; i < 24; i++) {
      months[cursor.toISOString().slice(0, 7)] = true;
      cursor.setUTCMonth(cursor.getUTCMonth() - 1);
    }
    savedSheets().forEach(function (id) {
      var date = id.split('~')[0];
      if (validCalendarDate(date)) months[date.slice(0, 7)] = true;
    });
    months[month] = true;
    return Object.keys(months).sort().reverse().map(function (value) {
      return '<option value="' + value + '">' + esc(calendarLabel(value + '-01', true)) + '</option>';
    }).join('');
  }

  // The whole month, then each Sunday–Saturday week that touches it. Shared by Rank and Discrepancies.
  function monthWeekOptions(month) {
    return '<option value="month">All weeks (month)</option>' +
      standingsMonthWeeks(month).map(function (week, index) {
        var end = week.start.slice(0, 7) === week.end.slice(0, 7)
          ? String(Number(week.end.slice(8))) : calendarLabel(week.end, false);
        return '<option value="' + week.start + '">Week ' + (index + 1) + ' · ' +
          esc(calendarLabel(week.start, false) + '–' + end) + '</option>';
      }).join('');
  }

  function syncStandingsControls(anchor) {
    var month = anchor.slice(0, 7);
    $('standingsMonth').innerHTML = calendarMonthOptions(anchor);
    $('standingsMonth').value = month;
    $('standingsWeek').innerHTML = monthWeekOptions(month);
    $('standingsWeek').value = standingsPeriod === 'month' ? 'month' : standingsRange(anchor, 'week').start;
    $('standingsDate').value = anchor;
    syncStandingsPullState(!!historyJob);
  }

  function syncStandingsPullState(running) {
    ['standingsMonth', 'standingsWeek', 'standingsDate'].forEach(function (id) { $(id).disabled = running; });
    $('pullStandingsWeek').disabled = running || readOnly || $('standingsWeek').value === 'month';
    $('pullStandingsMonth').disabled = running || readOnly;
  }

  function standingsRange(anchor, period) {
    var p = anchor.split('-').map(Number);
    var day = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    if (period === 'month') {
      var nextMonth = new Date(Date.UTC(p[0], p[1], 1));
      var next = nextMonth.toISOString().slice(0, 10);
      return { start: anchor.slice(0, 7) + '-01', end: isoAddDays(next, -1) };
    }
    var start = isoAddDays(anchor, -day.getUTCDay());
    return { start: start, end: isoAddDays(start, 6) };
  }

  // Rank only actual SOS and configured EOS, with the same recorded areas.
  // A missing value is unknown: it must never become zero clearance.
  function standingsEndpoints(sheet) {
    var eosSlot = String(slotTotalOf(sheet.config));
    var areas = Object.keys(sheet.areas || {}).filter(function (area) {
      return Object.keys(sheet.areas[area]).some(function (slot) {
        var value = sheet.areas[area][slot];
        return value !== null && value !== undefined && value !== '';
      });
    });
    var sos = 0, eos = 0, deltas = Object.create(null), missingSos = false, missingEos = false;
    areas.forEach(function (area) {
      var from = sheet.areas[area]['1'], to = sheet.areas[area][eosSlot];
      var hasFrom = from !== null && from !== undefined && from !== '' && isFinite(Number(from)) && Number(from) >= 0;
      var hasTo = to !== null && to !== undefined && to !== '' && isFinite(Number(to)) && Number(to) >= 0;
      if (!hasFrom) missingSos = true;
      if (!hasTo) missingEos = true;
      if (hasFrom && hasTo) {
        sos += Number(from); eos += Number(to);
        deltas[area] = Number(from) - Number(to);
      }
    });
    var hasAnyEos = areas.some(function (area) {
      var value = sheet.areas[area][eosSlot];
      return value !== null && value !== undefined && value !== '';
    });
    if (!areas.length || missingSos || missingEos) {
      return { status: hasAnyEos ? 'incomplete' : 'progress' };
    }
    return { status: 'complete', sos: sos, eos: eos, cleared: sos - eos, areas: deltas };
  }

  function shiftStandingsData(anchor, period, rankBy) {
    var range = standingsRange(anchor, period);
    var crews = SHIFT_CODES.map(function (code) {
      return { code: code, complete: 0, progress: 0, incomplete: 0, sos: 0, eos: 0,
        cleared: 0, areas: Object.create(null), dates: [], gap: 0, gapCount: 0, rank: null };
    });
    savedSheets().forEach(function (id) {
      var parts = id.split('~'), date = parts[0], code = parts[1];
      if (date < range.start || date > range.end || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
      var crew = crews.filter(function (item) { return item.code === code; })[0];
      var info = crew && forecastStoredInfo(date, code);
      if (!info) return;
      var edge = standingsEndpoints(info.data);
      if (edge.status !== 'complete') { crew[edge.status === 'progress' ? 'progress' : 'incomplete']++; return; }
      crew.complete++; crew.sos += edge.sos; crew.eos += edge.eos; crew.cleared += edge.cleared;
      crew.dates.push(date);
      Object.keys(edge.areas).forEach(function (area) {
        if (!crew.areas[area]) crew.areas[area] = { area: area, sos: 0, eos: 0, cleared: 0, samples: 0 };
        var item = crew.areas[area];
        item.sos += Number(info.data.areas[area]['1']);
        item.eos += Number(info.data.areas[area][String(slotTotalOf(info.data.config))]);
        item.cleared += edge.areas[area]; item.samples++;
      });
      var prev = prevShiftOf(date, code), prevInfo = findSheetFor(prev.date, prev.dayNight);
      var prior = prevInfo && standingsEndpoints(prevInfo.data);
      if (prior && prior.status === 'complete') {
        var currentAreas = Object.keys(edge.areas).sort().join('|');
        if (currentAreas === Object.keys(prior.areas).sort().join('|')) {
          crew.gap += edge.sos - prior.eos; crew.gapCount++;
        }
      }
    });
    crews.forEach(function (crew) {
      crew.average = crew.complete ? crew.cleared / crew.complete : null;
      crew.generated = -crew.cleared;
      crew.percent = crew.sos > 0 ? crew.cleared / crew.sos * 100 : null;
      crew.areaRows = Object.keys(crew.areas).map(function (area) { return crew.areas[area]; });
      crew.best = crew.areaRows.filter(function (row) { return row.cleared > 0; })
        .sort(function (a, b) { return b.cleared - a.cleared || a.area.localeCompare(b.area); }).slice(0, 2);
      crew.worst = crew.areaRows.filter(function (row) { return row.cleared < 0; })
        .sort(function (a, b) { return a.cleared - b.cleared || a.area.localeCompare(b.area); }).slice(0, 2);
    });
    var building = crews.reduce(function (result, crew) {
      result.complete += crew.complete; result.sos += crew.sos; result.eos += crew.eos; result.cleared += crew.cleared;
      result.progress += crew.progress; result.incomplete += crew.incomplete;
      return result;
    }, { complete: 0, sos: 0, eos: 0, cleared: 0, progress: 0, incomplete: 0 });
    function score(crew) { return rankBy === 'generated' ? crew.generated : (rankBy === 'average' ? crew.average : crew.cleared); }
    crews.sort(function (a, b) {
      if (a.average === null) return b.average === null ? SHIFT_CODES.indexOf(a.code) - SHIFT_CODES.indexOf(b.code) : 1;
      if (b.average === null) return -1;
      return score(b) - score(a) || SHIFT_CODES.indexOf(a.code) - SHIFT_CODES.indexOf(b.code);
    });
    var previous = null, rank = null;
    crews.forEach(function (crew, index) {
      if (crew.average === null) return;
      if (previous === null || Math.abs(score(crew) - previous) > 0.000001) rank = index + 1;
      crew.rank = rank; previous = score(crew);
    });
    return { range: range, crews: crews, building: building };
  }

  function rankLeader(crews, metric, positiveOnly) {
    var eligible = crews.filter(function (crew) { return crew.complete && (!positiveOnly || crew[metric] > 0); });
    if (!eligible.length) return null;
    var top = Math.max.apply(null, eligible.map(function (crew) { return crew[metric]; }));
    return { value: top, crews: eligible.filter(function (crew) { return Math.abs(crew[metric] - top) < 0.000001; }) };
  }

  function rankAreaTotals(crews) {
    var totals = Object.create(null);
    crews.forEach(function (crew) {
      crew.areaRows.forEach(function (row) { totals[row.area] = (totals[row.area] || 0) + row.cleared; });
    });
    return Object.keys(totals).map(function (area) { return { area: area, cleared: totals[area] }; });
  }

  // The area that grew (EOS above SOS) on the most crews; total growth breaks ties.
  function rankAreaConcern(crews) {
    var areas = Object.create(null), ranked = 0;
    crews.forEach(function (crew) {
      if (crew.complete) ranked++;
      crew.areaRows.forEach(function (row) {
        if (row.cleared >= 0) return;
        if (!areas[row.area]) areas[row.area] = { area: row.area, crews: 0, growth: 0 };
        areas[row.area].crews++; areas[row.area].growth -= row.cleared;
      });
    });
    var top = Object.keys(areas).map(function (area) { return areas[area]; })
      .sort(function (a, b) { return b.crews - a.crews || b.growth - a.growth || a.area.localeCompare(b.area); })[0] || null;
    if (top) top.of = ranked;
    return top;
  }

  function rankConcernText(concern) {
    return concern.area + ' · grew on ' + concern.crews + ' of ' + concern.of + (concern.of === 1 ? ' crew' : ' crews') +
      ' · +' + fmt(concern.growth);
  }

  function rankCard(label, leader, suffix, empty) {
    if (!leader) return '<span class="rank-kicker">' + label + '</span><strong>' + empty + '</strong><small>Complete SOS and EOS counts determine this result.</small>';
    var names = leader.crews.map(function (crew) { return esc(shiftName(crew.code)); }).join(' / ');
    var sample = leader.crews.map(function (crew) { return crew.complete + ' completed'; }).join(' / ');
    return '<span class="rank-kicker">' + label + '</span><strong>' + names + '</strong><span class="rank-number">' +
      fmt(Math.round(leader.value)) + '</span><small>' + suffix + ' · ' + sample + '</small>';
  }

  function rankChangeCard(span, period, net, concern) {
    var kicker = '<span class="rank-kicker">Net PS change · ' + period + '</span>';
    if (!span.building.complete) return kicker + '<strong>No completed shifts</strong><small>Complete SOS and EOS counts determine this result.</small>';
    return kicker + '<strong>' + (net > 0 ? 'Piles increased' : (net < 0 ? 'Piles decreased' : 'No net change')) +
      '</strong><span class="rank-number">' + standingsSigned(net) + '</span><small>net piles, EOS − SOS · ' +
      span.building.complete + ' completed</small><small class="rank-concern">' +
      (concern ? '<b>Area of concern · </b>' + esc(rankConcernText(concern)) : 'No area grew this ' + period) + '</small>';
  }

  function rankSampleText(model) {
    var span = model.span, month = model.month;
    if (model.period === 'week') return span.building.complete + ' completed weekly shifts · ' + month.building.complete + ' completed monthly shifts';
    return span.building.complete + ' completed monthly shifts' + (month.range.start === span.range.start ? '' :
      ' · ' + month.building.complete + ' in ' + calendarLabel(month.range.start, true));
  }

  function rankShareLines(model) {
    var span = model.span, month = model.month, period = model.period, monthly = period === 'month',
      wl = model.leader, ml = model.monthLeader, net = model.netChange, concern = model.concern, main = model.mainArea;
    function names(leader) { return leader.crews.map(function (crew) { return shiftName(crew.code); }).join(' / '); }
    var compare = ' · Month comparison: ' + calendarLabel(month.range.start, true);
    var lines = ['PILES · ' + (monthly ? 'Monthly' : 'Weekly') + ' rank update', monthly
      ? calendarLabel(span.range.start, true) + (month.range.start === span.range.start ? '' : compare)
      : span.range.start + ' to ' + span.range.end + compare];
    if (!span.building.complete) lines.push('No completed shifts for this ' + period + ' yet.');
    else {
      lines.push('Most cleared this ' + period + ': ' + (wl ? names(wl) + ' · ' + fmt(Math.round(wl.value)) + ' net piles cleared' : 'No net pile clearance'));
    }
    lines.push('Monthly average cleared: ' + (ml ? names(ml) + ' · ' + fmt(Math.round(ml.value)) + ' / completed shift' : 'No net average clearance'));
    if (span.building.complete) {
      lines.push('Net PS change: ' + (net ? standingsSigned(net) + ' net piles (' + (net > 0 ? 'increased' : 'decreased') + ')' : 'No net change'));
      lines.push('Area of concern: ' + (concern ? rankConcernText(concern) + ' net piles' : 'No area grew'));
      lines.push('Main area of the ' + period + ': ' + (main ? main.area + ' · ' + fmt(main.cleared) + ' net piles cleared' : 'No net area clearance'));
    }
    lines.push(rankSampleText(model) + '.');
    lines.push('Net PS change = EOS − SOS; completed SOS/EOS records only.');
    return lines;
  }

  // The dashboard follows the selected period: one week, or All weeks (month).
  function renderRankDashboard(anchor) {
    var period = standingsPeriod === 'month' ? 'month' : 'week', monthly = period === 'month';
    var span = shiftStandingsData(anchor, period, standingsRankBy);
    // Entering a month view compares that month first; the selector can still change it.
    if (!monthly) rankMonthSynced = null;
    else if (rankMonthSynced !== anchor.slice(0, 7)) rankShareMonth = rankMonthSynced = anchor.slice(0, 7);
    if (!rankShareMonth) {
      var previous = new Date(anchor.slice(0, 7) + '-01T00:00:00Z');
      previous.setUTCMonth(previous.getUTCMonth() - 1);
      rankShareMonth = previous.toISOString().slice(0, 7);
    }
    $('rankShareMonth').innerHTML = calendarMonthOptions(rankShareMonth + '-01');
    $('rankShareMonth').value = rankShareMonth;
    var month = shiftStandingsData(rankShareMonth + '-01', 'month', 'average');
    var wl = rankLeader(span.crews, 'cleared', true), ml = rankLeader(month.crews, 'average', true),
      net = -span.building.cleared, concern = rankAreaConcern(span.crews);
    var areas = rankAreaTotals(span.crews);
    var main = areas.filter(function (row) { return row.cleared > 0; })
      .sort(function (a, b) { return b.cleared - a.cleared || a.area.localeCompare(b.area); })[0] || null;
    var model = { span: span, period: period, month: month, leader: wl, monthLeader: ml,
      netChange: net, concern: concern, mainArea: main };
    rankShareModel = model;
    rankShareText = rankShareLines(model).join('\n');
    $('rankGlanceTitle').textContent = (monthly ? 'Month' : 'Week') + ' at a glance';
    $('rankAxisTitle').textContent = (monthly ? 'Monthly' : 'Weekly') + ' net pile movement';
    $('rankWeekRange').textContent = span.range.start + ' → ' + span.range.end + ' · ' + span.building.complete + ' completed';
    $('rankWeekLeader').innerHTML = rankCard('Most cleared · ' + period, wl, 'net piles cleared this ' + period,
      span.building.complete ? 'No net pile clearance' : 'No completed shifts');
    $('rankMonthLeader').innerHTML = rankCard('Best average · ' + esc(calendarLabel(month.range.start, true)), ml,
      'avg net piles cleared / shift', month.building.complete ? 'No net average clearance' : 'No completed shifts');
    $('rankGeneratedLeader').innerHTML = rankChangeCard(span, period, net, concern);
    $('rankGeneratedLeader').setAttribute('data-tone', net > 0 ? 'bad' : (net < 0 ? 'good' : ''));
    var max = Math.max(1, Math.max.apply(null, span.crews.map(function (crew) { return Math.abs(crew.cleared); })));
    $('rankWeekAxis').innerHTML = span.crews.map(function (crew) {
      var side = crew.cleared >= 0 ? 'good' : 'bad', width = crew.complete ? Math.max(1, Math.abs(crew.cleared) / max * 50) : 0;
      return '<div class="rank-axis-row"><b>' + esc(shiftName(crew.code)) + '</b><div class="rank-axis-track">' +
        (crew.complete ? '<span class="rank-axis-bar" data-side="' + side + '" style="width:' + width.toFixed(2) + '%"></span>' : '') +
        '</div><span class="rank-axis-value">' + (crew.complete ? standingsSigned(crew.cleared) : 'No data') + '</span></div>';
    }).join('');
    var monthMax = Math.max(1, Math.max.apply(null, month.crews.map(function (crew) { return Math.max(0, crew.average || 0); })));
    $('rankMonthBars').innerHTML = month.crews.map(function (crew) {
      return '<div class="rank-month-row"><b>' + esc(shiftName(crew.code)) + '</b><div class="rank-month-track"><span class="rank-month-fill" style="width:' +
        (Math.max(0, crew.average || 0) / monthMax * 100).toFixed(2) + '%"></span></div><span>' +
        (crew.complete ? standingsSigned(Math.round(crew.average)) : 'No data') + '</span></div>';
    }).join('');
    $('rankCrewRows').innerHTML = span.crews.map(function (crew, index) {
      var impact = crew.cleared >= 0 ? 'good' : 'bad';
      return '<button type="button" class="rank-crew-open" data-crew="' + crew.code + '" aria-controls="standingsDetail"' +
        (crew.complete ? '' : ' disabled') + '><span class="rank-pos">' + (crew.rank || '—') + '</span><b>' +
        esc(shiftName(crew.code)) + '</b><span class="rank-sos">' + (crew.complete ? fmt(Math.round(crew.sos / crew.complete)) : '—') + '<small>Avg SOS</small></span>' +
        '<span class="rank-eos">' + (crew.complete ? fmt(Math.round(crew.eos / crew.complete)) : '—') + '<small>Avg EOS</small></span>' +
        '<span class="rank-net" data-impact="' + impact + '">' + (crew.complete ? standingsSigned(crew.cleared) : 'No completed shifts') +
        '<small>Net cleared · ' + crew.complete + ' completed</small></span><span aria-hidden="true">›</span></button>';
    }).join('');
    var shareFacts = span.building.complete ? '<div id="rankGrowthDriver"><b>Area of concern · </b>' +
      (concern ? esc(rankConcernText(concern)) : 'No area grew') + '</div><div id="rankMainArea"><b>Main area of the ' + period + ' · </b>' +
      (main ? esc(main.area) + ' ' + fmt(main.cleared) + ' net cleared' : 'No net area clearance') + '</div>' :
      '<div id="rankGrowthDriver">No completed shifts</div><div id="rankMainArea">No completed shifts</div>';
    $('rankShareCard').innerHTML = '<span class="rank-share-brand">Piles · ' + (monthly ? 'Monthly' : 'Weekly') + ' recognition</span><h4>' +
      esc(monthly ? calendarLabel(span.range.start, true) : calendarLabel(span.range.start, false) + '–' + calendarLabel(span.range.end, false)) + ' rank recap</h4>' +
      '<div class="rank-share-stats"><div>' + (monthly ? 'Month' : 'Week') + ' cleared<b>' + (wl ? wl.crews.map(function (crew) { return esc(shiftName(crew.code)); }).join(' / ') + ' · ' + fmt(Math.round(wl.value)) : (span.building.complete ? 'No net clearance' : 'No completed shifts')) +
      '</b></div><div>Month average<b>' + (ml ? ml.crews.map(function (crew) { return esc(shiftName(crew.code)); }).join(' / ') + ' · ' + fmt(Math.round(ml.value)) : (month.building.complete ? 'No net clearance' : 'No completed shifts')) +
      '</b></div><div>Net PS change<b>' + (span.building.complete ? (net ? standingsSigned(net) + (net > 0 ? ' · increased' : ' · decreased') : 'No net change') : 'No completed shifts') +
      '</b></div></div><div class="rank-share-facts">' + shareFacts + '</div><p class="rank-share-note">' +
      esc(rankSampleText(model)) + ' · Net movement from SOS to EOS.</p>';
  }

  function standingsDrivers(rows, completed, label, cls, empty) {
    var text = rows.map(function (row) {
      return esc(row.area) + ' ' + fmt(Math.round(Math.abs(row.cleared) / completed));
    }).join(' · ');
    return '<div class="' + (text ? cls : 'standing-counts') + '"><b>' + label + '</b> ' + (text || empty) + '</div>';
  }

  function standingsSigned(value) { return (value > 0 ? '+' : '') + fmt(value); }

  function standingsMetrics(sos, eos, cleared, count, generated) {
    function value(total) { return count ? fmt(Math.round(total / count)) : '—'; }
    return '<div class="standing-metrics"><div data-metric="sos"><span>Average SOS</span><b>' + value(sos) +
      '</b></div><div data-metric="eos"><span>Average EOS</span><b>' + value(eos) +
      '</b></div><div data-metric="average"><span>' + (generated ? 'Avg net PS generated' : 'Avg net cleared') +
      '</span><b>' + value(generated ? -cleared : cleared) + '</b></div></div>';
  }

  function standingsLeader(crews, metric, label, cls) {
    var recorded = crews.filter(function (crew) { return crew.complete; });
    if (!recorded.length) return '<div class="' + cls + '">' + label + ': No completed shifts</div>';
    var max = Math.max.apply(null, recorded.map(function (crew) { return crew[metric]; }));
    if (metric === 'generated' && max <= 0) return '<div class="' + cls + '"><b>' + label + ':</b> No net PS growth</div>';
    var names = recorded.filter(function (crew) { return Math.abs(crew[metric] - max) < 0.000001; })
      .map(function (crew) { return esc(shiftName(crew.code)); }).join(' / ');
    return '<div class="' + cls + '"' + (metric === 'generated' && max > 0 ? ' data-impact="growth"' : '') + '><b>' + label + ':</b> ' + names + ' · ' +
      fmt(Math.round(Math.abs(max))) + (metric === 'generated' ? ' PS generated' : (max >= 0 ? ' net cleared' : ' net added')) +
      (metric === 'average' ? ' / shift' : ' total') + '</div>';
  }

  function buildShiftStandings() {
    if (!$('standingsRows') || !curDate) return;
    var anchor = standingsAnchor || curDate;
    syncStandingsControls(anchor);
    $('standingsRankBy').value = standingsRankBy;
    var data = shiftStandingsData(anchor, standingsPeriod, standingsRankBy);
    var generated = standingsRankBy === 'generated';
    $('shiftStandings').setAttribute('data-rank-by', standingsRankBy);
    standingsData = data;
    var ranked = data.crews.filter(function (crew) { return crew.complete; }).length;
    $('standingsCoverage').textContent = data.range.start + ' → ' + data.range.end +
      ' · ' + ranked + '/4 crews · ' + (generated ? 'Net PS generated · EOS − SOS' : (standingsRankBy === 'average' ? 'Avg cleared / shift' : 'Total cleared'));
    $('standingsCoverage').title = (readOnly ? 'Shared snapshot' : 'Saved/imported counts') +
      (generated ? '. Ranked by total net pile growth (EOS minus SOS), not gross incoming volume. Area figures are period totals.' :
        '. Ranked by net clearance. Area figures are per-shift contributions;') + ' Only complete SOS/EOS records qualify.';
    var building = data.building;
    $('buildingStandings').innerHTML = '<h4>Building average</h4>' +
      standingsMetrics(building.sos, building.eos, building.cleared, building.complete, generated) +
      '<div class="standing-sample">' + building.complete + ' completed shifts · ' +
      (building.complete ? fmt(Math.abs(building.cleared)) + (building.cleared >= 0 ? ' net cleared' : ' net added') : 'No completed shifts') +
      (building.progress ? ' · ' + building.progress + ' in progress' : '') +
      (building.incomplete ? ' · ' + building.incomplete + ' incomplete' : '') +
      '</div><div class="standings-leaders">' +
      (generated ? standingsLeader(data.crews, 'generated', 'Most PS generated', 'standings-leader-generated') :
        standingsLeader(data.crews, 'cleared', 'Most cleared', 'standings-leader-total') +
        standingsLeader(data.crews, 'average', 'Best average', 'standings-leader-average')) + '</div>';
    $('standingsPodium').innerHTML = (generated ? '<p class="generation-context" data-impact="' +
      (data.crews.some(function (crew) { return crew.complete && crew.generated > 0; }) ? 'growth' : 'neutral') +
      '">Relative struggle by net PS growth: red = highest, then orange, yellow, green = lowest. The number still shows growth or reduction.</p>' : '') + standingsPodiumHtml(data.crews);
    $('standingsRows').innerHTML = data.crews.map(function (crew) {
      var sample = crew.complete + ' completed' + (crew.progress ? ' · ' + crew.progress + ' in progress' : '') +
        (crew.incomplete ? ' · ' + crew.incomplete + ' incomplete (missing area counts)' : '');
      var impact = crew.complete && crew.generated > 0 ? 'growth' : (crew.complete && crew.generated < 0 ? 'reduced' : 'neutral');
      var h = '<div class="standing-row" data-code="' + crew.code + '" data-place="' + (crew.rank || '') + '" data-impact="' + impact + '">' +
        '<button type="button" class="standing-open" data-crew="' + crew.code + '" aria-expanded="' +
        (standingsSelectedCode === crew.code ? 'true' : 'false') + '" aria-controls="standingsDetail"' +
        (crew.complete ? '' : ' disabled') + '><span class="standing-top"><span class="standing-rank">' + (crew.rank || '—') +
        '</span><b class="standing-name">' + esc(shiftName(crew.code)) + '</b></span>';
      if (crew.average === null) return h + '<span class="standing-counts">No completed shifts</span>' +
        '<span class="standing-sample">' + sample + '</span></button></div>';
      var cls = crew.average >= 0 ? 'cleared' : 'added';
      var score = generated ? crew.generated : (standingsRankBy === 'average' ? crew.average : crew.cleared);
      h += '<span class="standing-result ' + cls + '">' + fmt(Math.round(Math.abs(score))) +
        '<small>' + (generated ? (score > 0 ? 'PS generated' : (score < 0 ? 'PS reduced' : 'net PS generated')) : 'net ' + (score >= 0 ? 'cleared' : 'added')) +
        (standingsRankBy === 'average' ? ' / shift' : ' total') + '</small></span>' +
        '<span class="standing-counts">Avg SOS <b>' + fmt(Math.round(crew.sos / crew.complete)) +
        '</b> → EOS <b>' + fmt(Math.round(crew.eos / crew.complete)) + '</b> · ' +
        (crew.percent === null ? 'Clearance % unavailable' : Math.abs(crew.percent).toFixed(1) +
          (crew.percent >= 0 ? '% cleared' : '% added')) + '</span>' +
        '<span class="standing-drivers">' +
        (generated ? standingsTileDriver(crew.worst, 1, 'Growing total:', 'added', 'None') +
          standingsTileDriver(crew.best, 1, 'Cleared total:', 'cleared', 'None') :
          standingsTileDriver(crew.best, crew.complete, 'Cleared:', 'cleared', 'None') +
          standingsTileDriver(crew.worst, crew.complete, 'Growing:', 'added', 'None')) + '</span>' +
        (generated ? '<span class="standing-why">' + esc(standingsGenerationWhy(crew)) + '</span>' : '') +
        '<span class="standing-sample">' + sample +
        (standingsRankBy === 'average' ? ' · ' + fmt(Math.abs(crew.cleared)) + ' ' +
          (crew.cleared >= 0 ? 'cleared total' : 'added total') : '') + '</span>' +
        '<span class="standing-view-link">View metrics, areas &amp; handoff &rsaquo;</span>';
      return h + '</button></div>';
    }).join('');
    syncStandingsDetail();
    renderRankDashboard(anchor);
  }

  function standingsTileDriver(rows, completed, label, cls, empty) {
    var text = rows.length ? rows[0].area + ' ' + fmt(Math.round(Math.abs(rows[0].cleared) / completed)) : empty;
    return '<span class="' + (rows.length ? cls : '') + '" title="' + esc(label + ' ' + text) + '"><b>' + label + '</b> ' + esc(text) + '</span>';
  }

  function standingsGenerationWhy(crew) {
    var growing = crew.areaRows.filter(function (row) { return row.cleared < 0; })
      .sort(function (a, b) { return a.cleared - b.cleared || a.area.localeCompare(b.area); });
    var growth = growing.reduce(function (sum, row) { return sum - row.cleared; }, 0);
    var reductions = crew.areaRows.reduce(function (sum, row) { return sum + Math.max(0, row.cleared); }, 0);
    var areas = growing.slice(0, 2).map(function (row) { return row.area + ' +' + fmt(-row.cleared); }).join(' · ');
    return 'Why: ' + (growth ? 'Area growth ' + fmt(growth) + ' (' + areas + (growing.length > 2 ? ' · other areas' : '') + ')' : 'No area net growth') +
      '; reductions ' + fmt(reductions) + ' → net ' + standingsSigned(crew.generated || 0) + '.';
  }

  function standingsPodiumHtml(crews) {
    if (!crews.some(function (crew) { return crew.complete; })) {
      return '<p class="podium-empty">No podium yet — complete SOS and EOS counts are needed.</p>';
    }
    return '<div class="podium">' + [2, 1, 3].map(function (place) {
      var members = crews.filter(function (crew) { return crew.rank === place; });
      var impact = members.length && members[0].generated > 0 ? 'growth' : (members.length && members[0].generated < 0 ? 'reduced' : 'neutral');
      var h = '<div class="podium-place" data-place="' + place + '" data-empty="' + !members.length + '" data-impact="' + impact + '"><b>' + place + '</b>';
      if (!members.length) {
        var shared = crews.some(function (crew, index) { return crew.rank && crew.rank < place && index + 1 >= place; });
        return h + '<small>' + (shared ? 'Shared place above' : 'Awaiting counts') + '</small></div>';
      }
      return h + members.map(function (crew) {
        var generated = standingsRankBy === 'generated';
        var score = generated ? crew.generated : (standingsRankBy === 'average' ? crew.average : crew.cleared);
        return '<button type="button" class="podium-member" data-crew="' + crew.code + '" aria-controls="standingsDetail"' +
          ' title="View ' + esc(shiftName(crew.code)) + ' metrics"><strong>' + esc(shiftName(crew.code)) + '</strong><span>' +
          fmt(Math.round(Math.abs(score))) + (generated ? (score > 0 ? ' PS generated' : (score < 0 ? ' PS reduced' : ' net PS generated')) : (score >= 0 ? ' cleared' : ' added')) +
          (standingsRankBy === 'average' ? ' / shift' : '') + '</span></button>';
      }).join('') + '</div>';
    }).join('') + '</div>';
  }

  function standingsDetailHtml(crew) {
    var generated = standingsRankBy === 'generated';
    var h = '<h3 id="standingsDetailTitle" tabindex="-1">' + esc(shiftName(crew.code)) + ' · Shift metrics</h3>' +
      standingsMetrics(crew.sos, crew.eos, crew.cleared, crew.complete, generated) +
      (generated ? '<div class="standing-sample">Period net PS generated (EOS − SOS): ' + standingsSigned(crew.generated) +
        '. Positive = growth; negative = reduction. This measures net pile change, not gross incoming PS.</div><p class="standing-why">' +
        esc(standingsGenerationWhy(crew)) + '</p><p class="standing-sample">Area changes explain the measured growth. Record reviewed operational causes in Discrepancies.</p>' : '') +
      '<div class="standing-sample">' + crew.complete + ' completed shifts · Period net ' + fmt(Math.abs(crew.cleared)) +
      (crew.cleared >= 0 ? ' cleared' : ' added') + ' · Avg SOS → EOS change ' +
      standingsSigned(Math.round((crew.eos - crew.sos) / crew.complete)) + '</div>' +
      '<div class="standing-drivers">' +
      standingsDrivers(crew.best, crew.complete, 'Cleared:', 'cleared', 'No areas decreased') +
      standingsDrivers(crew.worst, crew.complete, 'Growing:', 'added', 'No areas increased') + '</div>' +
      '<div class="tablewrap"><table><thead><tr><th>Area</th><th>Avg SOS</th><th>Avg EOS</th><th>' +
      (generated ? 'Net PS generated (total)' : 'Net cleared') + '</th></tr></thead><tbody>';
    crew.areaRows.slice().sort(function (a, b) { return generated ? a.cleared - b.cleared : b.cleared - a.cleared; }).forEach(function (row) {
      h += '<tr><td>' + esc(row.area) + '</td><td>' + fmt(Math.round(row.sos / row.samples)) +
        '</td><td>' + fmt(Math.round(row.eos / row.samples)) + '</td><td class="' +
        (row.cleared >= 0 ? 'cleared' : 'added') + '">' + standingsSigned(Math.round(generated ? -row.cleared : row.cleared / crew.complete)) + '</td></tr>';
    });
    return h + '</tbody></table></div><p class="standing-sample">Area SOS/EOS average only their recorded shifts; ' +
      (generated ? 'net PS generated is each area’s total EOS minus SOS for the period.' : 'net contributions divide by all completed shifts.') + '</p>' +
      '<p class="standing-sample">Handoff gap: ' + (crew.gapCount ? standingsSigned(Math.round(crew.gap / crew.gapCount)) +
        ' / matched handoff (' + crew.gapCount + ' recorded)' : 'Not available') +
      '. Previous EOS → this SOS; separate from clearance.</p>' +
      '<p class="standing-sample">Completed dates: ' + esc(crew.dates.slice().sort().join(', ')) + '</p>';
  }

  function syncStandingsDetail() {
    var crew = standingsData && standingsData.crews.filter(function (item) { return item.code === standingsSelectedCode && item.complete; })[0];
    if (!crew) standingsSelectedCode = null;
    $('standingsOverview').hidden = !!crew;
    $('standingsDetail').hidden = !crew;
    if (crew) $('standingsDetailBody').innerHTML = standingsDetailHtml(crew);
    Array.prototype.forEach.call(root.querySelectorAll('.standing-open'), function (button) {
      button.setAttribute('aria-expanded', button.getAttribute('data-crew') === standingsSelectedCode ? 'true' : 'false');
    });
  }

  function openStandingsDetail(code) {
    standingsSelectedCode = code;
    syncStandingsDetail();
    if (standingsSelectedCode) $('standingsDetailTitle').focus({ preventScroll: true });
  }

  function closeStandingsDetail() {
    var code = standingsSelectedCode;
    standingsSelectedCode = null;
    syncStandingsDetail();
    var button = root.querySelector(( $('rankClassicDetails').open ? '.standing-open' : '.rank-crew-open') + '[data-crew="' + code + '"]');
    if (button) button.focus({ preventScroll: true });
  }

  function saveRankSharePng() {
    if (!rankShareModel) return;
    var canvas = document.createElement('canvas'), scale = 2;
    canvas.width = 1100 * scale; canvas.height = 760 * scale;
    var ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);
    ctx.fillStyle = '#111820'; ctx.fillRect(0, 0, 1100, 760);
    ctx.fillStyle = '#1b2633'; ctx.fillRect(36, 36, 1028, 688);
    ctx.strokeStyle = '#425267'; ctx.strokeRect(36, 36, 1028, 688);
    function line(value, x, y, size, color, weight) {
      ctx.font = (weight || 500) + ' ' + size + 'px Arial, sans-serif';
      ctx.fillStyle = color; ctx.fillText(value, x, y);
    }
    function wrap(value, x, y, width, size, color, weight) {
      ctx.font = (weight || 500) + ' ' + size + 'px Arial, sans-serif';
      var words = value.split(/\s+/), current = '', rows = [];
      words.forEach(function (word) {
        var next = current ? current + ' ' + word : word;
        if (current && ctx.measureText(next).width > width) { rows.push(current); current = word; }
        else current = next;
      });
      if (current) rows.push(current);
      rows.forEach(function (row, index) { line(row, x, y + index * (size + 8), size, color, weight); });
      return y + rows.length * (size + 8);
    }
    line('PILES  /  ' + (rankShareModel.period === 'month' ? 'MONTHLY' : 'WEEKLY') + ' RANK', 72, 88, 19, '#87afff', 800);
    line(rankShareModel.span.range.start + '  —  ' + rankShareModel.span.range.end, 72, 132, 32, '#f5f8ff', 800);
    var y = 181;
    var done = rankShareModel.span.building.complete, net = rankShareModel.netChange;
    rankShareLines(rankShareModel).slice(2, -1).forEach(function (value, index) {
      var color = done && index === 2 ? (net > 0 ? '#f1ada9' : (net < 0 ? '#98e2b0' : '#d9e2f2')) :
        done && index === 3 ? (rankShareModel.concern ? '#f1ada9' : '#d9e2f2') :
        index === 1 ? '#f1ada9' : index === 0 || index === 4 ? '#98e2b0' : '#d9e2f2';
      y = wrap(value, 72, y, 940, 23, color, index < 5 ? 700 : 500) + 15;
    });
    line('Net PS change = EOS − SOS · Completed SOS/EOS records only', 72, 681, 16, '#aebed1', 500);
    canvas.toBlob(function (blob) {
      if (!blob) return;
      var url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url; link.download = 'PS-Piles-Rank-' + rankShareModel.span.range.start + '.png';
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
    }, 'image/png');
  }


  /* ==================== shift-to-shift audit (Discrepancies) ==================== */
  var DISCREPANCY_LIMIT = 1500, discrepancyAnchor = null, discrepancyPeriod = 'week';
  var discrepancyData = null, discrepancyFilter = 'all', discrepancyView = 'handoffs', discrepancyQuarter = null;
  // Open rows and unsaved explanations, kept across re-renders, filters and periods.
  var discrepancyOpen = {}, discrepancyDrafts = {};
  var DISCREPANCY_STATUS = { ok: 'Matches', open: 'Needs explanation', done: 'Explained', wait: 'Waiting on count' };

  function discrepancySeverity(magnitude) {
    return magnitude >= 5000 ? 'red' : (magnitude >= 3000 ? 'yellow' : (magnitude >= DISCREPANCY_LIMIT ? 'orange' : 'none'));
  }

  // Outgoing date of the handoff the live shift just received.
  function latestHandoffDate() {
    var live = defaultDateShift();
    return prevShiftOf(live.date, live.code).date;
  }
  function discrepancyNumber(value) {
    return value !== null && value !== undefined && value !== '' && isFinite(Number(value)) && Number(value) >= 0
      ? Number(value) : null;
  }
  function discrepancyColumn(info, slot) {
    var out = {};
    if (!info) return out;
    Object.keys(info.data.areas || {}).sort().forEach(function (area) {
      out[area] = discrepancyNumber(info.data.areas[area][slot]);
    });
    return out;
  }
  function discrepancyLocations(info, slot) {
    if (!info) return {};
    var entry = loadLocStore(info.date, info.code)[slot], out = {};
    ((entry && entry.rows) || []).forEach(function (row) {
      if (!row.location || normName(row.area) === normName(row.location)) return;
      // Source subtotals and location detail are never added together.
      var key = JSON.stringify([row.area, row.location]);
      if (!out[key]) out[key] = row;
    });
    return out;
  }
  // History pulls can save a blank, unsubmitted report as an all-zero count and raise the
  // sheet's count total to it. That page is not an EOS: like Shift Handoff, use the last
  // count with piles recorded. A count that is simply missing stays missing.
  function discrepancyEosSlot(info) { return historyEosSlot(info); }
  function discrepancyRecord(date, dayNight) {
    var from = findSheetFor(date, dayNight), code = from ? from.code : codeFor(date, dayNight);
    var next = nextShiftOf(date, code), to = findSheetFor(next.date, next.dayNight);
    var toCode = to ? to.code : codeFor(next.date, next.dayNight);
    var eos = from ? discrepancyEosSlot(from) : { slot: '4', blank: [] }, slot = eos.slot;
    var before = discrepancyColumn(from, slot), after = discrepancyColumn(to, '1');
    var areas = Object.keys(before).concat(Object.keys(after)).filter(function (a, i, list) { return list.indexOf(a) === i; }).sort();
    var rows = areas.map(function (area) {
      var a = before[area] == null ? null : before[area], b = after[area] == null ? null : after[area];
      return { area: area, before: a, after: b, delta: a === null || b === null ? null : b - a };
    });
    var comparable = !!(from && to && rows.length && rows.every(function (row) { return row.delta !== null; }));
    var fromTotal = comparable ? rows.reduce(function (sum, row) { return sum + row.before; }, 0) : null;
    var toTotal = comparable ? rows.reduce(function (sum, row) { return sum + row.after; }, 0) : null;
    var delta = comparable ? toTotal - fromTotal : null;
    var locBefore = discrepancyLocations(from, slot), locAfter = discrepancyLocations(to, '1');
    var locations = Object.keys(locBefore).concat(Object.keys(locAfter)).filter(function (key, i, list) { return list.indexOf(key) === i; }).sort().map(function (key) {
      var a = locBefore[key], b = locAfter[key], source = b || a;
      // New pulls retain raw Total and Adjusted Total separately. Legacy detail
      // only retains its effective total; compare the same basis on both sides.
      var raw = a && b && Object.prototype.hasOwnProperty.call(a, 'rawTotal') && Object.prototype.hasOwnProperty.call(b, 'rawTotal');
      var av = discrepancyNumber(a && (raw ? a.rawTotal : a.total));
      var bv = discrepancyNumber(b && (raw ? b.rawTotal : b.total));
      return { area: source.area, location: source.location, before: av, after: bv,
        delta: av === null || bv === null ? null : bv - av, source: source, prior: a,
        legacy: !raw, current: b };
    });
    var changes = rows.concat(locations).map(function (row) { return row.delta === null ? 0 : Math.abs(row.delta); });
    var magnitude = Math.max.apply(null, [delta === null ? 0 : Math.abs(delta)].concat(changes));
    var key = next.date + '~' + toCode;
    var note = from && from.data.discrepancyReviews && from.data.discrepancyReviews[key];
    var revision = JSON.stringify([code, toCode, rows, locations.map(function (row) {
      return [row.area, row.location, row.before, row.after];
    })]);
    var reviewed = !!(note && note.why && SHIFT_CODES.indexOf(note.shift) !== -1 && note.revision === revision);
    // The outgoing count before EOS and the incoming count after SOS. Kept out
    // of rows: the saved-explanation revision must not change with them.
    var priorSlot = String(Number(slot) - 1);
    var around = { prior: discrepancyColumn(from, priorSlot), next: discrepancyColumn(to, '2'),
      priorLabel: from ? slotLabelOf(from.data.config, priorSlot) : '', nextLabel: to ? slotLabelOf(to.data.config, 2) : '' };
    // Each side's own total, shown even while the other side is still missing.
    function side(column) {
      var values = Object.keys(column).map(function (area) { return column[area]; });
      return values.length && values.every(function (value) { return value !== null; })
        ? values.reduce(function (sum, value) { return sum + value; }, 0) : null;
    }
    // A handoff belongs in the list once the incoming shift has started, or once either count exists.
    var live = defaultDateShift();
    var due = next.date < live.date || (next.date === live.date && (next.dayNight === 'Days' || isNightCode(live.code)));
    var record = { date: date, code: code, nextDate: next.date, toCode: toCode, slot: slot, eosBlank: eos.blank, key: key,
      id: date + '~' + code + '>' + key, from: from, to: to, fromTotal: fromTotal, toTotal: toTotal,
      outTotal: side(before), inTotal: side(after),
      outTimes: countTimesOf(from && from.data, slot), inTimes: countTimesOf(to && to.data, '1'),
      delta: delta, rows: rows, locations: locations, comparable: comparable, around: around,
      magnitude: magnitude, flagged: magnitude >= DISCREPANCY_LIMIT, note: note, revision: revision, reviewed: reviewed };
    record.shown = due || rows.some(function (row) { return row.before !== null || row.after !== null; });
    record.status = reviewed ? 'done' : (record.flagged ? 'open' : (comparable ? 'ok' : 'wait'));
    record.source = discrepancySource(record);
    return record;
  }
  // Which count a handoff is still waiting on.
  function discrepancyWaiting(record) {
    var out = record.rows.some(function (row) { return row.before !== null; });
    var inn = record.rows.some(function (row) { return row.after !== null; });
    if (!out && !inn) return 'No counts saved';
    if (!out) return shiftName(record.code) + ' EOS missing';
    if (!inn) return shiftName(record.toCode) + ' SOS missing';
    return 'Not counted on both sides: ' + record.rows.filter(function (row) { return row.delta === null; })
      .map(function (row) { return row.area; }).join(', ');
  }
  // Rank scores EOS − SOS, so piles that appear between one shift's EOS and the
  // next shift's SOS improve both ranks and the gap alone cannot say whose count
  // is off. The counts either side can: an EOS that dropped and came straight
  // back points to the outgoing shift; an SOS that jumped and was gone by the
  // 2nd count points to the incoming shift. Half the gap is the cut-off.
  function discrepancySource(record) {
    if (!record.flagged) return null;
    var source = { who: 'unclear', gain: false, net: false, missing: false, prior: null, next: null };
    if (!record.comparable || Math.abs(record.delta) < DISCREPANCY_LIMIT) return source;
    function total(column) {
      var values = record.rows.map(function (row) { return column[row.area]; });
      // A zero-only neighbor can be an unsubmitted report page, not a count.
      return values.every(function (v) { return v != null; }) && values.some(function (v) { return v > 0; })
        ? values.reduce(function (sum, v) { return sum + v; }, 0) : null;
    }
    source.net = true; source.gain = record.delta > 0;
    source.prior = total(record.around.prior); source.next = total(record.around.next);
    source.missing = source.prior === null || source.next === null;
    if (source.missing) return source;
    var sign = record.delta > 0 ? 1 : -1, half = Math.abs(record.delta) / 2;
    var out = sign * (source.prior - record.fromTotal) >= half, inn = sign * (record.toTotal - source.next) >= half;
    source.who = out && inn ? 'both' : (out ? 'out' : (inn ? 'in' : 'unclear'));
    return source;
  }
  function discrepancySourceLabel(record, name) {
    var s = record.source, out = name(record.code), inn = name(record.toCode);
    if (!record.comparable) return 'Can’t tell which shift · counts incomplete';
    if (!s.net) return 'Area changes cancel out · building total matches';
    if (s.who === 'out') return s.gain ? 'Points to ' + out + ' · EOS low' : out + ' EOS high · against itself';
    if (s.who === 'in') return s.gain ? 'Points to ' + inn + ' · SOS high' : inn + ' SOS low · against itself';
    if (!s.gain) return 'Fewer piles at SOS · helps neither shift';
    if (s.who === 'both') return 'Either shift · EOS fell, SOS fell back';
    return s.missing ? 'Can’t tell which shift yet · counts either side missing' : 'Can’t tell which shift · both shifts’ counts steady';
  }
  function discrepancySourceDetail(record) {
    var s = record.source, out = shiftName(record.code), inn = shiftName(record.toCode), a = record.around;
    if (!record.comparable) return 'Building totals are incomplete, so the gap cannot be traced to a shift.';
    if (!s.net) return 'The building gap is ' + discrepancyValue(record.delta, true) + ', under 1,500. Areas or locations moved in opposite directions, so neither shift’s rank gained.';
    var counts = 'Building total: ' + out + ' ' + a.priorLabel + ' ' + discrepancyValue(s.prior) + ' → EOS ' + fmt(record.fromTotal) +
      ' · ' + inn + ' SOS ' + fmt(record.toTotal) + ' → ' + a.nextLabel + ' ' + discrepancyValue(s.next) + '. ';
    if (s.who === 'out') return counts + (s.gain
      ? out + ' EOS dropped, then the piles were back at ' + inn + ' SOS and still there at ' + a.nextLabel + '. The gap improves ' + out + '’s rank.'
      : out + ' EOS rose above its ' + a.priorLabel + ' count and ' + inn + ' did not find those piles. This hurts ' + out + '’s own rank, so it reads as a count error.');
    if (s.who === 'in') return counts + (s.gain
      ? inn + ' SOS jumped above ' + out + ' EOS and was gone again by ' + a.nextLabel + '. The gap improves ' + inn + '’s rank.'
      : inn + ' SOS came in under ' + out + ' EOS and the piles were back by ' + a.nextLabel + '. This hurts ' + inn + '’s own rank, so it reads as a count error.');
    if (!s.gain) return counts + 'Piles dropped between EOS and SOS, which improves neither shift’s rank.';
    if (s.who === 'both') return counts + out + ' EOS dropped and ' + inn + ' SOS fell straight back. Either count could be off; the counts cannot separate them.';
    return s.missing ? 'It needs the ' + out + ' ' + a.priorLabel + ' count and the ' + inn + ' ' + a.nextLabel + ' count. Pull this period to fetch them.'
      : counts + 'Both shifts’ own counts are steady either side of the gap, so it cannot be traced to one of them.';
  }
  function discrepancyRecordsIn(range) {
    var records = [];
    for (var date = range.start; date <= range.end; date = isoAddDays(date, 1)) {
      records.push(discrepancyRecord(date, 'Days'), discrepancyRecord(date, 'Nights'));
    }
    return records;
  }
  function discrepancyPeriodData(anchor, period) {
    var range = standingsRange(anchor, period), records = discrepancyRecordsIn(range);
    var flagged = records.filter(function (r) { return r.flagged; });
    var crews = SHIFT_CODES.map(function (code) {
      var observed = flagged.filter(function (r) { return r.code === code; });
      var reviewed = flagged.filter(function (r) { return r.reviewed && r.note.shift === code; });
      // One side of this shift's handoffs: what it passed on, or what it started with.
      function side(key) {
        var list = records.filter(function (r) { return r[key] === code && (r.comparable || r.flagged); });
        var compared = list.filter(function (r) { return r.comparable; });
        return { handoffs: list.length, flagged: list.filter(function (r) { return r.flagged; }).length,
          net: compared.length ? compared.reduce(function (sum, r) { return sum + r.delta; }, 0) : null };
      }
      var crew = { code: code, observed: observed.length, magnitude: observed.reduce(function (sum, r) { return sum + r.magnitude; }, 0),
        reviewed: reviewed.length, favor: 0, favorPiles: 0, against: 0, passed: side('code'), started: side('toCode'),
        pending: flagged.filter(function (r) { return !r.reviewed && (r.code === code || r.toCode === code); }).length };
      flagged.forEach(function (r) {
        var s = r.source;
        if (!s.net || (r.code !== code && r.toCode !== code)) return;
        var mine = (s.who === 'out' && r.code === code) || (s.who === 'in' && r.toCode === code);
        if (mine && s.gain) { crew.favor++; crew.favorPiles += r.delta; }
        else if (mine) crew.against++;
      });
      return crew;
    }).sort(function (a, b) { return b.favorPiles - a.favorPiles || b.favor - a.favor || b.magnitude - a.magnitude || b.observed - a.observed; });
    var directions = ['Days', 'Nights'].map(function (dayNight) {
      var list = records.filter(function (r) { return dayNightOf(r.code) === dayNight; });
      var compared = list.filter(function (r) { return r.comparable; });
      var flags = list.filter(function (r) { return r.flagged; });
      function traced(who) { return flags.filter(function (r) { return r.source.gain && r.source.who === who; }).length; }
      return { from: dayNight, to: dayNight === 'Days' ? 'Nights' : 'Days', compared: compared.length, flagged: flags.length,
        net: compared.reduce(function (sum, r) { return sum + r.delta; }, 0), out: traced('out'), incoming: traced('in') };
    });
    return { range: range, records: records, crews: crews, directions: directions };
  }
  function discrepancyVerdictHtml(data) {
    var flagged = data.records.filter(function (r) { return r.flagged; }).length;
    function handoffs(n) { return n + ' flagged handoff' + (n === 1 ? '' : 's'); }
    if (!flagged) return 'No flagged handoffs in this period.';
    var top = data.crews[0];
    if (!top.favor) return 'No shift stands out. None of the ' + handoffs(flagged) + ' traces to one shift’s own counts in its favor.';
    var tied = data.crews.filter(function (crew) { return crew.favorPiles === top.favorPiles; });
    if (tied.length > 1) return 'Tied: <b>' + tied.map(function (crew) { return esc(shiftName(crew.code)); }).join('</b> and <b>') +
      '</b>, each with ' + fmt(top.favorPiles) + ' piles of gaps traced to its own counts in its favor.';
    var next = data.crews[1];
    return 'Most likely source: <b>' + esc(shiftName(top.code)) + '</b>. ' + handoffs(top.favor) + ' worth ' + fmt(top.favorPiles) +
      ' piles trace to its own counts and improved its rank.' +
      (next.favor ? ' Next: ' + esc(shiftName(next.code)) + ' (' + next.favor + ' · ' + fmt(next.favorPiles) + ').' : '');
  }
  function discrepancyValue(value, signed) {
    return value === null || value === undefined ? '—' : (signed ? standingsSigned(value) : fmt(value));
  }
  function discrepancyReviewState(record) {
    if (record.reviewed) return 'Explained · ' + shiftName(record.note.shift) + ' · ' + record.note.why;
    if (record.note) return 'Counts changed since this was explained. Explain again. Previous explanation: ' + record.note.why;
    return 'Needs explanation';
  }
  function discrepancyOpenAttr(key) { return discrepancyOpen[key] ? ' open' : ''; }
  function discrepancyShiftLabel(code) {
    return code.slice(0, 2) + ' ' + (dayNightOf(code) === 'Days' ? 'DS' : 'NS');
  }
  function discrepancyChanges(record) {
    var significant = function (row) { return row.delta !== null && Math.abs(row.delta) >= DISCREPANCY_LIMIT; };
    var locations = record.locations.filter(significant);
    var areas = record.rows.filter(function (row) {
      return significant(row) && !locations.some(function (loc) { return loc.area === row.area && loc.delta === row.delta; });
    });
    var changes = locations.concat(areas).map(function (row) {
      return { where: row.area + (row.location ? ' / ' + row.location : ''), delta: row.delta, location: !!row.location, row: row };
    });
    if (record.delta !== null && Math.abs(record.delta) >= DISCREPANCY_LIMIT && !changes.some(function (row) { return row.delta === record.delta; })) {
      changes.push({ where: 'Building total · all areas', delta: record.delta, location: false, row: null });
    }
    return changes.sort(function (a, b) { return Math.abs(b.delta) - Math.abs(a.delta) || Number(b.location) - Number(a.location) || a.where.localeCompare(b.where); });
  }
  function discrepancyOrdinal(n) { return ['1st', '2nd', '3rd'][n - 1] || n + 'th'; }
  // Says so when blank reports were skipped to find the EOS.
  function discrepancyEosNote(record) {
    return shiftName(record.code) + ' ' + record.eosBlank.map(function (n) { return discrepancyOrdinal(n); }).join(' and ') + ' report' +
      (record.eosBlank.length > 1 ? 's are' : ' is') + ' blank (all zeros), so its ' + discrepancyOrdinal(Number(record.slot)) + ' count is used as EOS.';
  }
  function discrepancyAuditLinks(record) {
    function link(date, code, slot, label, times) {
      var when = countTimesText(times);
      return '<a href="' + esc(reportUrl(date, dayNightOf(code), slot)) + '" target="_blank" rel="noopener">' +
        esc(shiftName(code) + ' ' + label + ' · ' + date) + ' ↗</a>' + (when ? ' <span data-count-times>' + esc(when) + '</span>' : '');
    }
    return '<p class="discrepancy-audits">Source reports: ' + link(record.date, record.code, record.slot, 'EOS', record.outTimes) + ' · ' +
      link(record.nextDate, record.toCode, 1, 'SOS', record.inTimes) +
      (record.outTimes || record.inTimes ? '<br><small>Times are each count’s first and last photo on count-portal. It does not record when the email was sent.</small>' : '') + '</p>';
  }
  // When the EOS and the SOS were done (last photo), under the totals they belong to.
  function discrepancyTimesHtml(record) {
    var out = countClock(record.outTimes && record.outTimes.end), inn = countClock(record.inTimes && record.inTimes.end);
    if (!out && !inn) return '';
    return '<small class="audit-times" title="When each count was done: its last photo on count-portal. count-portal does not record when the email was sent.">done ' +
      (out || '—') + ' <i>→</i> ' + (inn || '—') + '</small>';
  }
  // Where the gap is: every area side by side, largest change first, adding up to the
  // building total. A location that moved 1,500 or more sits under the area it rolls up into.
  function discrepancyAreaTable(record) {
    function size(row) { return row.delta === null ? -1 : Math.abs(row.delta); }
    function cells(row) {
      return '<td>' + discrepancyValue(row.before) + '</td><td>' + discrepancyValue(row.after) + '</td><td data-severity="' +
        discrepancySeverity(Math.abs(row.delta || 0)) + '">' + discrepancyValue(row.delta, true) + '</td>';
    }
    var areas = record.rows.slice().sort(function (a, b) { return size(b) - size(a) || a.area.localeCompare(b.area); });
    var locations = record.locations.filter(function (row) { return size(row) >= DISCREPANCY_LIMIT; })
      .sort(function (a, b) { return size(b) - size(a) || a.location.localeCompare(b.location); })
      .map(function (row) {
        var group = normName(classifyLoc(row.area, row.location).group);
        return { row: row, parent: areas.filter(function (area) { return normName(area.area) === group; })[0] };
      });
    function locationRows(parent) {
      return locations.filter(function (item) { return item.parent === parent; }).map(function (item) {
        return '<tr class="audit-location" data-location="' + esc(item.row.location) + '"><td>' +
          esc(parent ? item.row.location : item.row.area + ' / ' + item.row.location) + '</td>' + cells(item.row) + '</tr>';
      }).join('');
    }
    return '<div class="tablewrap"><table class="audit-areas"><thead><tr><th>Area</th><th>Handed off<small>' + esc(shiftName(record.code)) +
      ' EOS</small></th><th>Started with<small>' + esc(shiftName(record.toCode)) + ' SOS</small></th><th>Change</th></tr></thead><tbody>' +
      areas.map(function (area) {
        return '<tr data-area="' + esc(area.area) + '"><td>' + esc(area.area) + '</td>' + cells(area) + '</tr>' + locationRows(area);
      }).join('') + locationRows(undefined) + '</tbody><tfoot><tr><th>Building total</th>' +
      cells({ before: record.outTotal, after: record.inTotal, delta: record.delta }) + '</tr></tfoot></table></div>';
  }
  function discrepancyRecordHtml(record) {
    // Where the gap is, which shift it points to, the explanation, then the full counts on request.
    var h = '<article class="discrepancy-record" tabindex="-1" data-record="' + esc(record.id) + '" data-flagged="' + record.flagged + '" data-severity="' + discrepancySeverity(record.magnitude) + '">';
    if (!record.comparable) h += '<p class="note">Waiting on count: ' + esc(discrepancyWaiting(record)) + '. Unknown values stay unknown; pull this period to fetch missing reports.</p>';
    if (record.eosBlank.length) h += '<p class="note" data-eos-note>' + esc(discrepancyEosNote(record)) + '</p>';
    if (record.rows.length) h += discrepancyAreaTable(record);
    if (!record.flagged && record.comparable) h += '<p>Matches. No change of 1,500 or more in the building total, an area or a location.</p>';
    if (record.flagged) h += '<p class="discrepancy-source" data-source="' + record.source.who + '" data-gain="' + record.source.gain + '"><b>' +
      esc(discrepancySourceLabel(record, shiftName)) + '.</b> ' + esc(discrepancySourceDetail(record)) + '</p>';
    h += discrepancyAuditLinks(record);
    if (record.flagged) {
      var draft = discrepancyDrafts[record.id] || { why: (record.note && record.note.why) || '', shift: (record.note && record.note.shift) || '' };
      h += '<div class="discrepancy-form"><label class="discrepancy-why">What happened / why<textarea maxlength="2000"' + (readOnly ? ' readonly' : '') + '>' +
        esc(draft.why) + '</textarea></label><label>Reviewed cause shift<select' + (readOnly ? ' disabled' : '') +
        '><option value="">Select reviewed shift…</option>' + SHIFT_CODES.map(function (code) {
          return '<option value="' + code + '"' + (draft.shift === code ? ' selected' : '') + '>' + esc(shiftName(code)) + '</option>';
        }).join('') + '</select></label><button type="button" class="btn primary save-discrepancy hide-ro">Save explanation</button><span class="review-state" role="status">' +
        esc(record.note ? discrepancyReviewState(record) : '') + '</span></div>';
    }
    h += '<details class="discrepancy-details" data-part="details"' + discrepancyOpenAttr(record.id + '|details') + '><summary>All counts by area and location</summary>';
    if (record.rows.length) {
      var outLabel = esc(discrepancyShiftLabel(record.code)), inLabel = esc(discrepancyShiftLabel(record.toCode));
      h += '<div class="tablewrap"><table><thead><tr><th>Area</th><th>' + outLabel + ' ' + esc(record.around.priorLabel || 'prior') + '</th><th>' +
        outLabel + ' EOS</th><th>' + inLabel + ' SOS</th><th>' + inLabel + ' ' + esc(record.around.nextLabel || '2nd') + '</th><th>Difference</th></tr></thead><tbody>';
      record.rows.forEach(function (row) {
        h += '<tr><td>' + esc(row.area) + '</td><td>' + discrepancyValue(record.around.prior[row.area]) + '</td><td>' + discrepancyValue(row.before) +
          '</td><td>' + discrepancyValue(row.after) + '</td><td>' + discrepancyValue(record.around.next[row.area]) +
          '</td><td data-severity="' + discrepancySeverity(Math.abs(row.delta)) + '">' + discrepancyValue(row.delta, true) + '</td></tr>';
      });
      h += '</tbody></table></div>';
    }
    if (record.locations.length) {
      var fields = ['totes', 'cases', 'packages', 'carts', 'cages', 'pallets', 'units'], groups = [];
      record.locations.forEach(function (row) {
        var group = groups.filter(function (g) { return g.area === row.area; })[0];
        if (!group) groups.push(group = { area: row.area, rows: [] });
        group.rows.push(row);
      });
      // Unknown stays unknown: one missing location value leaves the area sum blank.
      var areaSum = function (group, pick) {
        var values = group.rows.map(function (row) { return discrepancyNumber(pick(row)); });
        return values.every(function (v) { return v !== null; }) ? values.reduce(function (sum, v) { return sum + v; }, 0) : null;
      };
      h += '<p><b>Physical areas</b> · Locations summed per area. Container and staffing columns show next SOS. — = unavailable.</p>' +
        '<div class="tablewrap"><table><thead><tr><th>Physical Area</th><th>Locations</th><th>Totes</th><th>Cases</th><th>Packages</th><th>Carts</th><th>Cages</th><th>Pallets</th><th>Units</th><th>Previous EOS Total</th><th>Current SOS Total</th><th>Difference</th><th>PS HC</th><th>Previous Adjusted Total</th><th>Current Adjusted Total</th></tr></thead><tbody>';
      groups.forEach(function (group) {
        var current = function (field) { return areaSum(group, function (row) { return (row.current || {})[field]; }); };
        var before = areaSum(group, function (row) { return row.before; }), after = areaSum(group, function (row) { return row.after; });
        var delta = before === null || after === null ? null : after - before;
        h += '<tr data-physical-area="' + esc(group.area) + '"><td>' + esc(group.area) + '</td><td>' + group.rows.length + '</td>';
        fields.forEach(function (field) { h += '<td>' + discrepancyValue(current(field)) + '</td>'; });
        h += '<td>' + discrepancyValue(before) + '</td><td>' + discrepancyValue(after) + '</td><td data-severity="' +
          discrepancySeverity(Math.abs(delta)) + '">' + discrepancyValue(delta, true) + '</td><td>' + discrepancyValue(current('psHc')) + '</td><td>' +
          discrepancyValue(areaSum(group, function (row) { return row.prior && row.prior.adjusted; })) + '</td><td>' + discrepancyValue(current('adjusted')) + '</td></tr>';
      });
      h += '</tbody></table></div><details class="discrepancy-locations" data-part="locations"' + discrepancyOpenAttr(record.id + '|locations') + '><summary>All ' + record.locations.length + ' locations</summary>' +
        '<div class="tablewrap"><table><thead><tr><th>Physical Area</th><th>Physical Location</th><th>Totes</th><th>Cases</th><th>Packages</th><th>Carts</th><th>Cages</th><th>Pallets</th><th>Units</th><th>Previous EOS Total</th><th>Current SOS Total</th><th>Difference</th><th>PS HC</th><th>PS Rate</th><th>Previous Adjusted Total</th><th>Current Adjusted Total</th></tr></thead><tbody>';
      record.locations.forEach(function (row) {
        var current = row.current || {};
        h += '<tr><td>' + esc(row.area) + '</td><td>' + esc(row.location) + (row.legacy ? ' (legacy total)' : '') + '</td>';
        fields.forEach(function (field) { h += '<td>' + discrepancyValue(current[field]) + '</td>'; });
        h += '<td>' + discrepancyValue(row.before) + '</td><td>' + discrepancyValue(row.after) + '</td><td data-severity="' +
          discrepancySeverity(Math.abs(row.delta)) + '">' + discrepancyValue(row.delta, true) + '</td>';
        ['psHc', 'psRate'].forEach(function (field) { h += '<td>' + discrepancyValue(current[field]) + '</td>'; });
        h += '<td>' + discrepancyValue(row.prior && row.prior.adjusted) + '</td><td>' + discrepancyValue(current.adjusted) + '</td></tr>';
      });
      h += '</tbody></table></div></details>';
    } else h += '<p class="note">Location detail unavailable. Pull this period to retrieve source physical areas and locations.</p>';
    return h + '</details></article>';
  }
  function discrepancyDayLabel(date) {
    return new Date(date + 'T00:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
  }
  // What a row says next to its gap: the largest area or location changes, the
  // count it is waiting on, and the saved explanation.
  function discrepancyWhereHtml(record) {
    var parts = discrepancyChanges(record).filter(function (change) { return change.row; });
    var lines = [parts.slice(0, 2).map(function (change) { return change.where + ' ' + discrepancyValue(change.delta, true); }).join(' · ') +
      (parts.length > 2 ? ' · +' + (parts.length - 2) + ' more' : '')];
    if (!record.comparable) lines.push(discrepancyWaiting(record));
    if (record.reviewed) lines.push('Cause: ' + shiftName(record.note.shift) + ' · ' +
      (record.note.why.length > 90 ? record.note.why.slice(0, 90) + '…' : record.note.why));
    else if (record.note) lines.push('Counts changed since this was explained');
    return lines.filter(Boolean).map(function (line) { return '<span>' + esc(line) + '</span>'; }).join('');
  }
  // One handoff, one row: what was handed off, what the next shift started with, the gap, and its status.
  function discrepancyRowHtml(record, scale, dated) {
    var width = record.delta ? Math.max(2, Math.round(Math.abs(record.delta) / scale * 50)) : 0;
    return '<details class="audit-item" data-record="' + esc(record.id) + '" data-status="' + record.status + '" data-crew="' + record.code +
      '" data-to-crew="' + record.toCode + '" data-magnitude="' + record.magnitude + '" data-gap="' + (record.delta === null ? '' : record.delta) +
      '" data-severity="' + discrepancySeverity(record.magnitude) + '"' +
      discrepancyOpenAttr(record.id) + '><summary class="audit-row" title="Select to open the counts and the explanation">' +
      '<span class="audit-shifts"><b>' + esc(shiftName(record.code) + ' → ' + shiftName(record.toCode)) + '</b>' +
      (dated ? '<small>' + esc(discrepancyDayLabel(record.date)) + '</small>' : '') + '</span>' +
      '<span class="audit-counts">' + discrepancyValue(record.outTotal) + ' <i>→</i> ' + discrepancyValue(record.inTotal) +
      discrepancyTimesHtml(record) + '</span>' +
      '<span class="audit-gap" data-severity="' + discrepancySeverity(Math.abs(record.delta || 0)) + '"><span class="audit-bar">' +
      (width ? '<i style="' + (record.delta > 0 ? 'left' : 'right') + ':50%;width:' + width + '%"></i>' : '') + '</span><b>' + discrepancyValue(record.delta, true) + '</b></span>' +
      '<span class="audit-where">' + discrepancyWhereHtml(record) + '</span>' +
      '<span class="audit-status" data-status="' + record.status + '">' + DISCREPANCY_STATUS[record.status] + '</span></summary>' +
      discrepancyRecordHtml(record) + '</details>';
  }
  function buildDiscrepancies() {
    if (!$('discrepancyLedger')) return;
    if (!discrepancyAnchor) discrepancyAnchor = latestHandoffDate();
    $('discrepancyMonth').innerHTML = calendarMonthOptions(discrepancyAnchor);
    $('discrepancyMonth').value = discrepancyAnchor.slice(0, 7);
    $('discrepancyWeek').innerHTML = monthWeekOptions(discrepancyAnchor.slice(0, 7));
    $('discrepancyWeek').value = discrepancyPeriod === 'month' ? 'month' : standingsRange(discrepancyAnchor, 'week').start;
    $('discrepancyDate').value = discrepancyAnchor;
    var data = discrepancyPeriodData(discrepancyAnchor, discrepancyPeriod);
    discrepancyData = data;
    $('discrepancyCoverage').textContent = data.range.start + ' → ' + data.range.end +
      ' · Gap = started with − handed off. A change of 1,500 or more needs an explanation.';
    buildDiscrepancyLedger(data);
    // Patterns have a sub-tab of their own: the handoffs come first.
    var leads = data.crews.filter(function (crew) { return crew.favor > 0 && crew.favorPiles === data.crews[0].favorPiles; });
    $('discrepancyVerdict').innerHTML = discrepancyVerdictHtml(data);
    // One card per shift, always in the same place, so each shift finds its own.
    $('discrepancyCrews').innerHTML = SHIFT_CODES.map(function (code) {
      var crew = data.crews.filter(function (item) { return item.code === code; })[0];
      var lead = leads.indexOf(crew) !== -1;
      function line(key, label, title, value) {
        return '<div data-line="' + key + '"><dt title="' + title + '">' + label + '</dt><dd>' + value + '</dd></div>';
      }
      function side(part) {
        return part.handoffs ? '<b>' + discrepancyValue(part.net, true) + '</b> · ' + part.flagged + ' of ' + part.handoffs + ' flagged' : '—';
      }
      var traced = [crew.favor ? '<b>' + crew.favor + ' in its favor</b> · ' + standingsSigned(crew.favorPiles) : '',
        crew.against ? crew.against + ' against itself' : ''].filter(Boolean).join(' · ') || 'None';
      return '<div class="shift-card" data-review-crew="' + code + '" data-favor="' + crew.favor + '" data-lead="' + lead + '"><h4>' + esc(shiftName(code)) +
        (lead ? '<span class="severity-badge" data-severity="red">Check first</span>' : '') + '</h4><dl>' +
        line('passed', 'Gaps it handed off', 'Next shift’s SOS minus this shift’s EOS, added up over its handoffs', side(crew.passed)) +
        line('started', 'Gaps it received', 'This shift’s SOS minus the previous shift’s EOS, added up over its handoffs', side(crew.started)) +
        line('traced', 'Traced to its counts', 'Flagged building gaps where this shift’s own EOS or SOS count moved alone. In its favor improved its rank; against itself hurt it', traced) +
        line('review', 'Explanations', 'Flagged handoffs involving this shift that still need an explanation, and saved explanations naming it as the cause',
          crew.pending + ' to explain · ' + crew.reviewed + ' named as cause') + '</dl></div>';
    }).join('');
    $('discrepancyDirectionSummary').innerHTML = 'Net gap by direction: ' + data.directions.map(function (dir) {
      return dir.from + ' → ' + dir.to + ' <b>' + (dir.compared ? standingsSigned(dir.net) : '—') + '</b>';
    }).join(' · ');
    $('discrepancyDirections').innerHTML = '<table><thead><tr><th>Handoff</th><th>Compared</th><th>Flagged</th><th title="Sum of next SOS minus EOS across compared handoffs">Net gap</th>' +
      '<th>Average gap</th><th>Traced to Days</th><th>Traced to Nights</th><th title="Undetermined, offsetting, or against the shift’s own rank">Other flags</th></tr></thead><tbody>' +
      data.directions.map(function (dir) {
        var days = dir.from === 'Days' ? dir.out : dir.incoming, nights = dir.from === 'Days' ? dir.incoming : dir.out;
        return '<tr data-direction="' + dir.from + '"><td>' + dir.from + ' EOS → ' + dir.to + ' SOS</td><td>' + dir.compared + '</td><td>' + dir.flagged +
          '</td><td>' + (dir.compared ? standingsSigned(dir.net) : '—') + '</td><td>' + (dir.compared ? standingsSigned(Math.round(dir.net / dir.compared)) : '—') +
          '</td><td>' + days + '</td><td>' + nights + '</td><td>' + (dir.flagged - days - nights) + '</td></tr>';
      }).join('') + '</tbody></table>';
    buildDiscrepancyMonthly();
    buildDiscrepancyQuarter();
    syncDiscrepancyPullState();
  }
  // Flagged handoffs by shift for every saved month. A handoff counts for both of its shifts,
  // as the Shift filter lists it for both, and for the month of its outgoing shift, so a
  // figure here equals Need explanation plus Explained for that month and shift.
  function discrepancySavedMonths() {
    var saved = {};
    savedSheets().forEach(function (id) {
      var date = id.split('~')[0];
      if (validCalendarDate(date)) saved[date.slice(0, 7)] = true;
    });
    return Object.keys(saved).sort().reverse();
  }
  function discrepancyMonthlyData() {
    function tally(records) {
      var compared = records.filter(function (r) { return r.comparable || r.flagged; });
      var flagged = compared.filter(function (r) { return r.flagged; });
      return { handoffs: compared.length, flagged: flagged.length,
        piles: flagged.reduce(function (sum, r) { return sum + r.magnitude; }, 0) };
    }
    function byShift(records) {
      var shifts = {};
      SHIFT_CODES.forEach(function (code) {
        shifts[code] = tally(records.filter(function (r) { return r.code === code || r.toCode === code; }));
      });
      return shifts;
    }
    var every = [], months = discrepancySavedMonths().map(function (month) {
      var records = discrepancyRecordsIn(standingsRange(month + '-01', 'month'));
      every = every.concat(records);
      return { month: month, all: tally(records), shifts: byShift(records) };
    }).filter(function (row) { return row.all.handoffs; });
    return { months: months, total: { all: tally(every), shifts: byShift(every) } };
  }
  // The largest tallies in a list: most flagged handoffs, then most piles. Empty when nothing is flagged.
  function discrepancyMost(tallies) {
    var top = tallies.filter(function (t) { return t.flagged; }).sort(function (a, b) {
      return b.flagged - a.flagged || b.piles - a.piles;
    })[0];
    return top ? tallies.filter(function (t) { return t.flagged === top.flagged && t.piles === top.piles; }) : [];
  }
  // Built only while its sub-tab is showing: it reads every saved month.
  function buildDiscrepancyMonthly() {
    if (!$('discrepancyMonthly') || discrepancyView !== 'months') return;
    var data = discrepancyMonthlyData(), cells = [];
    function label(month, long) {
      return new Date(month + '-01T00:00:00Z').toLocaleDateString('en-US',
        { timeZone: 'UTC', month: long ? 'long' : 'short', year: 'numeric' });
    }
    function monthAfter(month, by) {
      var date = new Date(month + '-01T00:00:00Z');
      date.setUTCMonth(date.getUTCMonth() + by);
      return date.toISOString().slice(0, 7);
    }
    function flaggedText(n) { return n + ' flagged handoff' + (n === 1 ? '' : 's'); }
    function names(list, name) { return list.map(function (item) { return '<b>' + esc(name(item)) + '</b>'; }).join(' and '); }
    data.months.forEach(function (row) {
      SHIFT_CODES.forEach(function (code) { cells.push({ month: row.month, code: code, tally: row.shifts[code] }); });
    });
    var topCells = discrepancyMost(cells.map(function (cell) { return cell.tally; }));
    var topMonths = discrepancyMost(data.months.map(function (row) { return row.all; }));
    var totals = SHIFT_CODES.map(function (code) { return data.total.shifts[code]; }), topShifts = discrepancyMost(totals);
    var verdict = !data.months.length ? 'No handoffs compared yet. Pull a month to fill this in.'
      : 'No flagged handoffs in ' + data.months.length + ' saved month' + (data.months.length === 1 ? '' : 's') + '.';
    if (topCells.length) {
      verdict = 'Most in one month: ' + names(cells.filter(function (cell) { return topCells.indexOf(cell.tally) !== -1; }), function (cell) {
        return shiftName(cell.code) + ' in ' + label(cell.month, true);
      }) + ' · ' + flaggedText(topCells[0].flagged) + ' · ' + fmt(topCells[0].piles) + ' piles.';
      if (data.months.length > 1) verdict += '<br>Most overall: ' + names(SHIFT_CODES.filter(function (code) {
        return topShifts.indexOf(data.total.shifts[code]) !== -1;
      }), shiftName) + ' · ' + topShifts[0].flagged + ' flagged across ' + data.months.length + ' months.<br>Biggest month: ' +
        names(data.months.filter(function (row) { return topMonths.indexOf(row.all) !== -1; }), function (row) {
          return label(row.month, true);
        }) + ' · ' + flaggedText(topMonths[0].flagged) + '.';
    }
    $('discrepancyMonthlyVerdict').innerHTML = verdict;
    function cell(tally, top, month, shift) {
      if (!tally.handoffs) return '<td>—</td>';
      var text = '<b>' + tally.flagged + '</b> of ' + tally.handoffs + (tally.flagged ? '<small>' + fmt(tally.piles) + ' piles</small>' : '');
      return '<td' + (top ? ' data-top="' + top + '"' : '') + '>' + (month && tally.flagged
        ? '<button type="button" class="monthly-cell" data-month="' + month + '" data-shift="' + shift +
          '" title="List these handoffs">' + text + '</button>' : text) + '</td>';
    }
    $('discrepancyMonthlyTable').innerHTML = !data.months.length ? '' :
      '<table><thead><tr><th>Month</th><th>All shifts</th>' + SHIFT_CODES.map(function (code) {
        return '<th>' + esc(shiftName(code)) + '</th>';
      }).join('') + '</tr></thead><tbody>' + data.months.map(function (row, index) {
        var monthTop = discrepancyMost(SHIFT_CODES.map(function (code) { return row.shifts[code]; }));
        // Months skipped between two rows are named, so a jump such as Mar 2026 to Jul 2025 explains itself.
        var from = monthAfter(row.month, 1), to = index ? monthAfter(data.months[index - 1].month, -1) : '';
        return (to && from <= to ? '<tr class="monthly-gap"><td colspan="' + (SHIFT_CODES.length + 2) + '">' +
          esc(from === to ? label(from) : label(from) + ' – ' + label(to)) + ': no counts saved to compare</td></tr>' : '') +
          '<tr data-month="' + row.month + '"><th scope="row">' + esc(label(row.month)) + '</th>' +
          cell(row.all, topMonths.indexOf(row.all) !== -1 ? 'all' : '', row.month, 'all') +
          SHIFT_CODES.map(function (code) {
            var tally = row.shifts[code];
            return cell(tally, topCells.indexOf(tally) !== -1 ? 'all' : (monthTop.indexOf(tally) !== -1 ? 'month' : ''), row.month, code);
          }).join('') + '</tr>';
      }).join('') + '</tbody>' + (data.months.length > 1 ? '<tfoot><tr><th scope="row">All months</th>' + cell(data.total.all, '') +
        SHIFT_CODES.map(function (code) {
          return cell(data.total.shifts[code], topShifts.indexOf(data.total.shifts[code]) !== -1 ? 'all' : '');
        }).join('') + '</tr></tfoot>' : '') + '</table>';
  }
  function discrepancyQuarterOf(month) { return month.slice(0, 4) + '-Q' + Math.ceil(Number(month.slice(5, 7)) / 3); }
  // The last eight calendar quarters and any older quarter with saved counts, newest first:
  // 2026-Q3 is July to September 2026.
  function discrepancyQuarters() {
    var seen = {}, now = centralTimeParts(), year = now.year, q = Math.ceil(now.month / 3);
    for (var i = 0; i < 8; i++) {
      seen[year + '-Q' + q] = true;
      if (--q < 1) { q = 4; year--; }
    }
    discrepancySavedMonths().forEach(function (month) { seen[discrepancyQuarterOf(month)] = true; });
    return Object.keys(seen).sort().reverse();
  }
  // Months of a quarter, up to the latest handoff, with no counts saved on this computer.
  function discrepancyQuarterGaps(key) {
    var saved = discrepancySavedMonths(), last = latestHandoffDate().slice(0, 7), gaps = [];
    for (var m = Number(key.slice(6)) * 3 - 2, end = m + 2; m <= end; m++) {
      var month = key.slice(0, 4) + '-' + String(m).padStart(2, '0');
      if (month <= last && saved.indexOf(month) === -1) gaps.push(month);
    }
    return gaps;
  }
  function discrepancyQuarterRange(key) {
    var year = key.slice(0, 4), last = Number(key.slice(6)) * 3;
    return { start: year + '-' + String(last - 2).padStart(2, '0') + '-01',
      end: standingsRange(year + '-' + String(last).padStart(2, '0') + '-01', 'month').end };
  }
  function discrepancyQuarterLabel(key) {
    var range = discrepancyQuarterRange(key);
    function month(date) { return new Date(date + 'T00:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' }); }
    return key.slice(5) + ' ' + key.slice(0, 4) + ' · ' + month(range.start) + '–' + month(range.end) +
      (range.end > latestHandoffDate() ? ' · so far' : '');
  }
  // Places shifts by their discrepancies in a quarter: most flagged handoffs first, then piles.
  // Equal figures share a place. A shift with no handoff compared is not placed.
  function discrepancyQuarterData(key) {
    var records = discrepancyRecordsIn(discrepancyQuarterRange(key));
    var crews = SHIFT_CODES.map(function (code) {
      var mine = records.filter(function (r) { return (r.code === code || r.toCode === code) && (r.comparable || r.flagged); });
      var flagged = mine.filter(function (r) { return r.flagged; });
      return { code: code, handoffs: mine.length, flagged: flagged.length,
        piles: flagged.reduce(function (sum, r) { return sum + r.magnitude; }, 0),
        handedOff: flagged.filter(function (r) { return r.code === code; }).length,
        received: flagged.filter(function (r) { return r.toCode === code; }).length,
        biggest: flagged.slice().sort(function (a, b) { return b.magnitude - a.magnitude || a.id.localeCompare(b.id); })[0] || null };
    });
    var ranked = crews.filter(function (crew) { return crew.handoffs; }).sort(function (a, b) {
      return b.flagged - a.flagged || b.piles - a.piles || SHIFT_CODES.indexOf(a.code) - SHIFT_CODES.indexOf(b.code);
    });
    ranked.forEach(function (crew, i) {
      var prev = ranked[i - 1];
      crew.place = prev && prev.flagged === crew.flagged && prev.piles === crew.piles ? prev.place : i + 1;
    });
    return { key: key, ranked: ranked, unranked: crews.filter(function (crew) { return !crew.handoffs; }) };
  }
  // Built only while its sub-tab is showing. Opens on the newest quarter with a handoff compared.
  function buildDiscrepancyQuarter() {
    if (!$('discrepancyQuarter') || discrepancyView !== 'quarters') return;
    var quarters = discrepancyQuarters(), data = null;
    if (quarters.indexOf(discrepancyQuarter) !== -1) data = discrepancyQuarterData(discrepancyQuarter);
    else {
      for (var i = 0; i < quarters.length && (!data || !data.ranked.length); i++) data = discrepancyQuarterData(quarters[i]);
      discrepancyQuarter = data ? data.key : null;
    }
    $('discrepancyQuarterPick').innerHTML = quarters.map(function (key) {
      return '<option value="' + key + '">' + esc(discrepancyQuarterLabel(key)) + '</option>';
    }).join('');
    $('discrepancyQuarterPick').value = discrepancyQuarter || '';
    syncDiscrepancyPullState();
    if (!data) {
      $('discrepancyQuarterVerdict').textContent = 'No counts saved yet. Choose a quarter and use Pull quarter.';
      $('discrepancyQuarterRank').innerHTML = '';
      return;
    }
    var label = discrepancyQuarterLabel(data.key), top = data.ranked.filter(function (crew) { return crew.place === 1 && crew.flagged; });
    var gaps = discrepancyQuarterGaps(data.key).map(function (month) {
      return new Date(month + '-01T00:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short' });
    });
    $('discrepancyQuarterVerdict').innerHTML = (!data.ranked.length ? 'No handoffs compared in ' + esc(label) + '.' :
      (!top.length ? 'No flagged handoffs in ' + esc(label) + '.' : esc(label) + ': most discrepancies, <b>' +
        top.map(function (crew) { return esc(shiftName(crew.code)); }).join('</b> and <b>') + '</b> · ' +
        top[0].flagged + ' flagged handoff' + (top[0].flagged === 1 ? '' : 's') + ' · ' + fmt(top[0].piles) + ' piles.')) +
      (gaps.length ? '<br>Not pulled yet: <b>' + esc(gaps.join(', ')) + '</b>.' + (readOnly ? '' : ' Use Pull quarter to fetch ' +
        (gaps.length === 1 ? 'it' : 'them') + '.') : '');
    function biggest(crew) {
      var r = crew.biggest;
      if (!r) return '';
      var change = discrepancyChanges(r)[0];
      return '<button type="button" class="quarter-biggest" data-record="' + esc(r.id) + '" data-shift="' + crew.code + '">Biggest: <b>' +
        esc(change ? change.where + ' ' + discrepancyValue(change.delta, true) : fmt(r.magnitude)) + '</b> · ' +
        esc(discrepancyDayLabel(r.date) + ' · ' + shiftName(r.code) + ' → ' + shiftName(r.toCode) + ' · ' +
          (r.reviewed ? 'Explained · cause ' + shiftName(r.note.shift) : DISCREPANCY_STATUS[r.status])) + '</button>';
    }
    $('discrepancyQuarterRank').innerHTML = data.ranked.map(function (crew) {
      var severity = !crew.flagged ? 'none' : (['red', 'orange', 'yellow'][crew.place - 1] || 'none');
      return '<li data-code="' + crew.code + '" data-place="' + crew.place + '" data-severity="' + severity + '">' +
        '<span class="severity-badge" data-severity="' + severity + '">' + discrepancyOrdinal(crew.place) + '</span><div>' +
        '<h4>' + esc(shiftName(crew.code)) + ' <span>' + crew.flagged + ' of ' + crew.handoffs + ' handoffs flagged · ' +
        fmt(crew.piles) + ' piles</span></h4>' +
        (crew.flagged ? '<p>' + crew.handedOff + ' handed off · ' + crew.received + ' received</p>' : '') + biggest(crew) + '</div></li>';
    }).join('') + data.unranked.map(function (crew) {
      return '<li data-code="' + crew.code + '" data-severity="none"><span class="severity-badge" data-severity="none">—</span>' +
        '<div><h4>' + esc(shiftName(crew.code)) + ' <span>No handoffs compared</span></h4></div></li>';
    }).join('');
  }
  // The sub-tabs of Discrepancies: Handoffs, Patterns by shift, By shift and month, Quarter rank.
  function applyDiscrepancyView(view) {
    discrepancyView = ['patterns', 'months', 'quarters'].indexOf(view) !== -1 ? view : 'handoffs';
    $('discrepanciesPage').setAttribute('data-view', discrepancyView);
    Array.prototype.forEach.call(root.querySelectorAll('#discrepancyViews .sub-tab'), function (tab) {
      var on = tab.getAttribute('data-view') === discrepancyView;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    Array.prototype.forEach.call(root.querySelectorAll('#discrepanciesPage .discrepancy-view'), function (panel) {
      panel.hidden = panel.getAttribute('data-view') !== discrepancyView;
    });
    buildDiscrepancyMonthly();
    buildDiscrepancyQuarter();
    keepWindowOnscreen();
  }
  // Opens the month and shift behind a figure in Handoffs, largest change first. Given a
  // handoff, it opens that row and brings it into view.
  function openDiscrepancyMonth(month, shift, recordId) {
    if (historyJob) return;
    if (recordId) discrepancyOpen[recordId] = true;
    discrepancyAnchor = month + '-01';
    discrepancyPeriod = 'month';
    discrepancyFilter = 'all';
    $('discrepancyShiftFilter').value = shift;
    $('discrepancyOrder').value = 'size';
    applyDiscrepancyView('handoffs');
    buildDiscrepancies();
    var main = root.querySelector('main'), row = recordId &&
      $('discrepancyLedger').querySelector('.audit-item[data-record="' + recordId.replace(/"/g, '') + '"]');
    main.scrollTop += (row || $('discrepancyViews')).getBoundingClientRect().top - main.getBoundingClientRect().top - 8;
    if (row) row.querySelector('summary').focus({ preventScroll: true });
    else $('discrepancyShiftFilter').focus({ preventScroll: true });
  }
  // The audit list: every handoff in the period once, in shift order unless sorted by gap or size.
  function buildDiscrepancyLedger(data) {
    if (!data) return;
    var shift = $('discrepancyShiftFilter').value, order = $('discrepancyOrder').value, sorted = order !== 'time';
    var shown = data.records.filter(function (r) { return r.shown && (shift === 'all' || r.code === shift || r.toCode === shift); });
    var counts = { all: shown.length, open: 0, done: 0, wait: 0, ok: 0 };
    shown.forEach(function (r) { counts[r.status]++; });
    // The four totals are also the status filter.
    $('discrepancySummary').innerHTML = [['all', 'Handoffs'], ['open', 'Need explanation'], ['done', 'Explained'], ['wait', 'Waiting on count']].map(function (tile) {
      return '<button type="button" class="audit-stat" data-audit-filter="' + tile[0] + '" data-count="' + counts[tile[0]] +
        '" aria-pressed="' + (discrepancyFilter === tile[0]) + '"><b>' + counts[tile[0]] + '</b>' + tile[1] + '</button>';
    }).join('');
    var list = shown.filter(function (r) { return discrepancyFilter === 'all' || r.status === discrepancyFilter; });
    if (order === 'size') list.sort(function (a, b) { return b.magnitude - a.magnitude || a.id.localeCompare(b.id); });
    // By the signed gap, as a spreadsheet would: +5,000 above 0 above -5,000. Handoffs with no gap yet stay last.
    else if (sorted) list.sort(function (a, b) {
      if ((a.delta === null) !== (b.delta === null)) return a.delta === null ? 1 : -1;
      return (order === 'gap-asc' ? a.delta - b.delta : b.delta - a.delta) || a.id.localeCompare(b.id);
    });
    // One scale for every bar in view; a red gap reaches at least the edge.
    var scale = Math.max.apply(null, [5000].concat(shown.map(function (r) { return Math.abs(r.delta || 0); })));
    var day = '', gapOrder = order === 'gap-desc' || order === 'gap-asc' ? order : '';
    var gapNext = gapOrder === 'gap-desc' ? 'lowest to highest' : (gapOrder === 'gap-asc' ? 'shift to shift' : 'highest to lowest');
    $('discrepancyLedger').innerHTML = !list.length ? '' :
      '<div class="audit-head"><span>Handoff</span><span>Handed off → started with</span><span><button type="button" class="audit-sort" data-gap-order="' + gapOrder +
      '" title="Sort by gap: ' + gapNext + '" aria-label="Gap' + (gapOrder ? ', sorted ' + (gapOrder === 'gap-desc' ? 'highest to lowest' : 'lowest to highest') : '') +
      '. Select to sort ' + gapNext + '">Gap <i aria-hidden="true">' + (gapOrder === 'gap-desc' ? '▼' : (gapOrder === 'gap-asc' ? '▲' : '▾')) + '</i></button></span><span>Where</span><span>Status</span></div>' +
      list.map(function (r) {
        var head = !sorted && r.date !== day ? '<h4 class="audit-day" data-date="' + r.date + '">' + esc(discrepancyDayLabel(r.date)) + '</h4>' : '';
        day = r.date;
        return head + discrepancyRowHtml(r, scale, sorted);
      }).join('');
    // Says something only when the list is not simply every handoff in the period.
    $('discrepancyLedgerNote').textContent = !shown.length ? 'No handoffs in this period yet.' :
      (!list.length ? 'No handoffs match this view.' :
        (list.length < shown.length ? 'Showing ' + list.length + ' of ' + shown.length + ' handoffs.' :
          (counts.wait === shown.length && !readOnly ? 'No counts saved for this period. Use Pull ' + discrepancyPeriod + '.' : '')));
  }
  // A summary click arrives before its section toggles, so the new state is the opposite.
  function trackDiscrepancyOpen(summary) {
    var part = summary.parentNode, record = part.closest('.discrepancy-record');
    var key = record ? record.getAttribute('data-record') + '|' + part.getAttribute('data-part') : part.getAttribute('data-record');
    if (part.open) delete discrepancyOpen[key]; else discrepancyOpen[key] = true;
  }
  function trackDiscrepancyDraft(event) {
    var form = event.target.closest('.discrepancy-form');
    if (!form || readOnly) return;
    discrepancyDrafts[form.closest('.discrepancy-record').getAttribute('data-record')] =
      { why: form.querySelector('textarea').value, shift: form.querySelector('select').value };
  }
  function stepDiscrepancyPeriod(direction) {
    var range = standingsRange(discrepancyAnchor, discrepancyPeriod);
    discrepancyAnchor = standingsRange(direction < 0 ? isoAddDays(range.start, -1) : isoAddDays(range.end, 1), discrepancyPeriod).start;
    buildDiscrepancies();
  }
  function syncDiscrepancyPullState() {
    var running = !!historyJob, month = discrepancyPeriod === 'month';
    ['discrepancyMonth', 'discrepancyWeek', 'discrepancyDate', 'discrepancyEarlier', 'discrepancyLater'].forEach(function (id) {
      $(id).disabled = running;
    });
    $('discrepancyEarlier').textContent = month ? '‹ Previous month' : '‹ Previous week';
    $('discrepancyLater').textContent = month ? 'Next month ›' : 'Next week ›';
    // Nothing to audit past the handoff the live shift just received.
    if (discrepancyAnchor && standingsRange(discrepancyAnchor, discrepancyPeriod).end >= latestHandoffDate()) $('discrepancyLater').disabled = true;
    // As on Rank: Pull week needs a week selected; Pull month takes the month shown.
    $('pullDiscrepancies').disabled = running || readOnly || month;
    $('pullDiscrepancyMonth').disabled = running || readOnly;
    $('cancelDiscrepancies').hidden = !running;
    $('discrepancyQuarterPick').disabled = running;
    $('pullDiscrepancyQuarter').disabled = running || readOnly || !discrepancyQuarter;
    $('cancelDiscrepancyQuarter').hidden = !running;
  }
  function saveDiscrepancyExplanation(button) {
    if (readOnly) return;
    var article = button.closest('.discrepancy-record');
    var record = discrepancyData.records.filter(function (r) { return r.id === article.getAttribute('data-record'); })[0];
    var why = article.querySelector('textarea').value.trim().slice(0, 2000), shift = article.querySelector('select').value;
    var status = article.querySelector('.review-state');
    if (!why || SHIFT_CODES.indexOf(shift) === -1) { status.textContent = 'Enter what happened / why and select the reviewed cause shift.'; return; }
    var fresh = discrepancyRecord(record.date, dayNightOf(record.code));
    if (!fresh.flagged || fresh.revision !== record.revision) { status.textContent = 'Counts changed. Reopen this tab and review the new gap before saving.'; return; }
    var sheet = gGet(dayKey(record.date, record.code), null);
    if (!sheet) { status.textContent = 'Source sheet is unavailable.'; return; }
    if (!sheet.discrepancyReviews) sheet.discrepancyReviews = {};
    sheet.discrepancyReviews[record.key] = { why: why, shift: shift, revision: record.revision,
      by: ($('cfgWho').value || '').trim(), savedAt: new Date().toISOString() };
    try { GM_setValue(dayKey(record.date, record.code), JSON.stringify(sheet)); }
    catch (error) { status.textContent = 'Could not save the explanation. Retry.'; return; }
    if (curDate === record.date && curCode === record.code) dayData.discrepancyReviews = sheet.discrepancyReviews;
    delete discrepancyDrafts[record.id];
    buildDiscrepancies();
  }
  function copyDiscrepancyRecap() {
    var data = discrepancyPeriodData(discrepancyAnchor, discrepancyPeriod);
    var shown = data.records.filter(function (record) { return record.shown; });
    function count(status) { return shown.filter(function (record) { return record.status === status; }).length; }
    var lines = ['PS Piles shift-to-shift audit · ' + data.range.start + ' → ' + data.range.end,
      shown.length + ' handoffs · ' + count('open') + ' need explanation · ' + count('done') + ' explained · ' + count('wait') + ' waiting on count',
      'Gap = next shift’s SOS minus this shift’s EOS. A total, area or location change of 1,500 or more needs an explanation. Dates belong to the outgoing shift.',
      'Traced gaps use the counts either side of each handoff and are a pattern to check, not proof; saved explanations identify the recorded cause.',
      discrepancyVerdictHtml(data).replace(/<[^>]+>/g, '')];
    SHIFT_CODES.forEach(function (code) {
      var crew = data.crews.filter(function (item) { return item.code === code; })[0];
      function side(part) { return discrepancyValue(part.net, true) + ' (' + part.flagged + ' of ' + part.handoffs + ' flagged)'; }
      lines.push(shiftName(code) + ': gaps it handed off ' + side(crew.passed) + ' · gaps it received ' + side(crew.started) +
        ' · traced to its counts: ' + crew.favor + ' in its favor (' + fmt(crew.favorPiles) + ' piles), ' + crew.against + ' against itself · ' +
        crew.pending + ' to explain · ' + crew.reviewed + ' named as cause');
    });
    data.directions.forEach(function (dir) { lines.push(dir.from + ' EOS → ' + dir.to + ' SOS: ' + dir.compared + ' compared · ' + dir.flagged +
      ' flagged · net gap ' + (dir.compared ? standingsSigned(dir.net) : '—')); });
    shown.forEach(function (record) {
      if (record.status === 'ok') return;
      lines.push('', record.date + ' · ' + shiftName(record.code) + ' → ' + shiftName(record.toCode) + ' (SOS ' + record.nextDate + ') · ' + DISCREPANCY_STATUS[record.status],
        'EOS ' + discrepancyValue(record.outTotal) + ' → SOS ' + discrepancyValue(record.inTotal) + ' · Gap ' + discrepancyValue(record.delta, true));
      if (!record.comparable) lines.push('Waiting on count: ' + discrepancyWaiting(record) + '.');
      if (!record.flagged) return;
      lines.push(discrepancySourceLabel(record, shiftName) + ' — ' + discrepancySourceDetail(record));
      record.rows.forEach(function (row) { lines.push('Area ' + row.area + ': ' + discrepancyValue(row.before) + ' → ' + discrepancyValue(row.after) + ' · ' + discrepancyValue(row.delta, true)); });
      record.locations.forEach(function (row) { lines.push('Location ' + row.area + ' / ' + row.location + ': ' + discrepancyValue(row.before) + ' → ' + discrepancyValue(row.after) + ' · ' + discrepancyValue(row.delta, true)); });
      lines.push(discrepancyReviewState(record));
      if (record.note && record.note.by) lines.push('Recorded by ' + record.note.by + ' · ' + record.note.savedAt);
    });
    try { GM_setClipboard(lines.join('\n')); $('discrepancyPullStatus').textContent = 'Team recap copied. Includes handoffs that need an explanation or are waiting on a count.'; }
    catch (error) { $('discrepancyPullStatus').textContent = 'Could not copy recap. Retry.'; }
  }
  // Pulls every month of the quarter chosen in Quarter rank, plus the next morning for its last night
  // handoff. Reports already saved are reused, so only the missing months are fetched.
  function pullDiscrepancyQuarter() {
    if (historyJob || readOnly || !discrepancyQuarter) return;
    var range = discrepancyQuarterRange(discrepancyQuarter), today = defaultDateShift().date;
    return pullHistory({ start: range.start, end: [isoAddDays(range.end, 1), today].sort()[0], today: today,
      period: 'month', anchor: range.start, locations: true });
  }
  // Pulls the week on screen or the whole month shown; the view stays where it is.
  function pullDiscrepancyPeriod(period) {
    if (historyJob || readOnly) return;
    var range = standingsRange(discrepancyAnchor, period), today = defaultDateShift().date;
    return pullHistory({ start: range.start, end: [isoAddDays(range.end, 1), today].sort()[0], today: today,
      period: period, anchor: discrepancyAnchor, locations: true });
  }


  function forecastMedian(values) {
    if (!values.length) return null;
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function forecastQuantile(values, q) {
    if (!values.length) return null;
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  function forecastPairsFor(target) {
    var pairs = [];
    savedSheets().forEach(function (id) {
      var parts = id.split('~'), date = parts[0], code = parts[1];
      if (!code || date >= target.date ||
          isNightCode(code) !== isNightCode(target.code)) return;
      var targetInfo = forecastStoredInfo(date, code);
      if (!targetInfo) return;
      var prev = prevShiftOf(date, code);
      var previousInfo = findSheetFor(prev.date, prev.dayNight);
      if (!previousInfo) return;
      var previousEdge = sheetEdge(previousInfo, 'last');
      var first = sheetColumn(targetInfo.data, '1');
      if (!previousEdge || !first) return;
      pairs.push({ target: targetInfo, previous: previousInfo, from: previousEdge });
    });
    pairs.sort(function (a, b) {
      return String(b.target.date).localeCompare(String(a.target.date));
    });
    return pairs.slice(0, 12);
  }

  // Translate a verified EOS into the next shift's SOS using matched
  // historical handoffs of the same Days/Nights type.
  function forecastTransitionFromEdge(edge, target) {
    var pairs = forecastPairsFor(target);
    var rows = Object.keys(edge.areas || {}).map(function (area) {
      var base = Number(edge.areas[area]);
      if (!isFinite(base)) return null;
      var deltas = pairs.map(function (pair) {
        var previous = Number(pair.from.areas[area]);
        var first = sheetColumn(pair.target.data, '1');
        var arrival = first && Number(first.areas[area]);
        return isFinite(previous) && isFinite(arrival) ? arrival - previous : null;
      }).filter(function (value) { return value !== null; });
      var change = forecastMedian(deltas);
      var expected = Math.max(0, Math.round(base + (change === null ? 0 : change)));
      return { area: area, base: base, predictions: [expected],
        finish: expected, delta: expected - base };
    }).filter(Boolean);
    var total = rows.reduce(function (sum, row) { return sum + row.finish; }, 0);
    var historicalTotals = pairs.map(function (pair) {
      var previous = pair.from.total;
      var first = sheetColumn(pair.target.data, '1');
      return first ? first.total - previous : null;
    }).filter(function (value) { return value !== null; });
    var range = null;
    if (historicalTotals.length >= 3) {
      var q1 = forecastQuantile(historicalTotals, 0.25);
      var q3 = forecastQuantile(historicalTotals, 0.75);
      var half = Math.max(75, Math.round((q3 - q1) / 2));
      range = { low: Math.max(0, total - half), high: total + half };
    }
    return { target: target, rows: rows, total: total, pairs: pairs, range: range,
      confidence: pairs.length >= 10 ? 'High confidence' :
        (pairs.length >= 5 ? 'Medium confidence' : 'Low confidence') };
  }

  function forecastData(projection) {
    if (!curDate) return null;
    var next = nextShiftOf(curDate, curCode);
    var target = { date: next.date, code: codeFor(next.date, next.dayNight) };
    var current = { date: curDate, code: curCode, data: dayData };
    var from = sheetEdge(current, 'last');
    if (!from) return null;
    projection = projection || trendProjectionData();
    var eosAreas = {};
    projection.series.forEach(function (series) {
      var end = series.proj.length ? series.proj[series.proj.length - 1] :
        series.pts[series.pts.length - 1];
      eosAreas[series.area] = end.v;
    });
    if (!Object.keys(eosAreas).length) return null;
    var currentEos = Object.keys(eosAreas).reduce(function (sum, area) {
      return sum + eosAreas[area];
    }, 0);
    var transition = forecastTransitionFromEdge({ areas: eosAreas, total: currentEos }, target);
    var previousShift = prevShiftOf(curDate, curCode);
    var previousInfo = findSheetFor(previousShift.date, previousShift.dayNight);
    var previousEdge = previousInfo ? sheetEdge(previousInfo, 'last') : null;
    var currentFirst = sheetColumn(dayData, '1');
    transition.previousEdge = previousEdge;
    transition.currentSos = currentFirst ? currentFirst.total : null;
    transition.handoffGap = previousEdge && currentFirst ? currentFirst.total - previousEdge.total : null;
    transition.currentEos = currentEos;
    transition.currentEosActual = Number(from.slot) === slotTotalOf(dayData.config);
    transition.dynamicBaseline = transition.total;
    transition.sourcePoints = sheetSlots(dayData).map(function (slot) {
      return sheetColumn(dayData, slot);
    }).filter(Boolean).length;
    return transition;
  }

  function renderForecastPanel(id) {
    var hostEl = $(id);
    if (!hostEl) return;
    var data = forecastData();
    var signed = function (n) { return (n > 0 ? '+' : '') + fmt(Math.round(n)); };
    if (!data) {
      var previousShift = prevShiftOf(curDate, curCode);
      var previous = findSheetFor(previousShift.date, previousShift.dayNight);
      var edge = previous ? sheetEdge(previous, 'last') : null;
      if (!edge) {
        hostEl.innerHTML = '<div class="empty-state compact-empty"><b>Handoff forecast unavailable.</b> ' +
          'Add a previous EOS or current count to start the estimate.</div>';
        return;
      }
      var incoming = forecastTransitionFromEdge(edge, { date: curDate, code: curCode });
      hostEl.innerHTML = '<div class="snapshot-card forecast-card"><div class="snapshot-eyebrow">Incoming shift forecast</div>' +
        '<div class="forecast-target">' + esc(shiftName(curCode) + ' · ' + curDate) + '</div>' +
        '<div class="projection-kpis"><div class="projection-kpi"><span>Previous shift EOS</span><b>' +
        fmt(edge.total) + '</b></div><div class="projection-kpi"><span>Predicted SOS</span><b>' +
        fmt(incoming.total) + '</b></div></div><div class="forecast-meta">' +
        esc(incoming.confidence) + ' · ' + incoming.pairs.length +
        ' matched shift pair' + (incoming.pairs.length === 1 ? '' : 's') +
        ' · awaiting actual SOS</div></div>';
      return;
    }
    var rangeText = data.range ? fmt(data.range.low) + ' – ' + fmt(data.range.high) :
      'Not enough history';
    var previousText = data.previousEdge ? fmt(data.previousEdge.total) : 'Not available';
    var gapText = data.handoffGap === null ? 'Not available' : signed(data.handoffGap);
    var baselineBlock = '<div class="forecast-baseline">' +
      '<div class="forecast-baseline-item"><span>Previous shift EOS</span><b>' + previousText + '</b></div>' +
      '<div class="forecast-baseline-item"><span>Current shift SOS</span><b>' +
      (data.currentSos === null ? 'Awaiting first count' : fmt(data.currentSos)) + '</b></div>' +
      '<div class="forecast-baseline-item"><span>Handoff gap</span><b>' + gapText + '</b></div>' +
      '<div class="forecast-baseline-item"><span>' +
      (data.currentEosActual ? 'Current shift EOS' : 'Projected current EOS') +
      '</span><b>' + fmt(data.currentEos) + '</b></div></div>';
    var ops = opsPlanData(data), opsBlock = '';
    if (ops && ops.basis !== null) {
      var topFocus = ops.focus.length ? ops.focus[0].area : 'Hold the line';
      opsBlock = '<div class="forecast-ops"><div class="forecast-ops-head"><span>Operations target · ' +
        esc(ops.timingLabel) + '</span><b>' + fmt(ops.plan.target) + '</b></div>' +
        '<div class="forecast-ops-grid"><div><span>Required reduction</span><b>' + fmt(ops.work) +
        '</b></div><div><span>Estimated PS staffing</span><b>' + opsStaffLabel(ops.staff) +
        '</b></div><div><span>Priority focus</span><b title="' +
        esc(topFocus) + '">' + esc(topFocus) + '</b></div></div></div>';
    }
    var h = '<div class="snapshot-card forecast-card"><div class="snapshot-eyebrow">Next shift handoff forecast</div>' +
      '<div class="forecast-target">' + esc(shiftName(data.target.code) + ' · ' + data.target.date) + '</div>' +
      baselineBlock +
      '<div class="projection-kpis"><div class="projection-kpi"><span>Expected next SOS</span><b>' +
      fmt(data.total) + '</b></div><div class="projection-kpi"><span>Likely SOS range</span><b>' +
      rangeText + '</b></div></div>' + opsBlock +
      '<div class="forecast-meta">' + esc(data.confidence) + ' · ' + data.pairs.length +
      ' matched shift pair' + (data.pairs.length === 1 ? '' : 's') + ' · current EOS ' +
      (data.currentEosActual ? 'recorded' : 'projected from ' + data.sourcePoints +
      ' available count' + (data.sourcePoints === 1 ? '' : 's')) + '</div>' +
      '<div class="snapshot-section-label">Expected handoff movers</div><div class="snapshot-movers">';
    data.rows.slice().sort(function (a, b) { return Math.abs(b.delta) - Math.abs(a.delta); }).slice(0, 4)
      .forEach(function (row) {
        var cls = trendChipCls(row.delta);
        h += '<div class="snapshot-mover"><div class="name" title="' + esc(row.area) + '">' +
          esc(row.area) + '</div><div class="fromto">' + fmt(row.base) + ' → ' +
          fmt(row.finish) + '</div><div class="delta ' + cls + '">' +
          (row.delta > 0 ? '+' : '') + fmt(row.delta) + '</div></div>';
      });
    hostEl.innerHTML = h + '</div></div>';
  }

  function buildForecastSnapshot() { renderForecastPanel('forecastSnapshot'); }

  function trendOpsTargetEndIndex(timing, n) {
    var countTiming = /^c([1-6])$/.exec(timing);
    if (countTiming) {
      var slot = Number(countTiming[1]);
      return Math.min(n - 1, Math.max(0, slot - 1));
    }
    if (timing === 'now') return -1;
    return n - 1;
  }
  function trendOpsPaceTotal(anchor, goal, index, endIndex) {
    if (endIndex < 0) return goal;
    if (endIndex === 0) return index >= 0 ? goal : anchor;
    if (index <= endIndex) return Math.round(anchor + (goal - anchor) * index / endIndex);
    return goal;
  }
  function trendOpsTargetHtml(data, outbound) {
    var plan = normalizeOpsPlan(dayData.opsPlan);
    if (!plan.target) return '';
    var sos = sheetColumn(dayData, '1');
    if (!sos) {
      return '<div class="forecast-ops trend-ops-target"><div class="forecast-ops-head"><span>Ops target · ' +
        esc(opsTimingLabel(plan.timing)) + '</span><b>' + fmt(plan.target) +
        '</b></div><p class="trend-ops-note">Add an SOS count to pace the remaining counts from the first count.</p></div>';
    }
    var ids = data.ids, n = ids.length, anchor = sos.total, goal = plan.target;
    var endIndex = trendOpsTargetEndIndex(plan.timing, n);
    var latestIndex = -1;
    ids.forEach(function (slot, index) {
      if (sheetColumn(dayData, slot)) latestIndex = index;
    });
    function slotTotal(index) {
      var actual = sheetColumn(dayData, ids[index]);
      if (actual) return actual.total;
      return data.series.reduce(function (sum, series) {
        var point = series.pts.concat(series.proj).find(function (p) { return p.i === index; });
        return sum + (point ? point.v : 0);
      }, 0);
    }
    var reducing = goal <= anchor;
    function paceStatus(value, pace) {
      if (value === null || pace === null) return 'pending';
      var delta = value - pace;
      if (Math.abs(delta) <= CREEP) return 'on';
      return reducing ? (delta > 0 ? 'behind' : 'on') : (delta < 0 ? 'behind' : 'on');
    }
    function paceDeltaText(value, pace) {
      if (value === null) return 'Awaiting count';
      var delta = value - pace;
      if (Math.abs(delta) <= CREEP) return 'On pace';
      return (delta > 0 ? '+' : '') + fmt(delta) + ' vs pace';
    }
    var nextIndex = latestIndex + 1;
    while (nextIndex < n && sheetColumn(dayData, ids[nextIndex])) nextIndex++;
    var nextGoal = nextIndex < n ? trendOpsPaceTotal(anchor, goal, nextIndex, endIndex) : null;
    var projectedEos = outbound ? outbound.currentEos : slotTotal(n - 1);
    var eosGap = projectedEos - goal;
    var eosGapCls = Math.abs(eosGap) <= CREEP ? 'on' :
      (reducing ? (eosGap > 0 ? 'behind' : 'on') : (eosGap < 0 ? 'behind' : 'on'));
    var eosGapText = Math.abs(eosGap) <= CREEP ? 'On target' :
      (eosGap > 0 ? fmt(eosGap) + ' over' : fmt(-eosGap) + ' under');
    var summary = '<div class="forecast-ops-grid"><div><span>SOS anchor</span><b>' + fmt(anchor) +
      '</b></div><div><span>' + (nextGoal === null ? 'Target checkpoint' : 'Next count pace') +
      '</span><b>' + (nextGoal === null ? fmt(trendOpsPaceTotal(anchor, goal, endIndex, endIndex)) :
        fmt(nextGoal)) + '</b></div><div><span>Projected vs target</span><b class="pace-note ' +
      eosGapCls + '">' + eosGapText + '</b></div></div>';
    var grid = '<div class="snapshot-section-label">Count pace from SOS</div><div class="projection-kpis trend-ops-pace-grid">';
    ids.forEach(function (slot, index) {
      var pace = trendOpsPaceTotal(anchor, goal, index, endIndex);
      var actualCol = sheetColumn(dayData, slot);
      var actual = actualCol ? actualCol.total : null;
      var projected = actual === null ? slotTotal(index) : null;
      var judge = actual !== null ? actual : projected;
      var status = paceStatus(judge, pace);
      grid += '<div class="projection-kpi"><span>' + esc(slotLabel(slot)) + ' · pace</span><b>' +
        fmt(pace) + '</b><span class="pace-note ' + status + '">' +
        (actualCol ? fmt(actual) + ' actual · ' : (projected !== null ? '~' + fmt(projected) + ' pred · ' : '')) +
        paceDeltaText(judge, pace) + '</span></div>';
    });
    grid += '</div>';
    var timingNote = plan.timing === 'next'
      ? ' Target applies at next-shift SOS; counts are judged on a straight line from SOS to that goal by EOS.'
      : ' Straight-line pace from the first count to hit ' + fmt(goal) + ' by ' +
        opsTimingLabel(plan.timing).toLowerCase() + '.';
    return '<div class="forecast-ops trend-ops-target"><div class="forecast-ops-head"><span>Ops target · ' +
      esc(opsTimingLabel(plan.timing)) + '</span><b>' + fmt(goal) + '</b></div>' + summary + grid +
      '<p class="trend-ops-note">' + timingNote + '</p></div>';
  }

  function buildTrendForecast(data) {
    var hostEl = $('trendForecast');
    if (!hostEl) return;
    data = data || trendProjectionData();
    if (!data.series.length) {
      hostEl.innerHTML = '<div class="empty-state compact-empty"><b>Count forecast unavailable.</b> ' +
        'Add an SOS count to predict the remaining counts.</div>';
      return;
    }
    var previousShift = prevShiftOf(curDate, curCode);
    var previous = findSheetFor(previousShift.date, previousShift.dayNight);
    var previousEdge = previous ? sheetEdge(previous, 'last') : null;
    var sos = sheetColumn(dayData, '1');
    var gap = previousEdge && sos ? sos.total - previousEdge.total : null;
    var outbound = forecastData(data);
    var signed = function (n) { return (n > 0 ? '+' : '') + fmt(n); };
    var h = '<div class="snapshot-card forecast-card"><div class="snapshot-eyebrow">Current shift count forecast</div>' +
      '<div class="forecast-target">' + esc(shiftName(curCode) + ' · ' + curDate) + '</div>' +
      '<div class="forecast-baseline"><div class="forecast-baseline-item"><span>Previous shift EOS</span><b>' +
      (previousEdge ? fmt(previousEdge.total) : 'Not available') +
      '</b></div><div class="forecast-baseline-item"><span>Piles inherited · current SOS</span><b>' +
      (sos ? fmt(sos.total) : 'Not available') +
      '</b></div><div class="forecast-baseline-item"><span>Handoff gap</span><b>' +
      (gap === null ? 'Not available' : signed(gap)) +
      '</b></div><div class="forecast-baseline-item"><span>Piles passed on · ' +
      (outbound && outbound.currentEosActual ? 'actual EOS' : 'projected EOS') +
      '</span><b>' + (outbound ? fmt(outbound.currentEos) : 'Not available') +
      '</b></div><div class="forecast-baseline-item result"><span>Next shift expected SOS</span><b>' +
      (outbound ? fmt(outbound.total) : 'Not available') + '</b></div></div>' +
      '<div class="projection-kpis count-forecast-grid">';
    data.ids.forEach(function (slot, index) {
      var actual = sheetColumn(dayData, slot);
      var total = data.series.reduce(function (sum, series) {
        var point = series.pts.concat(series.proj).find(function (p) { return p.i === index; });
        return sum + (point ? point.v : 0);
      }, 0);
      h += '<div class="projection-kpi"><span>' + esc(slotLabel(slot)) +
        (actual ? ' · actual' : ' · predicted') + '</span><b>' + fmt(actual ? actual.total : total) +
        '</b></div>';
    });
    h += '</div>' + trendOpsTargetHtml(data, outbound) + '<div class="forecast-meta">' +
      (outbound ? esc(shiftName(outbound.target.code) + ' · ' + outbound.target.date) + ' next SOS · ' : '') +
      data.pairs.length + ' matched historical shift pair' + (data.pairs.length === 1 ? '' : 's') +
      ' · remaining counts update as actual counts arrive</div></div>';
    hostEl.innerHTML = h;
  }

  function buildHandoff() {
    var hostEl = $('handoffTables'), snapshotEl = $('handoffSnapshot');
    if (!hostEl || !snapshotEl || !curDate) return;
    buildForecastSnapshot();
    var cur = { date: curDate, code: curCode, data: dayData };
    var p = prevShiftOf(curDate, curCode), nx = nextShiftOf(curDate, curCode);
    var previous = findSheetFor(p.date, p.dayNight);
    var next = findSheetFor(nx.date, nx.dayNight);
    var inc = handoffBetween(previous, cur);
    var out = handoffBetween(cur, next);
    var previousLabel = previous || { date: p.date, code: codeFor(p.date, p.dayNight) };
    var nextLabel = next || { date: nx.date, code: codeFor(nx.date, nx.dayNight) };
    var pendingIn = inc ? '' : pendingHandoffHtml(previousLabel, cur, 'in', false);
    var pendingOut = out ? '' : pendingHandoffHtml(cur, nextLabel, 'out', false);
    var html = '';
    if (inc) html += handoffBlockHtml(inc, 'in');
    html += pendingIn;
    if (out) html += handoffBlockHtml(out, 'out');
    html += pendingOut;
    if (!html) {
      var empty = 'This sheet lines up against <b>' +
        esc(shiftName(codeFor(p.date, p.dayNight))) + ' ' + esc(p.date) + '</b> before it and <b>' +
        esc(shiftName(codeFor(nx.date, nx.dayNight))) + ' ' + esc(nx.date) + '</b> after it. ' +
        (readOnly
          ? 'Neither is in this snapshot.'
          : 'No completed handoff yet — hit <b>Pull shift handoff</b> to fetch counts off the site, ' +
            'or merge a snapshot from that shift.');
      html = '<div class="empty-state">' + empty + '</div>';
      snapshotEl.innerHTML = '<div class="empty-state compact-empty">' + empty + '</div>';
    } else {
      snapshotEl.innerHTML = inc ? handoffSnapshotHtml(inc, 'in')
        : pendingIn ? pendingHandoffHtml(previousLabel, cur, 'in', true)
        : out ? handoffSnapshotHtml(out, 'out')
        : pendingHandoffHtml(cur, nextLabel, 'out', true);
    }
    hostEl.innerHTML = html;
  }

  /* ==================== count-portal scraper ====================
     Ported from qualitybridge.user.js so this script stands alone. */
  function findMetricCol(head, names) {
    var norms = head.map(normHeader), i, j;
    for (j = 0; j < names.length; j++) {
      i = norms.indexOf(names[j]);
      if (i !== -1) return i;
    }
    for (i = 0; i < norms.length; i++) {
      var n = norms[i];
      if (!n) continue;
      for (j = 0; j < names.length; j++) {
        if (n === names[j] || n.indexOf(names[j]) === 0) return i;
      }
    }
    return -1;
  }
  /** Read a numeric grid cell; empty -> 0 when the column exists. */
  function cellNum(row, idx) {
    if (idx < 0) return null;
    if (!row) return 0;
    var raw = row[idx];
    if (raw === undefined || raw === null || String(raw).trim() === '') return 0;
    var n = num(raw);
    return n === null ? 0 : n;
  }
  /** Totes/Cases/Carts/Pallets by header name, else the standard count-portal layout. */
  function resolveMetricCols(head, idxLoc) {
    var idxTotes = findMetricCol(head, ['totes', 'tote']);
    var idxCases = findMetricCol(head, ['cases', 'case']);
    var idxCarts = findMetricCol(head, ['carts', 'cart']);
    var idxPallets = findMetricCol(head, ['pallets', 'pallet']);
    if (idxLoc !== -1) {
      var norms = head.map(normHeader);
      if (idxTotes === -1 && norms[idxLoc + 1] === 'totes') idxTotes = idxLoc + 1;
      if (idxCases === -1 && norms[idxLoc + 2] === 'cases') idxCases = idxLoc + 2;
      if (idxCarts === -1 && norms[idxLoc + 4] === 'carts') idxCarts = idxLoc + 4;
      if (idxPallets === -1 && norms[idxLoc + 6] === 'pallets') idxPallets = idxLoc + 6;
    }
    return { idxTotes: idxTotes, idxCases: idxCases, idxCarts: idxCarts, idxPallets: idxPallets };
  }

  /** Flatten a table to a grid, resolving rowspan/colspan merged cells. */
  function expandTable(table) {
    var grid = [];
    Array.prototype.forEach.call(table.querySelectorAll('tr'), function (tr, r) {
      grid[r] = grid[r] || [];
      var c = 0;
      Array.prototype.forEach.call(tr.children, function (cell) {
        if (cell.tagName !== 'TD' && cell.tagName !== 'TH') return;
        while (grid[r][c] !== undefined) c++;
        var rs = parseInt(cell.getAttribute('rowspan') || '1', 10) || 1;
        var cs = parseInt(cell.getAttribute('colspan') || '1', 10) || 1;
        var text = cell.textContent.replace(/\s+/g, ' ').trim();
        for (var i = 0; i < rs; i++) {
          for (var j = 0; j < cs; j++) {
            grid[r + i] = grid[r + i] || [];
            grid[r + i][c + j] = text;
          }
        }
        c += cs;
      });
    });
    return grid;
  }

  /** Scrape one piles report document (the Area Breakdown screen). */
  function scrapePilesReport(doc, urlStr) {
    var data = {
      auditDate: null, auditShift: null, auditNumber: null,
      totalPiles: null, areaTotals: {}, areaRows: [], integrityAreaRows: [],
      integrityAdjustedTotal: null, hasContainerCounts: false
    };
    var q = new URL(urlStr || doc.location.href, location.origin).searchParams;
    data.auditDate = q.get('audit_date');
    data.auditShift = q.get('audit_shift');
    data.auditNumber = q.get('audit_number');
    /* @public-omit:start */
    data.auditTimestamp = integrityAuditTimestamp(doc, data.auditDate, data.auditShift);
    /* @public-omit:end */

    var bodyText = doc.body ? (doc.body.innerText || doc.body.textContent || '') : '';
    var m = bodyText.match(/Piles\s*Total\s*:?\s*([\d,]+)/i);
    if (m) data.totalPiles = num(m[1]);
    m = bodyText.match(/Adjusted\s*Total\s*:?\s*([\d,]+)/i);
    if (m) data.integrityAdjustedTotal = num(m[1]);
    data.completed = /Audit\s+Is\s+Complete\b|Audit\s+completed\s+at\b/i.test(bodyText);
    data.countTimes = reportCountTimes(doc);
    if (!data.auditTimestamp && data.completed) data.auditTimestamp = data.countTimes.end;

    // Count Portal's canonical seven counts live in the top Area Breakdown table.
    // Its nested Physical Area tables are location detail, not the audit total.
    var areaTable = doc.querySelector('#area-breakdown');
    if (areaTable) {
      var heading = areaTable.tHead && areaTable.tHead.rows[0];
      var columns = heading ? Array.prototype.map.call(heading.cells, function (cell) {
        return normHeader(cell.textContent);
      }) : [];
      var areaColumn = columns.indexOf('area'), adjustedColumn = columns.indexOf('adjustedtotal');
      var totalColumn = columns.indexOf('total');
      if (areaColumn !== -1 && adjustedColumn !== -1 && areaTable.tBodies.length) {
        Array.prototype.forEach.call(areaTable.tBodies[0].rows, function (row) {
          // Detail rows have a single colspan cell containing a nested table.
          if (row.cells.length <= Math.max(areaColumn, adjustedColumn)) return;
          data.integrityAreaRows.push({ area: row.cells[areaColumn].textContent.trim(),
            adjusted: num(row.cells[adjustedColumn].textContent),
            total: totalColumn >= 0 ? num(row.cells[totalColumn].textContent) : null });
        });
      }
    }

    Array.prototype.forEach.call(doc.querySelectorAll('table'), function (table) {
      var grid = expandTable(table);
      if (!grid.length) return;
      var hr = -1;
      for (var r = 0; r < Math.min(grid.length, 12); r++) {
        var low = (grid[r] || []).map(function (x) { return String(x || '').toLowerCase(); });
        if (low.some(function (x) { return x.indexOf('physical area') !== -1; }) ||
            low.some(function (x) { return x.indexOf('physical location') !== -1; })) { hr = r; break; }
      }
      if (hr === -1) return;

      var head = grid[hr].map(function (x) { return String(x || '').toLowerCase(); });
      var idxArea = head.findIndex(function (x) { return x.indexOf('physical area') !== -1; });
      var idxLoc = head.findIndex(function (x) { return x.indexOf('physical location') !== -1; });
      var mc = resolveMetricCols(head, idxLoc);
      var idxAdj = head.findIndex(function (x) { return normHeader(x).indexOf('adjustedtotal') !== -1; });
      var idxTotal = -1;
      head.forEach(function (x, i) {
        var n = normHeader(x);
        if (n === 'total' || (n.indexOf('total') === 0 && n.indexOf('adjusted') === -1)) idxTotal = i;
      });
      if (idxTotal === -1) {
        head.forEach(function (x, i) {
          if (x.indexOf('total') !== -1 && x.indexOf('adjusted') === -1) idxTotal = i;
        });
      }
      if (mc.idxTotes !== -1 || mc.idxCases !== -1 || mc.idxCarts !== -1 || mc.idxPallets !== -1) {
        data.hasContainerCounts = true;
      }
      // The report nests each area table inside a wrapper table whose cells hold
      // the entire inner table's text, collapsing Area and Location into one
      // column. Those rows are garbage — skip the wrapper.
      if (idxArea !== -1 && idxArea === idxLoc) return;
      if (idxArea === -1 || (idxTotal === -1 && idxAdj === -1)) return;
      var idxPackages = findMetricCol(head, ['packages']), idxCages = findMetricCol(head, ['cages']);
      var idxUnits = findMetricCol(head, ['units']), idxPsHc = findMetricCol(head, ['pshc']);
      var idxPsRate = findMetricCol(head, ['psrate']);

      for (var rr = hr + 1; rr < grid.length; rr++) {
        var row = grid[rr];
        if (!row) continue;
        var areaRaw = row[idxArea];
        if (!areaRaw || !String(areaRaw).trim()) continue;
        var area = String(areaRaw).trim();
        if (/physical\s*(area|location)/i.test(area)) continue;
        data.areaRows.push({
          area: area,
          location: idxLoc !== -1 ? String(row[idxLoc] || '').trim() : '',
          totes: cellNum(row, mc.idxTotes), cases: cellNum(row, mc.idxCases),
          carts: cellNum(row, mc.idxCarts), pallets: cellNum(row, mc.idxPallets),
          packages: num(row[idxPackages]), cages: num(row[idxCages]), units: num(row[idxUnits]),
          psHc: num(row[idxPsHc]), psRate: num(row[idxPsRate]),
          total: idxTotal !== -1 ? num(row[idxTotal]) : null,
          adjusted: idxAdj !== -1 ? num(row[idxAdj]) : null
        });
      }
    });

    // Per-area totals: prefer an explicit subtotal row, else sum the locations.
    var byArea = {};
    data.areaRows.forEach(function (r) { (byArea[r.area] = byArea[r.area] || []).push(r); });
    Object.keys(byArea).forEach(function (area) {
      var rows = byArea[area];
      var subs = rows.filter(function (r) { return !r.location || normName(r.location) === normName(area); });
      var subtotal = subs.filter(function (r) { return r.total !== null || r.adjusted !== null; })[0] || subs[0];
      var locRows = rows.filter(function (r) { return r.location && normName(r.location) !== normName(area); });
      var tot = null;
      if (subtotal && subtotal.total !== null) tot = subtotal.total;
      else if (locRows.length) tot = locRows.reduce(function (s, r) { return s + (r.total || 0); }, 0);
      else if (rows.length && rows[0].total !== null) tot = rows[0].total;
      if (tot !== null) data.areaTotals[area] = tot;
    });
    return data;
  }

  /** Condense the report's physical areas into the seven By Day rows. */
  function condenseReport(p) {
    var matches = {}, byArea = {};
    (p.areaRows || []).forEach(function (r) { (byArea[r.area] = byArea[r.area] || []).push(r); });
    function add(key, v) {
      if (v === null || v === undefined || isNaN(v)) return;
      matches[key] = (matches[key] || 0) + v;
    }
    var totals = p.areaTotals || {};
    // Transfer Out: fluid locations -> Transfer Out Dock; the rest of the area -> EOL
    var fluidSum = 0;
    (byArea['Transfer Out'] || []).forEach(function (r) {
      if (!r.location || normName(r.location) === normName(r.area)) return;
      if (normName(r.location).indexOf('fluid') !== -1) {
        var v = (r.adjusted !== null && r.adjusted !== undefined) ? r.adjusted : r.total;
        if (v !== null && v !== undefined) { fluidSum += v; add('Transfer Out Dock', v); }
      }
    });
    if (totals['Transfer Out'] != null) {
      var nonFluid = totals['Transfer Out'] - fluidSum;
      if (nonFluid > 0) add('EOL', nonFluid);
    }
    if (totals['Robotic Work Cells'] != null) add('EOL', totals['Robotic Work Cells']);
    if (totals['Transfer Out Dock'] != null) add('EOL', totals['Transfer Out Dock']);
    add('Inbound Dock', (totals['Inbound Dock'] || 0) + (totals['NPC'] || 0));
    add('Sort', (totals['UIS'] || 0) + (totals['Mansort'] || 0));
    add('Jackpot', (totals['Jackpot'] || 0) + (totals['ATAC'] || 0));
    add('RME Amnesty', totals['Main Avenue'] || 0);
    add('RPND', totals['RPND'] || 0);
    var consumed = {
      'Transfer Out': 1, 'Robotic Work Cells': 1, 'Transfer Out Dock': 1,
      'Inbound Dock': 1, 'NPC': 1, 'UIS': 1, 'Mansort': 1,
      'Jackpot': 1, 'ATAC': 1, 'Main Avenue': 1, 'RPND': 1
    };
    Object.keys(totals).forEach(function (area) {
      if (!consumed[area]) add(area, totals[area]);
    });
    var sum = Object.keys(matches).reduce(function (s, k) { return s + matches[k]; }, 0);
    return { matches: matches, pageTotal: p.totalPiles, computedSum: sum };
  }

  /* ---------- site URLs (locale-prefix agnostic) ---------- */
  function pilesBase() {
    var m = location.pathname.match(/^(.*\/icqa\/piles)(?:\/|$)/);
    return m ? m[1] : '/SITE1/icqa/piles';
  }
  function landingUrl() { return location.origin + pilesBase() + '?locale=en'; }
  function reportUrl(date, shift, n) {
    var u = new URL(location.origin + pilesBase() + '/report');
    u.searchParams.set('audit_date', date);
    u.searchParams.set('audit_number', String(n));
    u.searchParams.set('audit_shift', shift);
    return u.href;
  }
  /** True when count-portal answered with its sign-in page instead of the page asked for. */
  function signInPage(doc) {
    return !!doc.querySelector('input[type="password"]') || /sign.?in|log.?in/i.test(doc.title);
  }
  function fetchDoc(url) {
    var controller = new AbortController(), timedOut = false;
    var timer = setTimeout(function () { timedOut = true; controller.abort(); }, FETCH_TIMEOUT_MS);
    return fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (html) {
        clearTimeout(timer);
        var doc = new DOMParser().parseFromString(html, 'text/html');
        if (signInPage(doc)) throw new Error('count-portal is asking you to sign in');
        return doc;
      }, function (error) {
        clearTimeout(timer);
        throw timedOut ? new Error('count-portal took too long to answer') : error;
      });
  }
  // Opening the panel reads the open sheet and its neighbours at once; they share one Reporting screen.
  var landingRead = null;
  function fetchLanding(reuse) {
    var now = performance.now();
    if (reuse && landingRead && now - landingRead.at < LANDING_REUSE_MS) return landingRead.doc;
    var doc = fetchDoc(landingUrl());
    landingRead = { at: now, doc: doc };
    doc.catch(function () { if (landingRead && landingRead.doc === doc) landingRead = null; });
    return doc;
  }
  /** Audit links on the Reporting screen; green (btn-success) = completed. */
  function findAuditLinksIn(doc) {
    var seen = {}, out = [];
    Array.prototype.forEach.call(doc.querySelectorAll('a[href*="piles/report"]'), function (a) {
      var u;
      try { u = new URL(a.getAttribute('href'), location.origin); } catch (e) { return; }
      var date = u.searchParams.get('audit_date');
      var numStr = u.searchParams.get('audit_number');
      if (!date || !numStr) return;
      var key = date + '|' + normAuditShift(u.searchParams.get('audit_shift') || '') + '|' + numStr;
      if (seen[key]) return;
      seen[key] = true;
      var cls = a.className + ' ' + (a.parentElement ? a.parentElement.className : '');
      out.push({ key: key, url: u.href, completed: /success/i.test(cls) && !/danger/i.test(cls) });
    });
    return out;
  }
  // The Reporting screen lists only count-portal's current audit date, which rolls to the next day
  // before the night shift ends. Its date picker reads any date's links from available_reports,
  // a script that fills the list: take the HTML out of its .html("…") call.
  function fetchDateLinks(date, signal) {
    var u = new URL(location.origin + pilesBase() + '/available_reports');
    u.searchParams.set('audit_date', date);
    return fetch(u.href, { credentials: 'same-origin', cache: 'no-store', signal: signal, headers: {
      Accept: 'text/javascript, application/javascript, */*; q=0.01', 'X-Requested-With': 'XMLHttpRequest' } })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then(function (js) {
        var m = js.match(/\.html\(\s*"((?:[^"\\]|\\[\s\S])*)"\s*\)/);
        var html = m ? m[1].replace(/\\n/g, '\n').replace(/\\(["'\/\\])/g, '$1') : js;
        return findAuditLinksIn(new DOMParser().parseFromString(html, 'text/html'));
      });
  }
  /** Audit links for one date: the Reporting screen, or the date picker's list once the screen has moved on. */
  function auditLinksFor(date, landingDoc) {
    var links = findAuditLinksIn(landingDoc);
    if (links.some(function (l) { return l.key.split('|')[0] === date; })) return Promise.resolve(links);
    return fetchDateLinks(date).then(function (dated) { return links.concat(dated); },
      function (e) { log('available reports ' + date + ': ' + e.message); return links; });
  }

  /**
   * Which reports count-portal lists for a past date, as { 'Days|1': true, ... }, so a pull
   * can skip the ones that do not exist. Null when the list cannot be read or names
   * nothing for that date; the caller then asks for each report as before.
   */
  function listedReports(date, signal) {
    var timer, giveUp = new Promise(function (resolve) { timer = setTimeout(resolve, FETCH_TIMEOUT_MS, null); });
    var read = fetchDateLinks(date, signal).then(function (links) {
      var listed = null;
      links.forEach(function (link) {
        var parts = link.key.split('|');
        if (parts[0] !== date) return;
        listed = listed || {};
        listed[parts[1] + '|' + parts[2]] = true;
      });
      return listed;
    }, function () { return null; });
    return Promise.race([read, giveUp]).then(function (listed) { clearTimeout(timer); return listed; });
  }

  /* ==================== pulling counts into the sheet ==================== */
  var pulling = false, pullInFlight = null;

  // Historical pulls are independent of live polling, and merge missing cells only.
  var historyJob = null;

  function historyRange(month, months) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Select a valid month.');
    var start = new Date(month + '-01T00:00:00Z');
    if (!isFinite(start.getTime())) throw new Error('Select a valid month.');
    var end = new Date(start.getTime());
    end.setUTCMonth(end.getUTCMonth() + 1);
    start.setUTCMonth(start.getUTCMonth() - (months - 1));
    var today = defaultDateShift().date;
    return { start: start.toISOString().slice(0, 10),
      end: [isoAddDays(end.toISOString().slice(0, 10), -1), today].sort()[0], today: today,
      period: 'month', anchor: month + '-01' };
  }

  function historySelectionRange() {
    var preset = $('historyPreset').value, today = defaultDateShift().date;
    if (preset === 'thisWeek' || preset === 'lastWeek' || preset === 'selectedWeek') {
      var date = preset === 'selectedWeek' ? $('historyWeek').value : today;
      var parsed = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + 'T00:00:00Z') : null;
      if (!parsed || !isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
        throw new Error('Select a valid date within the week.');
      }
      var week = standingsRange(preset === 'lastWeek' ? isoAddDays(date, -7) : date, 'week');
      return { start: week.start, end: [week.end, today].sort()[0], today: today,
        period: 'week', anchor: week.start };
    }
    var counts = { thisMonth: 1, months2: 2, months3: 3, months4: 4, selectedMonth: 1 };
    if (!counts[preset]) throw new Error('Select a valid history range.');
    var now = centralTimeParts();
    var month = preset === 'selectedMonth' ? $('historyMonth').value :
      now.year + '-' + String(now.month).padStart(2, '0');
    return historyRange(month, counts[preset]);
  }

  function updateHistoryRange() {
    var preset = $('historyPreset').value, now = centralTimeParts();
    $('historyWeekPicker').hidden = preset !== 'selectedWeek';
    $('historyMonthPicker').hidden = preset !== 'selectedMonth';
    $('historyWeek').max = defaultDateShift().date;
    $('historyMonth').max = now.year + '-' + String(now.month).padStart(2, '0');
    try {
      var range = historySelectionRange();
      $('historyRangeLabel').textContent = range.start > range.end
        ? 'That period has not started yet. No future reports pulled.'
        : range.start + ' → ' + range.end + ' · Days & Nights · 4 counts';
    } catch (error) { $('historyRangeLabel').textContent = error.message; }
  }

  function updateHistoryStatus(job, state, message) {
    $('historyProgress').hidden = false;
    $('historyStatus').setAttribute('data-state', state);
    $('historyStatus').textContent = message || (job.start + ' → ' + job.end + ' · ' +
      job.checked + '/' + job.total + ' checked · ' + job.saved + ' saved · ' +
      job.cached + ' reused · ' + job.missing + ' unavailable');
    $('historyMeter').hidden = state !== 'running';
    $('historyMeter').max = Math.max(1, job.total || 0);
    $('historyMeter').value = job.checked || 0;
    ['pullHistoryRange', 'historyPreset', 'historyWeek', 'historyMonth'].forEach(function (id) {
      $(id).disabled = state === 'running';
    });
    syncStandingsPullState(state === 'running');
    $('cancelHistory').hidden = state !== 'running';
    if ($('discrepancyPullStatus')) $('discrepancyPullStatus').textContent = $('historyStatus').textContent;
    /* @public-omit:start */
    if ($('integrityPullStatus')) {
      $('integrityPullStatus').textContent = $('historyStatus').textContent;
      $('integrityPullStatus').dataset.state = state;
    }
    if ($('integrityPullPeriod')) $('integrityPullPeriod').disabled = state === 'running';
    /* @public-omit:end */
    syncDiscrepancyPullState();
  }

  /**
   * Runs history requests a few at a time. The first one runs alone, so a signed-out
   * or rate-limited site costs a single request; the first failure stops the rest.
   */
  function historyRunner(job) {
    var active = 0, width = 1, failure = null, waiting = [], idle = [];
    function wake() {
      while (waiting.length && (failure || active < width)) waiting.shift()();
      if (!active) while (idle.length) idle.shift()();
    }
    function fail(error) {
      if (failure) return;
      failure = error;
      job.halt.abort();
    }
    return {
      /** Called once the site has answered: later requests may overlap. */
      widen: function () { width = HISTORY_PARALLEL; wake(); },
      /** Resolves when the task has started, so the caller never queues far ahead. */
      start: function (task) {
        return new Promise(function (resolve, reject) {
          function go() {
            if (failure) { reject(failure); return; }
            active++;
            resolve();
            task().catch(fail).then(function () { active--; wake(); });
          }
          if (failure || active < width) go(); else waiting.push(go);
        });
      },
      /** Resolves when nothing is in flight; rejects with the failure that stopped the pull. */
      finish: function () {
        return new Promise(function (resolve, reject) {
          function done() { if (failure) reject(failure); else resolve(); }
          if (!active) done(); else idle.push(done);
        });
      }
    };
  }

  /** Progress text is repainted at most ten times a second while a pull runs. */
  function historyTick(job) {
    var now = performance.now();
    if (now - (job.ticked || 0) < 100) return;
    job.ticked = now;
    updateHistoryStatus(job, 'running');
  }
  /** Repaint what a history pull has changed: as it goes (throttled), and once at the end. */
  function historyRepaint(job, force) {
    var now = performance.now();
    if (!job.dirty || (!force && now - (job.painted || 0) < HISTORY_REPAINT_MS)) return;
    job.painted = now;
    job.dirty = false;
    if (job.currentDirty) { job.currentDirty = false; rebuildAll(); }
    refreshSavedDays();
    refreshAnalysisWhenVisible();
  }
  /** One shift's reports are all in: rebuild its handoffs once instead of once per report. */
  function historyShiftDone(job, group) {
    if (!group.closed || group.pending) return;
    /* @public-omit:start */
    Object.keys(group.codes).forEach(function (code) { integrityRebuildAround(group.date, code); });
    /* @public-omit:end */
    group.codes = {};
    historyRepaint(job);
  }

  async function historyFetchDoc(url, signal) {
    var controller = new AbortController();
    var timedOut = false;
    function cancel() { controller.abort(); }
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) controller.abort();
    var timeout = setTimeout(function () { timedOut = true; controller.abort(); }, FETCH_TIMEOUT_MS);
    try {
      var response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
      if (response.status === 404 || response.status === 410) return null;
      if (response.status === 401 || response.status === 403) throw new Error('Sign in to Count Portal, then retry.');
      if (response.status === 429) throw new Error('Rate limited by Count Portal. Wait before retrying.');
      if (!response.ok) throw new Error('Count Portal returned HTTP ' + response.status + '. Retry later.');
      var actual = new URL(response.url || url), expected = new URL(url);
      if (actual.origin !== expected.origin || actual.pathname !== expected.pathname) {
        throw new Error('Sign in to Count Portal, then retry (redirected away from reports).');
      }
      ['audit_date', 'audit_shift', 'audit_number'].forEach(function (key) {
        if (actual.searchParams.get(key) !== expected.searchParams.get(key)) {
          throw new Error('The site returned a different report. Pull stopped; retry after refreshing.');
        }
      });
      var doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      if (signInPage(doc)) throw new Error('Sign in to Count Portal, then retry.');
      return doc;
    } catch (error) {
      if (timedOut) throw new Error('Report request timed out. Retry later.');
      if (error.name === 'TypeError') throw new Error('Could not read Count Portal. Check sign-in and connection, then retry.');
      throw error;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
    }
  }

  function historyHasColumn(sheet, slot) {
    if (!sheet) return false;
    var marker = sheet.historyReports && sheet.historyReports[slot];
    var areas = marker && Array.isArray(marker.areas) ? marker.areas :
      (standingsEndpoints(sheet).status === 'complete' ? Object.keys(sheet.areas) : []);
    return areas.length > 0 && areas.every(function (area) {
      var v = sheet.areas[area] && sheet.areas[area][slot];
      return v !== null && v !== undefined && v !== '' && isFinite(Number(v)) && Number(v) >= 0;
    });
  }

  /**
   * Merge one historical report into its sheet. A history pull passes `job` and `group`
   * so the handoff rebuild and repaint happen once per shift rather than once per report.
   */
  function mergeHistoryReport(date, shift, slot, report, preserveCountConfig, job, group) {
    function settle(current) {
      if (!group) {
        /* @public-omit:start */
        integritySyncAround(date, code);
        /* @public-omit:end */
        return false;
      }
      group.codes[code] = true;
      job.dirty = true;
      if (current) job.currentDirty = true;
      return true;
    }
    // Re-read immediately before writing: edits made during the request win.
    var existing = findSheetFor(date, shift), code = existing ? existing.code : codeFor(date, shift);
    var isCurrent = date === curDate && code === curCode;
    if (!report.areaRows.length && report.integrityAreaRows.length) {
      // History reads only past or green reports, so their photo span is final.
      var timed = isCurrent ? dayData : existing && existing.data;
      if (timed) {
        saveCountTimes(timed, slot, report, true);
        gSet(dayKey(date, code), timed);
      }
      /* @public-omit:start */
      integrityCapture(integrityFromReport(report, date, code, slot,
        report.completed === true || !!report.auditTimestamp, report.auditTimestamp), 'count-portal');
      /* @public-omit:end */
      settle(false);
      return true;
    }
    var sheet = isCurrent ? dayData : (existing ? existing.data : normalizeSheet(null, code));
    var matches = condenseReport(report).matches;
    // The live condenser has defaults for unlisted standard areas. Historical
    // tables may be partial: absent areas must remain unknown rather than zero.
    var sources = {
      'Inbound Dock': ['Inbound Dock', 'NPC'], Sort: ['UIS', 'Mansort', 'Sort'],
      Jackpot: ['Jackpot', 'ATAC'], 'RME Amnesty': ['Main Avenue', 'RME Amnesty'], RPND: ['RPND']
    };
    Object.keys(sources).forEach(function (area) {
      if (!sources[area].some(function (source) { return report.areaTotals[source] != null; })) delete matches[area];
    });
    if (report.areaTotals['Transfer Out'] === 0) {
      if (matches['Transfer Out Dock'] == null) matches['Transfer Out Dock'] = 0;
      if (matches.EOL == null) matches.EOL = 0;
    }
    var areas = Object.keys(matches);
    if (!areas.length) return false;
    if (!preserveCountConfig || !existing) sheet.config.counts = Math.max(4, sheet.config.counts, Number(slot));
    areas.forEach(function (area) {
      if (!sheet.areas[area]) sheet.areas[area] = {};
      var old = sheet.areas[area][slot];
      if (old === null || old === undefined || old === '') sheet.areas[area][slot] = matches[area];
    });
    if (!sheet.historyReports) sheet.historyReports = {};
    sheet.historyReports[slot] = { areas: areas };
    saveCountTimes(sheet, slot, report, true);
    saveLocRows(date, code, slot, report, new Date().toISOString());
    /* @public-omit:start */
    integrityCapture(integrityFromReport(report, date, code, slot,
      report.completed === true || (report.completed !== false && !!report.auditTimestamp),
      report.auditTimestamp), 'count-portal');
    /* @public-omit:end */
    gSet(dayKey(date, code), sheet);
    if (settle(isCurrent)) return true;
    if (isCurrent) rebuildAll();
    refreshSavedDays();
    refreshAnalysisWhenVisible();
    return true;
  }

  async function pullHistory(selectedRange) {
    if (historyJob || readOnly) return;
    var range;
    if (!selectedRange) updateHistoryRange();
    try { range = selectedRange || historySelectionRange(); }
    catch (error) { updateHistoryStatus({}, 'error', error.message); return; }
    if (range.start > range.end) {
      updateHistoryStatus({}, 'complete', 'That period has not started yet. No future reports pulled.'); return;
    }
    var job = { start: range.start, end: range.end, checked: 0, saved: 0, cached: 0, missing: 0,
      total: (Math.round((Date.parse(range.end) - Date.parse(range.start)) / 86400000) + 1) *
        /* @public-omit:start */
        (range.integrity ? 2 * MAX_AUDIT : 8),
        /* @public-omit:end */
        // @public-insert 8,
      controller: new AbortController(), halt: new AbortController(), groups: [] };
    // Cancel stops requests in flight; so does the first failure, without counting as a cancel.
    job.controller.signal.addEventListener('abort', function () { job.halt.abort(); }, { once: true });
    if (range.locations) {
      job.total = 0;
      for (var totalDate = range.start; totalDate <= range.end; totalDate = isoAddDays(totalDate, 1)) {
        ['Days', 'Nights'].forEach(function (shift) {
          var info = findSheetFor(totalDate, shift);
          job.total += info ? slotTotalOf(info.data.config) : 4;
        });
      }
    }
    historyJob = job;
    /* @public-omit:start */
    if (!range.integrity) {
    /* @public-omit:end */
      standingsPeriod = range.period;
      standingsAnchor = range.anchor;
      buildShiftStandings();
    /* @public-omit:start */
    }
    /* @public-omit:end */
    updateHistoryStatus(job, 'running');
    var runner = historyRunner(job), signal = job.halt.signal, failure = null;
    function stopped() { return signal.aborted || readOnly; }

    /** Fetch one report and merge it; counts it as saved or unavailable. */
    function readReport(group, date, shift, n) {
      var url = reportUrl(date, shift, n);
      group.pending++;
      return runner.start(async function () {
        try {
          var doc = await historyFetchDoc(url, signal);
          if (stopped()) throw new Error('Cancelled');
          runner.widen();
          var report = doc && scrapePilesReport(doc, url);
          var valid = report && (report.integrityAreaRows.length || report.areaRows.some(function (row) {
            var value = row.adjusted !== null && row.adjusted !== undefined ? row.adjusted : row.total;
            return value !== null && value !== undefined && isFinite(value) && value >= 0;
          }));
          if (valid && mergeHistoryReport(date, shift, String(n), report, range.locations, job, group)) job.saved++;
          else job.missing++;
          job.checked++;
          historyTick(job);
        } finally {
          group.pending--;
          if (!stopped()) historyShiftDone(job, group);
        }
      });
    }

    async function readRange() {
      for (var date = range.start; date <= range.end; date = isoAddDays(date, 1)) {
        // Only green/completed reports on the current operational date are eligible.
        var currentLinks = null;
        if (date === range.today) {
          var landingDoc = await historyFetchDoc(landingUrl(), signal);
          if (!landingDoc) throw new Error('Could not read completed current counts. Refresh Count Portal, then retry.');
          currentLinks = await auditLinksFor(date, landingDoc);
          runner.widen();
        }
        // Plan both shifts first: what is saved already decides what is fetched.
        var plans = [], guesses = 0;
        for (var shiftIndex = 0; shiftIndex < 2; shiftIndex++) {
          var shift = shiftIndex ? 'Nights' : 'Days';
          // The saved state is read once per shift.
          var old = findSheetFor(date, shift), code = old ? old.code : codeFor(date, shift);
          /* @public-omit:start */
          var countLimit = range.integrity ? MAX_AUDIT : (range.locations && old) ? slotTotalOf(old.data.config) : 4;
          /* @public-omit:end */
          // @public-insert var countLimit = (range.locations && old) ? slotTotalOf(old.data.config) : 4;
          // SOS and EOS saved before count times were kept are read once more for their times.
          var timesEos = old ? Number(historyEosSlot(old).slot) : countLimit;
          // Location detail is kept for the SOS, the configured EOS and, past blank reports, the EOS in use.
          var eosSlot = range.locations && old ? timesEos : countLimit;
          /* @public-omit:start */
          var audits = range.integrity && old ? integrityAuditsFor(date, code) : [];
          /* @public-omit:end */
          var locs = range.locations && old ? loadLocStore(date, code) : {};
          var plan = { shift: shift, steps: [], group: { date: date, codes: {}, pending: 0, closed: false } };
          job.groups.push(plan.group);
          plans.push(plan);
          for (var n = 1; n <= countLimit; n++) {
            var slot = String(n), step = 'fetch';
            if (currentLinks && !currentLinks.some(function (link) {
              return link.key === date + '|' + shift + '|' + slot && link.completed;
            })) step = 'missing';
            else if (historyHasColumn(old && old.data, slot) &&
              ((n !== 1 && n !== timesEos) || countTimesOf(old.data, slot)) &&
              /* @public-omit:start */
              (!range.integrity || audits.some(function (audit) {
                return audit.auditNumber === slot && !integrityAuditIssues(audit, true).length;
              })) &&
              /* @public-omit:end */
              !(range.locations && (n === 1 || n === countLimit || n === eosSlot) &&
              !(locs[slot] && locs[slot].detailVersion === 2))) step = 'cached';
            // A fifth or sixth count, or a gap in a shift already saved, is often not on the site at all.
            else if (n > 4 || old) guesses++;
            plan.steps.push(step);
          }
        }
        // One look at the date's report list is cheaper than asking for reports that are not there.
        var listed = guesses > 1 && !currentLinks ? await listedReports(date, signal) : null;
        if (listed) runner.widen();
        for (var planIndex = 0; planIndex < plans.length; planIndex++) {
          var current = plans[planIndex];
          for (var number = 1; number <= current.steps.length; number++) {
            if (job.controller.signal.aborted || readOnly) throw new Error('Cancelled');
            var todo = current.steps[number - 1];
            if (todo === 'fetch' && listed && !listed[current.shift + '|' + number]) todo = 'missing';
            if (todo === 'fetch') { await readReport(current.group, date, current.shift, number); continue; }
            if (todo === 'cached') job.cached++; else job.missing++;
            job.checked++;
            historyTick(job);
          }
          current.group.closed = true;
          historyShiftDone(job, current.group);
        }
      }
    }

    try { await readRange(); } catch (error) { failure = error; job.halt.abort(); }
    try { await runner.finish(); } catch (error) { failure = failure || error; }
    try {
      var cancelled = job.controller.signal.aborted || readOnly;
      if (!failure) {
        updateHistoryStatus(job, 'complete', 'Complete · ' + job.start + ' → ' + job.end + ' · ' +
          job.saved + ' saved · ' + job.cached + ' reused · ' + job.missing + ' unavailable / not completed.');
      } else {
        updateHistoryStatus(job, cancelled ? 'cancelled' : 'error', (cancelled ? 'Cancelled.' : failure.message) +
          ' Kept ' + job.saved + ' saved counts. ' + job.checked + '/' + job.total + ' checked.');
      }
    } finally {
      historyJob = null;
      syncDiscrepancyPullState();
      /* @public-omit:start */
      // A stopped pull leaves some shifts part-read; their handoffs still reflect what was saved.
      job.groups.forEach(function (group) {
        Object.keys(group.codes).forEach(function (code) { integrityRebuildAround(group.date, code); });
      });
      /* @public-omit:end */
      job.dirty = true;
      historyRepaint(job, true);
    }
  }

  function pullStandingsPeriod(period) {
    if (historyJob || readOnly) return;
    var date = $('standingsDate').value, month = $('standingsMonth').value, range;
    try {
      if (period === 'month') {
        range = historyRange(month, 1);
        if (validCalendarDate(date) && date.slice(0, 7) === month) range.anchor = date;
      } else {
        if (!validCalendarDate(date)) throw new Error('Select a valid date within the week.');
        var week = standingsRange(date, 'week');
        if (date.slice(0, 7) !== month || $('standingsWeek').value !== week.start) {
          throw new Error('Choose a date in the selected week.');
        }
        var today = defaultDateShift().date;
        range = { start: week.start, end: [week.end, today].sort()[0], today: today,
          period: 'week', anchor: date };
      }
    } catch (error) { updateHistoryStatus({}, 'error', error.message); return; }
    return pullHistory(range);
  }

  /* @public-omit:start */
  function pullIntegrityPeriod() {
    if (historyJob || readOnly) return;
    var anchor = $('integrityReviewDate').value;
    if (!validCalendarDate(anchor)) {
      $('integrityPullStatus').textContent = 'Choose a valid date before pulling reports.';
      $('integrityPullStatus').dataset.state = 'error';
      return;
    }
    var period = $('integrityReviewPeriod').value;
    var selection = integrityReviewData([], anchor, period, 'all', 'either');
    var today = defaultDateShift().date;
    var end = [selection.end, today].sort()[0];
    if (selection.start > end) {
      $('integrityPullStatus').textContent = 'That period has not started yet.';
      $('integrityPullStatus').dataset.state = 'complete';
      return;
    }
    return pullHistory({ start: selection.start, end: end, today: today,
      period: period, anchor: anchor, integrity: true });
  }

  /* @public-omit:end */

  function latestCountSummary() {
    var totals = {}, any = {}, ids = slotIds();
    ids.forEach(function (s) { totals[s] = 0; any[s] = false; });
    activeAreas().forEach(function (area) {
      ids.forEach(function (s) {
        var n = val(area, s);
        if (n !== null) { totals[s] += n; any[s] = true; }
      });
    });
    var filled = ids.filter(function (s) { return any[s]; });
    if (!filled.length) return null;
    var latest = filled[filled.length - 1];
    var previous = filled.length > 1 ? filled[filled.length - 2] : null;
    return {
      latest: totals[latest],
      latestLabel: slotLabel(latest),
      previous: previous === null ? null : totals[previous],
      previousLabel: previous === null ? '' : slotLabel(previous),
      delta: previous === null ? null : totals[latest] - totals[previous]
    };
  }

  function setLivePullState(state, detail) {
    var button = $('livePull');
    if (!button) return;
    button.setAttribute('data-state', state);
    button.disabled = state === 'pulling';
    button.innerHTML = state === 'pulling' ? '&hellip; Pulling' :
      (state === 'ok' ? '&#10003; Live' : (state === 'warn' ? '! Retry' : '&#8635; Pull live'));
    button.title = detail || 'Pull current shift counts live';
  }

  function pullLiveNow() {
    if (readOnly) return Promise.resolve(false);
    setLivePullState('pulling', 'Reading current shift counts from count-portal…');
    // A background check may be mid-read: let it finish, then read live as asked.
    if (pulling && pullInFlight) return pullInFlight.then(pullLiveNow);
    return pullFromSite({}).then(function (ok) {
      if (!ok) {
        setLivePullState('warn', 'No live counts were found. Click to try again.');
        return false;
      }
      var summary = latestCountSummary();
      var detail = 'Updated ' + new Date().toLocaleTimeString();
      if (summary) {
        detail += ' · ' + summary.latestLabel + ' ' + fmt(summary.latest);
        if (summary.delta !== null) {
          detail += ' · ' + summary.previousLabel + ' → ' + summary.latestLabel + ' ' +
            (summary.delta > 0 ? '+' : '') + fmt(summary.delta);
        }
      }
      setLivePullState('ok', detail);
      return true;
    });
  }

  function pullHint(msg, cls) {
    var el = $('pullHint');
    if (!el) return;
    el.className = 'note pull-hint' + (cls ? ' ' + cls : '');
    el.textContent = msg;
  }
  function setPullDot(on) {
    var d = $('pullDot');
    if (d) { d.classList.toggle('on', !!on); d.classList.toggle('off', !on); }
  }

  /**
   * Apply one scraped report into a column of the given sheet. With `later`, the caller
   * rebuilds the handoffs itself, once, after applying several reports.
   */
  function applyReportToSheet(sheet, date, code, data, slot, later) {
    if (readOnly) return null;
    if (!data.areaRows.length && data.integrityAreaRows.length) {
      saveCountTimes(sheet, slot, data, data.completed === true);
      /* @public-omit:start */
      integrityCapture(integrityFromReport(data, date, code, slot, data.completed === true,
        data.auditTimestamp), 'count-portal');
      if (!later) integritySyncAround(date, code);
      /* @public-omit:end */
      return null;
    }
    var res = condenseReport(data);
    if (!Object.keys(res.matches).length) return null;
    // Replace the whole column so the sheet matches the site exactly — no stale
    // areas left behind from an earlier pull.
    Object.keys(sheet.areas || {}).forEach(function (a) {
      if (sheet.areas[a]) delete sheet.areas[a][slot];
      if (sheet.areas[a] && !Object.keys(sheet.areas[a]).length) delete sheet.areas[a];
    });
    Object.keys(res.matches).forEach(function (a) {
      if (!sheet.areas[a]) sheet.areas[a] = {};
      sheet.areas[a][slot] = res.matches[a];
    });
    saveCountTimes(sheet, slot, data, data.completed === true);
    saveLocRows(date, code, slot, data, new Date().toISOString());
    /* @public-omit:start */
    integrityCapture(integrityFromReport(data, date, code, slot, data.completed === true,
      data.auditTimestamp), 'count-portal');
    if (!later) integritySyncAround(date, code);
    /* @public-omit:end */
    var tracked = Object.keys(res.matches).reduce(function (s, a) { return s + res.matches[a]; }, 0);
    return {
      slot: slot,
      label: slotLabelOf(sheet.config, slot) + ' · #' + slot,
      total: res.pageTotal != null ? res.pageTotal : tracked
    };
  }

  /**
   * Fetch counts for any date + shift straight off count-portal and write them into
   * that sheet. Resolves to { applied, maxOnSite, sawDate }.
   *
   * `only` limits it to one slot; `allSlots` probes #1..MAX_AUDIT regardless of
   * how many columns the sheet is configured for (used for neighbouring shifts,
   * whose layout we do not control). `light` is the recurring background check: it
   * reads the newest finished count and anything not saved yet, and re-reads the
   * other finished counts only every FULL_READ_MS.
   *
   * NB: the sheet object is mutated by every report and saved once at the
   * end — never reload it part-way or only the last column survives.
   */
  var fullReadAt = {};
  function pullSheetFromSite(date, code, opts) {
    opts = opts || {};
    if (readOnly) return Promise.resolve({ applied: [], maxOnSite: 0, sawDate: false });
    var wantShift = dayNightOf(code);
    var isCurrent = (date === curDate && code === curCode);
    var sheet = isCurrent ? dayData : normalizeSheet(gGet(dayKey(date, code), null), code);
    var slots;
    if (opts.only) slots = [Number(opts.only)];
    else if (opts.allSlots) {
      slots = [];
      for (var i = 1; i <= MAX_AUDIT; i++) slots.push(i);
    } else {
      slots = sheetSlots(sheet).map(Number).filter(function (n) { return n <= MAX_AUDIT; });
    }

    return fetchLanding(opts.quiet && !opts.light).then(function (doc) {
      return auditLinksFor(date, doc);
    }).then(function (links) {
      var have = {};
      links.forEach(function (l) {
        var pp = l.key.split('|');
        if (pp[0] === date && pp[1] === wantShift) have[pp[2]] = l;
      });
      var sawDate = links.some(function (l) { return l.key.split('|')[0] === date; });
      // Only finished counts count towards "you need more columns".
      var maxOnSite = Object.keys(have).filter(function (n) {
        return have[n].completed;
      }).map(Number).reduce(function (a, b) { return Math.max(a, b); }, 0);

      // Background polls only touch counts the site marks complete. A manual
      // pull also probes the red ones, in case a count finished but the page
      // has not re-coloured it yet.
      var targets = slots.filter(function (n) {
        var l = have[String(n)];
        return l && (l.completed || !opts.quiet);
      });
      setPullDot(links.length > 0);
      var id = date + '~' + code, full = !opts.only;
      if (opts.light && performance.now() - (fullReadAt[id] || -FULL_READ_MS) < FULL_READ_MS) {
        // Finished counts rarely change: between full reads, skip the ones already saved as finished.
        var finished = {};
        /* @public-omit:start */
        integrityAuditsFor(date, code).forEach(function (audit) {
          if (audit.completed === true) finished[audit.auditNumber] = true;
        });
        /* @public-omit:end */
        targets = targets.filter(function (n) {
          var slot = String(n);
          return n === maxOnSite || !have[slot].completed || !finished[slot] ||
            !Object.keys(sheet.areas).some(function (area) {
              var value = sheet.areas[area][slot];
              return value !== null && value !== undefined && value !== '';
            });
        });
        full = false;
      }
      if (!targets.length) return { applied: [], maxOnSite: maxOnSite, sawDate: sawDate };

      var applied = [], read = false;
      return Promise.all(targets.map(function (n) {
        var url = reportUrl(date, wantShift, n);
        return fetchDoc(url).then(function (rdoc) {
          var data = scrapePilesReport(rdoc, url);
          data.completed = have[String(n)].completed;
          if (!data.areaRows.length && data.totalPiles === null) return;
          // The open sheet may have been switched while we were fetching.
          if (isCurrent && (curDate !== date || curCode !== code)) return;
          var r = applyReportToSheet(sheet, date, code, data, String(n), true);
          if (r) r.completed = data.completed === true;
          read = true;
          if (r) applied.push(r);
        }).catch(function (e) { full = false; log('count #' + n + ': ' + e.message); });
      })).then(function () {
        applied.sort(function (x, y) { return Number(x.slot) - Number(y.slot); });
        /* @public-omit:start */
        if (read && !readOnly) integritySyncAround(date, code);
        /* @public-omit:end */
        if (full) fullReadAt[id] = performance.now();
        if (applied.length) {
          if (isCurrent && curDate === date && curCode === code) {
            saveDay();
          } else {
            // A neighbouring sheet: grow its layout to fit whatever the site
            // had, then store it without going through the open sheet.
            ensureCapacity(sheet);
            gSet(dayKey(date, code), sheet);
          }
          if (isCurrent && curDate === date && curCode === code) slackAnnounce(date, code, sheet, applied); /* @public-omit-line */
        }
        return { applied: applied, maxOnSite: maxOnSite, sawDate: sawDate };
      });
    });
  }

  /** Pull the open sheet and refresh the UI. */
  function pullFromSite(opts) {
    opts = opts || {};
    if (pulling || readOnly) return Promise.resolve(false);
    pulling = true;
    var date = curDate, code = curCode, wantShift = dayNightOf(code);
    if (!opts.quiet) pullHint('Reading counts off the site\u2026');

    pullInFlight = pullSheetFromSite(date, code, opts).then(function (res) {
      pulling = false;
      if (curDate !== date || curCode !== code) return false;
      if (!res.applied.length) {
        pullHint(res.sawDate
          ? 'No ' + wantShift + ' counts for ' + date + ' on the site yet.'
          : 'No counts for ' + date + ' on the Reporting screen. Check the Date above.', 'warn');
        return false;
      }
      syncConfigControls();
      rebuildPullSlot();
      buildTable();
      var room = slotTotalOf(dayData.config);
      pullHint('Pulled \u2192 ' + res.applied.map(function (x) {
        return x.label + ' ' + fmt(x.total);
      }).join(' \u00b7 ') + ' \u00b7 ' + new Date().toLocaleTimeString() +
        (res.maxOnSite > room
          ? ' \u00b7 count #' + res.maxOnSite + ' has no column — raise Counts to ' + res.maxOnSite + '.'
          : ''), 'ok');
      return true;
    }).catch(function (e) {
      pulling = false;
      setPullDot(false);
      pullHint('Could not read the site: ' + e.message + '. Are you still signed in to count-portal?', 'warn');
      return false;
    });
    return pullInFlight;
  }

  /**
   * Fetch the shift before and the shift after the open one, so the handoff has
   * something to line up against. Past dates are no longer listed on today's
   * Reporting screen, so read their latest completed report by URL instead.
   */
  // Past shifts whose last count was read since the page loaded; a finished shift does not change.
  var pastEdgeRead = {};
  function pullPastNeighbourEdge(date, code) {
    var id = date + '~' + code;
    if (pastEdgeRead[id]) return Promise.resolve({ applied: [pastEdgeRead[id]] });
    var signal = new AbortController().signal;
    var shift = dayNightOf(code);
    var slot = MAX_AUDIT;
    function trySlot() {
      if (slot < 1) return Promise.resolve({ applied: [] });
      var currentSlot = String(slot--);
      var url = reportUrl(date, shift, currentSlot);
      return historyFetchDoc(url, signal).then(function (doc) {
        var report = doc && scrapePilesReport(doc, url);
        var valid = report && (report.integrityAreaRows.length || report.areaRows.some(function (row) {
          var value = row.adjusted !== null && row.adjusted !== undefined ? row.adjusted : row.total;
          return value !== null && value !== undefined && isFinite(value) && value > 0;
        }));
        if (valid && mergeHistoryReport(date, shift, currentSlot, report)) {
          pastEdgeRead[id] = currentSlot;
          return { applied: [currentSlot] };
        }
        return trySlot();
      });
    }
    // Start at the last count the site lists for that shift rather than at the highest possible one.
    return listedReports(date, signal).then(function (listed) {
      if (listed) {
        while (slot > 1 && !listed[shift + '|' + slot]) slot--;
        if (!listed[shift + '|' + slot]) return { applied: [] };
      }
      return trySlot();
    });
  }

  // Opening the panel and choosing its sheet both ask for the neighbours; one read serves both.
  var neighboursInFlight = null;
  function pullNeighbours(opts) {
    opts = opts || {};
    if (readOnly || !curDate) return Promise.resolve(false);
    var date = curDate, code = curCode, id = date + '~' + code;
    if (opts.quiet && neighboursInFlight && neighboursInFlight.id === id) return neighboursInFlight.read;
    var p = prevShiftOf(date, code), nx = nextShiftOf(date, code);
    var jobs = [
      { date: p.date, code: codeFor(p.date, p.dayNight) },
      { date: nx.date, code: codeFor(nx.date, nx.dayNight) }
    ];
    if (!opts.quiet) pullHint('Reading the shifts either side\u2026');

    var got = 0, today = defaultDateShift().date;
    var read = Promise.all(jobs.map(function (j) {
      var fetchNeighbour = j.date < today
        ? pullPastNeighbourEdge(j.date, j.code)
        : pullSheetFromSite(j.date, j.code, { allSlots: true, quiet: true });
      return fetchNeighbour
        .then(function (r) { if (r.applied.length) got++; })
        .catch(function (e) { log('neighbour ' + j.code + ' ' + j.date + ': ' + e.message); });
    })).then(function () {
      if (curDate !== date || curCode !== code) return false;
      refreshSavedDays();
      recompute();
      if (!opts.quiet) {
        pullHint(got
          ? 'Shift handoff updated from ' + got + ' neighbouring shift' + (got === 1 ? '' : 's') +
            ' \u00b7 ' + new Date().toLocaleTimeString()
          : 'Neither neighbouring shift has counts on the site yet.', got ? 'ok' : 'warn');
      }
      return got > 0;
    });
    var mine = neighboursInFlight = { id: id, read: read };
    function clear() { if (neighboursInFlight === mine) neighboursInFlight = null; }
    read.then(clear, clear);
    return read;
  }

  function rebuildPullSlot() {
    var sel = $('pullSlot');
    if (!sel) return;
    var prev = sel.value;
    sel.innerHTML = slotIds().map(function (s) {
      return '<option value="' + s + '">' + esc(slotLabel(s)) + ' (#' + s + ')</option>';
    }).join('');
    if (prev && slotIds().indexOf(prev) !== -1) sel.value = prev;
  }

  /* ==================== saved sheets / status ==================== */
  function savedSheets() {
    if (readOnly) {
      return (roSheets || []).map(function (s) { return s.date + '~' + s.shift; }).sort().reverse();
    }
    var out = [], seen = {};
    gKeys().forEach(function (k) {
      if (!k || k.indexOf(PREFIX) !== 0) return;
      var rest = k.slice(PREFIX.length);
      if (rest.indexOf('~') === -1) return;
      var d = gGet(k, {});
      if (!d || !d.areas || !Object.keys(d.areas).length) return;
      var parts = rest.split('~'), id = parts[0] + '~' + parts[1];
      if (seen[id]) return;
      seen[id] = true;
      out.push(id);
    });
    return out.sort().reverse();
  }
  function refreshSavedDays() {
    var sel = $('savedDays');
    if (!sel) return;
    var sheets = savedSheets(), curId = curDate + '~' + curCode;
    var h = '<option value="">' + (readOnly ? 'Shared sheets' : 'Saved sheets') +
            ' (' + sheets.length + ')&hellip;</option>';
    sheets.forEach(function (id) {
      var p = id.split('~');
      h += '<option value="' + esc(id) + '"' + (id === curId ? ' selected' : '') + '>' +
           esc(p[0]) + ' · ' + esc(SHIFT_LABEL[p[1]] || p[1]) + '</option>';
    });
    sel.innerHTML = h;
  }
  function updateStatus() {
    var el = $('dayStatus');
    if (!el) return;
    if (readOnly) { el.textContent = 'Read-only — this is someone else’s snapshot.'; return; }
    if (Object.keys(unsaved).length) {
      el.textContent = 'Not saved — Tampermonkey could not store the last change. Export a snapshot before closing.';
      return;
    }
    var n = activeAreas().length;
    el.textContent = n ? 'Saved ✓ (' + n + ' area' + (n === 1 ? '' : 's') + ' with entries)'
                       : 'Blank sheet — pull the counts, or type them in.';
  }
  /** Selects a site in the Site list, adding it when it is a saved or shared label outside SITES. */
  function showSite(site) {
    var listed = SITES.slice();
    site = String(site || '').trim() || listed[0] || 'Site';
    if (listed.indexOf(site) === -1) listed.push(site);
    $('cfgSite').innerHTML = listed.map(function (name) { return '<option>' + esc(name) + '</option>'; }).join('');
    $('cfgSite').value = site;
  }
  function updateBrand() {
    var site = ($('cfgSite').value || '').trim();
    $('brandTitle').textContent = (site ? site + ' — ' : '') + 'PILES — BY DAY';
    $('brandSub').textContent = (SHIFT_LABEL[curCode] || curCode) + ' · ' + (curDate || '') +
      ' · build v' + BUILD + ' · made by Jonathan Roa';
  }
  function rebuildAll() {
    syncConfigControls();
    rebuildPullSlot();
    buildTable();
  }
  function setSheet(date, code) {
    curDate = date;
    if (code) curCode = code;
    $('dayDate').value = date;
    $('shiftCode').value = curCode;
    loadDay();
    rebuildAll();
    refreshSavedDays();
    updateStatus();
    updateBrand();
    // The new sheet has different neighbours; fetch them in the background.
    if (panelOpen && !readOnly && $('autoPull') && $('autoPull').checked) {
      pullFromSite({ quiet: true });
      pullNeighbours({ quiet: true });
    }
  }
  function removeArea(a) {
    if (!confirm('Remove area "' + a + '"? Numbers already saved under it stay on their sheets but stop showing.')) return;
    gSet(K_CUSTOM, customAreas().filter(function (x) { return x !== a; }));
    buildTable();
  }
  function defaultDateShift() {
    var ct = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }));
    var minute = ct.getHours() * 60 + ct.getMinutes(), night;
    if (minute < DAY_START) { ct.setDate(ct.getDate() - 1); night = true; } else night = minute >= NIGHT_START;
    var iso = ct.getFullYear() + '-' + String(ct.getMonth() + 1).padStart(2, '0') + '-' +
              String(ct.getDate()).padStart(2, '0');
    return { date: iso, code: crewHalfFor(iso) + (night ? 'N' : 'D') };
  }

  function syncLiveShift() {
    if (!panelOpen || readOnly || !curDate) return;
    var live = defaultDateShift();
    var wasFollowing = !lastLiveShift ||
      (curDate === lastLiveShift.date && curCode === lastLiveShift.code);
    lastLiveShift = live;
    if (wasFollowing && (curDate !== live.date || curCode !== live.code)) {
      setSheet(live.date, live.code);
      if ($('autoPull') && !$('autoPull').checked) pullNeighbours({ quiet: true });
    }
  }

  /* @public-omit:start */
  /* ==================== Slack posting ====================
     Posts each finished count of the LIVE shift to Slack: through a Slack webhook when one
     is set (an Incoming Webhook, or a Workflow Builder "From a webhook" trigger with a text
     variable named "text"; the payload is { "text": "<mrkdwn>" }), otherwise through the
     local Orcha sender. C1 (SOS) posts the shift handoff only — the previous shift's EOS vs
     this SOS, so Nights -> Days and Days -> Nights are both covered. C2 onward post the
     count itself. Each count is announced once per sheet (sheet.slack.sent). */
  var SLACK_MAX_AGE_MS = 3 * 3600000; // a count that finished longer ago than this is not announced
  var SLACK_HANDOFF_TRIES = 10;       // polls to wait for the previous shift's sheet before giving up
  var slackBusy = false;

  // The URL at the top of the file wins; the Tampermonkey menu is the fallback.
  function slackUrl() { return String(SLACK_WEBHOOK || gGet(K_SLACK_URL, '') || '').trim(); }
  function slackUrlOk(u) { return /^https:\/\/hooks\.slack\.com\/\S+$/.test(u || ''); }
  // Workflow Builder webhooks; an Incoming Webhook is /services/.
  function slackIsWorkflowUrl(u) { return /^https:\/\/hooks\.slack\.com\/(triggers|workflows)\//.test(u || ''); }
  /**
   * The post split into plain-text variables for a Workflow Builder webhook, which shows a
   * variable as typed: it does not read *bold* or ``` fences inside one. Each fenced block
   * becomes a table variable and the bold line above it that table's title; the rest, bold
   * marks dropped, is the summary. The workflow's message step adds the Bold and Code block
   * formatting back (see the setup notes at the top of the script).
   */
  function slackWorkflowVars(text) {
    function unbold(line) { return line.replace(/\*([^*\n]+)\*/g, '$1'); }
    var lines = String(text).split('\n'), loose = [], blocks = [], heading = null;
    for (var i = 1; i < lines.length; i++) {
      var line = lines[i];
      if (line === '```') {
        var j = lines.indexOf('```', i + 1);
        if (j < 0) j = lines.length;
        blocks.push({ title: heading || '', body: lines.slice(i + 1, j).join('\n') });
        heading = null;
        i = j;
        continue;
      }
      if (heading !== null) { loose.push(heading); heading = null; }
      if (/^\*[^*]+\*/.test(line)) heading = unbold(line); // a table title when a block follows
      else if (line.trim()) loose.push(unbold(line));
    }
    if (heading !== null) loose.push(heading);
    var pile = blocks[0] || { title: '', body: '' }, areas = blocks[1];
    return {
      title: unbold(lines[0] || ''),
      summary: loose.join('\n'),
      pile_title: pile.title,
      pile_count: pile.body,
      // Never send an empty table: the workflow would draw an empty code block.
      areas_title: areas ? areas.title : 'AREAS',
      areas: areas ? areas.body : 'No pallet, cart, tote or case counts for this count.',
      text: text
    };
  }
  /** 'webhook' when a webhook URL is set, else 'orcha' when the sender key is, else ''. */
  function slackRoute() { return slackUrlOk(slackUrl()) ? 'webhook' : (PILES_SENDER_KEY ? 'orcha' : ''); }
  function slackEnabled() {
    return SLACK_POST === true && !!slackRoute() && gGet(K_SLACK_ON, true) === true;
  }
  function pilesSenderRequest(method, route, body) {
    return new Promise(function (resolve, reject) {
      if (!PILES_SENDER_KEY) { reject(new Error('No sender key. Paste PILES_SENDER_KEY near the top of the script, save, reload.')); return; }
      GM_xmlhttpRequest({method: method, url: PILES_SENDER_URL + route, timeout: 15000,
        headers: {'Content-Type':'application/json', 'X-Piles-Key':PILES_SENDER_KEY},
        data: body ? JSON.stringify(body) : undefined,
        onload: function (r) {
          var result;
          try { result = JSON.parse(r.responseText); } catch(e) { reject(new Error('Invalid local sender response')); return; }
          if (r.status < 200 || r.status >= 300) { reject(new Error(result.error || 'Local sender HTTP ' + r.status)); return; }
          resolve(result);
        },
        onerror: function () { reject(new Error('Local sender unavailable. Run Start PS Piles Sender.cmd from Downloads.')); },
        ontimeout: function () { reject(new Error('Local sender timed out. Check sender status before retrying.')); }
      });
    });
  }
  /**
   * One webhook post. Slack cannot tell a repeat from a new post, so each message keeps a
   * record here: once Slack confirms it, it is not sent again unless forced, and one whose
   * outcome is unknown (timed out, or the page closed mid-send) is never resent on its own.
   */
  function slackWebhookPost(text, force) {
    var key = NS + 'webhook-request-' + encodeURIComponent(text.split('\n')[0]);
    var old = gGet(key, null);
    if (!force && old && old.text === text) {
      if (old.state === 'sent') return Promise.resolve(true);
      if (old.state === 'unknown' || old.state === 'pending') {
        return Promise.reject(new Error('An earlier webhook post of this message was not confirmed. ' +
          'Check Slack; it is not resent automatically. "Slack re-send latest" sends it again.'));
      }
    }
    var request = { text: text, state: 'pending', at: new Date().toISOString() };
    function mark(state) { request.state = state; gSet(key, request); }
    mark('pending');
    return new Promise(function (resolve, reject) {
      GM_xmlhttpRequest({ method: 'POST', url: slackUrl(), timeout: 15000,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(slackIsWorkflowUrl(slackUrl()) ? slackWorkflowVars(text) : { text: text }),
        onload: function (r) {
          if (r.status >= 200 && r.status < 300) { mark('sent'); resolve(true); return; }
          mark('failed');
          reject(new Error('Slack webhook HTTP ' + r.status + (r.responseText ? ': ' + String(r.responseText).slice(0, 120) : '')));
        },
        onerror: function () {
          mark('failed');
          reject(new Error('Could not reach the Slack webhook. Check the URL, and that Tampermonkey allows hooks.slack.com.'));
        },
        ontimeout: function () {
          mark('unknown');
          reject(new Error('Slack webhook timed out. Check Slack; it is not resent automatically.'));
        }
      });
    });
  }
  // Orcha: pending and uncertain requests retain the same id: never retry an unknown send as a new post.
  function slackPost(text, force) {
    var route = slackRoute();
    if (route === 'webhook') return slackWebhookPost(text, force);
    if (!route) return Promise.reject(new Error('Slack posting is not set up. Paste SLACK_WEBHOOK (or PILES_SENDER_KEY) near the top of the script, save, reload.'));
    var key = NS + 'sender-request-' + encodeURIComponent(text.split('\n')[0]);
    var old = gGet(key, null), request;
    if (old && old.text === text && (!force || old.state !== 'sent')) request = old;
    else request = {id: 'piles-' + Date.now() + '-' + Math.random().toString(36).slice(2), text: text, state:'pending'};
    gSet(key, request);
    return pilesSenderRequest('POST', '/jobs', {id:request.id, text:request.text}).then(function (job) {
      return new Promise(function (resolve,reject) {
        function inspect(j) {
          if (j.state === 'sent') { request.state='sent'; gSet(key,request); resolve(true); return; }
          if (j.state === 'unknown') { request.state='unknown'; gSet(key,request); reject(new Error('Delivery not confirmed. Check Slack and sender logs; not automatically resent.')); return; }
          setTimeout(function () { pilesSenderRequest('GET','/jobs/'+encodeURIComponent(request.id))
            .then(inspect, reject); }, 3000);
        }
        inspect(job);
      });
    });
  }

  function slackSite() { return gGet(K_SITE, '') || SITES[0] || ''; }
  function slackShiftTitle(date, code) { return [slackSite(), shiftName(code), date].filter(Boolean).join(' · '); }
  function slackRouteName() {
    var route = slackRoute();
    if (route === 'webhook') return slackIsWorkflowUrl(slackUrl()) ? 'your Slack workflow webhook' : 'your Slack webhook';
    return route === 'orcha' ? 'the Orcha sender' : '';
  }
  function slackTestPost() {
    return slackPost(slackSampleText(), true).then(function () {
      alert('Sent the Slack test post through ' + slackRouteName() + '. Check the channel.');
    }, function (e) { alert('Slack test post failed: ' + e.message); });
  }
  /* The Slack test link: the Piles page with #ps-piles-slack-test. Opening it asks first,
     then sends the test post the same way counts go (webhook or Orcha). */
  var SLACK_TEST_HASH = 'ps-piles-slack-test';
  function slackTestLink() { return location.origin + pilesBase() + '#' + SLACK_TEST_HASH; }
  function slackTestFromLink() {
    if (!new RegExp('[#&]' + SLACK_TEST_HASH + '(?:&|$)').test(location.hash || '')) return;
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    setTimeout(function () {
      var via = slackRouteName();
      if (!via) {
        alert('PS Piles test link: Slack posting is not set up on this computer. ' +
          'Set a webhook with "PS Piles: Slack webhook URL" in the Tampermonkey menu, then open the link again.');
        return;
      }
      if (confirm('PS Piles: send a Slack test post through ' + via + '?\n\nIt posts a sample 3rd count titled TEST.')) slackTestPost();
    }, 400);
  }

  /** Pallets/carts per condensed area for one sheet + slot (the grey line under each count). */
  function containerDetailsFor(date, code, slot) {
    var store = gGet(locKey(date, code), {}) || {}, entry = store[String(slot)];
    if (!entry || !entry.hasContainerCounts || !entry.rows) return null;
    var grouped = groupRowsByCondensedArea(entry.rows), out = {};
    Object.keys(grouped).forEach(function (area) { out[area] = areaTotals(grouped[area]); });
    return out;
  }
  function prevFilledSlot(sheet, slot) {
    for (var n = Number(slot) - 1; n >= 1; n--) if (sheetColumn(sheet, String(n))) return String(n);
    return null;
  }

  /* Slack message format v2 (2026-11-25). Same layout as the approved 2026-11-24 post:
     bold title, Total line, what moved, then PILE COUNT and AREAS AT <label> in code blocks.
     Fixed up:
       · Numbers are right-aligned, so the digits line up down each column.
       · Change and Trend are one column ("-450 🟢"): one less column to scroll on a phone.
       · What moved is two lines, Cleared then Grew, biggest first, not a dot per area.
       · AREAS cells keep their dot ("10 (+6) 🔴"), and the columns stay lined up: Slack
         draws an emoji about two cells wide in a code block (2.16 measured on Windows), so
         the padding counts each dot as two. Counting it as one pushed every | after it over.
       · The AREAS table drops a container column (Totes, say) that is empty for every area.
       · No legend line: the Cleared / Grew lines already say what each colour means.
     Associate names are never included. */
  function slackSigned(d) { return d === null || d === undefined ? '' : (d > 0 ? '+' : '') + fmt(d); }
  function slackDot(d) { return d === null || d === undefined ? '' : (d > 0 ? '🔴' : (d < 0 ? '🟢' : '⚪')); }
  function slackWords(d) { return d === 0 ? 'no change' : (d > 0 ? 'up ' : 'down ') + fmt(Math.abs(d)); }
  function slackCell(v) { return v === null || v === undefined || v === '' || isNaN(Number(v)) ? '–' : fmt(v); }
  // Width of text in a Slack code block, in character cells: an emoji counts as two (Slack
  // draws it about 2.16 wide), an emoji variation selector or joiner as none, the rest as one.
  var SLACK_WIDE_RE = /\p{Extended_Pictographic}/u, SLACK_ZERO_RE = /[\uFE0F\u200D]/;
  function slackVisLen(s) {
    return Array.from(String(s)).reduce(function (n, ch) {
      return n + (SLACK_WIDE_RE.test(ch) ? 2 : (SLACK_ZERO_RE.test(ch) ? 0 : 1));
    }, 0);
  }
  function slackPad(s, n, right) {
    s = String(s);
    var fill = new Array(Math.max(0, n - slackVisLen(s)) + 1).join(' ');
    return right ? fill + s : s + fill;
  }
  /**
   * Pipe grid in a code fence. `align` has one letter per column, 'l' or 'r'; by default the
   * first column is left-aligned and the rest right. A `null` row draws the ----+---- rule.
   * A row one cell longer than `head` carries a trailing dot, written after the last column.
   */
  function slackGrid(head, rows, align) {
    var n = head.length;
    align = align || 'l' + new Array(n).join('r');
    var w = head.map(function (h, i) {
      return rows.reduce(function (m, r) { return r ? Math.max(m, slackVisLen(r[i])) : m; }, slackVisLen(h));
    });
    var dots = rows.some(function (r) { return r && r.length > n && r[n]; });
    function line(cells) {
      var text = cells.slice(0, n).map(function (c, i) { return slackPad(c, w[i], align[i] === 'r'); }).join(' | ');
      if (cells.length > n && cells[n]) text += ' ' + cells[n];
      return text.replace(/\s+$/, '');
    }
    var rule = w.map(function (x, i) {
      var extra = i === 0 ? 1 : (i === n - 1 ? (dots ? 4 : 1) : 2); // " | " either side; room for the dot
      return new Array(x + extra + 1).join('-');
    }).join('+');
    return ['```', line(head), rule].concat(rows.map(function (r) { return r ? line(r) : rule; })).concat(['```']);
  }
  /** What moved: a Cleared line and a Grew line, biggest move first. */
  function slackMovedLines(rows) {
    var moved = rows.filter(function (r) { return r.delta !== null && r.delta !== undefined && r.delta !== 0; })
      .sort(function (a, b) { return Math.abs(b.delta) - Math.abs(a.delta); });
    if (!moved.length) return ['⚪ No area moved'];
    function list(grew) {
      return moved.filter(function (r) { return (r.delta > 0) === grew; })
        .map(function (r) { return r.area + ' ' + slackSigned(r.delta); }).join(' · ');
    }
    var out = [], cleared = list(false), grew = list(true);
    if (cleared) out.push('🟢 Cleared: ' + cleared);
    if (grew) out.push('🔴 Grew: ' + grew);
    return out;
  }
  /** PILE COUNT: one row per area, a rule, then Total. `cols` are the count columns' labels. */
  function slackPileGrid(cols, rows, totals, withChange) {
    var head = ['Area'].concat(cols);
    function cells(label, values, d) {
      var r = [label].concat(values.map(slackCell));
      return withChange ? r.concat([slackSigned(d), slackDot(d)]) : r;
    }
    if (withChange) head.push('Change');
    var body = rows.map(function (r) { return cells(r.area, r.values, r.delta); });
    return ['', '*PILE COUNT*'].concat(slackGrid(head,
      body.concat([null, cells('Total', totals.values, totals.delta)])));
  }
  /**
   * AREAS AT <label>: pallets / carts / totes / cases per area, with the change since the
   * previous count in brackets and a dot: 🔴 grew, 🟢 cleared. Within a column the counts
   * are right-aligned and the brackets and dots line up after them. Areas and columns with
   * nothing in them are left out.
   */
  var SLACK_KINDS = [['pallets', 'Pallets'], ['carts', 'Carts'], ['totes', 'Totes'], ['cases', 'Cases']];
  function slackContainerGrid(title, sub, containers, prevContainers, areas) {
    function num(o, a, k) { return Number(((o && o[a]) || {})[k]) || 0; }
    var shown = areas.filter(function (a) {
      return SLACK_KINDS.some(function (k) { return num(containers, a, k[0]) || num(prevContainers, a, k[0]); });
    });
    var kinds = SLACK_KINDS.filter(function (k) {
      return shown.some(function (a) { return num(containers, a, k[0]) || num(prevContainers, a, k[0]); });
    });
    if (!shown.length) return [];
    var cols = kinds.map(function (k) {
      var parts = shown.map(function (a) {
        var cur = num(containers, a, k[0]), d = prevContainers ? cur - num(prevContainers, a, k[0]) : 0;
        if (cur === 0 && d === 0) return null;
        return { n: fmt(cur), d: d ? '(' + slackSigned(d) + ')' : '', dot: d ? slackDot(d) : '' };
      });
      var nw = 0, dw = 0;
      parts.forEach(function (p) { if (p) { nw = Math.max(nw, slackVisLen(p.n)); dw = Math.max(dw, slackVisLen(p.d)); } });
      return parts.map(function (p) {
        if (!p) return '';
        var cell = slackPad(p.n, nw, true);
        return p.dot ? cell + ' ' + slackPad(p.d, dw) + ' ' + p.dot : cell;
      });
    });
    var body = shown.map(function (a, i) { return [a].concat(cols.map(function (c) { return c[i]; })); });
    return ['', '*' + title.toUpperCase() + '*' + (sub ? ' (' + sub + ')' : '')]
      .concat(slackGrid(['Area'].concat(kinds.map(function (k) { return k[1]; })), body,
        new Array(kinds.length + 2).join('l')));
  }

  /** One count: every count of the shift so far, change vs the previous one, containers. */
  function slackCountText(date, code, sheet, slot) {
    var col = sheetColumn(sheet, slot);
    if (!col) return null;
    var slots = sheetSlots(sheet).filter(function (s) { return Number(s) <= Number(slot) && sheetColumn(sheet, s); });
    var prevSlot = slots.length > 1 ? slots[slots.length - 2] : null;
    var prev = prevSlot ? sheetColumn(sheet, prevSlot) : null;
    var first = sheetColumn(sheet, slots[0]);
    function lbl(s) { return slotLabelOf(sheet.config, s); }
    var label = lbl(slot), prevLabel = prevSlot ? lbl(prevSlot) : null;
    var areas = DEFAULT_AREAS.filter(function (a) { return col.areas[a] !== undefined; });
    Object.keys(col.areas).sort().forEach(function (a) { if (areas.indexOf(a) === -1) areas.push(a); });
    var rows = areas.map(function (a) {
      return {
        area: a,
        values: slots.map(function (s) { return sheet.areas[a] ? sheet.areas[a][s] : null; }),
        delta: prev && prev.areas[a] !== undefined ? col.areas[a] - prev.areas[a] : null
      };
    });
    var lines = ['*' + slackSite() + ' Piles · ' + shiftName(code) + ' · ' + label + ' count (C' + slot + ') · ' + date + '*'];
    var total = 'Total *' + fmt(col.total) + '*';
    if (prev) {
      total += ' (' + slackWords(col.total - prev.total) + ' since ' + prevLabel;
      if (slots.length > 2) total += ' · ' + slackWords(col.total - first.total) + ' since ' + lbl(slots[0]);
      total += ')';
    }
    lines.push(total);
    if (prev) lines = lines.concat(slackMovedLines(rows));
    lines = lines.concat(slackPileGrid(slots.map(lbl), rows, {
      values: slots.map(function (s) { return sheetColumn(sheet, s).total; }),
      delta: prev ? col.total - prev.total : null
    }, !!prev));
    lines = lines.concat(slackContainerGrid('Areas at ' + label, prev ? 'change since ' + prevLabel : '',
      containerDetailsFor(date, code, slot) || {}, prevSlot ? (containerDetailsFor(date, code, prevSlot) || {}) : null, areas));
    return lines.join('\n');
  }

  /** Shift handoff: previous shift's last count vs this shift's first. */
  function slackHandoffText(h) {
    var fromName = shiftName(h.fromShift.code), toName = shiftName(h.toShift.code);
    var fromCol = dayNightOf(h.fromShift.code) + ' ' + h.from.label, toCol = dayNightOf(h.toShift.code) + ' ' + h.to.label;
    var lines = ['*' + slackSite() + ' Piles · Shift handoff: ' + fromName + ' → ' + toName + ' · ' + h.toShift.date + '*'];
    lines.push('Piles *' + slackWords(h.delta) + '* between ' + fromCol + ' (' + fmt(h.from.total) + ') and ' +
      toCol + ' (' + fmt(h.to.total) + ')' + (h.gap ? ' · ' + h.gap + ' apart' : ''));
    lines = lines.concat(slackMovedLines(h.rows));
    lines = lines.concat(slackPileGrid([fromCol, toCol], h.rows.map(function (r) {
      return { area: r.area, values: [r.from, r.to], delta: r.delta };
    }), { values: [h.from.total, h.to.total], delta: h.delta }, true));
    var toC = containerDetailsFor(h.toShift.date, h.toShift.code, h.to.slot) || {};
    var fromC = containerDetailsFor(h.fromShift.date, h.fromShift.code, h.from.slot) || null;
    lines = lines.concat(slackContainerGrid('Areas at ' + toCol, 'change since ' + fromCol,
      toC, fromC, h.rows.map(function (r) { return r.area; })));
    return lines.join('\n');
  }

  /**
   * The Slack test post: a sample 3rd count (FH Nights 2026-11-24, as posted that night),
   * titled TEST, so the whole layout shows without waiting for a real count.
   */
  function slackSampleText() {
    var piles = { 'Transfer Out Dock': [225, 245, 275], EOL: [750, 1050, 1200], 'Inbound Dock': [2745, 2700, 2575],
      Jackpot: [1800, 1500, 1350], 'RME Amnesty': [150, 150, 150], RPND: [1010, 900, 850], Sort: [2065, 2055, 1605] };
    var was = { 'Transfer Out Dock': { carts: 3, cases: 4 }, EOL: { pallets: 7 }, 'Inbound Dock': { pallets: 15, carts: 6 },
      Jackpot: { pallets: 9, carts: 2 }, RPND: { pallets: 6 }, Sort: { pallets: 5, carts: 16, totes: 4, cases: 13 } };
    var now = { 'Transfer Out Dock': { carts: 3, cases: 10 }, EOL: { pallets: 8 }, 'Inbound Dock': { pallets: 15, carts: 4, cases: 5 },
      Jackpot: { pallets: 8, carts: 2 }, RPND: { pallets: 5, totes: 10 }, Sort: { pallets: 5, carts: 11, totes: 0, cases: 6 } };
    var areas = Object.keys(piles);
    var rows = areas.map(function (a) { return { area: a, values: piles[a], delta: piles[a][2] - piles[a][1] }; });
    var totals = [0, 1, 2].map(function (i) { return areas.reduce(function (n, a) { return n + piles[a][i]; }, 0); });
    return ['*' + slackSite() + ' Piles · TEST · FH Nights · 3rd count (C3) · 2026-11-24*',
      'Test post from PS Piles ' + BUILD + ' at ' + new Date().toLocaleTimeString() + '. Sample numbers, not a live count.',
      'Total *' + fmt(totals[2]) + '* (' + slackWords(totals[2] - totals[1]) + ' since 2nd · ' +
        slackWords(totals[2] - totals[0]) + ' since SOS)']
      .concat(slackMovedLines(rows))
      .concat(slackPileGrid(['SOS', '2nd', '3rd'], rows, { values: totals, delta: totals[2] - totals[1] }, true))
      .concat(slackContainerGrid('Areas at 3rd', 'change since 2nd', now, was, areas))
      .join('\n');
  }

  // Slack C1 handoff uses completed C4 -> completed C1 only. Never substitute C2/C3.
  function slackC1Handoff() {
    if (!curDate || readOnly) return null;
    var previous = prevShiftOf(curDate, curCode);
    var fromInfo = findSheetFor(previous.date, previous.dayNight);
    if (!fromInfo) return null;
    var toInfo = {date:curDate, code:curCode, data:dayData};
    function endpoint(info, slot, label) {
      var verified = integrityAuditsFor(info.date, info.code).some(function (a) {
        return Number(a.auditNumber) === Number(slot) && a.completed === true;
      });
      var column = sheetColumn(info.data, slot);
      if (!verified || !column) return null;
      return {slot:slot, label:label, areas:column.areas, total:column.total,
        times:countTimesOf(info.data,slot)};
    }
    var from = endpoint(fromInfo,'4','EOS'), to = endpoint(toInfo,'1','SOS');
    if (!from || !to) return null;
    var areas = DEFAULT_AREAS.filter(function (a) {return from.areas[a] !== undefined || to.areas[a] !== undefined;});
    Object.keys(from.areas).concat(Object.keys(to.areas)).forEach(function(a){if(areas.indexOf(a) < 0) areas.push(a);});
    var rows = areas.map(function(a){
      var f=from.areas[a],t=to.areas[a];
      return {area:a,from:f === undefined ? null : f,to:t === undefined ? null : t,
        delta:f === undefined || t === undefined ? null : t-f};
    });
    return {fromShift:fromInfo,toShift:toInfo,from:from,to:to,rows:rows,delta:to.total-from.total,
      gap:from.times && to.times ? gapText(from.times.end,to.times.end) : ''};
  }

  function slackState(sheet) {
    if (!sheet.slack) sheet.slack = { sent: {}, handoff: null, handoffTries: 0 };
    if (!sheet.slack.sent) sheet.slack.sent = {};
    return sheet.slack;
  }
  function slackIsLive(date, code) { var live = defaultDateShift(); return live.date === date && live.code === code; }
  function countFinishedAt(sheet, slot) {
    var t = countTimesOf(sheet, slot);
    return t && t.end && isFinite(Date.parse(t.end)) ? Date.parse(t.end) : null;
  }

  /**
   * Called after a pull saves the open sheet. Each finished count is handled once, in slot
   * order: C1 (SOS) posts the handoff from the previous shift; C2 onward post the count.
   */
  function slackAnnounce(date, code, sheet, applied) {
    if (readOnly || !slackEnabled() || !slackIsLive(date, code)) return;
    var st = slackState(sheet), queue = [], now = Date.now(), changed = false;
    (applied || []).forEach(function (r) {
      if (!r.completed || st.sent[r.slot]) return;
      var done = countFinishedAt(sheet, r.slot);
      if (done !== null && now - done > SLACK_MAX_AGE_MS) { st.sent[r.slot] = 'skipped-stale'; changed = true; return; }
      if (queue.indexOf(r.slot) === -1) queue.push(r.slot);
    });
    queue.sort(function (a, b) { return Number(a) - Number(b); });
    var c1Posted = st.sent['1'] && st.sent['1'] !== 'skipped-stale' && st.sent['1'] !== 'skipped-enabled';
    var wantHandoff = (c1Posted || queue.indexOf('1') !== -1) && !st.handoff;
    if (changed) gSet(dayKey(date, code), sheet);
    if (!queue.length && !wantHandoff) return;
    if (slackBusy) return;
    slackBusy = true;
    var chain = Promise.resolve();
    queue.forEach(function (slot) {
      chain = chain.then(function () {
        if (slot === '1') {
          // SOS: the handoff below carries the numbers; no separate count message.
          st.sent[slot] = new Date().toISOString();
          gSet(dayKey(date, code), sheet);
          return;
        }
        var text = slackCountText(date, code, sheet, slot);
        if (!text) return;
        return slackPost(text).then(function () {
          st.sent[slot] = new Date().toISOString();
          gSet(dayKey(date, code), sheet);
          log('Slack: posted C' + slot);
        });
      });
    });
    if (wantHandoff) {
      chain = chain.then(function () {
        if (curDate !== date || curCode !== code) return null;
        var h = slackC1Handoff();
        if (h) return h;
        // The previous shift's sheet may not be on this computer yet — fetch it and look again.
        return pullNeighbours({ quiet: true }).then(function () {
          return (curDate === date && curCode === code) ? slackC1Handoff() : null;
        });
      }).then(function (h) {
        if (!h) {
          st.handoffTries = (st.handoffTries || 0) + 1;
          gSet(dayKey(date, code), sheet);
          log('Slack: handoff not available yet (try ' + st.handoffTries + ')');
          return;
        }
        return slackPost(slackHandoffText(h)).then(function () {
          st.handoff = new Date().toISOString();
          gSet(dayKey(date, code), sheet);
          log('Slack: posted handoff');
        });
      });
    }
    chain.then(function () { slackBusy = false; }, function (e) { slackBusy = false; log('Slack: ' + e.message); });
  }

  // Copy for pasting into Slack by hand: the fence makes Slack render it as a code block.
  // The message already carries its own ``` fences and *bold*; paste into Slack as-is.
  // (Slack renders it on send when Preferences > Advanced > "Format messages with markup" is on.)
  function slackClip(build, what) {
    var text = build();
    if (!text) { alert('Nothing to copy.'); return; }
    try { GM_setClipboard(text); } catch (e) { alert('Could not copy: ' + e.message); return; }
    alert('Copied ' + what + '. Click the Slack message box, Ctrl+V, Enter.');
  }
  function slackRegisterMenu() {
    try {
      GM_registerMenuCommand('PS Piles: Copy latest count for Slack', function () {
        if (!curDate || readOnly) { alert('Open a live sheet first.'); return; }
        var slots = sheetSlots(dayData).filter(function (s) { return sheetColumn(dayData, s); });
        if (!slots.length) { alert('No counts on this sheet yet.'); return; }
        var slot = slots[slots.length - 1];
        var handoff = slot === '1' ? slackC1Handoff() : null;
        if (slot === '1' && !handoff) { alert('Pull shift handoff first; previous shift data is missing.'); return; }
        slackClip(function () { return slot === '1' ? slackHandoffText(handoff) : slackCountText(curDate, curCode, dayData, slot); },
          slotLabelOf(dayData.config, slot) + ' count (C' + slot + ')');
      });
      GM_registerMenuCommand('PS Piles: Copy shift handoff for Slack', function () {
        if (!curDate || readOnly) { alert('Open a live sheet first.'); return; }
        var h = slackC1Handoff();
        if (!h) { alert('No handoff yet: the previous shift EOS or this shift SOS is not on this computer. Click "Pull shift handoff" in the panel, then try again.'); return; }
        slackClip(function () { return slackHandoffText(h); }, 'the shift handoff');
      });
      GM_registerMenuCommand('PS Piles: Automatic Slack posting on/off', function () {
        var on = !gGet(K_SLACK_ON, true); gSet(K_SLACK_ON,on);
        alert('Automatic Slack posting '+(on?'ON':'OFF')+'. Manual re-send and copy still work.');
      });
      GM_registerMenuCommand('PS Piles: Slack webhook URL', function () {
        if (SLACK_WEBHOOK) { alert('SLACK_WEBHOOK is set near the top of the script, and it wins over this menu. Edit it there.'); return; }
        var cur = String(gGet(K_SLACK_URL, '') || '');
        var u = prompt('Slack webhook URL (https://hooks.slack.com/...).\nPosts then show under the app or workflow\'s name instead of going through Orcha.\nLeave blank to go back to the Orcha sender.', cur);
        if (u === null) return;
        u = u.trim();
        if (u && !slackUrlOk(u)) { alert('That is not a Slack webhook URL. It starts with https://hooks.slack.com/'); return; }
        gSet(K_SLACK_URL, u);
        alert(u ? 'Saved. Slack posts now go to the webhook. Try "PS Piles: Slack test post".' : 'Cleared. Slack posts go through the Orcha sender again.');
      });
      GM_registerMenuCommand('PS Piles: Sender status', function () {
        var route = slackRoute();
        if (route === 'webhook') {
          alert('Posting through the Slack webhook (' + slackUrl().replace(/^(https:\/\/hooks\.slack\.com\/\w+\/).*$/, '$1…') + ').' +
            (slackEnabled() ? '' : ' Automatic posting is OFF.'));
          return;
        }
        if (!route) { alert('Slack posting is not set up: no webhook URL and no Orcha sender key.'); return; }
        pilesSenderRequest('GET','/health').then(function(r){alert('Local Orcha sender is running. Destination: #jonavmore-test-channel.');},function(e){alert(e.message);});
      });
      GM_registerMenuCommand('PS Piles: Slack test post', function () {
        if (!slackRouteName()) { alert('Slack posting is not set up: no webhook URL and no Orcha sender key.'); return; }
        slackTestPost();
      });
      GM_registerMenuCommand('PS Piles: Copy Slack test link', function () {
        var link = slackTestLink();
        try { GM_setClipboard(link); } catch (e) {}
        alert('Copied the Slack test link:\n' + link + '\n\nOpen it any time to send a test post. PS Piles asks before it sends.');
      });
      GM_registerMenuCommand('PS Piles: Slack re-send latest', function () {
        if (!curDate || readOnly) { alert('Open a live sheet first.'); return; }
        var slots = sheetSlots(dayData).filter(function (s) { return sheetColumn(dayData, s); });
        if (!slots.length) { alert('No counts on this sheet yet.'); return; }
        var slot = slots[slots.length - 1];
        var h = slot === '1' ? slackC1Handoff() : null;
        if (slot === '1' && !h) { alert('C1 is the only count so far and the previous shift EOS is not on this computer yet, so there is no handoff to send.'); return; }
        var text = slot === '1' ? slackHandoffText(h) : slackCountText(curDate, curCode, dayData, slot);
        slackPost(text, true)
          .then(function () { alert('Re-sent ' + (slot === '1' ? 'the handoff (C1)' : 'C' + slot) + '.'); },
                function (e) { alert('Slack post failed: ' + e.message); });
      });
    } catch (e) { log('Slack menu: ' + e.message); }
  }
  /* @public-omit:end */

  /* ==================== snapshot share ==================== */
  var SNAP_APP = 'byday-tm', SNAP_V = 1;

  function sheetPayload(date, code, withLocs) {
    var d = readOnly ? roSheetFor(date, code) : gGet(dayKey(date, code), null);
    if (!d || !d.areas || !Object.keys(d.areas).length) return null;
    var out = {
      date: date,
      shift: code,
      config: d.config || defaultConfig(code),
      areas: d.areas,
      opsPlan: normalizeOpsPlan(d.opsPlan),
      discrepancyReviews: d.discrepancyReviews || {}
    };
    if (d.countTimes && Object.keys(d.countTimes).length) out.countTimes = d.countTimes;
    if (withLocs) {
      var locs = readOnly ? (d.locRows || null) : gGet(locKey(date, code), null);
      if (locs && Object.keys(locs).length) out.locRows = locs;
    }
    return out;
  }
  function buildSnapshot(ids, withLocs) {
    var sheets = [];
    ids.forEach(function (id) {
      var p = id.split('~');
      var s = sheetPayload(p[0], p[1], withLocs);
      if (s) sheets.push(s);
    });
    var included = {};
    ids.forEach(function (id) { included[id] = true; });
    /* @public-omit:start */
    var auditRecords = withLocs ? integrityAuditList().filter(function (record) {
      var audit = integrityCurrentAudit(record);
      return audit && included[audit.date + '~' + audit.shift];
    }) : [];
    var handoffRecords = withLocs ? integrityRecordList().filter(function (record) {
      var next = nextShiftOf(record.date, record.outgoingShift);
      return included[record.handoffId] || included[next.date + '~' + codeFor(next.date, next.dayNight)];
    }) : [];
    /* @public-omit:end */
    return {
      app: SNAP_APP, v: SNAP_V, exportedAt: new Date().toISOString(),
      site: ($('cfgSite').value || '').trim(), by: ($('cfgWho').value || '').trim(),
      sheets: sheets
      /* @public-omit:start */
      , integrityAudits: auditRecords, integrityHandoffs: handoffRecords
      /* @public-omit:end */
    };
  }
  function snapName(snap) {
    var site = snap.site ? snap.site + '-' : '';
    return snap.sheets.length === 1
      ? 'byday-' + site + snap.sheets[0].date + '-' + snap.sheets[0].shift + '.json'
      : 'byday-' + site + 'all-' + new Date().toISOString().slice(0, 10) + '.json';
  }
  function downloadSnapshot(snap, name) {
    var blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }
  function shareStatus(msg, cls) {
    var el = $('shareStatus');
    if (!el) return;
    el.className = 'share-status' + (cls ? ' ' + cls : '');
    el.textContent = msg;
  }
  function b64encode(str) {
    return btoa(String.fromCharCode.apply(null, new TextEncoder().encode(str)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64decode(b64) {
    var s = b64.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  function validSnapshot(o) {
    return o && o.app === SNAP_APP && Array.isArray(o.sheets) && o.sheets.length > 0;
  }

  function mergeSnapshot(snap) {
    var n = 0;
    snap.sheets.forEach(function (s) {
      if (!s.date || !s.shift || !s.areas) return;
      var code = SHIFT_CODES.indexOf(s.shift) !== -1 ? s.shift
               : (/night/i.test(s.shift) ? 'FHN' : 'FHD');
      var key = dayKey(s.date, code);
      var existing = gGet(key, null);
      var incomingPlan = normalizeOpsPlan(s.opsPlan);
      var mergedPlan = incomingPlan.target ? incomingPlan : normalizeOpsPlan(existing && existing.opsPlan);
      var merged = existing && existing.areas
        ? { config: s.config || existing.config, areas: existing.areas,
            opsPlan: mergedPlan }
        : { config: s.config || defaultConfig(code), areas: {}, opsPlan: mergedPlan };
      merged.discrepancyReviews = Object.assign({}, (existing && existing.discrepancyReviews) || {}, s.discrepancyReviews || {});
      var mergedTimes = Object.assign({}, (existing && existing.countTimes) || {}, s.countTimes || {});
      if (Object.keys(mergedTimes).length) merged.countTimes = mergedTimes;
      // Incoming numbers win per area + count; anything only we have is kept.
      Object.keys(s.areas).forEach(function (a) {
        merged.areas[a] = merged.areas[a] || {};
        Object.keys(s.areas[a]).forEach(function (slot) { merged.areas[a][slot] = s.areas[a][slot]; });
      });
      var known = DEFAULT_AREAS.concat(customAreas());
      var adds = Object.keys(s.areas).filter(function (a) { return known.indexOf(a) === -1; });
      if (adds.length) gSet(K_CUSTOM, customAreas().concat(adds));
      gSet(key, merged);
      if (s.locRows && Object.keys(s.locRows).length) {
        var lk = locKey(s.date, code), locs = gGet(lk, {});
        Object.keys(s.locRows).forEach(function (slot) { locs[slot] = s.locRows[slot]; });
        gSet(lk, locs);
      }
      n++;
    });
    /* @public-omit:start */
    (Array.isArray(snap.integrityAudits) ? snap.integrityAudits : []).forEach(function (incoming) {
      if (!incoming.auditId || !Array.isArray(incoming.revisions)) return;
      var key = integrityAuditKey(incoming.auditId), local = gGet(key, null);
      if (!local) { gSet(key, incoming); return; }
      var seen = {};
      local.revisions.forEach(function (revision) { seen[JSON.stringify(revision)] = true; });
      incoming.revisions.forEach(function (revision) {
        var signature = JSON.stringify(revision);
        if (!seen[signature]) { local.revisions.push(revision); seen[signature] = true; }
      });
      local.revisions.sort(function (a, b) { return Date.parse(a.capturedAt) - Date.parse(b.capturedAt); });
      local.updatedAt = new Date().toISOString();
      gSet(key, local);
    });
    (Array.isArray(snap.integrityHandoffs) ? snap.integrityHandoffs : []).forEach(function (incoming) {
      if (!incoming.handoffId || !Array.isArray(incoming.events)) return;
      var key = integrityHandoffKey(incoming.handoffId), local = gGet(key, null);
      if (!local) { gSet(key, incoming); return; }
      var eventIds = {};
      local.events.forEach(function (event) { eventIds[event.eventId] = true; });
      incoming.events.forEach(function (event) {
        if (!eventIds[event.eventId]) { local.events.push(event); eventIds[event.eventId] = true; }
      });
      gSet(key, local);
    });
    /* @public-omit:end */
    return n;
  }

  /* @public-omit:start */
  function integrityRefreshImported(snap) {
    if (readOnly) return;
    (Array.isArray(snap.integrityAudits) ? snap.integrityAudits : []).forEach(function (record) {
      var audit = integrityCurrentAudit(record);
      if (audit && SHIFT_CODES.indexOf(audit.shift) !== -1) integritySyncAround(audit.date, audit.shift);
    });
  }

  /* @public-omit:end */

  function enterReadOnly(snap) {
    if (historyJob) historyJob.controller.abort();
    readOnly = true;
    roSheets = snap.sheets;
    /* @public-omit:start */
    roIntegrityAudits = Array.isArray(snap.integrityAudits) ? snap.integrityAudits : [];
    roIntegrityHandoffs = Array.isArray(snap.integrityHandoffs) ? snap.integrityHandoffs : [];
    /* @public-omit:end */
    $('wrap').classList.add('readonly');
    var who = snap.by ? ' from <b>' + esc(snap.by) + '</b>' : '';
    var when = snap.exportedAt ? new Date(snap.exportedAt).toLocaleString() : 'unknown time';
    var b = $('roBanner');
    b.hidden = false;
    b.innerHTML = '<span>👁 <b>Read-only shared view</b>' + who + ' · ' +
      snap.sheets.length + ' sheet' + (snap.sheets.length === 1 ? '' : 's') +
      ' · exported ' + esc(when) + '</span>' +
      '<button type="button" class="btn" id="roMerge">Merge into my sheets</button>' +
      '<button type="button" class="btn" id="roExit">Back to my sheets</button>';
    $('roMerge').addEventListener('click', function () {
      var n = mergeSnapshot(snap);
      exitReadOnly();
      /* @public-omit:start */
      integrityRefreshImported(snap);
      /* @public-omit:end */
      shareStatus('Merged ' + n + ' sheet' + (n === 1 ? '' : 's') + ' into your sheets ✓', 'ok');
    });
    $('roExit').addEventListener('click', exitReadOnly);
    if (snap.site) showSite(snap.site);
    setSheet(snap.sheets[0].date, snap.sheets[0].shift);
  }
  function exitReadOnly() {
    readOnly = false;
    roSheets = null;
    /* @public-omit:start */
    roIntegrityAudits = null;
    roIntegrityHandoffs = null;
    /* @public-omit:end */
    $('wrap').classList.remove('readonly');
    $('roBanner').hidden = true;
    if (/[#&]bydaytm=/.test(location.hash)) {
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    }
    showSite(gGet(K_SITE, ''));
    var ds = defaultDateShift();
    setSheet(ds.date, ds.code);
  }
  function handleSnapshot(snap, label) {
    if (!validSnapshot(snap)) { shareStatus('That is not a By Day snapshot.', 'bad'); return; }
    label = label || 'snapshot';
    var msg = 'Loaded ' + snap.sheets.length + ' sheet' + (snap.sheets.length === 1 ? '' : 's') +
      ' from ' + label + '.\n\nOK  = view read-only (your own sheets stay untouched)\n' +
      'Cancel = merge it into your own sheets now';
    if (confirm(msg)) {
      enterReadOnly(snap);
      shareStatus('Viewing ' + label + ' read-only.', 'ok');
    } else {
      var n = mergeSnapshot(snap);
      if (readOnly) exitReadOnly();
      else { loadDay(); rebuildAll(); refreshSavedDays(); updateStatus(); }
      /* @public-omit:start */
      integrityRefreshImported(snap);
      /* @public-omit:end */
      shareStatus('Merged ' + n + ' sheet' + (n === 1 ? '' : 's') + ' ✓', 'ok');
    }
  }
  function readSnapshotFile(file) {
    if (!file) return;
    var fr = new FileReader();
    fr.onload = function () {
      var snap;
      try { snap = JSON.parse(String(fr.result)); }
      catch (e) { shareStatus('Could not read that file — is it the .json snapshot?', 'bad'); return; }
      handleSnapshot(snap, file.name);
    };
    fr.onerror = function () { shareStatus('Could not read that file.', 'bad'); };
    fr.readAsText(file);
  }

  /* ==================== wiring ==================== */
  var wired = false;
  function wirePanel() {
    if (wired) return;
    wired = true;

    applyTheme(gGet(K_THEME, 'system'));
    applyPage(gGet(K_PAGE, 'counts'), false);
    applyCountsCollapsed(gGet(K_COUNTS_COLLAPSED, false), false);
    applyOpsPlannerCollapsed(gGet(K_OPS_COLLAPSED, true), false);
    applyMinimizedState(gGet(K_MINIMIZED, false));
    applyWindowPosition(gGet(K_POSITION, null));
    wireWindowMovement();
    wireWindowResize();

    $('shiftCode').innerHTML = SHIFT_CODES.map(function (c) {
      return '<option value="' + c + '">' + SHIFT_LABEL[c] + '</option>';
    }).join('');

    $('closePanel').addEventListener('click', closePanel);
    $('minimizePanel').addEventListener('click', toggleMinimized);
    $('themeToggle').addEventListener('click', cycleTheme);
    wirePaletteMenu();
    Array.prototype.forEach.call(root.querySelectorAll('.expand-toggle'), function (button) {
      button.addEventListener('click', toggleCountsCollapsed);
    });
    $('compactOverview').addEventListener('click', function (event) {
      if (event.target.closest('#compactDetailToggle')) { toggleCompactDetailFull(); return; }
      var button = event.target.closest('.compact-row');
      if (button) toggleCompactArea(button);
    });
    if ($('twoOpenToggle')) $('twoOpenToggle').addEventListener('click', toggleTwoOpen);
    $('dayTable').addEventListener('click', function (event) {
      if (event.target.closest('.loc-empty-toggle')) {
        locDetailShowEmpty = !locDetailShowEmpty;
        renderAreaLocationDetail();
        keepWindowOnscreen();
        return;
      }
      var button = event.target.closest('.area-open');
      if (button) toggleTableArea(button.getAttribute('data-area'));
    });
    $('opsPlannerToggle').addEventListener('click', toggleOpsPlanner);
    Array.prototype.forEach.call(root.querySelectorAll('#pageTabs button[data-page]'), function (button) {
      button.addEventListener('click', function () { applyPage(button.getAttribute('data-page')); });
    });

  /* @public-omit:start */
    $('integrityPage').addEventListener('click', function (event) {
      var button = event.target.closest('[data-integrity-handoff]');
      if (button) { integritySelectedId = button.getAttribute('data-integrity-handoff'); buildIntegrity(); }
      button = event.target.closest('[data-audit]');
      if (button) integrityTimelineDetail(button.getAttribute('data-audit'));
    });
    ['integrityReviewPeriod', 'integrityReviewDate', 'integrityReviewShift', 'integrityReviewRole'].forEach(function (id) {
      $(id).addEventListener('change', integrityBuildExplorer);
    });
    $('integrityPullPeriod').addEventListener('click', pullIntegrityPeriod);
    $('integrityTimeline').addEventListener('change', function (event) {
      if (event.target.id === 'integrityTimelineArea') integrityBuildTimeline();
    });
    $('integrityCorrectionAudit').addEventListener('change', integrityFillCorrection);
    $('integrityCorrectionArea').addEventListener('change', integrityFillCorrection);
    $('integrityAddEvent').addEventListener('click', function () {
      if (readOnly) return;
      var key = integrityHandoffKey(integritySelectedId), record = gGet(key, null);
      var type = $('integrityEventType').value, area = $('integrityEventArea').value;
      var toArea = $('integrityEventToArea').value;
      var amount = Number($('integrityEventAmount').value), when = integrityInputTime($('integrityEventTime').value);
      var owner = $('integrityEventOwner').value.trim(), notes = $('integrityEventNotes').value.trim();
      var transfer = ['AREA_TRANSFER', 'CONSOLIDATED', 'RECLASSIFIED'].indexOf(type) !== -1;
      var positiveType = ['DOWNSTACK_ADDED', 'INBOUND_GENERATED', 'PROCESSED', 'TRANSFERRED_OUT',
        'AREA_TRANSFER', 'CONSOLIDATED', 'RECLASSIFIED'].indexOf(type) !== -1;
      var issue = !record || !record.outgoingTimestamp || !record.incomingTimestamp ? 'A valid handoff pair is required.' :
        !when || Date.parse(when) < Date.parse(record.outgoingTimestamp) ||
          Date.parse(when) > Date.parse(record.incomingTimestamp) ? 'Event time must be inside the handoff gap.' :
        !integrityArea(area) ? 'Choose a canonical area.' :
        !isFinite(amount) || !$('integrityEventAmount').value || amount === 0 ? 'Enter a nonzero amount.' :
        positiveType && amount < 0 ? 'Use a positive amount for this event type.' :
        transfer && (!integrityArea(toArea) || toArea === area || amount < 0) ? 'Choose a different destination and positive amount.' :
        !owner || !notes ? 'Owner and notes are required.' : '';
      if (issue) { $('integrityEventStatus').textContent = issue; return; }
      record.events.push({ eventId: new Date().toISOString() + '-' + Math.random().toString(36).slice(2, 8),
        timestamp: when, area: area, toArea: transfer ? toArea : null, amount: amount,
        eventType: type, owner: owner, notes: notes, source: $('integrityEventSource').value.trim(),
        createdAt: new Date().toISOString() });
      record.updatedAt = new Date().toISOString();
      gSet(key, record);
      integrityRebuildHandoff(record.date, record.outgoingShift);
      $('integrityEventStatus').textContent = 'Event recorded.';
      $('integrityEventAmount').value = '';
      $('integrityEventNotes').value = '';
      buildIntegrity();
    });
    $('integritySaveCorrection').addEventListener('click', function () {
      if (readOnly) return;
      var record = gGet(integrityAuditKey($('integrityCorrectionAudit').value), null);
      var prior = integrityCurrentAudit(record), area = $('integrityCorrectionArea').value;
      var raw = $('integrityCorrectionValue').value, value = Number(raw);
      var stamp = $('integrityCorrectionTime').value ? integrityInputTime($('integrityCorrectionTime').value) : prior && prior.timestamp;
      var owner = $('integrityCorrectionOwner').value.trim(), reason = $('integrityCorrectionReason').value.trim();
      if (!prior || !raw || !isFinite(value) || value < 0 || !stamp || !owner || !reason) {
        $('integrityCorrectionStatus').textContent = 'Choose an audit and enter a nonnegative count, valid Central time, owner, and reason.';
        return;
      }
      var revised = JSON.parse(JSON.stringify(prior));
      revised.areas[area] = value;
      revised.total = Object.keys(revised.areas).reduce(function (sum, name) { return sum + Number(revised.areas[name]); }, 0);
      revised.timestamp = stamp;
      revised.completed = $('integrityCorrectionComplete').checked;
      revised.issues = (revised.issues || []).filter(function (issue) {
        return issue !== 'Missing area: ' + area && issue !== 'Adjusted Total missing';
      });
      var before = record.revisions.length;
      integrityCapture(revised, owner, reason);
      if (gGet(integrityAuditKey(prior.auditId), null).revisions.length === before) {
        $('integrityCorrectionStatus').textContent = 'No change to record.'; return;
      }
      integritySyncAround(prior.date, prior.shift);
      $('integrityCorrectionStatus').textContent = 'Revision saved. Original audit retained.';
      $('integrityCorrectionReason').value = '';
      buildIntegrity();
    });
    $('integritySettings').addEventListener('click', function (event) {
      if (!event.target.closest('#integritySaveSettings') || readOnly) return;
      var settings = {}, valid = true;
      Array.prototype.forEach.call($('integritySettings').querySelectorAll('[data-setting]'), function (input) {
        var value = Number(input.value);
        if (!isFinite(value) || value <= 0) valid = false;
        settings[input.getAttribute('data-setting')] = value;
      });
      if (!valid || settings.minimumInterval >= settings.maximumInterval) return;
      gSet(INTEGRITY_SETTINGS_KEY, settings);
      integrityCurrentContexts();
      buildIntegrity();
    });
  /* @public-omit:end */
    $('discrepancyMonth').addEventListener('change', function () {
      var month = $('discrepancyMonth').value;
      if (!validCalendarDate(month + '-01')) return;
      var last = standingsRange(month + '-01', 'month').end;
      discrepancyAnchor = month + '-' + String(Math.min(Number(discrepancyAnchor.slice(8)), Number(last.slice(8)))).padStart(2, '0');
      discrepancyPeriod = 'month';
      buildDiscrepancies();
    });
    $('discrepancyDate').addEventListener('change', function () {
      if (!validCalendarDate($('discrepancyDate').value)) {
        $('discrepancyDate').value = discrepancyAnchor; return;
      }
      discrepancyAnchor = $('discrepancyDate').value;
      discrepancyPeriod = 'week';
      buildDiscrepancies();
    });
    $('discrepancyWeek').addEventListener('change', function () {
      var selected = $('discrepancyWeek').value, month = $('discrepancyMonth').value;
      if (selected === 'month') discrepancyPeriod = 'month';
      else {
        var week = standingsMonthWeeks(month).filter(function (item) { return item.start === selected; })[0];
        if (!week) return;
        discrepancyPeriod = 'week';
        // A first week that starts in the previous month still belongs to the month chosen.
        if (discrepancyAnchor < week.start || discrepancyAnchor > week.end) discrepancyAnchor = [week.start, month + '-01'].sort()[1];
      }
      buildDiscrepancies();
    });
    $('discrepancyEarlier').addEventListener('click', function () { stepDiscrepancyPeriod(-1); });
    $('discrepancyLater').addEventListener('click', function () { stepDiscrepancyPeriod(1); });
    $('pullDiscrepancies').addEventListener('click', function () { pullDiscrepancyPeriod('week'); });
    $('pullDiscrepancyMonth').addEventListener('click', function () { pullDiscrepancyPeriod('month'); });
    $('cancelDiscrepancies').addEventListener('click', function () { if (historyJob) historyJob.controller.abort(); });
    $('copyDiscrepancyRecap').addEventListener('click', copyDiscrepancyRecap);
    ['discrepancyShiftFilter', 'discrepancyOrder'].forEach(function (id) {
      $(id).addEventListener('change', function () { buildDiscrepancyLedger(discrepancyData); });
    });
    // Selecting a total filters the list to it; selecting it again shows every handoff.
    $('discrepancySummary').addEventListener('click', function (event) {
      var tile = event.target.closest('[data-audit-filter]');
      if (!tile) return;
      var filter = tile.getAttribute('data-audit-filter');
      discrepancyFilter = filter === discrepancyFilter ? 'all' : filter;
      buildDiscrepancyLedger(discrepancyData);
      $('discrepancySummary').querySelector('[data-audit-filter="' + filter + '"]').focus({ preventScroll: true });
    });
    $('discrepancyLedger').addEventListener('click', function (event) {
      var save = event.target.closest('.save-discrepancy'), summary = event.target.closest('summary'), sort = event.target.closest('.audit-sort');
      if (save) saveDiscrepancyExplanation(save);
      else if (summary) trackDiscrepancyOpen(summary);
      else if (sort) {
        // The Gap heading cycles highest to lowest, lowest to highest, then back to shift order.
        var current = sort.getAttribute('data-gap-order');
        $('discrepancyOrder').value = current === 'gap-desc' ? 'gap-asc' : (current === 'gap-asc' ? 'time' : 'gap-desc');
        buildDiscrepancyLedger(discrepancyData);
        $('discrepancyLedger').querySelector('.audit-sort').focus({ preventScroll: true });
      }
    });
    ['input', 'change'].forEach(function (type) { $('discrepancyLedger').addEventListener(type, trackDiscrepancyDraft); });
    $('discrepancyViews').addEventListener('click', function (event) {
      var tab = event.target.closest('.sub-tab');
      if (tab) applyDiscrepancyView(tab.getAttribute('data-view'));
    });
    $('discrepancyMonthlyTable').addEventListener('click', function (event) {
      var figure = event.target.closest('.monthly-cell');
      if (figure) openDiscrepancyMonth(figure.getAttribute('data-month'), figure.getAttribute('data-shift'));
    });
    $('pullDiscrepancyQuarter').addEventListener('click', pullDiscrepancyQuarter);
    $('cancelDiscrepancyQuarter').addEventListener('click', function () { if (historyJob) historyJob.controller.abort(); });
    $('discrepancyQuarterPick').addEventListener('change', function () {
      discrepancyQuarter = $('discrepancyQuarterPick').value;
      buildDiscrepancyQuarter();
    });
    $('discrepancyQuarterRank').addEventListener('click', function (event) {
      var handoff = event.target.closest('.quarter-biggest');
      if (handoff) openDiscrepancyMonth(handoff.getAttribute('data-record').slice(0, 7), handoff.getAttribute('data-shift'),
        handoff.getAttribute('data-record'));
    });
    $('standingsMonth').addEventListener('change', function () {
      var month = $('standingsMonth').value;
      if (!validCalendarDate(month + '-01')) return;
      var previous = validCalendarDate($('standingsDate').value) ? $('standingsDate').value : curDate;
      var last = standingsRange(month + '-01', 'month').end;
      standingsAnchor = month + '-' + String(Math.min(Number(previous.slice(8)), Number(last.slice(8)))).padStart(2, '0');
      buildShiftStandings();
    });
    $('standingsWeek').addEventListener('change', function () {
      var selected = $('standingsWeek').value, month = $('standingsMonth').value;
      if (selected === 'month') standingsPeriod = 'month';
      else {
        var week = standingsMonthWeeks(month).filter(function (item) { return item.start === selected; })[0];
        if (!week) return;
        var date = $('standingsDate').value;
        standingsPeriod = 'week';
        standingsAnchor = validCalendarDate(date) && date >= week.start && date <= week.end
          ? date : [week.start, month + '-01'].sort()[1];
      }
      buildShiftStandings();
    });
    $('pullStandingsWeek').addEventListener('click', function () { pullStandingsPeriod('week'); });
    $('pullStandingsMonth').addEventListener('click', function () { pullStandingsPeriod('month'); });
    var historyToday = centralTimeParts();
    $('historyMonth').value = historyToday.year + '-' + String(historyToday.month).padStart(2, '0');
    $('historyWeek').value = defaultDateShift().date;
    ['historyPreset', 'historyWeek', 'historyMonth'].forEach(function (id) {
      $(id).addEventListener('change', updateHistoryRange);
    });
    $('historyTools').addEventListener('toggle', updateHistoryRange);
    $('pullHistoryRange').addEventListener('click', function () { pullHistory(); });
    updateHistoryRange();
    $('cancelHistory').addEventListener('click', function () { if (historyJob) historyJob.controller.abort(); });
    $('standingsRankBy').addEventListener('change', function () {
      var selected = $('standingsRankBy').value;
      standingsRankBy = selected === 'generated' || selected === 'average' ? selected : 'total';
      buildShiftStandings();
    });
    $('shiftStandings').addEventListener('click', function (event) {
      var button = event.target.closest('.standing-open, .podium-member, .rank-crew-open');
      if (!button || button.disabled) return;
      openStandingsDetail(button.getAttribute('data-crew'));
    });
    $('rankShareMonth').addEventListener('change', function () {
      var selected = $('rankShareMonth').value;
      if (!validCalendarDate(selected + '-01')) return;
      rankShareMonth = selected;
      renderRankDashboard(standingsAnchor || curDate);
    });
    $('copyRankShare').addEventListener('click', function () {
      if (rankShareText) GM_setClipboard(rankShareText);
    });
    $('saveRankSharePng').addEventListener('click', saveRankSharePng);
    $('rankReturn').addEventListener('click', closeStandingsDetail);
    $('standingsDate').addEventListener('change', function () {
      if (!validCalendarDate($('standingsDate').value)) return;
      standingsAnchor = $('standingsDate').value;
      standingsPeriod = 'week';
      buildShiftStandings();
    });

    $('dayDate').addEventListener('change', function () {
      var date = $('dayDate').value;
      if (date) setSheet(date, crewHalfFor(date) + (isNightCode(curCode) ? 'N' : 'D'));
    });
    $('shiftCode').addEventListener('change', function () {
      if (!readOnly) gSet(K_SHIFT, $('shiftCode').value);
      setSheet(curDate, $('shiftCode').value);
    });
    $('savedDays').addEventListener('change', function () {
      var v = $('savedDays').value;
      if (!v) return;
      var p = v.split('~');
      setSheet(p[0], p[1] || curCode);
    });
    $('cfgCounts').addEventListener('change', function () {
      dayData.config.counts = Number($('cfgCounts').value) || 4;
      trimSlotsBeyondConfig(dayData);
      saveDay();
      rebuildAll();
    });
    $('resetDay').addEventListener('click', function () {
      if (readOnly) return;
      if (!confirm('Clear all entries for ' + curDate + ' ' + (SHIFT_LABEL[curCode] || curCode) + '?')) return;
      gDel(dayKey(curDate, curCode));
      gDel(locKey(curDate, curCode));
      loadDay(); rebuildAll(); refreshSavedDays(); updateStatus();
    });

    var newArea = $('newArea');
    function addArea() {
      var name = (newArea.value || '').trim();
      if (!name) return;
      if (allAreas().some(function (a) { return normName(a) === normName(name); })) {
        newArea.value = '';
        return;
      }
      gSet(K_CUSTOM, customAreas().concat([name]));
      newArea.value = '';
      buildTable();
    }
    $('addAreaBtn').addEventListener('click', addArea);
    newArea.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); addArea(); }
    });

    var chgSort = $('chgSort');
    chgSort.value = gGet(K_CHGSORT, 'worst');
    chgSort.addEventListener('change', function () {
      gSet(K_CHGSORT, chgSort.value);
      buildChange();
    });

    // With nothing saved the list shows the default site without saving it.
    var siteIn = $('cfgSite');
    showSite(gGet(K_SITE, ''));
    siteIn.addEventListener('change', function () {
      gSet(K_SITE, siteIn.value.trim());
      updateBrand();
    });
    var whoIn = $('cfgWho');
    whoIn.value = gGet(K_WHO, '') || '';
    whoIn.addEventListener('input', function () { gSet(K_WHO, whoIn.value.trim()); });

    // --- operations target ---
    $('applyOpsTarget').addEventListener('click', applyOpsPlan);
    $('resetOpsTarget').addEventListener('click', resetOpsPlan);
    $('opsShiftToggle').addEventListener('click', toggleOpsShift);
    $('opsMetToggle').addEventListener('click', toggleOpsMet);
    $('headerMetToggle').addEventListener('click', toggleOpsMet);
    $('copyOpsPlan').addEventListener('click', copyOpsPlan);
    ['input', 'change'].forEach(function (type) { $('opsPlannerBody').addEventListener(type, noteOpsDraft); });
    ['opsTarget', 'opsThroughput'].forEach(function (id) {
      $(id).addEventListener('keydown', function (event) {
        if (event.key === 'Enter') { event.preventDefault(); applyOpsPlan(); }
      });
    });

    // --- pull ---
    $('livePull').addEventListener('click', pullLiveNow);
    var autoCk = $('autoPull');
    autoCk.checked = gGet(K_AUTO, true);
    autoCk.addEventListener('change', function () {
      gSet(K_AUTO, autoCk.checked);
      if (autoCk.checked) pullFromSite({ quiet: true });
    });
    $('pullBtn').addEventListener('click', function () {
      pullFromSite({ only: $('pullSlot').value });
    });
    $('pullAllBtn').addEventListener('click', function () { pullFromSite({}); });
    $('pullHandoffBtn').addEventListener('click', function () {
      pullFromSite({ quiet: true }).then(function () { return pullNeighbours({}); });
    });

    // --- share ---
    $('exportOne').addEventListener('click', function () {
      var snap = buildSnapshot([curDate + '~' + curCode], true);
      if (!snap.sheets.length) { shareStatus('Nothing on this sheet to export yet.', 'warn'); return; }
      downloadSnapshot(snap, snapName(snap));
      shareStatus('Exported ' + curDate + ' ' + (SHIFT_LABEL[curCode] || curCode) + ' ✓', 'ok');
    });
    $('exportAll').addEventListener('click', function () {
      var snap = buildSnapshot(savedSheets(), true);
      if (!snap.sheets.length) { shareStatus('No saved sheets to export yet.', 'warn'); return; }
      downloadSnapshot(snap, snapName(snap));
      shareStatus('Exported ' + snap.sheets.length + ' sheets ✓', 'ok');
    });
    $('copyLink').addEventListener('click', function () {
      var snap = buildSnapshot([curDate + '~' + curCode], false);
      if (!snap.sheets.length) { shareStatus('Nothing on this sheet to share yet.', 'warn'); return; }
      var url = location.origin + location.pathname + location.search +
                '#bydaytm=' + b64encode(JSON.stringify(snap));
      try {
        GM_setClipboard(url);
        shareStatus('Link copied ✓ — only opens for people who have this script.', 'ok');
      } catch (e) {
        window.prompt('Copy this read-only link:', url);
        shareStatus('Link ready — paste it wherever you share.', 'ok');
      }
    });
    // File picker lives in the page document: <input type=file> inside a shadow
    // root cannot always be click()ed by script in Chrome.
    var fileIn = document.createElement('input');
    fileIn.type = 'file';
    fileIn.accept = '.json,application/json';
    fileIn.style.display = 'none';
    document.body.appendChild(fileIn);
    fileIn.addEventListener('change', function (e) {
      readSnapshotFile(e.target.files && e.target.files[0]);
      e.target.value = '';
    });
    $('snapBrowse').addEventListener('click', function () { fileIn.click(); });

    var box = $('shareBox');
    ['dragenter', 'dragover'].forEach(function (ev) {
      box.addEventListener(ev, function (e) {
        e.preventDefault(); e.stopPropagation();
        box.classList.add('drag');
      });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      box.addEventListener(ev, function (e) {
        e.preventDefault(); e.stopPropagation();
        box.classList.remove('drag');
      });
    });
    box.addEventListener('drop', function (e) {
      readSnapshotFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
    });
  }

  /* ==================== panel open / close ==================== */
  var launcher = null, pollTimer = null, plannerTimer = null, legacyObserver = null;

  // Older By Day builds used the same document marker and host ID. If an old
  // copy is still enabled in Tampermonkey, it must not block PS Piles from
  // starting or cover the new floating window.
  function installLegacyGuard() {
    if (!document.documentElement || document.getElementById(LEGACY_GUARD_ID)) return;
    var guard = document.createElement('style');
    guard.id = LEGACY_GUARD_ID;
    guard.textContent = '#' + LEGACY_HOST_ID + ', [data-pspiles-legacy-hidden="true"] {' +
      'display:none !important; visibility:hidden !important; pointer-events:none !important;}';
    (document.head || document.documentElement).appendChild(guard);
  }

  function hideLegacyByDay() {
    var oldHost = document.getElementById(LEGACY_HOST_ID);
    if (oldHost && oldHost !== host) {
      oldHost.style.setProperty('display', 'none', 'important');
      oldHost.setAttribute('data-pspiles-legacy-hidden', 'true');
    }
    Array.prototype.forEach.call(document.querySelectorAll('button'), function (button) {
      var title = button.getAttribute('title') || '';
      var text = (button.textContent || '').trim();
      if (/piles\s*[—-]\s*by day tracker\s*\(alt\+d\)/i.test(title) ||
          (text === 'By Day' && button !== launcher)) {
        button.style.setProperty('display', 'none', 'important');
        button.setAttribute('data-pspiles-legacy-hidden', 'true');
      }
    });
  }

  function watchLegacyByDay() {
    installLegacyGuard();
    hideLegacyByDay();
    if (legacyObserver || !window.MutationObserver || !document.documentElement) return;
    legacyObserver = new MutationObserver(function () {
      installLegacyGuard();
      hideLegacyByDay();
    });
    legacyObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style']
    });
  }

  function buildPanel() {
    if (host) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    root = host.attachShadow({ mode: 'open' });
    var style = document.createElement('style');
    style.textContent = CSS + '\n' + paletteCss();
    var holder = document.createElement('div');
    holder.innerHTML = MARKUP;
    root.appendChild(style);
    root.appendChild(holder.firstElementChild);
    document.body.appendChild(host);
    wirePanel();
  }

  function openPanel(snap) {
    buildPanel();
    panelOpen = true;
    host.style.display = '';
    gSet(K_OPEN, true);
    if (launcher) launcher.textContent = 'PS Piles ✕';
    if (snap) {
      enterReadOnly(snap);
    } else if (!curDate) {
      var ds = defaultDateShift();
      setSheet(ds.date, ds.code);
    }
    syncLiveShift();
    if (!readOnly) {
      // Opening or refreshing always gets one fresh site read. Auto-pull only
      // controls the recurring two-minute checks; it must never leave a newly
      // opened panel showing cached counts from the previous screen.
      pullFromSite({ quiet: true });
      pullNeighbours({ quiet: true });
    }
    startPolling();
    startOpsTimer();
  }
  function closePanel() {
    panelOpen = false;
    if (host) host.style.display = 'none';
    gSet(K_OPEN, false);
    if (launcher) launcher.textContent = 'PS Piles';
    stopPolling();
    stopOpsTimer();
  }
  function togglePanel() { panelOpen ? closePanel() : openPanel(); }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(function () {
      if (!panelOpen || readOnly) return;
      syncLiveShift();
      if (!$('autoPull') || !$('autoPull').checked) return;
      pullFromSite({ quiet: true, light: true });
    }, POLL_MS);
  }
  function stopPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }
  function startOpsTimer() {
    refreshOpsTimer();
    if (!plannerTimer) plannerTimer = setInterval(refreshOpsTimer, OPS_CLOCK_MS);
  }
  function stopOpsTimer() {
    if (plannerTimer) { clearInterval(plannerTimer); plannerTimer = null; }
  }

  function makeLauncher() {
    launcher = document.createElement('button');
    launcher.id = 'pspiles-launcher';
    launcher.type = 'button';
    launcher.textContent = 'PS Piles';
    launcher.title = 'PS Piles tracker (Alt+D)';
    launcher.setAttribute('style', [
      'position:fixed', 'bottom:12px', 'left:12px', 'z-index:2147482000',
      'background:#232f3e', 'color:#ff9900', 'padding:8px 14px',
      'border:none', 'border-radius:6px',
      'font:bold 12px/1.4 "Inter",Arial,sans-serif',
      'box-shadow:0 2px 8px rgba(0,0,0,.3)', 'cursor:pointer'
    ].join(';'));
    launcher.addEventListener('click', togglePanel);
    document.body.appendChild(launcher);
  }

  /* ==================== boot ==================== */
  /* @public-omit:start */
  function captureRosterRoster() {
    var route = location.pathname.match(/^\/roster\/([a-z0-9]+)\/(ib|ob)\/([a-z0-9]+)\/?$/i);
    if (!route) return;
    var board = route[2].toLowerCase() + '-' + route[3].toLowerCase();
    var specs = ROSTER_BOARD_SECTIONS[board];
    if (!specs) return;
    specs.forEach(function (spec) {
      var section = Array.prototype.find.call(document.querySelectorAll('.section-header'), function (header) {
        var name = header.querySelector('.section-name');
        return name && normName(name.textContent) === spec.section;
      });
      if (!section) return;
      var staffedText = section.querySelector('.section-staffed');
      var plannedText = section.querySelector('.section-planned');
      if (!staffedText || !plannedText || !/^\d+$/.test(staffedText.textContent.trim()) ||
          !/^\d+$/.test(plannedText.textContent.trim())) return;
      var staffed = Number(staffedText.textContent.trim()), planned = Number(plannedText.textContent.trim());
      var key = NS + 'roster-ps-' + route[1].toLowerCase() + '-' + spec.key;
      var shift = defaultDateShift(), previous = gGet(key, null);
      if (previous && previous.staffed === staffed && previous.planned === planned &&
          previous.date === shift.date && previous.code === shift.code &&
          Date.now() - Number(previous.capturedAt) < 30000) return;
      gSet(key, { area: spec.area, staffed: staffed, planned: planned,
        capturedAt: Date.now(), date: shift.date, code: shift.code });
    });
  }
  /* @public-omit:start */
  /* @public-omit:end */

  function bootRosterCapture() {
    if (!document.body) { setTimeout(bootRosterCapture, 50); return; }
    var pending = null;
    function schedule() {
      if (pending) clearTimeout(pending);
      pending = setTimeout(function () { pending = null; captureRosterRoster(); }, 500);
    }
    if (window.MutationObserver) {
      var observer = new MutationObserver(schedule);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
    schedule();
    setInterval(captureRosterRoster, 30000);
  }
  /* @public-omit:end */

  function boot() {
    if (!document.documentElement) { setTimeout(boot, 0); return; }
    watchLegacyByDay();
    if (!document.body) { setTimeout(boot, 25); return; }
    if (document.getElementById(MARKER_ID)) return; // never double-inject PS Piles
    var marker = document.createElement('meta');
    marker.id = MARKER_ID;
    document.head.appendChild(marker);

    installPageThemeStyles();
    applyTheme(gGet(K_THEME, 'system'));
    applyPalette(gGet(K_PALETTE, 'classic'));

    fixCrewAssignments();
    makeLauncher();

    try { GM_registerMenuCommand('Open PS Piles', function () { openPanel(); }); } catch (e) {}
    slackRegisterMenu(); /* @public-omit-line */
    slackTestFromLink(); /* @public-omit-line */
    window.addEventListener('hashchange', slackTestFromLink); /* @public-omit-line */

    document.addEventListener('keydown', function (e) {
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'd' || e.key === 'D')) {
        e.preventDefault();
        togglePanel();
      } else if (e.key === 'Escape' && panelOpen) {
        if (paletteMenuOpen()) { setPaletteMenu(false); $('paletteToggle').focus(); }
        else if (activePage() === 'rank' && standingsSelectedCode) closeStandingsDetail();
        else closePanel();
      }
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) syncLiveShift();
    });
    window.addEventListener('focus', syncLiveShift);

    // A shared read-only link: #bydaytm=<base64 snapshot>
    var m = (location.hash || '').match(/[#&]bydaytm=([^&]+)/);
    if (m) {
      var snap = null;
      try { snap = JSON.parse(b64decode(m[1])); } catch (e) { snap = null; }
      if (validSnapshot(snap)) { openPanel(snap); return; }
      log('shared link could not be decoded');
    }

    // The main Piles route is the dashboard's home: open the streamlined
    // compact Counts view even if the last session ended on another tab.
    var mainPilesPage = /\/icqa\/piles\/?$/i.test(location.pathname);
    if (mainPilesPage) {
      openPanel();
      applyPage('counts');
      applyCountsCollapsed(true);
      gSet(K_MINIMIZED, false);
      applyMinimizedState(false);
      return;
    }

    // Re-open on other Piles routes if it was open when you navigated.
    if (gGet(K_OPEN, false)) openPanel();
  }

  /* @public-omit:start */
  if (location.hostname === 'roster.example.net') bootRosterCapture();
  else boot();
  /* @public-omit:end */
  // @public-insert boot();
})();
