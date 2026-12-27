const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'))).version;
const stage = path.join(root, 'dist', `BackgroundSearch-v${version}-chrome`);
const output = path.join(root, 'test-results', `installed-${Date.now()}`);
fs.mkdirSync(output, { recursive: true });
const report = { version, browser: '', isolatedHeadless: true, checks: [], pageErrors: [], network: [], outside: [], blockedConnections: [], destinations: [] };
const fixture = `<!doctype html><html lang="en"><meta charset="utf-8"><title>A quieter way to browse</title>
<style>body{margin:0;background:#101826;color:#e9eefb;font:18px/1.7 system-ui}main{max-width:790px;margin:65px auto;padding:0 30px}small{font-size:12px;color:#8fc2ff;letter-spacing:2px}h1{font-size:42px;line-height:1.2;margin:20px 0}p{color:#c8d5e9}a{color:#8fc2ff}.card{padding:28px;border:1px solid #354054;border-radius:12px;background:#172234;margin-top:36px}</style>
<main><small>LOCAL DEMONSTRATION PAGE</small><h1>A quieter way to browse.</h1><p>Read an article. Look up something unfamiliar. Keep the original page right where you left it.</p><div class="card"><p>Select a topic to explore:</p><p id="selection">CSS grid layout</p><a id="new-tab" target="_blank" href="/next">Read the next page</a></div></main></html>`;
const server = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html'); response.setHeader('Access-Control-Allow-Origin', '*');
  if (request.url === '/strict') response.setHeader('Content-Security-Policy', "img-src 'none'");
  if (request.url === '/frames') return response.end(`<!doctype html><title>Frames</title><style>iframe{width:320px;height:260px}</style><p id="selection">CSS grid layout</p>
<iframe name="same" src="/keys"></iframe><iframe name="other" src="http://plain.test/"></iframe><iframe name="inline" srcdoc="<p id='selection'>CSS grid layout</p>"></iframe>`);
  if (request.url === '/list') return response.end('<!doctype html><title>Parts</title><pre id="parts">alpha\nbeta\n\ngamma</pre><textarea id="box">one\ntwo</textarea>');
  response.end(request.url === '/keys' ? '<!doctype html><title>Keys</title><p id="selection">CSS grid layout</p><input id="notes" value="css grid"><a id="after" href="#after">Next link</a>' : fixture);
});
server.on('connect', (request, socket) => {
  report.blockedConnections.push(request.url);
  socket.on('error', error => {
    if (error.code !== 'ECONNRESET') { report.proxyError = error.message; process.exitCode = 1; }
  });
  socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
});
let context;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, label) {
  for (let tries = 0; tries < 50; tries++) { if (await check()) return; await delay(100); }
  throw new Error(label);
}
function passed(label) { report.checks.push(label); }
async function selectText(page) {
  await page.locator('#selection').click();
  const rect = await page.locator('#selection').boundingBox();
  await page.mouse.move(rect.x + 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect.x + 131, rect.y + rect.height / 2, { steps: 16 });
  await page.mouse.up();
  await waitFor(() => page.locator('bs-quickmenu').count(), 'Quick Menu did not appear');
  await delay(250);
}
async function screenshot(page, name) { await delay(300); await page.screenshot({ path: path.join(output, name + '.png'), animations: 'disabled' }); }

