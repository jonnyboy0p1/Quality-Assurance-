# Piles Ledger

A standalone Tampermonkey app, separate from PS Piles. It pulls a whole year of
count-portal piles counts, shows what every shift cleared and how every handoff
moved, logs Roster PS staffing, and exports everything to one Excel workbook.

## Install

1. Tampermonkey → Create a new script → paste `Piles Ledger.user.js` → Ctrl+S.
2. Keep PS Piles installed. The two don't share storage and don't conflict.
3. Open the count-portal piles page, click **Ledger**, then press **Update**. The
   first pull runs from October of last year, so leave the tab open.
4. **The first Update asks to reach `roster.example.net`.** Tampermonkey shows a
   "cross-origin request" prompt; choose **Always allow domain**. That's how the
   Ledger reads Roster's staffing history. If Roster asks for a sign-in, open
   roster.example.net in a tab once, then press Update again.

**Updating:** this repository is private, so Tampermonkey can't fetch updates
by itself. When a new version lands on `main`:

1. Open `piles-ledger/Piles Ledger.user.js` on GitHub and copy it.
2. Paste it over the script in Tampermonkey and press Ctrl+S.

Saved counts, Roster readings and the window layout are kept. What changed is
listed in [CHANGELOG.md](CHANGELOG.md).

## Sharing with the team: one puller, many viewers

Pulling a year takes a few minutes. Nobody else has to repeat it:

1. **One person** presses **Update**, then **Range → Share data**. That saves
   one compressed file, `Piles-Ledger-data-SITE1-<date>.json.gz`.
2. Post the file in Teams, OneDrive or SharePoint, **inside the company only**.
   The file holds site operations data, so never put it anywhere public or on
   a personal GitHub.
3. **Everyone else** installs the script and uses **Range → Import data**. The
   whole history loads in seconds, with zero requests to count-portal or Roster.
   Their **Update** then fetches only days newer than the file.
4. For people without Tampermonkey, send the **Excel** export.

In the shared file, associate logins are replaced by one-way codes, so AA
counts stay exact but nobody's login is shared. Importing never overwrites
staffing for a day the importer already has.

## Use

On the count-portal piles page (`/icqa/piles`), click the blue **Ledger** button
(or press Alt+L).

- **Update** pulls everything from October of last year to yesterday. The first
  run takes a while. You can cancel it and carry on later, because days that are
  already saved are skipped.
- **It also reads Roster staffing history** for the same days: how many AAs were
  staffed in each location, on every shift. **Upgrading from 0.3.0?** Press
  **Update** once. Days whose piles are already saved only fetch their staffing.
- **It keeps itself current.** Whenever you open it, it fetches the days you
  missed (up to a month) on its own.
- **Range** lets you choose what Update pulls: this year, last year, or custom
  dates.
- **Counts: SOS & EOS (fast)** is the default. It reads each shift's count 1
  and last count, which is all any view or forecast uses, so it takes about
  half the requests. Choose **Every count** for full Excel Counts and Locations
  detail. Switching later reads only the counts in between. **Clear saved counts** is also under Range: it empties this browser's
  store, and Update pulls everything again.
- **Excel** downloads the whole workbook. Save it to OneDrive and it opens at home.
- **The window** remembers its position, size and collapsed state:
  - **Move it:** drag the title bar.
  - **Resize it:** drag the bottom-right corner. Double-click the corner to reset
    the size.
  - **Collapse it:** press **–** or double-click the title bar. Collapsed, it is
    a single bar that still shows what is rising.
  - **On a phone-width screen** it fills the screen and can still collapse.

### Outlook: what's likely next

- **Building next week:** the expected average EOS, with how far off it usually
  is on your own data.
- **Areas next week:** each area marked Rising, Steady or Easing, with its
  expected EOS. A **Pattern to check** column shows where the area tends to grow
  (weekday × shift, or crew).
- **Locations climbing:** physical locations whose last 3 days run well above
  their 2-week level.
- **Same time last year:** how the building moved over the following 4 weeks
  last year. This needs last year's data.
- **How sure is this?:** the method is replayed on your saved data, and the page
  shows how often it was right.

**What the Outlook does, and why.** Every rule below was tested on June–Sept
2026 counts before it shipped.

| Rule | Why |
|---|---|
| Building next week = recency-weighted average EOS (3-day half-life). | Off by about 1,765 piles a shift (about 20%). This beat the 7-day average (1,835), "same shift last week" (2,492) and a trend + weekday model (2,182), which made it worse. |
| **Rising** = last 3 days 25%+ and 100+ piles above the area's 2-week level. | Rising areas stayed above their 2-week level the next week **74–78%** of the time, vs 47% for other areas. |
| An area's expected EOS = 70% last-3-days level + 30% 2-week level. | Rising areas usually ease off their peak a little. The blend had the lowest error. |
| Patterns (grew on 60%+ of 4+ shifts in 8 weeks) are shown, **not scored**. | How often an area grew did not predict next week (correlation 0.03). Patterns are leads to check, not forecasts. |

