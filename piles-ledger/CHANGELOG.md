# Piles Ledger changelog

## 0.5.0 (2026-11-18)

**Speed:** a 31-day catch-up now takes 3.3 s (it was 8.8 s in 0.4.0 and 15.8 s
in 0.3.0), with a mock server at 150 ms a request.
- **Counts: SOS & EOS (fast)** is the default. Each shift reads count 1 and its
  last count with piles in it, which is all any view or forecast uses. That's
  about half the requests. **Every count** (under Range) adds the counts in
  between, for the Excel Counts and Locations detail. Switching to it later
  reads only the missing counts.
- Up to 10 count-portal requests run at once (was 6), with 8 days in flight
  (was 3). Rate limits still slow the pull down and retry.
- Roster is read a week at a time with 1,000-row pages (falling back to 200 if
  Roster refuses), up to 6 requests at once. It runs **alongside** the piles
  instead of after each day.
- An unrecognised Roster answer stops the staffing part instead of recording
  "nobody staffed".

**Share data / Import data** (under Range)
- One person pulls, then **Share data** saves everything as one compressed
  file. Everyone else uses **Import data** and has the full history in seconds,
  with zero requests. Update then adds only what's newer.
- Associate logins are replaced by one-way codes in the file, so AA counts stay
  exact without sharing logins.

**Excel without the Excel library** now saves one `.zip` of CSVs instead of
10 separate downloads, which browsers block as "multiple downloads".

## 0.4.0 (2026-11-18)

**Roster staffing history**
- **Update** now also reads Roster's staffing history for the same days. It
  uses the same API as the Roster Unified Suite's Staffing Lookup.
- Each shift is condensed to the distinct AAs staffed in each Roster location,
  and matched to a piles area by name.
- **Areas** gains:
  - PS AAs and all AAs per shift.
  - Cleared per PS AA.
  - PS AAs by month.
  - A Roster locations list, with unmatched locations flagged.
- **Crews** gains PS AAs per shift. **Outlook** gains PS AAs over the last 2 weeks.
- Excel gains a **Staffing history** sheet (counts only, no names). The live
  roster sheet is now called **Live roster**.
- If Roster needs a sign-in, the piles still update, and the status says to
  open Roster once.

**Month by month (Crews)**
- Each crew's average net cleared and average EOS. The month's best average
  gets a ★, and ties share it.
- The most cleared in total, and the building's average EOS.

**Speed**
- One request pool for the whole pull, so days overlap instead of running one
  after another.
- Rate limits slow the pull down and retry. A dropped or slow request is
  retried too.
- A 31-day catch-up went from 15.8 s to 8.8 s (mock server at 150 ms a request).
- Outlook: 1.4 s → 0.16 s on a year of data, with identical results.
- Opening the app: 0.9 s → 0.4 s, and its longest freeze went from 0.56 s to
  0.13 s.
- Progress repaints at most 10 times a second, and window drags follow the
  screen's frame rate. Excel shows "Building…" before it starts.

## 0.3.0 (2026-11-18)

- **Window:**
  - Drag the title bar to move it.
  - Drag the bottom-right corner to resize it (mouse or touch). Double-click the
    corner to reset the size.
  - Collapse it with **–** or a double-click on the title bar. Collapsed, it is a
    single bar that still shows what is rising.
  - Position, size and collapsed state are remembered.
  - Phone widths get the full screen.
- **Clear saved counts** (under Range) empties this browser's store after a
  confirmation.
- If the browser blocks storage (a private window or a policy), the app says so
  and disables Update.
- After Update, the view is redrawn before the status says "Up to date".

## 0.2.0 (2026-11-17)

- **Outlook tab:**
  - Expected building EOS next week.
  - Each area marked Rising, Steady or Easing, with its expected EOS and a
    pattern to check.
  - Climbing locations.
  - Same time last year.
  - A replay of the method on the saved data.
  - The rules were backtested on June–Sept 2026 counts; see README.
- Three tabs instead of four: Outlook, Crews (with handoffs), Areas (with
  Roster staffing).
- One **Update** button pulls October of last year → yesterday. Opening the
  app fetches up to a month of missed days by itself.
- Excel gains an Outlook sheet.
- The crew is now worked out from the date when the model is built.

## 0.1.0 (2026-11-17)

First version:
- Year pull from count-portal, resumable.
- Shifts, Handoffs, Areas and Staffing tabs.
- Roster roster logging.
- Excel export, with a CSV fallback.