(async () => {
  for (const name of ['background.js', 'store.js', 'content.js', 'quickmenu.js', 'popup.html', 'popup.js', 'sidepanel.html', 'sidepanel.js', 'privacy.html', 'INSTALL.html']) {
    assert.equal(fs.readFileSync(path.join(stage, name), 'utf8'), fs.readFileSync(path.join(root, name), 'utf8'), `Stale packaged file: ${name}`);
  }
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  context = await chromium.launchPersistentContext(path.join(output, 'owned-profile'), {
    headless: false, args: ['--headless=new', `--disable-extensions-except=${stage}`, `--load-extension=${stage}`],
    viewport: { width: 400, height: 600 }, colorScheme: 'dark', deviceScaleFactor: 1,
    proxy: { server: origin, bypass: '127.0.0.1' },
  });
  report.browser = context.browser().version();
  const intercept = async route => {
    const url = route.request().url();
    if (url.startsWith(origin) || url.startsWith('chrome-extension:') || url === 'http://plain.test/') return route.continue();
    if (/^https:\/\/(www\.google\.com\/search|github\.com\/search|www\.youtube\.com\/results)/.test(url)) {
      report.network.push({ url, method: route.request().method(), fixtureResponse: true });
      return route.fulfill({ contentType: 'text/html', body: '<title>Owned search-result fixture</title><p>Search URL received by the local test harness.</p>' });
    }
    report.outside.push(url);
    return route.abort();
  };
  await context.route('**/*', intercept);
  context.on('page', page => page.on('pageerror', error => report.pageErrors.push({ url: page.url(), message: error.message })));
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionOrigin = `chrome-extension://${new URL(worker.url()).host}`;
  // The browser reuses a blank tab, or a settings tab that's already open. So this goes before the page below, which has the same address.
  await worker.evaluate(() => chrome.runtime.openOptionsPage());
  let settingsTab;
  await waitFor(() => settingsTab = context.pages().find(page => page.url() === `${extensionOrigin}/popup.html`), 'Settings did not open in a tab');
  await settingsTab.setViewportSize({ width: 1100, height: 700 });
  await settingsTab.locator('[data-engine-id="pubmed"]').waitFor();
  assert.equal(await settingsTab.evaluate(() => [document.getElementById('engineList'), document.body].some(box => box.scrollHeight > box.clientHeight)), false, 'Settings scroll inside themselves in a tab');
  assert.equal(await settingsTab.locator('#openInTab').isVisible(), false);
  await screenshot(settingsTab, 'settings-tab');
  await settingsTab.goto('about:blank');
  passed('Settings open in a tab, where the engine list has no scroll bar of its own');
  const popup = await context.newPage();
  // Playwright can't open the toolbar popup itself, so this tab is told it isn't one.
  await popup.addInitScript(() => { chrome.tabs.getCurrent = async () => undefined; });
  await popup.goto(`${extensionOrigin}/popup.html`);
  await popup.locator('[data-engine-id="google"]').waitFor();
  assert.equal(await popup.locator('#engineList .toggle-row').count(), 30);
  assert.equal(await popup.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false);
  passed('Installed package loads all 30 engines without horizontal overflow');
  for (const id of ['github', 'youtube', 'duckduckgo']) {
    await popup.locator('#filterInput').fill(id === 'duckduckgo' ? 'DuckDuckGo' : id);
    await popup.locator(`[data-engine-id="${id}"] .toggle-switch`).click();
  }
  await popup.locator('#filterInput').fill('');
  await popup.locator('#quickMenu').locator('..').click();
  await waitFor(() => worker.evaluate(async () => (await chrome.storage.sync.get('quickMenu')).quickMenu), 'Quick Menu setting was not saved');
  await popup.evaluate(() => window.scrollTo(0, 0));
  await screenshot(popup, 'settings-dark');
  await popup.locator('#advancedSettings summary').click();
  await popup.locator('#themeCtrl [data-val="light"]').click();
  await popup.locator('#advancedSettings summary').click();
  await popup.evaluate(() => window.scrollTo(0, 0));
  await screenshot(popup, 'settings-light');
  await popup.locator('#advancedSettings summary').click();
  await popup.locator('#themeCtrl [data-val="dark"]').click();
  await popup.locator('#middleClickCapture').locator('..').click();
  await popup.locator('#newRulePattern').fill('*.example.org');
  await popup.locator('#addSiteRuleBtn').click();
  await waitFor(async () => await popup.locator('#siteRuleList .rule-row').count() === 1, 'The site rule was not added');
  await screenshot(popup, 'advanced-settings');
  await popup.locator('#newGroupName').fill('Dev');
  await popup.locator('#addGroupBtn').click();
  await popup.locator('.group-row').waitFor();
  await popup.locator('#toggleAddEngine').click();
  await popup.locator('#toggleOpenSearch').click();
  const small = await popup.evaluate(() => [...document.querySelectorAll('button, select, input, summary, a')].filter(node => node.checkVisibility() && node.offsetParent)
    .map(node => ({ what: node.id || node.className, width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height }))
    .filter(({ width, height }) => width < 24 || height < 24));
  assert.deepEqual(small, []);
  assert.equal(await popup.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false);
  await popup.locator('#advancedSettings summary').click();
  await screenshot(popup, 'settings-groups');
  await popup.locator('#advancedSettings summary').click();
  passed('Every control in the settings is at least 24 pixels wide and high');
  const github = () => popup.locator('#engineList .toggle-row').evaluateAll(rows => rows.findIndex(row => row.dataset.engineId === 'github'));
  const start = await github();
  await popup.getByRole('button', { name: 'Move GitHub up' }).press('Enter');
  await waitFor(async () => await github() === start - 1, 'The engine did not move up');
  await popup.locator(':focus').press('Enter');
  await waitFor(async () => await github() === start - 2, 'The button did not keep focus');
  assert.equal(await popup.locator('#engineMoved').textContent(), `GitHub is now ${start - 1} of 30`);
  passed('Engines move with buttons from the keyboard, and the pressed button keeps focus');
  passed('Engine choices, themes and site rules save through their real controls');

  const page = await context.newPage();
  await page.setViewportSize({ width: 1100, height: 700 });
  await page.goto(origin);
  await delay(550);
  await page.bringToFront();
  await waitFor(() => worker.evaluate(async url => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].url === url, origin + '/'), 'Reading tab was not selected');
  await selectText(page);
  await screenshot(page, 'quick-menu');
  const menu = await page.locator('bs-quickmenu').boundingBox();
  await page.mouse.click(menu.x + 18, menu.y + 18);
  const searchTabs = () => worker.evaluate(async () => (await chrome.tabs.query({})).filter(tab => tab.url?.startsWith('https://www.google.com/search')));
  await waitFor(async () => (await searchTabs()).length > 0, 'Quick Menu did not create a provider tab');
  const searchUrl = new URL((await searchTabs())[0].url);
  report.destinations.push(searchUrl.href);
  assert.ok(searchUrl.searchParams.get('q')?.trim());
  const activeAfterQuick = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].url);
  assert.equal(activeAfterQuick, origin + '/');
  passed('Real Quick Menu click opens a provider URL and preserves the reading tab');
  // This page's own rules forbid images. The menu's shadow root is closed, so look inside through the debugger.
  await page.goto(`${origin}/strict`);
  await selectText(page);
  const inspector = await context.newCDPSession(page);
  await inspector.send('DOM.enable');
  const { nodes } = await inspector.send('DOM.getFlattenedDocument', { depth: -1, pierce: true });
  const iconWidths = [];
  for (const { nodeId } of nodes.filter(node => node.nodeName === 'IMG')) {
    const { object } = await inspector.send('DOM.resolveNode', { nodeId });
    iconWidths.push((await inspector.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: 'function () { return this.naturalWidth; }' })).result.value);
  }
  assert.deepEqual(iconWidths, [32, 32, 32, 32]);
  await inspector.detach();
  passed('Quick Menu icons show on a page that forbids images');

  // From the keyboard. The accessibility tree is what a screen reader gets, closed shadow root included.
  await page.goto(`${origin}/keys`);
  await delay(550);
  const reader = await context.newCDPSession(page);
  const menuNow = async () => {
    const nodes = (await reader.send('Accessibility.getFullAXTree')).nodes.filter(node => !node.ignored);
    const buttons = nodes.filter(node => node.role.value === 'button');
    return { toolbar: nodes.find(node => node.role.value === 'toolbar')?.name.value, names: buttons.map(node => node.name.value),
      on: buttons.findIndex(node => node.properties.some(({ name, value }) => name === 'focused' && value.value)) };
  };
  const opens = () => waitFor(async () => (await menuNow()).toolbar === 'Search the selected text', 'The keyboard selection did not open the Quick Menu');
  const closes = () => waitFor(async () => !(await menuNow()).toolbar, 'The Quick Menu did not close');
  const focused = () => page.evaluate(() => document.activeElement.id || document.activeElement.localName);
  await page.evaluate(() => {
    getSelection().selectAllChildren(document.getElementById('selection'));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }));
    document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }));
  });
  await delay(150);
  assert.equal((await menuNow()).toolbar, undefined, 'A page opened the Quick Menu with keys of its own');
  await page.keyboard.press('Shift+ArrowLeft');
  await opens();
  assert.equal(await focused(), 'body');
  await page.keyboard.press('Tab');
  const { names, on } = await menuNow();
  assert.ok(names.length > 2 && names.every(name => name.startsWith('Search ')) && on === 0, JSON.stringify({ names, on }));
  for (const [key, expected] of [['ArrowRight', 1], ['ArrowDown', 2], ['Home', 0], ['ArrowLeft', names.length - 1], ['ArrowRight', 0], ['ArrowUp', names.length - 1]]) {
    await page.keyboard.press(key);
    assert.equal((await menuNow()).on, expected, key);
  }
  await page.keyboard.press('Escape');
  await closes();
  assert.equal(await focused(), 'body');
  const selectNotes = async () => { await page.locator('#notes').press('End'); await page.locator('#notes').press('Shift+Home'); await opens(); assert.equal(await focused(), 'notes'); };
  await selectNotes();
  await screenshot(page, 'quick-menu-keys');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await closes();
  assert.equal(await focused(), 'after', 'Tab did not carry on from the text box');
  await selectNotes();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await waitFor(async () => (await searchTabs()).some(tab => new URL(tab.url).searchParams.get('q') === 'css grid'), 'Enter on a Quick Menu button opened no search');
  await closes();
  assert.equal(await focused(), 'notes');
  await page.keyboard.press('Shift+End');
  await page.keyboard.press('Shift+Home');
  await opens();
  await page.keyboard.press('x');
  await closes();
  await reader.detach();
  passed('Quick Menu opens for a keyboard selection without taking focus, and works with Tab, arrow keys, Enter and Escape');
  await page.goto(origin);
  await popup.locator('[data-engine-id="google"] .bg-badge').click();
  await waitFor(() => worker.evaluate(async () => (await chrome.storage.sync.get('fgEngines')).fgEngines?.includes('google')), 'Foreground choice was not saved');
  await page.bringToFront();
  await selectText(page);
  const foregroundMenu = await page.locator('bs-quickmenu').boundingBox();
  await page.mouse.click(foregroundMenu.x + 18, foregroundMenu.y + 18);
  await delay(400);
  report.foregroundCheck = await worker.evaluate(async () => ({ settings: await chrome.storage.sync.get(['fgEngines']), tabs: (await chrome.tabs.query({})).map(({id,url,active,windowId}) => ({id,url,active,windowId})) }));
  assert.ok((await worker.evaluate(async () => (await chrome.tabs.query({active:true,currentWindow:true}))[0].url)).startsWith('https://www.google.com/search'), 'FG result lost focus');
  passed('An explicit foreground engine target overrides the background-tab default');

  // The page only sees a middle click the extension didn't take.
  const middleClick = async () => {
    await page.bringToFront();
    await page.evaluate(() => { window.seen = 0; window.onauxclick = () => { window.seen++; }; });
    await page.locator('#new-tab').click({ button: 'middle' });
    await delay(500);
    return page.evaluate(() => window.seen);
  };
  const linkTabs = () => worker.evaluate(async url => (await chrome.tabs.query({})).filter(tab => (tab.url || tab.pendingUrl) === url).map(tab => tab.id), origin + '/next');
  const closeLinkTabs = async () => worker.evaluate(ids => chrome.tabs.remove(ids), await linkTabs());
  await page.bringToFront();
  await page.evaluate(() => {
    for (let i = 0; i < 3; i++) document.getElementById('new-tab').dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
  });
  await delay(500);
  assert.deepEqual(await linkTabs(), [], 'Middle clicks faked by the page opened tabs');
  assert.equal(await middleClick(), 0, 'Middle-click capture let a real middle click through');
  assert.equal((await linkTabs()).length, 1);
  await closeLinkTabs();
  passed('Middle-click capture opens a link once for a real click and never for one the page fakes');
  await popup.locator('#middleClickCapture').locator('..').click();
  await waitFor(() => worker.evaluate(async () => (await chrome.storage.sync.get('middleClickCapture')).middleClickCapture === false), 'Middle capture did not disable');
  await delay(200);
  assert.equal(await middleClick(), 1, 'The extension took a middle click with capture off');
  await closeLinkTabs();
  passed('Turning off middle-click capture restores native link handling on an already-open page');

  const activeTabUrl = () => worker.evaluate(async () => (await chrome.tabs.query({})).filter(tab => tab.active).map(tab => tab.url || tab.pendingUrl).join(' '));
  await page.bringToFront();
  await page.locator('#new-tab').click();
  await waitFor(() => worker.evaluate(async url => (await chrome.tabs.query({})).some(tab => (tab.url || tab.pendingUrl) === url), origin + '/next'), 'Link did not open its tab');
  await delay(500);
  assert.equal(await activeTabUrl(), origin + '/', 'A link opened in its own tab took focus from the reading page');
  passed('A link that opens its own tab stays behind the reading page');
  const [pageWindow] = await Promise.all([context.waitForEvent('page'), page.evaluate(() => { window.open('/next?small', 'small', 'popup,width=400,height=300'); })]);
  await delay(700);
  const popupWindow = await worker.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url }), { type } = await chrome.windows.get(tab.windowId);
    return { type, active: tab.active, focused: (await chrome.windows.getLastFocused()).id === tab.windowId };
  }, `${origin}/next?small`);
  assert.deepEqual(popupWindow, { type: 'popup', active: true, focused: true });
  await pageWindow.close();
  await page.bringToFront();
  passed('A popup window a page opens keeps focus');
  const browserSession = await context.browser().newBrowserCDPSession();
  await browserSession.send('Target.createTarget', { url: 'chrome://newtab/' });
  await waitFor(async () => /^chrome:\/\/(newtab|new-tab-page)\//.test(await activeTabUrl()), 'New Tab page never became the active tab');
  await delay(500);
  assert.match(await activeTabUrl(), /^chrome:\/\/(newtab|new-tab-page)\/$/, 'The New Tab page was pushed into the background');
  passed('A New Tab page the browser opens keeps focus');
  for (const url of ['chrome://settings/', 'chrome://extensions/']) {
    await page.bringToFront();
    await waitFor(async () => await activeTabUrl() === origin + '/', 'The reading page did not come back to the front');
    await browserSession.send('Target.createTarget', { url });
    await waitFor(async () => (await activeTabUrl()).startsWith(url), `${url} never became the active tab`);
    await delay(500);
    assert.ok((await activeTabUrl()).startsWith(url), `${url} was pushed into the background`);
  }
  passed('Settings and Extensions pages the browser opens keep focus');
  await page.bringToFront();
  await waitFor(async () => await activeTabUrl() === origin + '/', 'The reading page did not come back to the front');
  const copy = await worker.evaluate(async () => {
    const [reading] = await chrome.tabs.query({ active: true, currentWindow: true });
    return (await chrome.tabs.duplicate(reading.id)).id;
  });
  await delay(700);
  assert.equal(await worker.evaluate(async id => (await chrome.tabs.get(id)).active, copy), true, 'The duplicated tab was pushed into the background');
  await worker.evaluate(id => chrome.tabs.remove(id), copy);
  passed('A tab the user duplicates keeps focus');
  for (const extra of context.pages()) if (/^chrome:\/\/(newtab|new-tab-page|settings|extensions)\/|\/next$/.test(extra.url())) await extra.close();
  await browserSession.detach();
  await worker.evaluate(() => loadSettings());
  assert.equal(await worker.evaluate(() => parseBang('!yt tabs').engine.id), 'youtube');
  assert.equal(await worker.evaluate(() => parseBang('!gh tabs').engine.id), 'github');
  passed('Documented short bang aliases resolve in the installed worker');

  const exported = popup.waitForEvent('download');
  await popup.locator('#exportConfig').click();
  const download = await exported;
  await download.saveAs(path.join(output, 'exported-test-settings.json'));
  const config = JSON.parse(fs.readFileSync(path.join(output, 'exported-test-settings.json')));
  assert.ok(config.enabledEngines.includes('github'));
  await popup.locator('#importFile').setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{"enabledEngines":"broken"}') });
  await waitFor(async () => (await popup.locator('#bs-toast').textContent()).includes('Invalid config'), 'Malformed import was not rejected');
  assert.ok((await worker.evaluate(async () => (await chrome.storage.sync.get('enabledEngines')).enabledEngines)).includes('github'));
  passed('Export creates a real JSON download; malformed import leaves saved settings intact');

  const panel = await context.newPage();
  await panel.setViewportSize({ width: 320, height: 620 });
  await panel.goto(`${extensionOrigin}/sidepanel.html`);
  await panel.locator('#engineSelect option').first().waitFor({ state: 'attached' });
  assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  let historyCount = 0;
  for (const [query, engine] of [['CSS grid layout', 'google'], ['browser extensions', 'github'], ['browser tab tips', 'youtube']]) {
    await panel.locator('#query').fill(query);
    await panel.locator('#engineSelect').selectOption(engine);
    await panel.locator('#searchBtn').click();
    historyCount++;
    await waitFor(async () => (await panel.locator('.history-item').count()) === historyCount, 'Panel search did not finish');
  }
  assert.equal(await panel.locator('.history-item').count(), 3);
  await panel.locator('#query').fill('');
  await screenshot(panel, 'sidepanel');
  await panel.locator('#clearHistory').click();
  await waitFor(async () => (await panel.locator('.history-item').count()) === 0, 'History was not cleared');
  await screenshot(panel, 'sidepanel-empty');
  passed('Narrow side panel opens searches, records history and clears it');
  const opener = await context.newPage();
  await opener.goto(`${extensionOrigin}/popup.html`);
  await delay(300);
  await opener.locator('#openPanel').click();
  const panels = () => worker.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length);
  await waitFor(async () => await panels() === 1, 'The side panel did not open');
  await opener.close();
  passed('The link in the settings opens the real side panel');
  assert.deepEqual(report.outside, []);
  passed('The settings, Quick Menu and side panel ask no website for icons');
  // The browser's own history page lists the reading page. Ctrl+Shift+click opens an entry in front.
  const history = await context.newPage();
  await history.goto('chrome://history/');
  const entry = history.locator('#link', { hasText: 'A quieter way to browse' }).first();
  await entry.waitFor();
  const known = await worker.evaluate(async () => (await chrome.tabs.query({})).map(tab => tab.id));
  await entry.click({ modifiers: ['Control', 'Shift'] });
  const added = () => worker.evaluate(async ids => (await chrome.tabs.query({})).find(tab => !ids.includes(tab.id) && tab.status === 'complete'), known);
  await waitFor(added, 'The history entry did not open');
  await delay(700);
  assert.equal((await added()).active, true, 'A tab opened from the history page was pushed into the background');
  await worker.evaluate(id => chrome.tabs.remove(id), (await added()).id);
  await history.close();
  passed('A tab opened in front from the history page keeps focus');

  // Stop the worker the way the browser does after 30 idle seconds. The settings page stands in for it to read tabs.
  const stopper = await context.browser().newBrowserCDPSession();
  const workerTarget = async () => (await stopper.send('Target.getTargets')).targetInfos.find(target => target.type === 'service_worker' && target.url === `${extensionOrigin}/background.js`);
  const stopWorker = async () => {
    await stopper.send('Target.closeTarget', { targetId: (await workerTarget()).targetId });
    await waitFor(async () => !await workerTarget(), 'The worker kept running');
  };
  const tabsNow = () => popup.evaluate(async () => (await chrome.tabs.query({})).map(tab => ({ url: tab.url || tab.pendingUrl, active: tab.active })));
  const opened = async url => (await tabsNow()).filter(tab => tab.url.startsWith(url)).length;
  await page.bringToFront();
  await waitFor(async () => (await tabsNow()).some(tab => tab.active && tab.url === origin + '/'), 'The reading page did not come back to the front');
  await stopWorker();
  await page.locator('#new-tab').click();
  await waitFor(async () => await opened(origin + '/next') > 0, 'Link did not open its tab');
  // The new tab is in front until the browser has started the worker, which can take seconds on a busy computer.
  await waitFor(async () => (await tabsNow()).some(tab => tab.active && tab.url === origin + '/'), 'A link that woke the worker took focus from the reading page');
  await selectText(page);
  const before = await opened('https://www.google.com/search');
  const box = await page.locator('bs-quickmenu').boundingBox();
  await stopWorker();
  await page.mouse.click(box.x + 18, box.y + 18);
  await waitFor(async () => await opened('https://www.google.com/search') > before, 'A Quick Menu search that woke the worker opened nothing');
  await stopper.detach();
  passed('A link and a Quick Menu search still work when they wake a stopped worker');
  await popup.locator('#disableAll').click();
  await waitFor(() => panel.locator('#searchBtn').isDisabled(), 'Panel did not observe disabled engines');
  passed('Side panel follows live engine changes and never substitutes a disabled provider');

  // The menu handler is called directly, since native menus can't be clicked from here.
  await worker.evaluate(async () => { await chrome.storage.sync.set({ enabledEngines: ['google', 'github', 'youtube'], fgEngines: [], engineOrder: [] }); await loadSettings(); });
  const resultOrder = await worker.evaluate(async url => {
    const [tab] = (await chrome.tabs.query({})).filter(tab => tab.url === url);
    const known = (await chrome.tabs.query({})).map(tab => tab.id);
    await onMenuClick({ menuItemId: 'search_all', selectionText: 'css' }, tab);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const added = (await chrome.tabs.query({ windowId: tab.windowId })).filter(item => !known.includes(item.id)).sort((a, b) => a.index - b.index);
    await chrome.tabs.remove(added.map(item => item.id));
    return { hosts: added.map(item => new URL(item.url || item.pendingUrl).host), engines: getAllEngines().filter(engine => settings.enabledEngines.includes(engine.id)).map(engine => new URL(engine.url).host) };
  }, origin + '/');
  assert.equal(resultOrder.hosts.length, 3);
  assert.deepEqual(resultOrder.hosts, resultOrder.engines);
  passed('Search All results open in the order of the engine list');

  // Tabs that a step opened, left to right. They're closed again before the next one.
  const newTabs = async (step, count) => {
    const known = await worker.evaluate(async () => (await chrome.tabs.query({})).map(tab => tab.id));
    const added = () => worker.evaluate(async ids => (await chrome.tabs.query({})).filter(tab => !ids.includes(tab.id)).sort((a, b) => a.index - b.index), known);
    const loaded = tabs => tabs.length === count && tabs.every(tab => tab.status === 'complete' && tab.url !== 'about:blank');
    await step();
    await waitFor(async () => loaded(await added()), `Expected ${count} new tabs that finished loading`).catch(async error => { throw new Error(`${error.message}: ${JSON.stringify((await added()).map(({ url, status }) => ({ url, status })))}`); });
    await delay(500);
    const tabs = await added();
    const reading = await worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]);
    return { tabs, words: tabs.map(tab => new URL(tab.url).searchParams.get('q')), reading, close: () => worker.evaluate(ids => chrome.tabs.remove(ids), tabs.map(tab => tab.id)) };
  };
  const set = items => worker.evaluate(async items => { await chrome.storage.sync.set(items); await loadSettings(); }, items);
  const menuSearch = (id, selectionText) => worker.evaluate(async info => onMenuClick({ frameId: 0, ...info }, (await chrome.tabs.query({ active: true, currentWindow: true }))[0]), { menuItemId: id, selectionText });

  await set({ searchLines: true });
  await page.goto(`${origin}/list`);
  await page.bringToFront();
  await delay(550);
  const dragOverParts = async () => {
    const box = await page.locator('#parts').boundingBox();
    await page.mouse.move(box.x + 1, box.y + 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 200, box.y + box.height - 2, { steps: 12 });
    await page.mouse.up();
  };
  const selectBox = async () => { await page.locator('#box').press('Control+End'); await page.keyboard.press('Control+Shift+Home'); };
  for (const [select, expected] of [[dragOverParts, ['alpha', 'beta', 'gamma']], [selectBox, ['one', 'two']]]) {
    const lines = await newTabs(async () => {
      await select();
      await delay(300);
      for (const key of ['Tab', 'Home', 'Enter']) await page.keyboard.press(key);
    }, expected.length);
    assert.deepEqual(lines.words, expected);
    assert.equal(lines.reading.url, `${origin}/list`);
    await lines.close();
  }
  await set({ searchLines: false });
  passed('Each selected line gets its own search, from a page and from a text box');

  await set({ searchAll: true });
  await page.goto(`${origin}/keys`);
  await delay(550);
  const every = await newTabs(async () => {
    await page.locator('#notes').press('End');
    await page.locator('#notes').press('Shift+Home');
    await waitFor(() => page.locator('bs-quickmenu').count(), 'Quick Menu did not appear');
    await delay(250);
    for (const key of ['Tab', 'End', 'Enter']) await page.keyboard.press(key);
  }, 3);
  assert.equal(new Set(every.tabs.map(tab => tab.groupId)).size, 1);
  assert.ok(every.tabs[0].groupId >= 0, 'The results are in no group');
  await every.close();
  await set({ searchAll: false });
  passed('Search All in the Quick Menu opens every engine and groups the results');

  // The menu of a frame is drawn inside it. Its shadow root is closed, so ask the page what's on top at that spot.
  await page.goto(`${origin}/frames`);
  await delay(700);
  const frames = [page.mainFrame(), ...['same', 'other', 'inline'].map(name => page.frame({ name }))];
  const menuShown = frame => frame.evaluate(() => {
    const box = document.querySelector('bs-quickmenu')?.getBoundingClientRect();
    return Boolean(box) && document.elementFromPoint(box.left + 12, box.top + 12)?.localName === 'bs-quickmenu';
  });
  for (const frame of frames) {
    await frame.locator('#selection').click({ clickCount: 3 });
    await delay(300);
    assert.deepEqual(await Promise.all(frames.map(menuShown)), frames.map(other => other === frame), `Quick Menu in "${frame.name()}"`);
  }
  await screenshot(page, 'quick-menu-frames');
  const inFrame = await newTabs(async () => {
    const box = await frames.at(-1).locator('bs-quickmenu').boundingBox();
    await page.mouse.click(box.x + 18, box.y + 18);
  }, 1);
  assert.equal(inFrame.words[0], 'CSS grid layout');
  await inFrame.close();
  passed('The Quick Menu opens in the frame that holds the selection and closes in the others');

  await page.goto(origin);
  await delay(550);
  for (const from of [true, false]) {
    await set({ siteRules: [{ pattern: '127.0.0.1', type: 'exact', action: 'fg', ...(from && { from }) }, { pattern: 'plain.test', type: 'exact', action: 'bg' }] });
    await page.evaluate(() => { document.getElementById('new-tab').href = 'http://plain.test/'; });
    const link = await newTabs(() => page.locator('#new-tab').click(), 1);
    assert.equal(link.tabs[0].active, from, from ? 'The rule for the page that opens the tab did not count' : 'A rule for tabs going to a site also counted for tabs from it');
    await link.close();
    await page.bringToFront();
    await delay(300);
  }
  await set({ siteRules: [] });
  passed('A rule set to "From this site" goes by the page that opens the tab');

  // Playwright now and then loses a request the browser itself starts in a blank tab. The proxy lets nothing out either way.
  await context.unroute('**/*', intercept);
  const own = await newTabs(async () => { await set({ enabledEngines: ['browser_default'] }); await menuSearch('search_browser_default', 'css & grid'); }, 1);
  assert.deepEqual([own.words, own.tabs[0].active, own.reading.url], [['css & grid'], false, origin + '/']);
  report.destinations.push(own.tabs[0].url);
  await own.close();
  await context.route('**/*', intercept);
  passed("The browser's own default engine searches in a background tab");

  await set({ enabledEngines: ['google'], fgEngines: [], windowEngines: [], besideEngines: [] });
  await popup.reload();
  const target = popup.locator('[data-engine-id="google"] .bg-badge');
  await target.waitFor();
  const canSplit = await worker.evaluate(() => typeof chrome.tabs.createSplit === 'function');
  for (const label of ['FG', 'WIN', ...(canSplit ? ['BESIDE'] : ['BG'])]) {
    await target.click();
    await waitFor(async () => await target.textContent() === label, `The button did not change to ${label}`);
  }
  await screenshot(popup, 'settings-beside');
  if (canSplit) {
    await page.bringToFront();
    const first = await newTabs(() => menuSearch('search_google', 'first'), 1);
    assert.ok(first.reading.splitViewId >= 0, 'The page is not in a split view');
    assert.deepEqual([first.tabs[0].splitViewId, first.reading.url], [first.reading.splitViewId, origin + '/']);
    const second = await newTabs(() => menuSearch('search_google', 'second'), 1);
    assert.deepEqual([second.tabs[0].splitViewId, second.reading.url], [second.reading.splitViewId, origin + '/']);
    assert.equal(await worker.evaluate(async id => (await chrome.tabs.get(id)).splitViewId, first.tabs[0].id), -1, 'The earlier result is still beside a page');
    await second.close();
    await first.close();
    const pinned = await worker.evaluate(async id => (await chrome.tabs.update(id, { pinned: true })).pinned, second.reading.id);
    const besidePinned = await newTabs(() => menuSearch('search_google', 'third'), 1);
    report.besidePinned = { pinned, split: besidePinned.reading.splitViewId, result: { pinned: besidePinned.tabs[0].pinned, active: besidePinned.tabs[0].active } };
    await besidePinned.close();
    await worker.evaluate(id => chrome.tabs.update(id, { pinned: false }), second.reading.id);
    passed('A result set to BESIDE shares the place of the page, and the next one replaces it');
  }
  await set({ enabledEngines: ['google', 'github', 'youtube'], besideEngines: [], windowEngines: [] });

  await popup.reload();
  await popup.locator('[data-engine-id="google"]').waitFor();
  const extra = { enabledEngines: ['custom_1'], customEngines: [{ id: 'custom_1', name: 'Parts shop', url: 'https://parts.example.org/?q=%s', color: '#fab387' }], themeMode: 'light', quickMenu: false };
  const [chooser] = await Promise.all([popup.waitForEvent('filechooser'), popup.locator('#addConfig').click()]);
  await chooser.setFiles({ name: 'extra.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(extra)) });
  await popup.locator('[data-engine-id="custom_1"]').waitFor();
  const merged = await worker.evaluate(() => chrome.storage.sync.get(['enabledEngines', 'themeMode', 'quickMenu']));
  assert.deepEqual(merged, { enabledEngines: ['google', 'github', 'youtube', 'custom_1'], themeMode: 'dark', quickMenu: true });
  await popup.locator('#bs-toast button').click();
  await popup.locator('[data-engine-id="custom_1"]').waitFor({ state: 'detached' });
  passed('A file added to the settings brings its engine and changes nothing else');

  // A page served over plain HTTP has no clipboard to read, so this never touches the real one.
  const plain = await context.newPage();
  await plain.goto('http://plain.test/');
  assert.equal(await plain.evaluate(() => navigator.clipboard === undefined), true);
  const badge = await worker.evaluate(async () => {
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === 'http://plain.test/');
    await onMenuClick({ menuItemId: 'bs_clipboard' }, tab);
    return chrome.action.getBadgeText({});
  });
  assert.equal(badge, '!');
  await popup.reload();
  await waitFor(() => popup.locator('#problem').isVisible(), 'The popup did not say why the clipboard search failed');
  assert.match(await popup.locator('#problem').textContent(), /clipboard/);
  await popup.reload();
  await popup.locator('[data-engine-id="google"]').waitFor();
  assert.equal(await popup.locator('#problem').isVisible(), false);
  await plain.close();
  passed('A clipboard search that cannot run marks the toolbar icon and says why once');

  // Long lists against the browser's own sync limits.
  const many = { enabledEngines: ['google'], customEngines: [], engineGroups: [{ id: 'grp_1', name: 'Work' }], engineGroupMap: {}, siteRules: [] };
  for (let i = 0; i < 200; i++) {
    many.customEngines.push({ id: `custom_17660000${i}`, name: `Zoeksite número ${i} <R&D>`, url: `https://search-${i}.example.org/find?q=%s&lang=en`, color: '#89b4fa' });
    many.enabledEngines.push(`custom_17660000${i}`);
    many.engineGroupMap[`custom_17660000${i}`] = 'grp_1';
    many.siteRules.push({ pattern: `*.department-${i}.example.org`, type: 'glob', action: 'bg' });
  }
  const savedLists = () => worker.evaluate(async keys => {
    const stored = await readSynced(chrome.storage.sync, Object.fromEntries(keys.map(key => [key, null])));
    return { stored, largest: Math.max(...await Promise.all(Object.keys(await chrome.storage.sync.get(null)).map(key => chrome.storage.sync.getBytesInUse(key)))) };
  }, Object.keys(many));
  const rows = () => popup.locator('#engineList .toggle-row').count();
  await popup.locator('#importFile').setInputFiles({ name: 'many.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(many)) });
  await waitFor(async () => /imported/.test(await popup.locator('#bs-toast').textContent().catch(() => '')), 'A long list was not imported');
  const kept = await savedLists();
  assert.deepEqual(kept.stored, many);
  assert.ok(kept.largest <= 8192, `One stored item is ${kept.largest} bytes`);
  report.largestStoredItem = kept.largest;
  await popup.reload();
  await waitFor(async () => await rows() === 230, '200 custom engines did not come back');
  assert.equal(await popup.locator('#siteRuleList .rule-row').count(), 200);
  passed('200 custom engines and 200 site rules save and reload in real sync storage');
  await popup.locator('#resetEngines').click();
  await waitFor(async () => await rows() === 30, 'Reset did not remove the custom engines');
  await popup.locator('#bs-toast button').click();
  await waitFor(async () => await rows() === 230, 'Undo did not bring the custom engines back');
  assert.deepEqual((await savedLists()).stored, many);
  passed('Undo after Reset restores every custom engine, group and rule');
  assert.deepEqual(report.pageErrors, []);
  passed('No uncaught extension-page errors');
})().catch(error => { report.failure = error.stack; process.exitCode = 1; }).finally(async () => {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ output, ...report }, null, 2));
});
