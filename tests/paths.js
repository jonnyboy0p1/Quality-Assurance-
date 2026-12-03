// Shared locations so the specs work from any working directory.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'PS Piles.user.js');
const SCREENSHOTS = path.join(ROOT, 'docs', 'screenshots');

// Screenshot path for the current build, e.g. docs/screenshots/PS-Piles-v1.12.8-Rank-Detail.png
function screenshot(build, name) {
  fs.mkdirSync(SCREENSHOTS, { recursive: true });
  return path.join(SCREENSHOTS, `PS-Piles-v${build}-${name}.png`);
}

module.exports = { SCRIPT, screenshot };
