import assert from "node:assert/strict";
import test from "node:test";
import { access, mkdtemp, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

test('static PWA shell references and CSS cache-bust', async () => {
  const html = await readFile(new URL('index.html', import.meta.url), 'utf8');
  const sw = await readFile(new URL('sw.js', import.meta.url), 'utf8');
  const shell = JSON.parse(sw.match(/^const SHELL = (\[[^\n]+\]);$/m)[1]);
  const cache = sw.match(/^const CACHE = "([^"]+)";$/m)[1];
  const refs = [...html.matchAll(/<(?:link|script)\b[^>]*\b(?:href|src)="([^"]+)"/g)]
    .map(match => match[1]);
  const cssRefs = refs.filter(ref => /^style\.css(?:\?|$)/.test(ref));
  assert.deepEqual(cssRefs, ['style.css?v=128']);
  assert.deepEqual(shell.filter(ref => /^style\.css(?:\?|$)/.test(ref)), cssRefs);
  assert.equal(cache, 'sd-v143');
  assert.equal(new Set(shell).size, shell.length, 'duplicate shell reference');
  assert.ok(!sw.includes('style.css?v=119') && !html.includes('style.css?v=119'), 'stale CSS URL');
  for (const ref of refs) assert.ok(shell.includes(ref), `index reference missing from shell: ${ref}`);
  for (const ref of shell) await access(new URL(ref.split('?')[0], import.meta.url));
  const manifest = JSON.parse(await readFile(new URL('manifest.webmanifest', import.meta.url), 'utf8'));
  for (const { src } of manifest.icons) {
    assert.ok(shell.some(ref => ref.split('?')[0] === src.split('?')[0]), `manifest icon missing from shell: ${src}`);
    await access(new URL(src.split('?')[0], import.meta.url));
  }
});

// Offline CSS-only regression: application scripts are removed and no network is allowed.
const chromium = process.env.CHROMIUM || "chromium";
const available = spawnSync(chromium, ["--version"]).status === 0 &&
  spawnSync("python3", ["-c", "import playwright.sync_api"]).status === 0;
