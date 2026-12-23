const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');

// `cold` starts the script the way the browser wakes it for an event: engines and settings still have to be read.
function background({ firefox = false, cold = false, sync = {}, tabs = {}, action = {} } = {}) {
  const events = {};
  const event = name => ({ addListener(fn) { events[name] = fn; } });
  const calls = [];
  const stored = { sync, local: {} };
  const engines = fs.readFileSync(path.join(root, 'engines.json'), 'utf8');
  const storage = area => ({
    async get(defaults) { return { ...(defaults || {}), ...structuredClone(stored[area]) }; },
    async set(data) { Object.assign(stored[area], structuredClone(data)); },
  });
  const chrome = {
    runtime: { id: 'owned-test', getURL: name => `chrome-extension://owned-test/${name}`,
      onMessage: event('message'), onStartup: event('startup'), onInstalled: event('installed'),
      ...(firefox && { async getBrowserInfo() { return { name: 'Firefox' }; } }) },
    tabs: { onCreated: event('created'), onActivated: event('activated'), onRemoved: event('removed'),
      async query() { return [{ id: 1, index: 0, windowId: 1, url: 'https://example.org/docs', title: 'Example docs' }]; },
      async create(opts) { calls.push(opts); return { ...opts, id: calls.length + 1 }; },
      async update(id, opts) { calls.push({ id, ...opts }); },
      ...tabs,
    },
    webNavigation: { onCreatedNavigationTarget: event('linkTarget'), onCommitted: event('committed') },
    windows: { async create(opts) { calls.push(opts); return { id: 2 }; } },
    action, contextMenus: { onClicked: event('contextClick'), async removeAll() {}, create() {} },
    omnibox: { onInputChanged: event('suggest'), onInputEntered: event('omnibox'), setDefaultSuggestion() {} },
    storage: { sync: storage('sync'), local: storage('local'), onChanged: event('storage') },
  };
  const ctx = vm.createContext({ chrome, URL, URLSearchParams, console, setTimeout, clearTimeout,
    fetch: async () => { if (!cold) return new Promise(() => {}); await new Promise(resolve => setTimeout(resolve, 20)); return { json: async () => JSON.parse(engines) }; },
    structuredClone });
  vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), ctx);
  if (!cold) vm.runInContext(`ENGINES = ${engines}; settings.enabledEngines = ['google', 'youtube', 'github'];`, ctx);
  return { ctx, calls, events, stored, run: code => vm.runInContext(code, ctx) };
}

