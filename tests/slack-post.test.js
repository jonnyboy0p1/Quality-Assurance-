// Slack posting route checks for PS Piles: no browser and no network needed.
// Run: node tests/slack-post.test.js
// Loads only the "Slack posting" block of "PS Piles.user.js" with a fake GM_xmlhttpRequest,
// then checks which way a post goes (webhook or Orcha sender) and that a webhook post is
// never sent twice by itself.
const fs = require('fs');
const assert = require('assert');
const vm = require('vm');
const { SCRIPT } = require('./paths');

const source = fs.readFileSync(SCRIPT, 'utf8');
const start = source.indexOf('  /* ==================== Slack posting');
const end = source.indexOf('  /** Pallets/carts per condensed area');
assert(start > 0 && end > start, 'Slack posting block markers are missing');
assert(/^\/\/ @connect\s+hooks\.slack\.com$/m.test(source), 'the header allows hooks.slack.com');

const HOOK = 'https://hooks.slack.com/services/T000/B000/XXXX';
let store, calls, reply, dialogs, answer;
const context = {
  // Stand-ins for the page and the rest of the script, for the test post and its link.
  SITES: ['SITE1'], K_SITE: 'bydaytm-site', BUILD: '9.9.9 test',
  shiftName: function (c) { return c; },
  slackSampleText: function () { return '*SITE1 Piles · TEST · FH Nights · 3rd count (C3) · 2026-11-24*\nsample'; },
  pilesBase: function () { return '/en/SITE1/icqa/piles'; },
  location: { origin: 'https://count-portal.corp.example.com', pathname: '/en/SITE1/icqa/piles', search: '', hash: '' },
  history: { replaceState: function (s, t, url) { context.location.hash = ''; context.replaced = url; } },
  alert: function (m) { dialogs.push(['alert', m]); },
  confirm: function (m) { dialogs.push(['confirm', m]); return answer; },
  NS: 'bydaytm-', K_SLACK_URL: 'bydaytm-slack-webhook', K_SLACK_ON: 'bydaytm-slack-enabled',
  SLACK_WEBHOOK: '', SLACK_POST: true, PILES_SENDER_URL: 'http://127.0.0.1:17843', PILES_SENDER_KEY: '',
  gGet: function (k, d) { return store.has(k) ? JSON.parse(store.get(k)) : d; },
  gSet: function (k, v) { store.set(k, JSON.stringify(v)); },
  setTimeout: function (fn) { fn(); },
  // Each request is answered by `reply(req)`: { status, body }, 'error' or 'timeout'.
  GM_xmlhttpRequest: function (req) {
    calls.push(req);
    const r = reply(req);
    if (r === 'error') req.onerror();
    else if (r === 'timeout') req.ontimeout();
    else req.onload({ status: r.status, responseText: r.body });
  }
};
vm.createContext(context);
vm.runInContext(source.slice(start, end), context);

function reset(setup) {
  store = new Map(); calls = []; dialogs = []; answer = true; context.location.hash = '';
  reply = function () { return { status: 200, body: 'ok' }; };
  context.SLACK_WEBHOOK = ''; context.PILES_SENDER_KEY = ''; context.SLACK_POST = true;
  if (setup) setup();
}
const MSG = '*SITE1 Piles · FH Nights · 3rd count (C3) · 2026-11-24*\nTotal *8,005*';