### Crews and Areas

- **Crews:** net cleared, average per shift, how often each crew cleared, and
  red handoffs out. Also a by-month table and the biggest handoff gaps, with the
  areas that moved.
- **Crews:** there is also a **Month by month** table: each crew's average net
  cleared and average EOS, with ★ on the month's best (ties share it), the most
  cleared in total, and the building's average EOS.
- **Areas:** average SOS, EOS and net cleared, how often each area grew, and
  which crew it grew on most. Also a by-month EOS table.
- **Staffing history (Roster)**, in Areas:
  - Per area: PS AAs and all AAs per shift, average net cleared, and **cleared
    per PS AA**.
  - PS AAs by month.
  - Every Roster location, with the piles area it was matched to. Locations
    marked **not matched** are left out of the area numbers. If one of yours
    should count, it's a one-line rule to add (`ZR_AREA_RULES`).
  - "PS" means the location is a Problem Solve, JP or Amnesty role.
  - Associate logins stay in this browser, only to count each AA once per
    area. The Excel file carries counts only.

**On Roster roster pages** (`roster.example.net/roster/...`) nothing needs
clicking. While a board is open, every section's staffed and planned headcount
is logged when it changes and every 15 minutes. Roster keeps no history, so
staffing starts from the day you install the script.

## Excel workbook

| Sheet | One row per |
|---|---|
| README | How every sheet is built |
| Outlook | Area: status, expected next-week EOS, pattern to check |
| Shifts | Shift: SOS, EOS, net cleared, crew, weekday, month, average PS HC |
| Shift areas | Shift × count-portal area |
| Handoffs | Shift change: this EOS → next SOS, with level (orange 1,500+, yellow 3,000+, red 5,000+) |
| Handoff areas | Shift change × area |
| Counts | Count × area, as count-portal reported it |
| Locations | Count × physical location, with PS HC |
| Staffing history | Shift × Roster location: distinct AAs, staffing moves, matched piles area, PS role |
| Live roster | Roster roster reading from an open roster page |

If the Excel library can't load (it comes from cdnjs, and Tampermonkey caches
it at install), **Excel** saves every sheet as a CSV inside one `.zip` instead.

Every sheet has filters on, so pivots and charts work straight away.

## Rules

- **SOS** is count 1. **EOS** is the last later count with piles in it, so
  blank reports at the end of a shift are skipped.
- **Net cleared** = SOS − EOS. A negative number means piles were added.
  Piles that arrive during a shift lower it.
- **Crews** follow the split week: FH Sun–Tue, BH Thu–Sat, and Wednesday
  alternates (same anchor as PS Piles). Dates before the anchor assume the same
  rotation never changed.
- **Areas** keep count-portal's own names (Transfer Out, Inbound Dock, NPC, Jackpot,
  ATAC, Main Avenue, RPND, UIS, Mansort, Robotic Work Cells).

## Where the data lives

- Counts and Roster staffing history are stored in this browser's IndexedDB for
  count-portal.
- Roster readings are stored in Tampermonkey storage.
- Both stay on the computer that pulled them. **Share data** moves them to
  another browser; **Excel** is the copy for people without the script.

## Speed

Measured on a year of data (3,224 counts, 129,000 location rows) with a mock
server answering in 150 ms:

| | 0.3.0 | 0.4.0 |
|---|---|---|
| 31-day catch-up | 15.8 s (279 requests) | **3.3 s** (155 requests, 0.5.0) |
| Opening the app | 0.89 s | 0.40 s |
| Longest freeze | 0.56 s | 0.13 s |
| Outlook | 1.37 s | 0.16 s |

0.4.0 took 8.8 s for the same catch-up. 0.5.0's gains come from the fast
SOS & EOS mode, 10 requests in flight, and Roster read by the week alongside
the piles.

**How the pull is paced:**
- The first request goes alone, so a signed-out session costs one request.
- After that, up to 10 count-portal requests and 6 Roster requests run at once.
- Roster is read a week per request window, 1,000 rows a page (200 if Roster
  refuses big pages).
- If a site rate-limits, the pull halves its pace and waits, then earns the pace
  back.
- A dropped or slow request is retried up to 3 times.

## Test

```bash
EDGE_PATH=/path/to/chromium XLSX_PATH=/path/to/node_modules/xlsx/dist/xlsx.full.min.js node tests/piles-ledger.spec.js
```

Without `XLSX_PATH`, the test checks the CSV fallback.