test('documented short bangs resolve enabled YouTube and GitHub engines', () => {
  const bg = background();
  assert.equal(bg.run(`parseBang('!yt tabs').engine.id`), 'youtube');
  assert.equal(bg.run(`parseBang('!gh tabs').engine.id`), 'github');
});
test('bangs cannot select a disabled engine', () => {
  const bg = background();
  bg.run(`settings.enabledEngines = ['google']`);
  assert.equal(bg.run(`parseBang('!yt tabs')`), null);
});
test('all query and page placeholders are encoded', () => {
  const bg = background();
  assert.equal(bg.run(`expandTemplate('https://search.test/?q=%s&again=%s&host=%host&title=%title', 'a%26b', {url:'https://docs.test/path', title:'A & B'})`),
    'https://search.test/?q=a%26b&again=a%26b&host=docs.test&title=A%20%26%20B');
});
test('quick menu obtains bundled engines through an internal message', async () => {
  const bg = background();
  const response = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No bundled-engine response')), 100);
    bg.events.message({ type: 'getEngines' }, { id: 'owned-test' }, value => { clearTimeout(timer); resolve(value); });
  });
  assert.equal(response.length, 29);
});
test('middle-click capture stops immediately when disabled', async () => {
  const handlers = {};
  let changed;
  const messages = [];
  const chrome = { storage: { sync: { async get() { return { bgTabsEnabled: true, middleClickCapture: true }; } },
    onChanged: { addListener(fn) { changed = fn; } } }, runtime: { async sendMessage(msg) { messages.push(msg); } } };
  const document = { addEventListener(name, fn) { handlers[name] = fn; } };
  const ctx = vm.createContext({ chrome, document, URL, window: { addEventListener() {} }, console });
  vm.runInContext(fs.readFileSync(path.join(root, 'content.js'), 'utf8'), ctx);
  await new Promise(resolve => setImmediate(resolve));
  let prevented = false;
  const click = () => handlers.auxclick({ button: 1, target: { tagName: 'A', href: 'https://example.org' },
    preventDefault() { prevented = true; }, stopPropagation() {} });
  click(); assert.equal(prevented, true);
  changed({ middleClickCapture: { newValue: false } }, 'sync');
  prevented = false; click();
  assert.equal(prevented, false);
  assert.equal(messages.filter(item => item.type === 'openTab').length, 1);
});
test('background tab messages reject non-web URLs', async () => {
  const bg = background();
  bg.events.message({ type: 'openTab', url: 'javascript:alert(1)' }, { tab: { id: 1, index: 0 } }, () => {});
  await Promise.resolve();
  assert.equal(bg.calls.length, 0);
});
test('concurrent engine usage is not lost', async () => {
  const bg = background();
  await Promise.all([bg.run(`trackEngineUse('google')`), bg.run(`trackEngineUse('github')`)]);
  assert.equal(bg.stored.local.engineStats.google.length, 1);
  assert.equal(bg.stored.local.engineStats.github.length, 1);
});

test('POST navigation expands query and page fields without executing non-web URLs', () => {
  const bg = background();
  const value = bg.run(`engineNavigationUrl({url:'https://search.test/?query=%s',method:'POST',postParams:'q=%s&source=%host'}, 'A & B', {url:'https://docs.test/page'})`);
  const fields = new URLSearchParams(value.split('#')[1]);
  assert.equal(fields.get('action'), 'https://search.test/?query=A%20%26%20B');
  assert.equal(fields.get('q'), 'A & B');
  assert.equal(fields.get('source'), 'docs.test');
  assert.throws(() => bg.run(`engineNavigationUrl({url:'javascript:%s'}, 'test', {})`));
});

