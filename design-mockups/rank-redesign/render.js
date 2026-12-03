const path = require('path');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1660, height: 930 }, deviceScaleFactor: 1 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    for (let variant = 1; variant <= 6; variant++) {
      await page.goto(pathToFileURL(path.join(__dirname, 'concepts.html')).href + '?v=' + variant);
      await page.locator('.app').waitFor();
      if (errors.length) throw new Error(errors.join('\n'));
      const metrics = await page.evaluate(() => ({
        width: document.documentElement.scrollWidth,
        height: document.documentElement.scrollHeight,
        mock: !!document.querySelector('.mock'),
        week: document.body.innerText.includes('10,240'),
        month: document.body.innerText.includes('2,800'),
        generated: document.body.innerText.includes('+1,520')
      }));
      if (!metrics.mock || !metrics.week || !metrics.month || !metrics.generated)
        throw new Error(`Concept ${variant} misses a required label: ${JSON.stringify(metrics)}`);
      const arithmetic = await page.evaluate(() => {
        const { week, month, weeklyAreas } = window.__rankMockData;
        return [...week, ...month].every(crew => crew.cleared / crew.complete === crew.avg) &&
          week.reduce((sum, crew) => sum + crew.complete, 0) === 14 &&
          month.reduce((sum, crew) => sum + crew.complete, 0) === 54 &&
          weeklyAreas.reduce((sum, area) => sum + area.cleared, 0) ===
            week.reduce((sum, crew) => sum + crew.cleared, 0) &&
          weeklyAreas[0].cleared === Math.max(...weeklyAreas.map(area => area.cleared));
      });
      if (!arithmetic) throw new Error(`Concept ${variant} has inconsistent mock metrics`);
      const filename = `rank-concept-0${variant}.png`;
      await page.screenshot({ path: path.join(__dirname, filename), fullPage: true });
      if (variant === 6) {
        if (!await page.locator('.share-card').innerText().then(text =>
          text.includes('Main area of the week') && text.includes('EOL · 9,120')))
          throw new Error('The share card is missing the weekly main area');
        await page.locator('.share-section').screenshot({ path: path.join(__dirname, 'rank-share-section.png') });
        await page.locator('.share-card').screenshot({ path: path.join(__dirname, 'rank-share-card.png') });
      }
      console.log(`${filename} ${metrics.width}x${metrics.height}`);
    }
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
