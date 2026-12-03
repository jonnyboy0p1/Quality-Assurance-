import fs from 'fs';
import path from 'path';

const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const src = fs.readFileSync(path.join(dir, 'dnm-sorter.html'), 'utf8');
const styleMatch = src.match(/<style>([\s\S]*?)<\/style>/);
const bodyMatch = src.match(/<body>([\s\S]*?)<script>/);
const scriptMatch = src.match(/<script>\s*\n\(function \(\) \{([\s\S]*?)\}\)\(\);\s*<\/script>/);
if (!styleMatch || !bodyMatch || !scriptMatch) throw new Error('parse failed');

let css = styleMatch[1];
css = css.replace(/:root \{/g, '#dnmApp {');
css = css.replace(/^body \{/gm, '#dnmApp {');
css = css.replace(/^body\./gm, '#dnmApp.');
css = css.replace(/^html\.embed-mode/gm, '#dnmApp.embed-mode');
css = css.replace(/body\.embed-mode/g, '#dnmApp.embed-mode');
css = css.replace(/html\.embed-mode/g, '#dnmApp.embed-mode');
css = css.replace(/body\.view-/g, '#dnmApp.view-');
css = '/* DNM + Permission Lost — scoped for dashboard embed */\n' + css;

const body = bodyMatch[1].trim();
const markup = body
  .replace(/<main>/, '<div id="dnmApp" class="dnm-native embed-mode">')
  .replace(/<\/main>/, '</div>');

let js = scriptMatch[1];
js = js.replace(/document\.body\.classList/g, 'root.classList');
js = js.replace(/document\.documentElement\.classList/g, 'root.classList');

const fullJs = `(function () {
  'use strict';
  function bootDnmSorter(opts) {
    opts = opts || {};
    var root = opts.root || document.getElementById('dnmApp');
    if (!root) return;
    if (root.dataset.dnmReady === '1') return;
    root.dataset.dnmReady = '1';
    if (opts.embedded !== false) root.classList.add('embed-mode');
${js}
  }
  window.bootDnmSorter = bootDnmSorter;
  if (document.getElementById('dnmApp')) bootDnmSorter();
})();
`;

fs.writeFileSync(path.join(dir, 'dnm-sorter.css'), css);
fs.writeFileSync(path.join(dir, 'dnm-sorter-app.html'), markup.trim());
fs.writeFileSync(path.join(dir, 'dnm-sorter.js'), fullJs);
console.log('extracted', { css: css.length, markup: markup.length, js: fullJs.length });