function popup() {
  const node = { addEventListener() {} };
  const ctx = vm.createContext({ chrome: { runtime: { getURL: name => name } }, URL, URLSearchParams, console,
    document: { getElementById() { return node; }, querySelectorAll() { return []; } },
    fetch: () => new Promise(() => {}) });
  vm.runInContext(fs.readFileSync(path.join(root, 'popup.js'), 'utf8'), ctx);
  return code => vm.runInContext(code, ctx);
}
for (const data of [null, [], { enabledEngines: 'google' }, { quickMenu: 'yes' }, { siteRules: [null] },
  { customEngines: [{ id: 'custom_test', name: 'Unsafe', url: 'javascript:%s' }] },
  { siteRules: [{ pattern: '[', type: 'regex', action: 'fg' }] }, { engineGroupMap: [] }]) {
  test(`config import rejects malformed data: ${JSON.stringify(data)}`, () => {
    assert.throws(() => popup()(`sanitizeImport(${JSON.stringify(data)})`));
  });
}
test('valid older configuration remains importable', () => {
  const run = popup();
  assert.equal(run(`sanitizeImport({enabledEngines:['google'], customEngines:[{id:'custom_123',name:'Example',url:'https://search.test/?q=%s'}]}).customEngines[0].name`), 'Example');
});
test('foreground results are activated after creation, without entering the background-force path', async () => {
  const bg = background();
  await bg.run(`createResultTab({url:'https://example.org',active:true})`);
  assert.equal(bg.calls[0].active, false);
  assert.equal(bg.calls[1].active, true);
  assert.equal(bg.calls[1].id, 2);
});
// `created` is what tabs.onCreated reports; `settled` is what the active-tab query finds just before focus would be
// handed back. `link` sends the event browsers fire when a page opens the tab, before or after the tab is reported.
// `commits` are the tab's first page loads; the default is the kind that sends a tab back.
async function openFocusedTab(created, settled = created, { link, commits = [{ transitionType: 'link' }], firefox, setup, sync } = {}) {
  const bg = background({ firefox, sync });
  bg.run(`chrome.tabs.get = async () => (${JSON.stringify(settled)}); chrome.tabs.query = async () => [${JSON.stringify(settled)}];`);
  if (setup) bg.run(setup);
  const target = { tabId: created.id, sourceTabId: 1, url: 'https://example.org/next' };
  bg.events.activated({ tabId: 1, windowId: 1 });
  if (link === 'before') bg.events.linkTarget?.(target);
  bg.events.created({ windowId: 1, active: true, ...created });
  bg.events.activated({ tabId: created.id, windowId: 1 });
  if (link === 'after') bg.events.linkTarget?.(target);
  for (const commit of commits) bg.events.committed?.({ tabId: created.id, frameId: 0, url: settled.url || '', transitionQualifiers: [], ...commit });
  await new Promise(resolve => setTimeout(resolve, 150));
  bg.focusChanges = bg.calls.filter(call => call.active === true);
  return bg;
}
const focusChanges = async (...args) => (await openFocusedTab(...args)).focusChanges;
const BACK_TO_READING = [{ id: 1, active: true }];
for (const tab of [{ id: 7, pendingUrl: 'chrome://newtab/', url: '' }, { id: 7, url: 'chrome://newtab/' },
  { id: 7, url: 'about:newtab' }, { id: 7, url: 'about:home' }, { id: 7, url: 'about:privatebrowsing' },
  { id: 7, pendingUrl: 'edge://newtab/' }]) {
  test(`a tab opened with the + button keeps focus: ${tab.pendingUrl || tab.url}`, async () => {
    assert.deepEqual(await focusChanges(tab), []);
  });
}
test('a + button tab keeps focus when its URL appears only after creation', async () => {
  assert.deepEqual(await focusChanges({ id: 7, url: '' }, { id: 7, url: '', pendingUrl: 'chrome://newtab/' }), []);
});
for (const tab of [{ id: 7, pendingUrl: 'chrome://settings/', url: '' }, { id: 7, url: 'brave://settings/' },
  { id: 7, pendingUrl: 'chrome://extensions/' }, { id: 7, url: 'brave://extensions/?id=abc' }, { id: 7, url: 'edge://history/' },
  { id: 7, url: 'chrome://downloads/' }, { id: 7, url: 'about:preferences' }, { id: 7, url: 'about:addons' },
  { id: 7, url: 'view-source:https://example.org/' }, { id: 7, url: 'chrome-extension://abcdef/options.html' }]) {
  test(`a browser page opened from the menu keeps focus: ${tab.pendingUrl || tab.url}`, async () => {
    assert.deepEqual(await focusChanges(tab), []);
  });
}
test('a Settings tab keeps focus when its URL arrives only after it is activated', async () => {
  assert.deepEqual(await focusChanges({ id: 7, url: '' }, { id: 7, url: 'about:blank', pendingUrl: 'brave://settings/' }), []);
});
test('a link opened in a focused new tab returns focus before its page loads', async () => {
  assert.deepEqual(await focusChanges({ id: 7, pendingUrl: 'https://example.org/next', openerTabId: 1 }, undefined, { link: 'after', commits: [] }), BACK_TO_READING);
});
test('a Firefox link tab that is reported inactive, then selected, still returns focus', async () => {
  assert.deepEqual(await focusChanges({ id: 7, url: 'about:blank', active: false, openerTabId: 1 },
    { id: 7, url: 'http://example.org/next', active: true }, { link: 'after', firefox: true }), BACK_TO_READING);
});
test('a Firefox link tab returns focus when its link event comes before the tab is reported', async () => {
  assert.deepEqual(await focusChanges({ id: 7, url: 'about:blank', openerTabId: 1 },
    { id: 7, url: 'http://example.org/next' }, { link: 'before', firefox: true }), BACK_TO_READING);
});
// The first load each browser reported for these tabs, recorded from Chromium 151 and Firefox 162.
const PAGE = 'https://example.org/page';
for (const [how, created, transitionType] of [
  ['reopened with Ctrl+Shift+T', { id: 7, url: PAGE, title: 'Page' }, 'reload'],
  ['duplicated', { id: 7, url: PAGE, openerTabId: 1 }, 'reload'],
  ['opened from the address bar with Alt+Enter', { id: 7, url: '', pendingUrl: PAGE, openerTabId: 1 }, 'typed'],
  ['opened as an address bar search with Alt+Enter', { id: 7, url: '', pendingUrl: PAGE, openerTabId: 1 }, 'generated'],
  ['opened in front from a bookmark', { id: 7, url: '', pendingUrl: PAGE, openerTabId: 1 }, 'auto_bookmark'],
]) {
  test(`a tab ${how} keeps focus`, async () => {
    const bg = await openFocusedTab(created, { id: 7, url: PAGE }, { commits: [{ transitionType }] });
    assert.deepEqual(bg.focusChanges, []);
    assert.equal(bg.run('lastActiveTabs.get(1)'), 7, 'links in the kept tab have to come back to it');
  });
}
for (const how of ['reopened', 'opened from the address bar']) {
  test(`a Firefox tab ${how} keeps focus although Firefox calls its load a link`, async () => {
    assert.deepEqual(await focusChanges({ id: 7, url: 'about:blank' }, { id: 7, url: PAGE }, { firefox: true }), []);
  });
}
test('a link from another app still goes behind the reading tab once it starts loading', async () => {
  assert.deepEqual(await focusChanges({ id: 7, url: '', pendingUrl: PAGE, openerTabId: 1 }, { id: 7, url: PAGE }, { commits: [{ transitionType: 'start_page' }] }), BACK_TO_READING);
  assert.deepEqual(await focusChanges({ id: 7, url: 'about:blank' }, { id: 7, url: PAGE },
    { firefox: true, commits: [{ transitionType: 'link', url: 'about:blank' }, { transitionType: 'link' }] }), BACK_TO_READING);
});
test('a tab nobody has explained yet keeps focus, and a frame inside it explains nothing', async () => {
  assert.deepEqual(await focusChanges({ id: 7, url: '', pendingUrl: PAGE }, undefined, { commits: [] }), []);
  assert.deepEqual(await focusChanges({ id: 7, url: '', pendingUrl: PAGE }, undefined, { commits: [{ transitionType: 'auto_subframe', frameId: 4 }] }), []);
});
test('a slow tab the user comes back to keeps focus when its page finally loads', async () => {
  const bg = background();
  bg.run(`chrome.tabs.query = async () => [{ id: 7, url: '${PAGE}' }];`);
  bg.events.activated({ tabId: 1, windowId: 1 });
  bg.events.created({ id: 7, windowId: 1, active: true, url: '', pendingUrl: PAGE });
  for (const tabId of [7, 1, 7]) bg.events.activated({ tabId, windowId: 1 });
  await new Promise(resolve => setTimeout(resolve, 100));
  bg.events.committed({ tabId: 7, frameId: 0, url: PAGE, transitionType: 'start_page' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(bg.calls, []);
});
test('links in a new window go behind the page that window opened with', async () => {
  const bg = background();
  const open = async id => {
    bg.run(`chrome.tabs.query = async () => [{ id: ${id}, url: '${PAGE}' }];`);
    bg.events.created({ id, windowId: 5, active: true, url: '', pendingUrl: PAGE });
    bg.events.linkTarget({ tabId: id, sourceTabId: 1 });
    bg.events.activated({ tabId: id, windowId: 5 });
    await new Promise(resolve => setTimeout(resolve, 100));
  };
  await open(20);
  assert.deepEqual(bg.calls, []);
  await open(21);
  assert.deepEqual(bg.calls, [{ id: 20, active: true }]);
});
test('a tab opened with Shift held follows the reversed setting even after Shift is released', async () => {
  const release = `chrome.tabs.query = async () => { shiftHeld = false; return [{ id: 7, url: '${PAGE}' }]; };`;
  const tab = { id: 7, url: '', pendingUrl: PAGE, openerTabId: 1 };
  assert.deepEqual(await focusChanges(tab, { id: 7, url: PAGE }, { link: 'after', setup: `shiftHeld = true; ${release}` }), []);
  assert.deepEqual(await focusChanges(tab, { id: 7, url: PAGE }, { link: 'after', sync: { bgTabsEnabled: false }, setup: `shiftHeld = true; ${release}` }), BACK_TO_READING);
});
test('a site rule still decides when the address arrives after the tab', async () => {
  const sync = { siteRules: [{ pattern: 'example.org', type: 'exact', action: 'fg' }] };
  assert.deepEqual(await focusChanges({ id: 7, url: '' }, { id: 7, url: PAGE }, { link: 'after', sync }), []);
});
test('an explicit foreground result keeps focus when the browser reports it as a new tab', async () => {
  const bg = background();
  bg.ctx.hostEvents = bg.events;
  bg.run(`{
    const create = chrome.tabs.create, update = chrome.tabs.update;
    chrome.tabs.create = async opts => { const tab = await create(opts); hostEvents.created({ ...tab, windowId: 1 }); return tab; };
    chrome.tabs.update = async (id, opts) => { await update(id, opts); hostEvents.activated({ tabId: id, windowId: 1 }); };
    chrome.tabs.get = async id => ({ id, url: 'https://example.org/result', active: true });
    chrome.tabs.query = async () => [{ id: 2, windowId: 1 }];
  }`);
  bg.events.activated({ tabId: 1, windowId: 1 });
  await bg.run(`createResultTab({ url: 'https://example.org/result', active: true })`);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(bg.calls.filter(call => call.active === true), [{ id: 2, active: true }]);
});
test('only browser and extension pages are exempt from background forcing', () => {
  const bg = background();
  for (const url of ['chrome://newtab/', 'chrome://new-tab-page/', 'chrome://new-tab-page-third-party/', 'edge://newtab/',
    'brave://newtab/', 'chrome-search://local-ntp/local-ntp.html', 'about:newtab', 'about:home', 'about:privatebrowsing',
    'chrome://settings/', 'brave://settings/search', 'BRAVE://EXTENSIONS/', 'chrome://extensions/', 'vivaldi://settings/',
    'opera://settings/', 'about:preferences#privacy', 'about:addons', 'about:config', 'view-source:https://example.org/',
    'chrome-extension://abcdef/options.html', 'moz-extension://0d1f/options.html']) {
    assert.equal(bg.run(`isBrowserPage(${JSON.stringify(url)})`), true, url);
  }
  for (const url of ['about:blank', 'about:blank#blocked', 'about:srcdoc', 'about:', 'https://settings.example/',
    'https://example.org/?u=chrome://settings/', 'http://brave.com/extensions/', 'chrome:settings', 'file:///C:/page.html',
    'data:text/html,hi', 'javascript:void(0)', '', null]) {
    assert.equal(bg.run(`isBrowserPage(${JSON.stringify(url)})`), false, String(url));
  }
});
test('focus history stays separate for each browser window', () => {
  const bg = background();
  bg.events.activated({ tabId: 20, windowId: 2 });
  bg.events.activated({ tabId: 10, windowId: 1 });
  assert.equal(bg.run('lastActiveTabs.get(2)'), 20);
  assert.equal(bg.run('lastActiveTabs.get(1)'), 10);
  bg.events.removed(10);
  assert.equal(bg.run('lastActiveTabs.has(1)'), false);
  assert.equal(bg.run('lastActiveTabs.get(2)'), 20);
});

// The browser stops an idle background script and starts it again for the next click, with nothing loaded.
const settle = () => new Promise(resolve => setTimeout(resolve, 200));
const readingTab = { id: 1, index: 0, windowId: 1, url: 'https://example.org/docs', title: 'Example docs' };
const urls = bg => bg.calls.filter(call => call.url).map(call => call.url);
test('a right-click search that wakes the background script still opens', async () => {
  const bg = background({ cold: true, sync: { enabledEngines: ['github'] } });
  bg.events.contextClick({ menuItemId: 'search_github', selectionText: 'css grid' }, readingTab);
  await settle();
  assert.deepEqual(urls(bg), ['https://github.com/search?q=css%20grid']);
});
test('an address bar search that wakes the background script still opens', async () => {
  const bg = background({ cold: true, sync: { enabledEngines: ['google', 'github'] } });
  bg.events.omnibox('!gh css grid', 'newForegroundTab');
  await settle();
  assert.deepEqual(urls(bg), ['https://github.com/search?q=css%20grid']);
});
test('a Quick Menu search that wakes the background script still opens', async () => {
  const bg = background({ cold: true });
  const reply = await new Promise(resolve => bg.events.message({ type: 'quickMenuSearch', engineId: 'google', text: 'css grid' }, { tab: readingTab }, resolve));
  assert.equal(reply.ok, true, reply.error);
  assert.equal(urls(bg).length, 1);
});
test('a middle-clicked link that wakes the background script follows the saved setting', async () => {
  const bg = background({ cold: true, sync: { bgTabsEnabled: false } });
  bg.events.message({ type: 'openTab', url: 'https://example.org/next' }, { tab: readingTab }, () => {});
  await settle();
  assert.equal(bg.calls.filter(call => call.active === true).length, 1);
});
async function linkThatWakes({ sync, openerWindow = 1, firefox } = {}) {
  const link = { id: 7, windowId: 1, active: true, openerTabId: 1, url: 'https://example.org/next' };
  const bg = background({ cold: true, firefox, sync, tabs: {
    async query() { return [link]; },
    async get(id) { return id === 1 ? { ...readingTab, windowId: openerWindow } : link; },
  } });
  const waiting = {
    created: { ...link, url: '' },
    activated: { tabId: 7, windowId: 1 },
    linkTarget: { tabId: 7, sourceTabId: 1 },
    committed: { tabId: 7, frameId: 0, url: link.url, transitionType: 'link' },
  };
  // Firefox hands over the events that woke the script in the order it registers its listeners, not the order they happened.
  const order = firefox ? Object.keys(bg.events).filter(name => name in waiting) : Object.keys(waiting);
  for (const name of order) bg.events[name](waiting[name]);
  await settle();
  return bg.calls;
}
test('a link that wakes the background script still goes behind the reading tab', async () => {
  assert.deepEqual(await linkThatWakes(), BACK_TO_READING);
  assert.deepEqual(await linkThatWakes({ firefox: true }), BACK_TO_READING);
});
test('a link that wakes the background script follows the saved setting and site rules', async () => {
  assert.deepEqual(await linkThatWakes({ sync: { bgTabsEnabled: false } }), []);
  assert.deepEqual(await linkThatWakes({ sync: { siteRules: [{ pattern: 'example.org', type: 'exact', action: 'fg' }] } }), []);
});
test('a link that opens a new window never selects a tab in the old one', async () => {
  assert.deepEqual(await linkThatWakes({ openerWindow: 2 }), []);
});
test('the badge keeps counting after the background script restarts', async () => {
  const badge = [];
  const bg = background({ cold: true, action: { async getBadgeText() { return '3'; }, async setBadgeText({ text }) { badge.push(text); } } });
  bg.events.contextClick({ menuItemId: 'search_google', selectionText: 'css grid' }, readingTab);
  await settle();
  assert.equal(badge.at(-1), '4');
});