const runner = String.raw`
import json, os, shutil, sys
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=shutil.which(sys.argv[1]), headless=True,
        args=['--no-sandbox', '--disable-background-networking', '--disable-features=IsolateOrigins'])
    context = browser.new_context(viewport={'width': int(sys.argv[3]), 'height': int(sys.argv[4])},
        color_scheme=sys.argv[5], reduced_motion=sys.argv[6])
    page = context.new_page()
    requests = []
    page.on('request', lambda request: requests.append(request.url))
    page.goto(sys.argv[2], wait_until='domcontentloaded')
    page.locator('body[data-timer-test]').wait_for(state='attached', timeout=10000)
    print(page.locator('body').get_attribute('data-timer-test'))
    network = [url for url in requests if not url.startswith('file:')]
    if network:
        raise RuntimeError('unexpected network request: ' + network[0])
    if os.environ.get('TIMER_SCREENSHOTS'):
        os.makedirs(os.environ['TIMER_SCREENSHOTS'], exist_ok=True)
        page.add_style_tag(content='*,*::before,*::after{animation:none!important;transition:none!important}')
        page.screenshot(path=os.path.join(os.environ['TIMER_SCREENSHOTS'], sys.argv[7] + '-idle.png'), animations='disabled')
        page.evaluate("window.__timerTestState('running')")
        page.screenshot(path=os.path.join(os.environ['TIMER_SCREENSHOTS'], sys.argv[7] + '-running.png'), animations='disabled')
        page.evaluate("window.__timerTestState('picker')")
        page.screenshot(path=os.path.join(os.environ['TIMER_SCREENSHOTS'], sys.argv[7] + '-picker.png'), animations='disabled')
    browser.close()
`;
const cssChecks = String.raw`
(() => {
  const check = (condition, message) => { if (!condition) throw Error(message); };
  const $ = id => document.getElementById(id);
  const box = element => element.getBoundingClientRect();
  const style = (element, pseudo = undefined) => getComputedStyle(element, pseudo);
  const visible = element => box(element).width > 0 && box(element).height > 0 && style(element).opacity !== '0';
  const overlap = (a, b) => a.left < b.right - .5 && a.right > b.left + .5 && a.top < b.bottom - .5 && a.bottom > b.top + .5;
  const center = (a, b) => Math.abs((a.left + a.right) / 2 - (b.left + b.right) / 2) < 1.5;
  const near = (a, b) => Math.abs(a - b) < 1.5;
  const actions = document.querySelector('.top-actions');
  const shortcuts = [...actions.querySelectorAll('.icon-btn')];
  const shortcutChecks = () => {
    const top = document.querySelector('.top'), bounds = box(actions), buttons = shortcuts.map(box);
    check(shortcuts.length === 6 && shortcuts.every(visible), 'all six shortcuts must be visible');
    for (let i = 1; i < buttons.length; i++) check(near(buttons[0].top, buttons[i].top), 'shortcuts must stay on one clean horizontal row');
    check(bounds.left >= 0 && bounds.right <= innerWidth + 1, 'shortcut group overflows viewport');
    check(!overlap(bounds, box(top.firstElementChild)), 'shortcuts overlap brand/date');
    for (let i = 0; i < buttons.length; i++) for (let j = i + 1; j < buttons.length; j++) check(!overlap(buttons[i], buttons[j]), 'shortcuts overlap each other');
  };
  const main = $('fc-main'), focus = $('focus'), time = $('fc-time'), heading = $('fc-heading'), hist = $('fc-hist'), subj = $('fc-subj');
  check(main && focus && time && heading && hist && subj, 'timer structure is incomplete');
  check(document.querySelector('#fc-subject-icon') === null, 'decorative stationery icon should be removed');
  check(document.querySelector('#fc-goal') === null, 'synthetic goal track should be removed');
  check(style(document.body).backgroundImage === 'none', 'unexpected body image/network asset');
  const assertState = state => {
    if (state === 'running') { focus.classList.remove('is-choosing'); subj.hidden = true; focus.classList.add('is-running'); heading.textContent = '英文'; time.textContent = '123:45:56'; }
    else if (state === 'picker') { focus.classList.remove('is-running'); focus.classList.add('is-choosing'); subj.hidden = false; heading.textContent = '專注'; time.textContent = '1:40:00'; }
    else { focus.classList.remove('is-running', 'is-choosing'); subj.hidden = true; heading.textContent = '專注'; time.textContent = '0:00:00'; }
    shortcutChecks();
    check(visible(heading) && visible(hist) && visible(time), 'timer controls must remain visible');
    if (innerWidth >= 900) {
      check(box(heading).right < box(time).left, 'desktop timer label and clock should align horizontally without overlap');
      check(box(hist).left >= box(main).right - 1, 'desktop history button should sit cleanly beside main timer');
    } else {
      check(center(box(time), box(main)), 'mobile clock is not centered inside main control');
    }
    check(box(main).width <= innerWidth + 1 && box(focus).right <= innerWidth + 1, 'timer overflows viewport');
    check(!overlap(box(heading), box(hist)), 'timer label overlaps history button');
    if (state === 'picker') {
      const buttons = [...subj.querySelectorAll('button')];
      check(buttons.length === 5 && buttons.every(visible), 'picker must show five visible subject buttons');
      for (let i = 0; i < buttons.length; i++) {
        check(box(buttons[i]).left >= box(focus).left && box(buttons[i]).right <= box(focus).right + 1, 'subject button overflows timer');
        for (let j = i + 1; j < buttons.length; j++) check(!overlap(box(buttons[i]), box(buttons[j])), 'subject buttons overlap');
      }
    }
    check(document.documentElement.scrollWidth <= innerWidth + 1, 'page has horizontal overflow');
  };
  document.body.dataset.tab = 'focus';
  $('date').textContent = '2026-10-18　Sun';
  $('countdown').textContent = '倒數 153 天';
  window.__timerTestState = state => assertState(state);
  try {
    assertState('idle'); assertState('running');
    for (const label of ['英文', '化學', '生物', '物理', '生化']) { heading.textContent = label; assertState('running'); }
    assertState('picker'); assertState('idle'); document.body.dataset.timerTest = 'PASS';
  }
  catch (error) { document.body.dataset.timerTest = 'FAIL: ' + error.message; }
})();`;

for (const [name, width, height, scheme, motion] of [
  ['desktop-900', 900, 560, 'light', 'no-preference'], ['desktop-1100', 1100, 700, 'light', 'reduce'],
  ['desktop-1515', 1515, 1008, 'dark', 'no-preference'],
  ['desktop-1560', 1560, 900, 'dark', 'no-preference'], ['desktop-1920', 1920, 1080, 'light', 'no-preference'],
  ['mobile-320', 320, 740, 'dark', 'reduce'],
  ['mobile', 390, 844, 'light', 'reduce'], ['breakpoint', 899, 800, 'dark', 'no-preference'], ['short', 1100, 550, 'light', 'reduce'],
]) {
  test(`offline timer CSS alignment: ${name}`, { skip: available ? false : 'requires Python Playwright and Chromium' }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'timer-layout-'));
    try {
      await copyFile(new URL('style.css', import.meta.url), join(directory, 'style.css'));
      let html = await readFile(new URL('index.html', import.meta.url), 'utf8');
      html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'none'; worker-src 'none'>`)
        .replace(/<link[^>]+rel="(?:manifest|icon|apple-touch-icon)"[^>]*>/g, '')
        .replace('</body>', `<script>${cssChecks}</script></body>`);
      const page = join(directory, 'index.html'); await writeFile(page, html);
      const result = spawnSync('python3', ['-c', runner, chromium, pathToFileURL(page).href,
        String(width), String(height), scheme, motion, name], { encoding: 'utf8', timeout: 60000 });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.equal(result.stdout.trim(), 'PASS', result.stdout);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
}
