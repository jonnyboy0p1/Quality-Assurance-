# DNM + Permission Lost Sorter

**made by Jonathan Roa.**

Standalone tool for Area Managers — drop daily DNM and PL Excel exports, filter by team, and export who needs attention.

## Quick start

1. **Double-click `start.bat`** (recommended) — starts a tiny local server and opens the tool in your browser.
2. Or **double-click `dnm-sorter.html`** — works offline; Excel parsing uses SheetJS from the internet, so you need a network connection on first load.

## Daily workflow

1. Drop **DNM** and/or **PL** `.xlsx` files (all sheets in each workbook are read).
2. Pick **My team** above the table — your choice is remembered in this browser.
3. Switch tabs: **Do Not Move** (hours til PL3) or **Permission Lost** (days inactive).
4. Use quick buttons above the table:
   - **DNM:** At risk · Warning · Not staffed · Show all
   - **PL:** Non-compliant · Critical · Compliant · Show all · sort Longest ↓ / Shortest ↑
5. **Copy table** or **Download filtered** for your follow-up.

## Files

```
dnm-sorter/
├── dnm-sorter.html   — the app (self-contained)
├── server.js         — optional local server (Node.js)
├── start.bat         — one-click launch (Windows)
└── README.md         — this file
```

## Port

Default: **4800**. Override with environment variable `DNM_PORT` or `QUALITY_PORT`.

## Handoff

Zip this entire folder and share it. Recipients only need:

- A modern browser (Chrome / Edge)
- For `start.bat`: [Node.js](https://nodejs.org/) installed

No install, no Tampermonkey, no login.