async function main() {
  // Nothing set up: no route, automatic posting off, a post says what to do.
  reset();
  assert.strictEqual(context.slackRoute(), '');
  assert.strictEqual(context.slackEnabled(), false);
  await assert.rejects(context.slackPost(MSG), /not set up/);
  assert.strictEqual(calls.length, 0);

  // Orcha key only: posts go to the local sender, as before.
  reset(function () { context.PILES_SENDER_KEY = 'k'; });
  reply = function (req) { return { status: 200, body: JSON.stringify({ state: 'sent' }) }; };
  assert.strictEqual(context.slackRoute(), 'orcha');
  assert.strictEqual(context.slackEnabled(), true);
  assert.strictEqual(await context.slackPost(MSG), true);
  assert.strictEqual(calls[0].url, 'http://127.0.0.1:17843/jobs');
  assert.strictEqual(calls[0].headers['X-Piles-Key'], 'k');

  // Webhook in the menu, with an Orcha key too: the webhook wins.
  reset(function () { context.PILES_SENDER_KEY = 'k'; store.set('bydaytm-slack-webhook', JSON.stringify(HOOK)); });
  assert.strictEqual(context.slackRoute(), 'webhook');
  assert.strictEqual(await context.slackPost(MSG), true);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].method, 'POST');
  assert.strictEqual(calls[0].url, HOOK);
  assert.strictEqual(calls[0].headers['Content-Type'], 'application/json');
  assert.deepStrictEqual(JSON.parse(calls[0].data), { text: MSG });
  assert(!('X-Piles-Key' in calls[0].headers), 'the sender key never goes to Slack');
  // Confirmed once: the same message is not posted again, unless forced.
  assert.strictEqual(await context.slackPost(MSG), true);
  assert.strictEqual(calls.length, 1, 'a confirmed post is not repeated');
  assert.strictEqual(await context.slackPost(MSG, true), true);
  assert.strictEqual(calls.length, 2, 're-send posts again');

  // The line at the top of the script wins over the menu.
  reset(function () { context.SLACK_WEBHOOK = HOOK + 'TOP'; store.set('bydaytm-slack-webhook', JSON.stringify(HOOK)); });
  await context.slackPost(MSG);
  assert.strictEqual(calls[0].url, HOOK + 'TOP');

  // Not a Slack webhook URL: ignored, so posts fall back to Orcha.
  reset(function () { context.PILES_SENDER_KEY = 'k'; store.set('bydaytm-slack-webhook', JSON.stringify('https://example.com/hook')); });
  assert.strictEqual(context.slackRoute(), 'orcha');

  // Timed out: the outcome is unknown, so it is never resent by itself; re-send still works.
  reset(function () { context.SLACK_WEBHOOK = HOOK; });
  reply = function () { return 'timeout'; };
  await assert.rejects(context.slackPost(MSG), /timed out/);
  reply = function () { return { status: 200, body: 'ok' }; };
  await assert.rejects(context.slackPost(MSG), /not confirmed/);
  assert.strictEqual(calls.length, 1, 'an unknown post is not resent automatically');
  assert.strictEqual(await context.slackPost(MSG, true), true);
  assert.strictEqual(calls.length, 2);

  // Page closed mid-send (left pending): treated the same as unknown.
  reset(function () { context.SLACK_WEBHOOK = HOOK; });
  store.set('bydaytm-webhook-request-' + encodeURIComponent(MSG.split('\n')[0]), JSON.stringify({ text: MSG, state: 'pending' }));
  await assert.rejects(context.slackPost(MSG), /not confirmed/);
  assert.strictEqual(calls.length, 0);

  // Slack said no, or could not be reached: nothing went out, so the next try posts again.
  reset(function () { context.SLACK_WEBHOOK = HOOK; });
  reply = function () { return { status: 404, body: 'no_service' }; };
  await assert.rejects(context.slackPost(MSG), /HTTP 404: no_service/);
  reply = function () { return 'error'; };
  await assert.rejects(context.slackPost(MSG), /Could not reach/);
  reply = function () { return { status: 200, body: 'ok' }; };
  assert.strictEqual(await context.slackPost(MSG), true);
  assert.strictEqual(calls.length, 3);

  // A different message (next count) is its own post.
  assert.strictEqual(await context.slackPost(MSG.replace('3rd count (C3)', 'EOS count (C4)')), true);
  assert.strictEqual(calls.length, 4);

  // Workflow Builder URL: the post goes out as plain-text variables, with no *bold* or ```
  // fences, because a workflow shows a variable exactly as typed.
  const WORKFLOW = 'https://hooks.slack.com/triggers/T000/1234/abcd';
  const POST = [
    '*SITE1 Piles · FH Nights · 3rd count (C3) · 2026-11-24*',
    'Total *8,005* (down 595 since 2nd · down 740 since SOS)',
    '🟢 Cleared: Sort -450 · Jackpot -150',
    '🔴 Grew: EOL +150',
    '',
    '*PILE COUNT*',
    '```',
    'Area | SOS |   3rd | Change',
    '-----+-----+-------+-------',
    'EOL  | 750 | 1,200 |   +150 🔴',
    '```',
    '',
    '*AREAS AT 3RD* (change since 2nd)',
    '```',
    'Area | Pallets',
    '-----+-----------',
    'EOL  |  8 (+1) 🔴',
    '```'
  ].join('\n');
  reset(function () { context.SLACK_WEBHOOK = WORKFLOW; });
  assert.strictEqual(await context.slackPost(POST), true);
  const sent = JSON.parse(calls[0].data);
  assert.deepStrictEqual(Object.keys(sent).sort(),
    ['areas', 'areas_title', 'pile_count', 'pile_title', 'summary', 'text', 'title']);
  assert.strictEqual(sent.title, 'SITE1 Piles · FH Nights · 3rd count (C3) · 2026-11-24');
  assert.strictEqual(sent.summary, 'Total 8,005 (down 595 since 2nd · down 740 since SOS)\n' +
    '🟢 Cleared: Sort -450 · Jackpot -150\n🔴 Grew: EOL +150');
  assert.strictEqual(sent.pile_title, 'PILE COUNT');
  assert.strictEqual(sent.pile_count, 'Area | SOS |   3rd | Change\n-----+-----+-------+-------\nEOL  | 750 | 1,200 |   +150 🔴');
  assert.strictEqual(sent.areas_title, 'AREAS AT 3RD (change since 2nd)');
  assert.strictEqual(sent.areas, 'Area | Pallets\n-----+-----------\nEOL  |  8 (+1) 🔴');
  assert.strictEqual(sent.text, POST, 'an older one-variable workflow still gets the whole post');
  ['title', 'summary', 'pile_title', 'pile_count', 'areas_title', 'areas'].forEach(function (k) {
    assert(!/```|\*/.test(sent[k]), k + ' carries no Slack markup');
  });
  // No container counts: the areas variables are never blank (a blank code block looks broken).
  reset(function () { context.SLACK_WEBHOOK = WORKFLOW; });
  await context.slackPost(POST.split('\n\n*AREAS')[0]);
  const bare = JSON.parse(calls[0].data);
  assert.strictEqual(bare.areas_title, 'AREAS');
  assert(bare.areas.length > 0);
  // The legacy /workflows/ form is a workflow too; an Incoming Webhook (/services/) keeps { text }.
  assert.strictEqual(context.slackIsWorkflowUrl('https://hooks.slack.com/workflows/T0/A0/1/x'), true);
  assert.strictEqual(context.slackIsWorkflowUrl(HOOK), false);

  // The Slack test link: the Piles page with #ps-piles-slack-test.
  reset();
  assert.strictEqual(context.slackTestLink(), 'https://count-portal.corp.example.com/en/SITE1/icqa/piles#ps-piles-slack-test');
  const settle = function () { return new Promise(function (r) { setImmediate(r); }); };
  // Opened with a webhook set: asks first, clears the hash, then sends the sample post.
  reset(function () { context.SLACK_WEBHOOK = WORKFLOW; context.location.hash = '#ps-piles-slack-test'; });
  context.slackTestFromLink();
  await settle();
  assert.strictEqual(context.location.hash, '', 'the hash is cleared, so a reload does not ask again');
  assert.strictEqual(dialogs[0][0], 'confirm');
  assert(/workflow webhook/.test(dialogs[0][1]), dialogs[0][1]);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(JSON.parse(calls[0].data).title, 'SITE1 Piles · TEST · FH Nights · 3rd count (C3) · 2026-11-24');
  assert(/Sent the Slack test post/.test(dialogs[1][1]), dialogs[1][1]);
  // Opened again: the test post goes out again (each click is meant).
  context.location.hash = '#ps-piles-slack-test';
  context.slackTestFromLink();
  await settle();
  assert.strictEqual(calls.length, 2);
  // Cancel at the question: nothing is sent.
  reset(function () { context.SLACK_WEBHOOK = HOOK; context.location.hash = '#ps-piles-slack-test'; });
  answer = false;
  context.slackTestFromLink();
  await settle();
  assert.strictEqual(calls.length, 0);
  // Nothing set up: says how to set it up, sends nothing.
  reset(function () { context.location.hash = '#ps-piles-slack-test'; });
  context.slackTestFromLink();
  await settle();
  assert.strictEqual(calls.length, 0);
  assert(/not set up/.test(dialogs[0][1]), dialogs[0][1]);
  // Any other hash (a shared snapshot link, say) is left alone.
  reset(function () { context.SLACK_WEBHOOK = HOOK; context.location.hash = '#bydaytm=abc'; });
  context.slackTestFromLink();
  await settle();
  assert.strictEqual(context.location.hash, '#bydaytm=abc');
  assert.strictEqual(dialogs.length + calls.length, 0);

  // Automatic posting switched off in the menu, or SLACK_POST false: not enabled.
  reset(function () { context.SLACK_WEBHOOK = HOOK; store.set('bydaytm-slack-enabled', 'false'); });
  assert.strictEqual(context.slackEnabled(), false);
  reset(function () { context.SLACK_WEBHOOK = HOOK; context.SLACK_POST = false; });
  assert.strictEqual(context.slackEnabled(), false);

  console.log('slack-post: webhook, workflow and Orcha routes, repeat protection and the test link passed');
}

main().catch(function (e) { console.error(e); process.exit(1); });
