import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebDriverClient, findFirefoxBinary, stopProcess } from '../tools/firefox-driver.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'test-results', `firefox-${Date.now()}`);
fs.mkdirSync(output, { recursive: true });
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'manifest.firefox.json'), 'utf8'));
const report = { version, isolatedHeadless: true, checks: [], blocked: [] };
const PARTS = '<!doctype html><title>Parts</title><pre id="parts">alpha\nbeta</pre>';
const FRAMES = '<!doctype html><title>Frames</title><style>iframe{width:350px;height:220px}</style><iframe src="http://other.test/"></iframe><iframe srcdoc="<p id=selection>CSS grid layout</p>"></iframe>';
const proxy = http.createServer((req, res) => { res.writeHead(200, {'Content-Type':'text/html', ...(req.url.endsWith('/strict') && {'Content-Security-Policy':"img-src 'none'"})}); res.end(req.url.endsWith('/parts') ? PARTS : req.url.endsWith('/frames') ? FRAMES : '<!doctype html><title>Local Firefox fixture</title><p id="selection">CSS grid layout</p><a id="link" target="_blank" href="/next">Read the next page</a>'); });
proxy.on('connect', (req, socket) => { report.blocked.push(req.url); socket.on('error', error => { if (error.code !== 'ECONNRESET') report.proxyError = error.message; }); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
let driver;
// Firefox checks in with Mozilla by itself. Any other host was asked by a page or by the extension.
const outside = () => report.blocked.filter(host => !/\.mozilla\.(com|net|org):443$/.test(host));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn, label) {
  for (let i = 0; i < 50; i++) { if (await driver.evaluate(null, fn)) return; await delay(100); }
  throw new Error(label);
}
try {
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const binary = findFirefoxBinary();
  assert.ok(binary, 'Firefox is required');
  driver = await WebDriverClient.start(binary, output, proxy.address().port);
  report.browser = driver.browserVersion;
  report.extensionId = await driver.installAddon(path.join(root, 'dist', `BackgroundSearch-v${version}-firefox`));
  assert.equal(report.extensionId, 'backgroundsearch@sysadmindoc.com');
  report.checks.push('Firefox installs the actual temporary package under its existing Gecko identity');
  await driver.setContext('chrome');
  const origin = await driver.executeSync("return WebExtensionPolicy.getByID(arguments[0]).getURL('');", [report.extensionId]);
  await driver.setContext('content');
  await driver.openExtensionPage(origin + 'popup.html');
  await driver.request('POST', '/window/rect', { width: 440, height: 730 });
  await waitFor(() => document.querySelectorAll('#engineList .toggle-row').length === 30, 'Engine list did not load');
  const manifest = await driver.evaluate(null, () => browser.runtime.getManifest());
  assert.equal(manifest.version, version);
  assert.equal(manifest.permissions.includes('sidePanel'), false);
  await driver.evaluate(null, () => {
    document.getElementById('quickMenu').click();
    document.getElementById('advancedSettings').open = true;
    document.querySelector('#themeCtrl [data-val="dark"]').click();
    document.getElementById('advancedSettings').open = false;
  });
  await waitFor(async () => (await browser.storage.sync.get('quickMenu')).quickMenu === true, 'Quick Menu did not persist');
  await delay(350);
  fs.writeFileSync(path.join(output, 'settings-firefox.png'), Buffer.from(await driver.request('GET', '/screenshot'), 'base64'));
  assert.equal(await driver.evaluate(null, () => document.documentElement.scrollWidth > document.documentElement.clientWidth), false);
  assert.equal(await driver.evaluate(null, async () => (await browser.runtime.sendMessage({type:'getEngines'})).length), 30);
  report.checks.push('Firefox settings render without overflow, save through the controls and receive bundled engines');
  assert.deepEqual(outside(), []);
  report.checks.push('Firefox settings ask no website for icons');
  const newTab = await driver.evaluate(null, async () => {
    const result = await browser.runtime.sendMessage({type:'panelSearch',engineId:'google',text:'Firefox extension test'});
    return { result, tabs: (await browser.tabs.query({})).map(({url}) => url) };
  });
  assert.equal(newTab.result.ok, true);
  report.searchResponse = newTab;
  await waitFor(async () => (await browser.tabs.query({})).some(tab => (tab.url || tab.pendingUrl || '').includes('www.google.com/search?q=Firefox%20extension%20test')), 'Firefox search navigation did not settle');
  report.checks.push('The Firefox background opens a correctly encoded provider URL with external traffic blocked');
  await driver.evaluate(null, () => { document.getElementById('disableAll').click(); });
  await waitFor(async () => (await browser.storage.sync.get('enabledEngines')).enabledEngines.length === 0, 'Disable All did not save');
  const rejected = await driver.evaluate(null, () => browser.runtime.sendMessage({type:'panelSearch',engineId:'google',text:'must not search'}));
  assert.equal(rejected.ok, false);
  report.checks.push('Disabled providers are rejected by the Firefox background');

  const inChrome = async (script, args) => {
    await driver.setContext('chrome');
    try { return await driver.executeSync(`const w=Services.wm.getMostRecentWindow('navigator:browser');${script}`, args); }
    finally { await driver.setContext('content'); }
  };
  const selectedUrl = () => inChrome('return w.gBrowser.selectedBrowser.currentURI.spec;');
  assert.equal(await inChrome('return w.SidebarController.isOpen;'), false, 'The sidebar opened at install');
  await inChrome("Services.prefs.setBoolPref('dom.security.https_first', false);");
  await driver.openExtensionPage('http://fixture.test/');
  // Start from this page, whichever tab the driver left in front.
  await delay(700);
  await inChrome("w.gBrowser.selectedTab = w.gBrowser.tabs.find(tab => tab.linkedBrowser.currentURI.spec === arguments[0]);", ['http://fixture.test/']);
  assert.equal(await selectedUrl(), 'http://fixture.test/');
  const link = await driver.request('POST', '/element', { using: 'css selector', value: '#link' });
  await driver.request('POST', `/element/${Object.values(link)[0]}/click`, {});
  for (let i = 0; i < 50 && !(await inChrome('return w.gBrowser.tabs.some(tab => tab.linkedBrowser.currentURI.spec === arguments[0]);', ['http://fixture.test/next'])); i++) await delay(100);
  await delay(700);
  report.linkTabs = await inChrome('return w.gBrowser.tabs.map(tab => ({ url: tab.linkedBrowser.currentURI.spec, selected: tab.selected }));');
  assert.ok(report.linkTabs.some(tab => tab.url === 'http://fixture.test/next'), 'The link did not open its tab');
  assert.equal(await selectedUrl(), 'http://fixture.test/', 'A link opened in its own tab took focus from the reading page');
  report.checks.push('A link that opens its own tab stays behind the reading page in Firefox');
  // Stop the background page the way Firefox does when it has been idle.
  await inChrome("w.gBrowser.removeTab(w.gBrowser.tabs.find(tab => tab.linkedBrowser.currentURI.spec === arguments[0]));", ['http://fixture.test/next']);
  await delay(500);
  const stopBackground = async () => {
    await inChrome('WebExtensionPolicy.getByID(arguments[0]).extension.terminateBackground();', [report.extensionId]);
    for (let i = 0; i < 50 && (await inChrome('return WebExtensionPolicy.getByID(arguments[0]).extension.backgroundState;', [report.extensionId])) !== 'stopped'; i++) await delay(100);
    assert.equal(await inChrome('return WebExtensionPolicy.getByID(arguments[0]).extension.backgroundState;', [report.extensionId]), 'stopped');
  };
  const waitForTab = async url => { for (let i = 0; i < 50 && !(await inChrome('return w.gBrowser.tabs.some(tab => tab.linkedBrowser.currentURI.spec === arguments[0]);', [url])); i++) await delay(100); };
  // The call Firefox makes when the system hands it a link from another app.
  const OUTSIDE_LINK = "w.browserDOMWindow.openURI(Services.io.newURI(arguments[0]), null, Ci.nsIBrowserDOMWindow.OPEN_NEWTAB, Ci.nsIBrowserDOMWindow.OPEN_EXTERNAL, Services.scriptSecurityManager.getSystemPrincipal());";
  await stopBackground();
  await driver.request('POST', `/element/${Object.values(link)[0]}/click`, {});
  await waitForTab('http://fixture.test/next');
  for (let i = 0; i < 50 && await selectedUrl() !== 'http://fixture.test/'; i++) await delay(100);
  assert.equal(await selectedUrl(), 'http://fixture.test/', 'A link that woke the background page took focus from the reading page');
  report.checks.push('A link that wakes the stopped background page still stays behind the reading page in Firefox');
  await stopBackground();
  await inChrome(OUTSIDE_LINK, ['http://fixture.test/mail']);
  await waitForTab('http://fixture.test/mail');
  for (let i = 0; i < 50 && await selectedUrl() !== 'http://fixture.test/'; i++) await delay(100);
  assert.equal(await selectedUrl(), 'http://fixture.test/', 'A link from another app that woke the background page took focus from the reading page');
  report.checks.push('A link from another app that wakes the stopped background page stays behind the reading page in Firefox');
  // The same command the tab strip's + button and Ctrl+T run.
  await inChrome('if (w.BrowserCommands?.openTab) w.BrowserCommands.openTab(); else w.BrowserOpenTab();');
  await delay(1200);
  report.newTabUrl = await selectedUrl();
  assert.match(report.newTabUrl, /^about:(newtab|home)$/, 'The + button tab was pushed into the background');
  report.checks.push('A tab opened with the + button keeps focus in Firefox');
  // Settings from the menu reuses an empty tab, so start from the reading page as a reader would.
  await inChrome("w.gBrowser.selectedTab = w.gBrowser.tabs.find(tab => tab.linkedBrowser.currentURI.spec === arguments[0]);", ['http://fixture.test/']);
  await delay(300);
  await inChrome('w.openPreferences();');
  await delay(1200);
  report.settingsUrl = await selectedUrl();
  assert.match(report.settingsUrl, /^about:preferences/, 'The Settings tab was pushed into the background');
  await inChrome("w.gBrowser.selectedTab = w.gBrowser.tabs.find(tab => tab.linkedBrowser.currentURI.spec === arguments[0]);", ['http://fixture.test/']);
  await delay(300);
  await inChrome("w.BrowserAddonUI ? w.BrowserAddonUI.openAddonsMgr('addons://list/extension') : w.BrowserOpenAddonsMgr('addons://list/extension');");
  await delay(1200);
  report.addonsUrl = await selectedUrl();
  assert.match(report.addonsUrl, /^about:addons/, 'The Add-ons tab was pushed into the background');
  report.checks.push('Settings and Add-ons opened from the menu keep focus in Firefox');
  const reading = 'http://fixture.test/';
  const openFrom = async (script, args) => {
    await inChrome("w.gBrowser.selectedTab = w.gBrowser.tabs.find(tab => tab.linkedBrowser.currentURI.spec === arguments[0]);", [reading]);
    await delay(300);
    await inChrome(script, args);
    await delay(1200);
    return selectedUrl();
  };
  await inChrome("w.gBrowser.removeTab(w.gBrowser.tabs.find(tab => tab.linkedBrowser.currentURI.spec === arguments[0]));", [reading + 'next']);
  await delay(300);
  assert.equal(await openFrom("w.document.getElementById('History:UndoCloseTab').doCommand();"), reading + 'next', 'The reopened tab was pushed into the background');
  report.checks.push('A closed tab the user reopens keeps focus in Firefox');
  // The address bar's own handler for Alt+Enter.
  assert.equal(await openFrom("w.gURLBar.focus(); w.gURLBar.value = arguments[0]; w.gURLBar.setPageProxyState('invalid'); w.gURLBar.handleCommand(new w.KeyboardEvent('keydown', { key: 'Enter', altKey: true }));",
    [reading + 'typed']), reading + 'typed', 'The address bar tab was pushed into the background');
  report.checks.push('An address opened with Alt+Enter keeps focus in Firefox');
  assert.equal(await openFrom("w.openTrustedLinkIn(arguments[0], 'tab', { inBackground: false });", [reading + 'bookmark']), reading + 'bookmark', 'The bookmark tab was pushed into the background');
  report.checks.push('A bookmark opened in front keeps focus in Firefox');
  assert.equal(await openFrom(OUTSIDE_LINK, [reading + 'outside']), reading, 'A link from another app took focus from the reading page');
  assert.ok(await inChrome('return w.gBrowser.tabs.some(tab => tab.linkedBrowser.currentURI.spec === arguments[0]);', [reading + 'outside']), 'The link from another app did not open its tab');
  report.checks.push('A link from another app stays behind the reading page in Firefox');

  // Firefox closes the popup when a file window opens, so Import moves to a tab. This opens the real toolbar popup.
  const handles = await driver.request('GET', '/window/handles');
  await inChrome('const { extension } = WebExtensionPolicy.getByID(arguments[0]); extension.apiManager.global.browserActionFor(extension).triggerAction(w);', [report.extensionId]);
  const pressImport = `const timer = content.setInterval(() => {
    if (content.document.querySelectorAll('#engineList .toggle-row').length !== 30) return;
    content.clearInterval(timer);
    content.document.getElementById('importConfig').click();
  }, 100);`;
  let popupFound = false;
  for (let i = 0; i < 50 && !popupFound; i++) {
    await delay(100);
    popupFound = await inChrome(`const popup = w.document.querySelector('.webextension-popup-browser');
      popup?.messageManager?.loadFrameScript('data:,' + encodeURIComponent(arguments[0]), false); return Boolean(popup?.messageManager);`, [pressImport]);
  }
  assert.ok(popupFound, 'The toolbar popup did not open');
  let importTab;
  for (let i = 0; i < 50 && !importTab; i++) { await delay(100); importTab = (await driver.request('GET', '/window/handles')).find(handle => !handles.includes(handle)); }
  assert.ok(importTab, 'Import did not open its tab');
  assert.equal(await selectedUrl(), origin + 'popup.html#import');
  await driver.request('POST', '/window', { handle: importTab });
  await waitFor(() => document.querySelector('.in-tab #problem:not([hidden])') && document.querySelectorAll('#engineList .toggle-row').length === 30, 'The import tab did not say what to do');
  const many = { quickMenu: true, searchAll: true, enabledEngines: ['google', 'custom_176600000'], customEngines: [], siteRules: [] };
  for (let i = 0; i < 200; i++) {
    many.customEngines.push({ id: `custom_17660000${i}`, name: `Zoeksite número ${i}`, url: `https://search-${i}.example.org/find?q=%s`, color: '#89b4fa' });
    many.siteRules.push({ pattern: `*.department-${i}.example.org`, type: 'glob', action: 'bg' });
  }
  const file = path.join(output, 'many.json');
  fs.writeFileSync(file, JSON.stringify(many));
  const input = await driver.request('POST', '/element', { using: 'css selector', value: '#importFile' });
  await driver.request('POST', `/element/${Object.values(input)[0]}/value`, { text: file });
  await waitFor(() => /imported/.test(document.getElementById('bs-toast')?.textContent), 'The file was not imported');
  const stored = await driver.evaluate(null, () => browser.storage.sync.get(null));
  const joined = name => Object.keys(stored).filter(key => key.split('.')[0] === name).sort((a, b) => (a.split('.')[1] || 1) - (b.split('.')[1] || 1)).flatMap(key => stored[key]);
  assert.deepEqual({ quickMenu: stored.quickMenu, searchAll: stored.searchAll, enabledEngines: stored.enabledEngines, customEngines: joined('customEngines'), siteRules: joined('siteRules') }, many);
  await waitFor(() => document.querySelectorAll('#engineList .toggle-row').length === 230, '200 custom engines did not show');
  assert.equal(await driver.evaluate(null, () => { const list = document.getElementById('engineList'); return list.scrollHeight > list.clientHeight; }), false);
  fs.writeFileSync(path.join(output, 'import-tab-firefox.png'), Buffer.from(await driver.request('GET', '/screenshot'), 'base64'));
  report.checks.push('Import in the Firefox popup opens a tab, and 200 custom engines and 200 site rules save in its sync storage');

  // Firefox opens a sidebar only for a real click.
  const panelLink = await driver.request('POST', '/element', { using: 'css selector', value: '#openPanel' });
  await driver.request('POST', `/element/${Object.values(panelLink)[0]}/click`, {});
  const inSidebar = async (script, label) => {
    const run = `const timer = content.setInterval(() => { const { document } = content; ${script} }, 100);`;
    let found = false;
    for (let i = 0; i < 50 && !found; i++) {
      await delay(100);
      found = await inChrome(`const panel = w.SidebarController.isOpen && w.SidebarController.browser.contentDocument.getElementById('webext-panels-browser');
        if (panel?.currentURI?.spec.endsWith('/sidepanel.html')) panel.messageManager.loadFrameScript('data:,' + encodeURIComponent(arguments[0]), false); else return false; return true;`, [run]);
    }
    assert.ok(found, label);
  };
  await inSidebar(`if (!document.querySelector('#engineSelect option')) return;
    content.clearInterval(timer);
    document.getElementById('query').value = 'sidebar words';
    document.getElementById('searchBtn').click();`, 'The sidebar did not open');
  const fromSidebar = "return w.gBrowser.tabs.some(tab => /google.*sidebar%20words/.test(tab.linkedBrowser.currentURI.spec) || /sidebar%20words/.test(tab.linkedBrowser.userTypedValue || ''));";
  for (let i = 0; i < 50 && !(await inChrome(fromSidebar)); i++) await delay(100);
  assert.ok(await inChrome(fromSidebar), 'The sidebar search opened no tab');
  assert.equal(await selectedUrl(), origin + 'popup.html#import');
  report.checks.push('The sidebar stays closed at install, opens from the settings and searches in a background tab');

  const find = async (value, parent = '') => (await driver.request('POST', `${parent}/elements`, { using: 'css selector', value })).map(found => Object.values(found)[0]);
  const askedBefore = outside().length;
  await driver.openExtensionPage('http://fixture.test/strict');
  await delay(700);
  await inChrome("w.gBrowser.selectedTab = w.gBrowser.tabs.find(tab => tab.linkedBrowser.currentURI.spec === arguments[0]);", ['http://fixture.test/strict']);
  const [x, y] = await driver.executeSync("const box = document.getElementById('selection').getBoundingClientRect(); return [Math.round(box.x + 10), Math.round(box.y + box.height / 2)];");
  const [down, up] = [{ type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }];
  await driver.request('POST', '/actions', { actions: [{ type: 'pointer', id: 'mouse', actions: [{ type: 'pointerMove', x, y }, down, up, down, up] }] });
  await waitFor(() => Boolean(document.querySelector('bs-quickmenu')), 'Quick Menu did not appear');
  await delay(300);
  const [menu] = await find('bs-quickmenu');
  const inMenu = `/shadow/${Object.values(await driver.request('GET', `/element/${menu}/shadow`))[0]}`;
  fs.writeFileSync(path.join(output, 'quick-menu-firefox.png'), Buffer.from(await driver.request('GET', '/screenshot'), 'base64'));
  const [icon] = await find('img', inMenu), [letter] = await find('span', inMenu);
  assert.equal(await driver.request('GET', `/element/${icon}/property/naturalWidth`), 32);
  assert.equal(await driver.request('GET', `/element/${letter}/text`), 'Z');
  assert.equal(outside().length, askedBefore);
  report.checks.push('Quick Menu icons show in Firefox on a page that forbids images, and no website is asked for them');

  // The word is still selected. Right-click it and use the menu item Firefox built.
  await driver.request('POST', '/actions', { actions: [{ type: 'pointer', id: 'mouse', actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 2 }, { type: 'pointerUp', button: 2 }] }] });
  const searchAll = "w.document.querySelector('#contentAreaContextMenu [id$=\"-menuitem-_search_all\"]')";
  let offered;
  for (let i = 0; i < 50 && !offered; i++) { await delay(100); offered = await inChrome(`return ${searchAll}?.label;`); }
  assert.equal(offered, 'Search all 2 engines');
  await inChrome(`${searchAll}.doCommand(); w.document.getElementById('contentAreaContextMenu').hidePopup();`);
  let groups;
  for (let i = 0; i < 50 && !groups?.[0]?.label; i++) { await delay(100); groups = await inChrome('return w.gBrowser.tabGroups.map(group => ({ label: group.label, tabs: group.tabs.length }));'); }
  assert.deepEqual(groups, [{ label: 'BS: CSS', tabs: 2 }]);
  report.checks.push('Search All puts its results in one named tab group in Firefox');

  const press = (...keys) => driver.request('POST', '/actions', { actions: [{ type: 'key', id: 'keyboard', actions: [...keys.map(value => ({ type: 'keyDown', value })), ...keys.toReversed().map(value => ({ type: 'keyUp', value }))] }] });
  const [SHIFT, TAB, ESCAPE, RIGHT] = ['\uE008', '\uE004', '\uE00C', '\uE014'];
  const focusedButton = async () => { const [button] = await find('button:focus', inMenu); return button && driver.request('GET', `/element/${button}/text`); };
  const focused = () => driver.executeSync('return document.activeElement.id || document.activeElement.localName;');
  await press(ESCAPE);
  assert.deepEqual(await find('.show', inMenu), []);
  await press(SHIFT, RIGHT);
  assert.equal((await find('.show[role="toolbar"]', inMenu)).length, 1, 'The keyboard selection did not open the Quick Menu');
  assert.equal(await focused(), 'body');
  await press(TAB);
  assert.equal(await focusedButton(), 'Google');
  await press(RIGHT);
  assert.match(await focusedButton(), /Zoeksite/);
  await press(ESCAPE);
  assert.deepEqual([await find('.show', inMenu), await focused()], [[], 'body']);
  report.checks.push('Quick Menu opens in Firefox for a keyboard selection without taking focus, and works with Tab, arrow keys and Escape');

  // Each frame draws its own menu. Selecting in one closes the one before it.
  await driver.openExtensionPage('http://fixture.test/frames');
  await delay(1000);
  const inFrame = async (id, step) => { await driver.request('POST', '/frame', { id }); try { return await step(); } finally { await driver.request('POST', '/frame', { id: null }); } };
  const menuShown = async () => {
    const [host] = await find('bs-quickmenu');
    return Boolean(host) && (await find('.show', `/shadow/${Object.values(await driver.request('GET', `/element/${host}/shadow`))[0]}`)).length === 1;
  };
  for (const id of [0, 1]) {
    await inFrame(id, async () => {
      const [left, top] = await driver.executeSync("const box = document.getElementById('selection').getBoundingClientRect(); return [Math.round(box.x + 10), Math.round(box.y + box.height / 2)];");
      await driver.request('POST', '/actions', { actions: [{ type: 'pointer', id: 'mouse', actions: [{ type: 'pointerMove', x: left, y: top }, down, up, down, up] }] });
      await delay(400);
    });
    assert.deepEqual([await inFrame(0, menuShown), await inFrame(1, menuShown)], [id === 0, id === 1], `Quick Menu in frame ${id}`);
  }
  report.checks.push('The Quick Menu opens in Firefox in the frame that holds the selection and closes in the other');

  // The settings tab does the saving. Then back to a page, where the menus Firefox built get real clicks.
  const inSettings = async (step, argument) => {
    const back = await driver.request('GET', '/window');
    await driver.request('POST', '/window', { handle: importTab });
    try { return await driver.evaluate(null, step, argument); } finally { await driver.request('POST', '/window', { handle: back }); }
  };
  const save = async items => { await inSettings(items => writeSynced(browser.storage.sync, items), items); await delay(500); };
  await save({ searchAll: false, searchLines: true, editSearch: true, enabledEngines: ['google', 'browser_default'], customEngines: [], siteRules: [] });
  await driver.openExtensionPage('http://fixture.test/parts');
  await delay(700);
  const pageMenu = 'contentAreaContextMenu', menuItem = (menu, id) => `w.document.querySelector('#${menu} [id$="-menuitem-_${id}"]')`;
  const rightClick = async (menu, id, x, y) => {
    await driver.request('POST', '/actions', { actions: [{ type: 'pointer', id: 'mouse', actions: [{ type: 'pointerMove', x, y }, { type: 'pointerDown', button: 2 }, { type: 'pointerUp', button: 2 }] }] });
    for (let i = 0; i < 50 && !(await inChrome(`return w.document.getElementById('${menu}').state === 'open';`)); i++) await delay(100);
    await delay(200);
    return inChrome(`return Boolean(${menuItem(menu, id)});`);
  };
  const closeMenu = menu => inChrome(`w.document.getElementById('${menu}').hidePopup();`);
  const tabUrls = () => inChrome("return w.gBrowser.tabs.map(tab => [tab.linkedBrowser.currentURI.spec, tab.linkedBrowser.userTypedValue].join(' '));");
  const chooseForParts = async id => {
    const [x, y] = await driver.executeSync("const parts = document.getElementById('parts'), box = parts.getBoundingClientRect(); getSelection().selectAllChildren(parts); return [Math.round(box.x + 8), Math.round(box.y + 8)];");
    assert.ok(await rightClick(pageMenu, id, x, y), `The menu has no ${id}`);
    await inChrome(`${menuItem(pageMenu, id)}.doCommand();`);
    await closeMenu(pageMenu);
  };
  const opens = async (pattern, label) => {
    for (let i = 0; i < 50; i++) { if ((await tabUrls()).some(url => pattern.test(url))) return; await delay(100); }
    throw new Error(`${label}: ${JSON.stringify(await tabUrls())}`);
  };
  await chooseForParts('search_google');
  for (const word of ['alpha', 'beta']) await opens(new RegExp(`google\\.com/search\\?q=${word}(\\s|$)`), `The line "${word}" got no search`);
  assert.equal(await selectedUrl(), 'http://fixture.test/parts');
  report.checks.push('A right-click search in Firefox opens one search for each selected line');

  await save({ searchLines: false });
  const before = (await tabUrls()).length;
  await chooseForParts('search_browser_default');
  // Firefox leaves the line break in the text it gives a menu.
  const bothLines = /^https?:.*alpha(\+|%20|%0D%0A|%0A)beta/;
  await opens(bothLines, "The browser's own engine did not search");
  report.defaultEngine = (await tabUrls()).filter(url => bothLines.test(url));
  assert.deepEqual([(await tabUrls()).length, await selectedUrl()], [before + 1, 'http://fixture.test/parts']);
  report.checks.push("Firefox's own default engine searches in a background tab");

  await inChrome('w.SidebarController.hide();');
  await chooseForParts('bs_edit');
  await inSidebar(`const query = document.getElementById('query');
    if (query?.value !== 'alpha beta' || document.activeElement !== query || !document.querySelector('#engineSelect option')) return;
    content.clearInterval(timer);
    query.value += ' edited';
    document.getElementById('searchBtn').click();`, 'Edit and search did not open the sidebar');
  await opens(/alpha%20beta%20edited/, 'The edited text was not searched for');
  assert.equal(await selectedUrl(), 'http://fixture.test/parts');
  report.checks.push('Edit and search opens the Firefox sidebar with the text ready to change');
  // An open sidebar leaves the page too narrow for the clicks below.
  await inChrome('w.SidebarController.hide();');

  const [tabX, tabY] = await inChrome('const box = w.gBrowser.selectedTab.getBoundingClientRect(); return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];');
  await driver.setContext('chrome');
  await driver.request('POST', '/actions', { actions: [{ type: 'pointer', id: 'mouse', actions: [{ type: 'pointerMove', x: tabX, y: tabY }, { type: 'pointerDown', button: 2 }, { type: 'pointerUp', button: 2 }] }] });
  await driver.setContext('content');
  for (let i = 0; i < 50 && !(await inChrome(`return Boolean(${menuItem('tabContextMenu', 'rule_fg')});`)); i++) await delay(100);
  await inChrome(`${menuItem('tabContextMenu', 'rule_fg')}.doCommand();`);
  await closeMenu('tabContextMenu');
  await delay(500);
  assert.deepEqual(await inSettings(async () => (await readSynced(browser.storage.sync, { siteRules: [] })).siteRules), [{ pattern: 'fixture.test', type: 'exact', action: 'fg' }]);
  report.checks.push('The menu of a tab in Firefox sets a rule for its site');

  // Nothing here reads the clipboard. Firefox is told to grant without its question, which can't be answered headless.
  await inChrome("Services.prefs.setBoolPref('extensions.webextOptionalPermissionPrompts', false);");
  const parts = await driver.request('GET', '/window');
  const clipboardOffered = async () => { const offered = await rightClick(pageMenu, 'bs_clipboard', 300, 300); await closeMenu(pageMenu); return offered; };
  const flipClipboard = async on => {
    await driver.request('POST', '/window', { handle: importTab });
    await driver.evaluate(null, () => { document.getElementById('advancedSettings').open = true; });
    const [box] = await find('#clipboardSearch');
    await driver.request('POST', `/element/${box}/click`, {});
    for (let i = 0; i < 50 && await driver.evaluate(null, () => browser.permissions.contains({ permissions: ['clipboardRead'] })) !== on; i++) await delay(100);
    assert.equal(await driver.evaluate(null, () => document.getElementById('clipboardSearch').checked), on);
    await driver.request('POST', '/window', { handle: parts });
    await delay(500);
  };
  await driver.executeSync('getSelection().removeAllRanges();');
  assert.equal(await clipboardOffered(), false, 'Clipboard search was offered without being turned on');
  await flipClipboard(true);
  assert.equal(await clipboardOffered(), true, 'Clipboard search was not offered once it was on');
  await flipClipboard(false);
  assert.equal(await clipboardOffered(), false, 'Clipboard search stayed after it was turned off');
  report.checks.push('Clipboard search is in the Firefox menu only while its switch is on');

  await driver.request('POST', '/window', { handle: importTab });
  const steps = await driver.evaluate(null, async () => {
    const seen = [];
    for (let i = 0; i < 3; i++) {
      document.querySelector('[data-engine-id="google"] .bg-badge').click();
      await new Promise(resolve => setTimeout(resolve, 300));
      seen.push(document.querySelector('[data-engine-id="google"] .bg-badge').textContent);
    }
    return seen;
  });
  assert.deepEqual(steps, ['FG', 'WIN', 'BG']);
  report.checks.push('Firefox, which cannot split a tab for an extension, does not offer BESIDE');
} catch (error) {
  report.failure = error.stack;
  process.exitCode = 1;
} finally {
  try { await driver?.end(); } catch (error) { report.teardownError = error.message; process.exitCode = 1; }
  try { await stopProcess(driver?.process); } catch (error) { report.teardownError = error.message; process.exitCode = 1; }
  proxy.closeAllConnections();
  await new Promise(resolve => proxy.close(resolve));
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({output, ...report}, null, 2));
}
