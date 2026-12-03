// Color themes: Classic plus FC+'s Destiny 2 palettes, picked from the header menu.
const fs = require('fs');
const assert = require('assert/strict');
const { chromium } = require('playwright');
const { SCRIPT, screenshot } = require('./paths');
const { openControls } = require('./met-history-controls.spec');

const IDS = ['classic', 'prismatic', 'void', 'solar', 'arc', 'strand', 'stasis'];

// Every palette, in both modes, keeps text readable (WCAG AA, 4.5:1) on the surfaces it sits on,
// and tells its status fills (cleared, flat, stale, grew) apart from each other and from the card
// at least as well as Classic does.
async function checkPalettes(wrap) {
  return wrap.evaluate(el => {
    const ids = [...el.querySelectorAll('.palette-item')].map(item => item.dataset.palette);
    const hex = value => (value.match(/#[0-9a-f]{6}/gi) || []);
    const rgb = color => {
      if (color.length === 4) color = '#' + [...color.slice(1)].map(x => x + x).join('');
      return [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
    };
    const lum = color => {
      const c = rgb(color).map(v => v / 255).map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const saved = [el.getAttribute('data-palette'), el.getAttribute('data-theme')];
    const failures = [], floor = {};
    for (const id of ids) {
      for (const mode of ['light', 'dark']) {
        if (id === 'classic') el.removeAttribute('data-palette'); else el.setAttribute('data-palette', id);
        el.setAttribute('data-theme', mode);
        const style = getComputedStyle(el), v = name => style.getPropertyValue('--' + name).trim();
        const pairs = [['ink', 'card'], ['ink', 'bg'], ['ink', 'head-bg'], ['muted', 'card'], ['muted', 'bg'],
          ['muted', 'head-bg'], ['accent', 'card'], ['accent', 'bg']];
        for (const key of ['good', 'ok', 'warn', 'bad']) pairs.push([key + '-ink', key + '-bg'], [key + '-ink', 'card']);
        if (id !== 'classic') pairs.push(['on-accent', 'accent-fill'], ['on-accent', 'accent-fill-hi']);
        for (const [fg, bg] of pairs) {
          const r = ratio(v(fg), v(bg));
          if (!(r >= 4.5)) failures.push(`${id} ${mode}: --${fg} on --${bg} is ${r.toFixed(2)}`);
        }
        if (id !== 'classic') for (const stop of hex(v('head-grad'))) {
          const r = ratio(v('title'), stop);
          if (!(r >= 4.5)) failures.push(`${id} ${mode}: --title on header ${stop} is ${r.toFixed(2)}`);
        }
        const fills = ['good-bg', 'ok-bg', 'warn-bg', 'bad-bg', 'card'].map(name => [name, rgb(v(name))]);
        let closest = Infinity, pair = '';
        fills.forEach(([a, x], i) => fills.slice(i + 1).forEach(([b, y]) => {
          const d = Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
          if (d < closest) { closest = d; pair = `--${a} and --${b}`; }
        }));
        if (id === 'classic') floor[mode] = closest;
        else if (closest < floor[mode]) failures.push(`${id} ${mode}: ${pair} are ${closest.toFixed(1)} apart, Classic ${floor[mode].toFixed(1)}`);
      }
    }
    if (saved[0]) el.setAttribute('data-palette', saved[0]); else el.removeAttribute('data-palette');
    el.setAttribute('data-theme', saved[1]);
    return ids.length ? failures : ['no palettes listed'];
  });
}

// The launcher on the page itself, outside the window.
const launcherLook = page => page.locator('#pspiles-launcher').evaluate(el => {
  const s = getComputedStyle(el);
  return { animation: s.animationName, image: s.backgroundImage, color: s.color, background: s.backgroundColor };
});

async function verifyPalettes(browser, source) {
  const { page, host, errors } = await openControls(browser, source);
  try {
    const build = source.match(/@version\s+(\S+)/)[1];
    const wrap = host.locator('#wrap'), toggle = host.locator('#paletteToggle'), menu = host.locator('#paletteMenu');
    const item = id => menu.locator(`.palette-item[data-palette="${id}"]`);
    const look = () => wrap.evaluate(el => {
      const css = (selector, prop) => getComputedStyle(selector ? el.querySelector(selector) : el)[prop];
      return { palette: el.getAttribute('data-palette'), bg: css(null, 'backgroundColor'),
        header: css('.top', 'backgroundImage'), headerColor: css('.top', 'backgroundColor'),
        title: css('#brandTitle', 'fontFamily'), body: css(null, 'fontFamily'),
        pull: css('#livePull', 'backgroundImage'), page: getComputedStyle(document.body).backgroundColor,
        grew: css('.compact-row.up small', 'color'), cleared: css('.compact-row.down small', 'color'),
        pageVar: document.documentElement.style.getPropertyValue('--pspiles-page-bg') };
    });

    // Classic is the default and looks exactly as before.
    const classic = await look();
    const classicLauncher = await launcherLook(page);
    assert.deepEqual([classicLauncher.animation, classicLauncher.background], ['none', 'rgb(35, 47, 62)'],
      'the launcher keeps its navy look under Classic');
    assert.deepEqual([classic.palette, classic.bg, classic.header, classic.pageVar], [null, 'rgb(18, 22, 28)', 'none', ''],
      'with nothing saved the window keeps the original Classic colors');
    assert.equal(await toggle.getAttribute('title'), 'Color theme: Classic');
    assert.equal(await menu.isVisible(), false, 'the menu starts closed');
    assert.deepEqual(await checkPalettes(wrap), [],
      'every palette keeps text readable and its status fills distinct in light and dark');

    // The menu lists Classic and the six Destiny palettes, the current one checked and focused.
    await toggle.click();
    assert.deepEqual([await menu.isVisible(), await toggle.getAttribute('aria-expanded')], [true, 'true']);
    assert.deepEqual(await menu.locator('.palette-item').evaluateAll(items => items.map(b => b.dataset.palette)), IDS);
    assert.deepEqual(await menu.locator('.palette-item').allInnerTexts(),
      ['Classic', 'Prismatic', 'Void', 'Solar', 'Arc', 'Strand', 'Stasis']);
    assert.equal(await item('classic').getAttribute('aria-checked'), 'true');
    assert.equal(await item('classic').evaluate(el => el.getRootNode().activeElement === el), true,
      'opening the menu puts focus on the current theme');
    await wrap.screenshot({ path: screenshot(build, 'Palette-Menu') });

    // Arrow keys move through the list and Enter picks one.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    const prismatic = await look();
    assert.equal(prismatic.palette, 'prismatic', 'Enter on the next item picks Prismatic');
    assert.equal(await menu.isVisible(), false, 'picking a theme closes the menu');
    assert.equal(await toggle.evaluate(el => el.getRootNode().activeElement === el), true, 'focus returns to the button');
    assert.equal(await page.evaluate(() => window.__gmValues.get('bydaytm-palette')), '"prismatic"', 'the choice is saved');
    assert.equal(await toggle.getAttribute('title'), 'Color theme: Prismatic');
    assert.equal(prismatic.bg, 'rgb(17, 16, 31)', 'dark mode uses the dark Prismatic set');
    assert.match(prismatic.header, /linear-gradient/, 'the header carries the Prismatic gradient');
    assert.match(prismatic.pull, /linear-gradient/, 'Pull live takes the accent gradient');
    assert.match(prismatic.title, /Futura|Century Gothic/, 'titles use the display face');
    assert.match(prismatic.body, /Bahnschrift/, 'the rest uses the UI face');
    assert.deepEqual([prismatic.grew, prismatic.cleared], ['rgb(241, 141, 159)', 'rgb(105, 220, 170)'],
      'grown and cleared piles take the Prismatic pink and mint');
    assert.notDeepEqual([prismatic.grew, prismatic.cleared], [classic.grew, classic.cleared]);
    const prismLauncher = await launcherLook(page);
    assert.deepEqual([prismLauncher.animation, prismLauncher.color], ['pspiles-launch-prism', 'rgb(249, 214, 244)'],
      'under Prismatic the launcher shimmers and glows in the theme colors');
    assert.match(prismLauncher.image, /linear-gradient/);
    assert.deepEqual([prismatic.pageVar, prismatic.page], ['#11101F', 'rgb(17, 16, 31)'],
      'the dark Count Portal page around the window takes the same palette');
    await wrap.screenshot({ path: screenshot(build, 'Palette-Prismatic-Dark') });
    // Pull month has no pull state of its own; it still gets the gradient, not light accent text as a fill.
    await host.locator('#pageTabs button[data-page="rank"]').click();
    assert.deepEqual(await host.locator('#pullStandingsMonth').evaluate(el => {
      const s = getComputedStyle(el);
      return [/linear-gradient/.test(s.backgroundImage), s.color];
    }), [true, 'rgb(255, 255, 255)'], 'Pull month on Rank takes the accent gradient with readable text');
    await host.locator('#pageTabs button[data-page="counts"]').click();

    // The header layout holds with the wider display face.
    const titleLine = () => wrap.evaluate(el => {
      const box = selector => el.querySelector(selector).getBoundingClientRect();
      const frame = el.getBoundingClientRect(), title = box('#brandTitle'), clock = box('#headerClock');
      return { shared: clock.top < title.bottom && box('.window-ctl').top < title.bottom,
        offCenter: Math.abs((clock.left + clock.right) / 2 - (frame.left + frame.right) / 2),
        overlap: title.right > clock.left || clock.right > box('.window-ctl').left };
    });
    for (const width of ['', '488px']) {
      await wrap.evaluate((el, w) => { el.style.width = w; }, width);
      const line = await titleLine();
      assert.deepEqual([line.shared, line.overlap], [true, false], `title, countdown and buttons share one line (${width || 'default'})`);
      assert.ok(line.offCenter <= 24, `the countdown stays in the middle (${width || 'default'})`);
    }
    await wrap.evaluate(el => { el.style.width = ''; });

    // Light mode switches to the light set of the same palette; the page goes back to native Count Portal.
    await host.locator('#themeToggle').click();
    const light = await look();
    assert.deepEqual([light.palette, light.bg, light.page], ['prismatic', 'rgb(248, 245, 252)', 'rgba(0, 0, 0, 0)']);
    await wrap.screenshot({ path: screenshot(build, 'Palette-Prismatic-Light') });

    // MET keeps its red header over any palette, and the gradient returns after.
    await host.locator('#headerMetToggle').click();
    const met = await look();
    assert.equal(met.header, 'none', 'MET replaces the palette gradient');
    assert.notEqual(met.headerColor, light.headerColor, 'MET shows its own header color');
    await host.locator('#headerMetToggle').click();
    assert.match((await look()).header, /linear-gradient/);

    // Escape closes only the menu; a click elsewhere closes it too.
    await toggle.click();
    await page.keyboard.press('Escape');
    assert.equal(await menu.isVisible(), false, 'Escape closes the menu');
    assert.equal(await wrap.isVisible(), true, 'Escape with the menu open leaves the window open');
    await toggle.click();
    await host.locator('#pageTabs').click({ position: { x: 4, y: 4 } });
    assert.equal(await menu.isVisible(), false, 'clicking elsewhere closes the menu');
    await toggle.click();
    await page.mouse.click(300, 500); // left of the window, clear of the launcher
    assert.equal(await menu.isVisible(), false, 'clicking the page behind the window closes the menu');

    // Classic restores the original look and clears the page colors.
    await toggle.click();
    await item('classic').click();
    const back = await look();
    assert.deepEqual([back.palette, back.bg, back.header, back.pageVar], [null, 'rgb(246, 247, 249)', 'none', '']);
    assert.deepEqual((await launcherLook(page)).animation, 'none', 'Classic stops the launcher glow');
    assert.equal(await page.evaluate(() => window.__gmValues.get('bydaytm-palette')), '"classic"');
    assert.deepEqual(errors, []);
  } finally { await page.close(); }

  // A saved theme applies to the page as soon as the script starts, before the window opens.
  const saved = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  try {
    await saved.addInitScript(() => {
      const values = new Map([['bydaytm-palette', '"void"'], ['bydaytm-theme', '"dark"'],
        ['bydaytm-autopull', 'false'], ['bydaytm-panel-open', 'false']]);
      window.GM_getValue = (key, fallback) => values.has(key) ? values.get(key) : fallback;
      window.GM_setValue = (key, value) => values.set(key, value);
      window.GM_deleteValue = key => values.delete(key);
      window.GM_listValues = () => [...values.keys()];
      window.GM_setClipboard = () => {};
      window.GM_registerMenuCommand = () => {};
    });
    await saved.route('https://count-portal.corp.example.com/**', route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<html><head></head><body><div class="well">Report</div></body></html>'
    }));
    await saved.goto('https://count-portal.corp.example.com/SITE1/icqa/piles/report');
    await saved.addScriptTag({ content: source });
    assert.equal(await saved.evaluate(() => getComputedStyle(document.querySelector('.well')).backgroundColor),
      'rgb(33, 24, 47)', 'a saved Void theme tints the report page with the panel closed');
    await saved.locator('#pspiles-launcher').click();
    const host = saved.locator('#pspiles-host');
    assert.equal(await host.locator('#wrap').getAttribute('data-palette'), 'void', 'the window opens in the saved theme');
    assert.equal((await launcherLook(saved)).animation, 'pspiles-launch-glow', 'a subclass theme gives the launcher its glow');
    assert.equal(await host.locator('#paletteToggle').getAttribute('title'), 'Color theme: Void');
  } finally { await saved.close(); }
}

module.exports = { verifyPalettes };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ headless: true,
    executablePath: process.env.PS_PILES_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try { await verifyPalettes(browser, fs.readFileSync(SCRIPT, 'utf8')); console.log('Color theme checks passed.'); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
