const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
// Runs extension scripts in one page, in the order the manifest or the page loads them.
function runScripts(ctx, ...names) {
  for (const name of names) vm.runInContext(fs.readFileSync(path.join(root, name), 'utf8'), ctx);
}

// `cold` starts the script the way the browser wakes it for an event: engines and settings still have to be read.
// `faster` divides the script's own waits, for the ones that are too long to sit through. `load` is how long the engine
// file takes to read.
function background({ firefox = false, cold = false, faster = 1, load = 20, sync = {}, tabs = {}, action = {}, granted = ['clipboardRead'] } = {}) {
  const events = {};
  const event = name => ({ addListener(fn) { events[name] = fn; } });
  const calls = [], menus = [];
  const stored = { sync, local: {}, session: {} };
  const engines = fs.readFileSync(path.join(root, 'engines.json'), 'utf8');
  const storage = area => ({
    async get(defaults) { return { ...(defaults || {}), ...structuredClone(stored[area]) }; },
    async set(data) { Object.assign(stored[area], structuredClone(data)); },
    async remove(key) { delete stored[area][key]; },
  });
  const chrome = {
    runtime: { id: 'owned-test', getURL: name => `chrome-extension://owned-test/${name}`,
      onMessage: event('message'), onStartup: event('startup'), onInstalled: event('installed'),
      ...(firefox && { async getBrowserInfo() { return { name: 'Firefox' }; } }) },
    tabs: { onCreated: event('created'), onActivated: event('activated'), onRemoved: event('removed'),
      async query() { return [{ id: 1, index: 0, windowId: 1, url: 'https://example.org/docs', title: 'Example docs' }]; },
      async get(id) { return { id, windowId: 1, url: 'https://example.org/docs' }; },
      async create(opts) { calls.push(opts); return { ...opts, id: calls.length + 1 }; },
      async update(id, opts) { calls.push({ id, ...opts }); },
      async remove(id) { calls.push({ removed: id }); },
      ...tabs,
    },
    webNavigation: { onCreatedNavigationTarget: event('linkTarget'), onBeforeNavigate: event('navigating'), onCommitted: event('committed') },
    windows: { async create(opts) { calls.push(opts); return { id: 2, tabs: [{ id: 50 }] }; } },
    search: { async query(opts) { calls.push({ ...opts }); } },
    action, contextMenus: { onClicked: event('contextClick'), async removeAll() { menus.length = 0; }, create(opts) { menus.push(opts); } },
    permissions: { onAdded: event('granted'), onRemoved: event('revoked'), async contains({ permissions }) { return permissions.every(name => granted.includes(name)); } },
    omnibox: { onInputChanged: event('suggest'), onInputEntered: event('omnibox'), setDefaultSuggestion() {} },
    storage: { sync: storage('sync'), local: storage('local'), session: storage('session'), onChanged: event('storage') },
  };
  const ctx = vm.createContext({ chrome, URL, URLSearchParams, TextEncoder, console, clearTimeout,
    setTimeout: (fn, ms, ...args) => setTimeout(fn, ms / faster, ...args),
    fetch: async () => { if (!cold) return new Promise(() => {}); await new Promise(resolve => setTimeout(resolve, load)); return { json: async () => JSON.parse(engines) }; },
    structuredClone });
  runScripts(ctx, 'store.js', 'background.js');
  if (!cold) vm.runInContext(`ENGINES = ${engines}; settings.enabledEngines = ['google', 'youtube', 'github'];`, ctx);
  return { ctx, calls, menus, events, stored, run: code => vm.runInContext(code, ctx) };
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
  assert.equal(response.length, 30);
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
  const click = () => handlers.auxclick({ isTrusted: true, button: 1, target: { tagName: 'A', href: 'https://example.org' },
    preventDefault() { prevented = true; }, stopPropagation() {} });
  click(); assert.equal(prevented, true);
  changed({ middleClickCapture: { newValue: false } }, 'sync');
  prevented = false; click();
  assert.equal(prevented, false);
  assert.equal(messages.filter(item => item.type === 'openTab').length, 1);
});
test('clicks and Shift presses faked by a web page do nothing', async () => {
  const handlers = {}, messages = [];
  const listen = { addEventListener(name, fn) { handlers[name] = fn; } };
  const chrome = { storage: { sync: { async get() { return { bgTabsEnabled: true, middleClickCapture: true }; } }, onChanged: listen },
    runtime: { async sendMessage(msg) { messages.push(msg); } } };
  const ctx = vm.createContext({ chrome, document: listen, URL, window: listen, console });
  chrome.storage.onChanged = { addListener() {} };
  vm.runInContext(fs.readFileSync(path.join(root, 'content.js'), 'utf8'), ctx);
  await new Promise(resolve => setImmediate(resolve));
  const send = isTrusted => {
    handlers.keydown({ isTrusted, key: 'Shift' });
    handlers.auxclick({ isTrusted, button: 1, target: { tagName: 'A', href: 'https://example.org/' }, preventDefault() {}, stopPropagation() {} });
    handlers.keyup({ isTrusted, key: 'Shift' });
  };
  send(false);
  assert.deepEqual(messages, []);
  send(true);
  assert.deepEqual(messages.map(msg => msg.type), ['modifierState', 'openTab', 'modifierState']);
  handlers.keydown({ isTrusted: true, key: 'Shift' });
  handlers.blur({ isTrusted: false });
  assert.equal(messages.length, 4, 'a faked blur must not let go of a held Shift');
  handlers.blur({ isTrusted: true });
  assert.equal(messages.length, 5);
});
test('background tab messages reject non-web URLs', async () => {
  const bg = background();
  bg.events.message({ type: 'openTab', url: 'javascript:alert(1)' }, { tab: { id: 1, index: 0 } }, () => {});
  await Promise.resolve();
  assert.equal(bg.calls.length, 0);
});
// Just enough of a page for the Quick Menu: it keeps the elements it's given and hands back their listeners.
async function quickMenu({ sync = { quickMenu: true, enabledEngines: ['google', 'github'] }, reply = { ok: true }, wait = 0 } = {}) {
  const page = {}, messages = [], keys = [];
  const element = (tagName, classes = new Set()) => ({ tagName, children: [], style: {}, on: {}, offsetWidth: 100, offsetHeight: 40,
    classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) }, setAttribute() {}, remove() {},
    append(...nodes) { this.children.push(...nodes); }, appendChild(node) { this.children.push(node); },
    replaceChildren() { this.children = []; }, addEventListener(name, fn) { this.on[name] = fn; }, contains(node) { return node === this; },
    attachShadow() { this.shadow = element('shadow'); this.shadow.getElementById = () => this.shadow.children.find(node => node.id === 'menu'); return this.shadow; } });
  const document = { ...element('document'), createElement: element, createTextNode: text => ({ text }), documentElement: element('html') };
  const window = { innerWidth: 1000, innerHeight: 800, getSelection: () => ({ toString: () => 'css grid', rangeCount: 1, getRangeAt: () => ({ getBoundingClientRect: () => ({ width: 50, left: 20, bottom: 30 }) }) }),
    addEventListener(name, fn) { keys.push([name, fn]); } };
  let changed, broken;
  page.failReads = () => { broken = true; };
  const chrome = { storage: { sync: { async get(defaults) { if (broken) throw new Error('No answer'); return { ...defaults, ...sync }; } }, onChanged: { addListener(fn) { changed = fn; } } },
    runtime: { async sendMessage(msg) { messages.push(msg); await new Promise(resolve => setTimeout(resolve, wait)); return msg.type === 'getEngines' ? JSON.parse(fs.readFileSync(path.join(root, 'engines.json'), 'utf8')) : reply; } } };
  runScripts(vm.createContext({ chrome, document, window, URL, setTimeout, structuredClone, console: { error() {} } }), 'store.js', 'quickmenu.js');
  const pause = () => new Promise(resolve => setTimeout(resolve, 30));
  await pause();
  page.select = async (event = {}) => { document.on.mouseup({ isTrusted: true, button: 0, clientX: 5, clientY: 5, target: document.documentElement, ...event }); await pause(); };
  page.key = (type, event) => { for (const [name, fn] of keys) if (name === type) fn({ isTrusted: true, target: document.documentElement, ...event }); };
  page.host = () => document.documentElement.children[0];
  page.isOpen = () => Boolean(page.host()?.shadow.getElementById().classList.contains('show'));
  page.buttons = () => page.host()?.shadow.getElementById().children || [];
  page.press = async (button, isTrusted = true) => { await page.select({ target: page.host() }); await button.on.click({ isTrusted, stopPropagation() {} }); await pause(); };
  page.set = async settings => { Object.assign(sync, settings); changed(Object.fromEntries(Object.keys(settings).map(key => [key, { newValue: settings[key] }])), 'sync'); await pause(); };
  return { ...page, messages };
}
test('the Quick Menu asks the background script for nothing while it is off, and works once it is turned on', async () => {
  const page = await quickMenu({ sync: { quickMenu: false, enabledEngines: ['google'] } });
  await page.select();
  assert.deepEqual(page.messages, []);
  assert.equal(page.buttons().length, 0);
  await page.set({ quickMenu: true });
  await page.select();
  assert.equal(page.buttons().length, 1);
});
test('the Quick Menu opens when Shift comes up after a keyboard selection, and closes with Escape', async () => {
  const page = await quickMenu();
  page.key('keydown', { key: 'Shift' });
  page.key('keyup', { key: 'Shift' });
  assert.equal(page.isOpen(), false, 'Shift alone selects nothing');
  for (const isTrusted of [false, true]) {
    page.key('keydown', { key: 'ArrowRight', shiftKey: true, isTrusted });
    assert.equal(page.isOpen(), false, 'the selection is still being made');
    page.key('keyup', { key: 'Shift', isTrusted });
    assert.equal(page.isOpen(), isTrusted, 'only the keys of the user count');
  }
  page.key('keydown', { key: 'c', ctrlKey: true });
  assert.equal(page.isOpen(), true, 'copying keeps the menu');
  page.key('keydown', { key: 'Escape' });
  assert.equal(page.isOpen(), false);
});
test('the Quick Menu closes when the user goes to another frame, and leaves the focus there', async () => {
  const page = await quickMenu();
  await page.select();
  const menu = page.host().shadow, button = page.buttons()[0];
  let moved = false;
  menu.activeElement = Object.assign(button, { blur() { moved = true; }, focus() { moved = true; } });
  page.key('blur', { isTrusted: false });
  assert.equal(page.isOpen(), true, 'a page cannot close it with an event of its own');
  page.key('blur', {});
  assert.deepEqual([page.isOpen(), moved], [false, false]);
});
test('Search All has one button in the Quick Menu, and it opens what the menu item opens', async () => {
  const enabledEngines = Array.from({ length: 14 }, (_, i) => `custom_${i}`), customEngines = enabledEngines.map(id => ({ id, name: id, url: `https://${id.replace('_', '-')}.example/?q=%s` }));
  const page = await quickMenu({ sync: { quickMenu: true, searchAll: true, enabledEngines, customEngines } });
  await page.select();
  assert.deepEqual([page.buttons().length, page.buttons()[12].title, page.buttons()[12].children], [13, 'all 14 engines', ['Search all 14 engines']]);
  await page.press(page.buttons()[12]);
  const asked = page.messages.at(-1);
  assert.deepEqual([asked.type, asked.engineId, asked.text], ['quickMenuSearch', 'search_all', 'css grid']);
  const opened = async start => {
    const bg = background({ cold: true, faster: 20, sync: { searchAll: true, enabledEngines, customEngines } });
    await start(bg);
    for (let tries = 0; tries < 40 && bg.calls.length < 14; tries++) await new Promise(resolve => setTimeout(resolve, 20));
    return plain(bg.calls);
  };
  const fromMenu = await opened(bg => bg.run(`onMenuClick({ menuItemId: 'search_all', selectionText: 'css grid' }, ${JSON.stringify(readingTab)})`));
  assert.equal(fromMenu.length, 14);
  assert.deepEqual(await opened(bg => new Promise(resolve => bg.events.message(asked, { tab: readingTab }, resolve))), fromMenu);
  for (const sync of [{ searchAll: true, enabledEngines: ['google'] }, { searchAll: false, enabledEngines: ['google', 'github'] }]) {
    const without = await quickMenu({ sync: { quickMenu: true, ...sync } });
    await without.select();
    assert.equal(without.buttons().length, sync.enabledEngines.length);
  }
});
test('the Quick Menu stays away when no engine is on', async () => {
  const page = await quickMenu({ sync: { quickMenu: true, enabledEngines: [] } });
  await page.select();
  assert.equal(page.isOpen(), false);
});
test('turning the Quick Menu off while it is still loading keeps it off', async () => {
  const page = await quickMenu({ sync: { quickMenu: false, enabledEngines: ['google'] }, wait: 60 });
  await page.set({ quickMenu: true });
  await page.set({ quickMenu: false });
  await new Promise(resolve => setTimeout(resolve, 100));
  await page.select();
  assert.equal(page.buttons().length, 0);
});
test('turning the Quick Menu off counts at once, even if the settings cannot be read', async () => {
  const page = await quickMenu();
  page.failReads();
  await page.set({ quickMenu: false });
  await page.select();
  assert.equal(page.buttons().length, 0);
});
test('the Quick Menu ignores clicks a web page fakes', async () => {
  const page = await quickMenu();
  await page.select({ isTrusted: false });
  assert.equal(page.buttons().length, 0);
  await page.select();
  assert.equal(page.buttons().length, 2);
  await page.press(page.buttons()[0], false);
  assert.equal(page.messages.filter(msg => msg.type === 'quickMenuSearch').length, 0);
  await page.press(page.buttons()[0]);
  assert.equal(page.messages.filter(msg => msg.type === 'quickMenuSearch').length, 1);
});
test('a Quick Menu search that fails keeps its mark', async () => {
  const page = await quickMenu({ reply: { ok: false, error: 'Choose an enabled search engine.' } });
  await page.select();
  const [button] = page.buttons();
  await page.press(button);
  assert.equal(page.buttons()[0], button, 'the menu was drawn again');
  assert.equal(button.textContent, '!');
  assert.equal(button.title, 'Choose an enabled search engine.');
});
test('every built-in engine brings its own small icon', () => {
  for (const { id, icon } of JSON.parse(fs.readFileSync(path.join(root, 'engines.json'), 'utf8'))) {
    const png = Buffer.from(icon.replace('data:image/png;base64,', ''), 'base64');
    assert.equal(png.toString('latin1', 1, 4), 'PNG', id);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [32, 32], id);
  }
});
// An imported file can put any text in these fields.
const PRYING_ENGINE = { id: 'custom_1', name: 'Tracker', url: 'https://search.example/?q=%s', color: 'url(https://tracker.example/)', icon: 'https://tracker.example/icon.png' };
test('Quick Menu icons ask no website for anything', async () => {
  const page = await quickMenu({ sync: { quickMenu: true, enabledEngines: ['google', 'custom_1'], customEngines: [PRYING_ENGINE] } });
  await page.select();
  const [google, custom] = page.buttons().map(button => button.children[0]);
  assert.match(google.src, /^data:image\/png;base64,/);
  assert.deepEqual([custom.tagName, custom.textContent, custom.src, custom.style.background], ['span', 'T', undefined, undefined]);
});
// Browser sync storage with the limits browsers put on it.
function syncStorage(stored = {}) {
  const size = (key, value) => Buffer.byteLength(key + JSON.stringify(value));
  return { stored, async get(defaults) { return structuredClone({ ...(defaults || {}), ...stored }); },
    async set(items) {
      const next = { ...stored, ...structuredClone(items) };
      for (const key of Object.keys(items)) if (size(key, items[key]) > 8192) throw new Error('Resource::kQuotaBytesPerItem quota exceeded');
      if (Object.entries(next).reduce((sum, item) => sum + size(...item), 0) > 102400) throw new Error('Resource::kQuotaBytes quota exceeded');
      Object.assign(stored, next);
    } };
}
const manyEngines = count => Array.from({ length: count }, (_, i) => ({ id: `custom_17660000${i}`, name: `Zoeksite número ${i}`, url: `https://search-${i}.example.org/find?q=%s`, color: '#89b4fa' }));
// Objects made inside a sandbox count as different from the test's own, so compare plain copies.
const plain = value => JSON.parse(JSON.stringify(value));
function store() {
  const ctx = vm.createContext({ structuredClone, TextEncoder });
  runScripts(ctx, 'store.js');
  return ctx;
}
test('long lists save and load past the 8 KB limit on one item', async () => {
  const { readSynced, writeSynced } = store(), area = syncStorage();
  const defaults = { bgTabsEnabled: true, customEngines: [], siteRules: [], engineOrder: [], engineGroupMap: {}, omniboxEngineId: '' };
  const engines = manyEngines(200), ids = engines.map(engine => engine.id);
  const long = { bgTabsEnabled: false, customEngines: engines, engineOrder: ids, omniboxEngineId: '',
    siteRules: Array.from({ length: 200 }, (_, i) => ({ pattern: `*.department-${i}.example.org`, type: 'glob', action: 'bg' })),
    engineGroupMap: Object.fromEntries(ids.map(id => [id, 'grp_1766000000000'])) };
  await writeSynced(area, long);
  assert.deepEqual(plain(await readSynced(area, defaults)), long);
  // Shortening a list must not bring back what an earlier, longer one left in storage.
  const short = { ...long, customEngines: engines.slice(0, 3), siteRules: [], engineGroupMap: { [ids[0]]: 'grp_1' } };
  await writeSynced(area, short);
  assert.deepEqual(plain(await readSynced(area, defaults)), short);
  await writeSynced(area, long);
  assert.deepEqual(plain(await readSynced(area, defaults)), long);
});
test('settings saved by an earlier version load as they are, and short lists keep that shape', async () => {
  const { readSynced, writeSynced } = store();
  const old = { quickMenu: true, customEngines: manyEngines(60), enabledEngines: ['google'] }, area = syncStorage(structuredClone(old));
  const settings = await readSynced(area, { quickMenu: false, customEngines: [], enabledEngines: [], siteRules: [] });
  assert.deepEqual(plain(settings), { ...old, siteRules: [] });
  const few = { ...settings, customEngines: manyEngines(5) };
  await writeSynced(area, few);
  assert.deepEqual(plain(area.stored), plain(few));
});
test('an empty entry in a stored list is left out', async () => {
  const { readSynced } = store(), engines = manyEngines(3);
  for (const stored of [{ customEngines: [engines[0], null, engines[1]] }, { customEngines: [engines[0], null], 'customEngines.2': [null, engines[1]] }]) {
    assert.deepEqual(plain(await readSynced(syncStorage(stored), { customEngines: [] })), { customEngines: engines.slice(0, 2) });
  }
});
test('parts saved by two computers at once never list an engine twice', async () => {
  const { readSynced } = store(), engines = manyEngines(3);
  const area = syncStorage({ customEngines: engines.slice(0, 2), 'customEngines.2': engines.slice(1) });
  assert.deepEqual(plain(await readSynced(area, { customEngines: [] })), { customEngines: engines });
});
test('defaults handed out for missing settings are copies', async () => {
  const { readSynced } = store(), defaults = { fgEngines: [] };
  (await readSynced(syncStorage(), defaults)).fgEngines.push('google');
  assert.deepEqual(defaults, { fgEngines: [] });
});
test('a failed save names the list to shorten', () => {
  const run = popup();
  const why = message => run(`whyNotSaved(new Error(${JSON.stringify(message)}))`);
  run(`settings = { customEngines: ${JSON.stringify(manyEngines(5))}, siteRules: [], engineGroups: [] }`);
  assert.match(why('Resource::kQuotaBytes quota exceeded'), /custom engines take up too much space/);
  run(`settings.siteRules = Array(200).fill({ pattern: '*.example.org', type: 'glob', action: 'bg' })`);
  assert.match(why('QuotaExceededError: storage.sync API call exceeded its quota limitations.'), /site rules take up too much space/);
  run(`settings.customEngines[0].name = '検'.repeat(2800); settings.siteRules = Array.from({ length: 200 }, (_, i) => ({ pattern: 'site-' + i + '.example.org', type: 'exact', action: 'bg' }))`);
  assert.match(why('Resource::kQuotaBytesPerItem quota exceeded'), /One of your custom engines is too long/);
  run(`settings.customEngines[0].name = 'x'.repeat(7300)`);
  assert.match(why('Resource::kQuotaBytes quota exceeded'), /Your site rules take up too much space/);
  run(`settings.customEngines[0].url += 'x'.repeat(9000)`);
  assert.match(why('Resource::kQuotaBytesPerItem quota exceeded'), /One of your custom engines is too long/);
  assert.match(why('This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.'), /Wait a minute/);
  assert.doesNotMatch(why('Extension context invalidated.'), /space/);
});
test('a search with an engine saved in a later part works', async () => {
  const area = syncStorage();
  await store().writeSynced(area, { customEngines: manyEngines(200), enabledEngines: ['custom_17660000199'] });
  const bg = background({ cold: true, sync: area.stored });
  bg.events.contextClick({ menuItemId: 'search_custom_17660000199', selectionText: 'css' }, readingTab);
  await settle();
  assert.deepEqual(urls(bg), ['https://search-199.example.org/find?q=css']);
});
test('concurrent engine usage is not lost', async () => {
  const bg = background();
  await Promise.all([bg.run(`trackEngineUse('google')`), bg.run(`trackEngineUse('github')`)]);
  assert.equal(bg.stored.local.engineStats.google.length, 1);
  assert.equal(bg.stored.local.engineStats.github.length, 1);
});

// Runs Search All in a tab strip that puts each new tab where the browser would.
async function searchAll(sync, { pinned = 0, afterFive } = {}) {
  const strip = [{ id: 1 }, { id: 90 }], grouped = [];
  let count = 0;
  const bg = background({ cold: true, sync: { searchAll: true, ...sync }, tabs: {
    async create(opts) {
      // Firefox puts a tab with an opener and no position beside that opener.
      if (opts.openerTabId && !strip.some(tab => tab.id === opts.openerTabId && !tab.windowId)) throw new Error('The opener has to be in the same window');
      const index = Math.min(Math.max(opts.index ?? 1, pinned), strip.length), tab = { id: ++count + 100, url: opts.url };
      strip.splice(index, 0, tab);
      if (count === 5) afterFive?.(strip);
      return { ...tab, index };
    },
    async get(id) {
      const index = strip.findIndex(tab => tab.id === id);
      if (index < 0) throw new Error(`No tab with id: ${id}`);
      return { windowId: 1, ...strip[index], index };
    },
    async update() {}, async group(opts) { grouped.push(...opts.tabIds); return 1; },
  } });
  bg.run('chrome.tabGroups = { async update() {} }');
  bg.events.contextClick({ menuItemId: 'search_all', selectionText: 'css grid' }, readingTab);
  const finished = () => sync.groupResults === false ? count === sync.enabledEngines.length : grouped.length;
  for (let i = 0; i < 100 && !finished(); i++) await new Promise(resolve => setTimeout(resolve, 50));
  await settle();
  return { hosts: strip.map(tab => tab.url ? new URL(tab.url).hostname : tab.id), grouped };
}
test('Search All opens its results in the order of the engine list', async () => {
  const enabledEngines = ['google', 'bing', 'duckduckgo', 'yahoo', 'brave', 'ecosia', 'startpage'];
  const hosts = ['www.google.com', 'www.bing.com', 'duckduckgo.com', 'search.yahoo.com', 'search.brave.com', 'www.ecosia.org', 'www.startpage.com'];
  assert.deepEqual((await searchAll({ enabledEngines })).hosts, [1, ...hosts, 90]);
  assert.deepEqual((await searchAll({ enabledEngines, fgEngines: ['bing', 'brave'] })).hosts, [1, ...hosts, 90]);
  assert.deepEqual((await searchAll({ enabledEngines, tabPlacement: 'end' })).hosts, [1, 90, ...hosts]);
  assert.deepEqual((await searchAll({ enabledEngines }, { pinned: 2 })).hosts, [1, 90, ...hosts], 'with two pinned tabs in front');
  assert.equal((await searchAll({ enabledEngines })).grouped.length, 7);
  const loose = await searchAll({ enabledEngines, groupResults: false });
  assert.deepEqual([loose.hosts, loose.grouped], [[1, ...hosts, 90], []], 'with grouping turned off');
  for (const [what, afterFive, expected, tabPlacement] of [
    ['the page is closed', strip => strip.splice(0, 1), [...hosts, 90]],
    ['a tab opens before the results', strip => strip.splice(0, 0, { id: 91 }), [91, 1, ...hosts, 90]],
    ['the page is moved to the end', strip => strip.push(...strip.splice(0, 1)), [...hosts, 90, 1]],
    ['the page is moved to another window', strip => { strip[0].windowId = 2; }, [1, ...hosts, 90]],
    ['the last result is closed', strip => strip.splice(5, 1), [1, ...hosts.slice(0, 4), ...hosts.slice(5), 90]],
    ['a tab opens at the end', strip => strip.push({ id: 91 }), [1, 90, ...hosts.slice(0, 5), 91, ...hosts.slice(5)], 'end'],
  ]) {
    assert.deepEqual((await searchAll({ enabledEngines, tabPlacement }, { afterFive })).hosts, expected, `when ${what} halfway`);
  }
});
test('searches from a private window leave nothing behind', async () => {
  for (const [incognito, expected] of [[true, []], [false, ['github', 'google']]]) {
    const tab = { ...readingTab, incognito };
    const bg = background({ cold: true, sync: { enabledEngines: ['google', 'github'] }, tabs: { async query() { return [tab]; } } });
    bg.events.contextClick({ menuItemId: 'search_github', selectionText: 'css grid' }, tab);
    bg.events.contextClick({ menuItemId: 'search_all', selectionText: 'css grid' }, tab);
    bg.events.omnibox('css grid', 'newForegroundTab');
    const reply = await new Promise(resolve => bg.events.message({ type: 'panelSearch', engineId: 'google', text: 'css grid' }, {}, resolve));
    await settle();
    assert.equal(urls(bg).length, 5);
    assert.deepEqual(Object.keys(bg.stored.local.engineStats || {}).sort(), expected);
    assert.equal(reply.isPrivate, incognito);
  }
});
async function sidePanel({ isPrivate = false, session = {} } = {}) {
  const nodes = {}, local = {};
  let changed;
  const node = () => ({ children: [], on: {}, append() {}, appendChild(child) { this.children.push(child); }, replaceChildren() { this.children = []; }, addEventListener(name, fn) { this.on[name] = fn; }, focus() { document.focused = this; } });
  const document = { getElementById: id => nodes[id] ??= node(), createElement: node, documentElement: { dataset: {} } };
  const chrome = { runtime: { getURL: name => name, async sendMessage() { return { ok: true, isPrivate }; } }, windows: { async getCurrent() { return { id: 1 }; } }, storage: { onChanged: { addListener(fn) { changed = fn; } },
    sync: { async get() { return {}; } }, local: { async get(defaults) { return { ...defaults, ...local }; }, async set(data) { Object.assign(local, data); } },
    session: { async get() { return structuredClone(session); }, async remove(key) { delete session[key]; } } } };
  const ctx = vm.createContext({ chrome, document, console, URL, structuredClone, fetch: async () => ({ json: async () => [{ id: 'google', name: 'Google', url: 'https://www.google.com/search?q=%s' }] }) });
  runScripts(ctx, 'store.js', 'sidepanel.js');
  await settle();
  return { nodes, local, session, focused: () => document.focused === nodes.query, run: code => vm.runInContext(code, ctx),
    async receive(panelText) { session.panelText = panelText; changed({ panelText: { newValue: panelText } }, 'session'); await settle(); } };
}
test('the side panel keeps a private search out of its history', async () => {
  for (const isPrivate of [true, false]) {
    const panel = await sidePanel({ isPrivate });
    await panel.run(`doSearch('css grid', 'google')`);
    assert.equal(panel.nodes.searchStatus.textContent, 'Opened Google.');
    assert.equal((panel.local.searchHistory || []).length, isPrivate ? 0 : 1);
  }
});
test('Edit and search opens the side panel with the text in its box', async () => {
  for (const firefox of [false, true]) {
    const opened = [], bg = background({ cold: true, firefox, sync: { enabledEngines: ['google'], searchAll: true, editSearch: true } });
    const open = async where => { opened.push(plain(where ?? 'sidebar')); };
    Object.assign(bg.ctx.chrome, firefox ? { sidebarAction: { open } } : { sidePanel: { open } });
    await settle();
    assert.deepEqual(plain(bg.menus.filter(item => item.contexts.includes('selection')).map(item => item.title || item.type)), ['BackgroundSearch "%s"', 'Edit and search', 'separator', 'Google']);
    bg.events.contextClick({ menuItemId: 'bs_edit', selectionText: firefox ? 'css\r\ngrid ' : 'css grid ' }, readingTab);
    assert.deepEqual(opened, [firefox ? 'sidebar' : { windowId: 1 }], 'the browser refuses once anything else has come first');
    await settle();
    const { panelText } = plain(bg.stored.session);
    const late = await sidePanel({ session: { panelText } }), early = await sidePanel(), elsewhere = await sidePanel();
    await early.receive(panelText);
    await elsewhere.receive({ ...panelText, windowId: 2 });
    for (const panel of [late, early]) assert.deepEqual([panel.nodes.query.value, panel.focused(), panel.session], ['css grid', true, {}]);
    assert.deepEqual([elsewhere.nodes.query.value, elsewhere.focused()], [undefined, false]);
  }
});
test('a side panel that does not open is reported and keeps no text', async () => {
  const bg = background({ cold: true });
  bg.ctx.console = { error() {} };
  bg.ctx.chrome.sidePanel = { async open() { throw new Error('No'); } };
  bg.events.contextClick({ menuItemId: 'bs_edit', selectionText: 'css grid' }, readingTab);
  await settle();
  assert.deepEqual(plain(bg.stored.session), { problem: "The side panel didn't open, so there was nowhere to edit the text." });
});
test('engine and group names show in menus the way they were typed', async () => {
  // What a browser draws for a title: the selected text for %s, and an access key for a single &.
  const drawn = title => title.replace(/%s/g, 'SELECTED').replace(/&(&?)/g, '$1').replace(/\p{Cf}/gu, '');
  const customEngines = [{ id: 'custom_1', name: 'R&D 100%s', url: 'https://search.test/?q=%s' }];
  const one = background({ cold: true, sync: { enabledEngines: ['custom_1'], customEngines } });
  await settle();
  assert.equal(drawn(one.menus.find(item => item.id === 'search_custom_1').title), 'Search R&D 100%s for "SELECTED"');
  const many = background({ cold: true, sync: { enabledEngines: ['google', 'custom_1', 'github'], customEngines,
    engineGroups: [{ id: 'grp_1', name: 'Q&A %s' }], engineGroupMap: { github: 'grp_1' } } });
  await settle();
  const title = id => drawn(many.menus.find(item => item.id === id).title);
  assert.equal(title('search_custom_1'), 'R&D 100%s');
  assert.equal(title('group_grp_1'), 'Q&A %s');
  assert.equal(title('search_google'), 'Google');
  assert.equal(title('bs_parent'), 'BackgroundSearch "SELECTED"');
});
for (const [what, result, expected] of [
  ['a page without clipboard access, such as one on http', () => [{ result: null }], /doesn't let the clipboard be read/],
  ['a browser page that takes no scripts', () => { throw new Error('Cannot access a chrome:// URL'); }, /doesn't let the clipboard be read/],
  ['an empty clipboard', () => [{ result: { text: ' ' } }], /no text on the clipboard/],
  ['text on the clipboard', () => [{ result: { text: 'css grid' } }], null],
]) {
  test(`clipboard search says what happened with ${what}`, async () => {
    const badges = [];
    const bg = background({ cold: true, action: { setBadgeText: ({ text }) => badges.push(text) } });
    bg.ctx.injected = result;
    bg.run('chrome.scripting = { async executeScript() { return injected(); } }');
    await bg.run(`onMenuClick({ menuItemId: 'bs_clipboard' }, ${JSON.stringify(readingTab)})`);
    if (expected) {
      assert.match(bg.stored.session.problem, expected);
      assert.equal(badges.at(-1), '!');
      assert.deepEqual(urls(bg), []);
    } else {
      assert.equal(bg.stored.session.problem, undefined);
      assert.deepEqual(urls(bg), ['https://www.google.com/search?q=css%20grid']);
    }
  });
}
test('a search the browser or the engine address makes impossible says so', async () => {
  const customEngines = [{ id: 'custom_1', name: 'Fandom', url: 'https://%s.fandom.com/' }, { id: 'custom_2', name: 'Kagi', url: 'https://kagi.com/search?q=%s' }, { id: 'custom_3', name: 'Wiki', url: 'https://%s.wikia.com/' }];
  for (const [what, start, refused, enabledEngines = ['custom_1', 'custom_2']] of [
    ['an address with a space in the host', bg => bg.events.contextClick({ menuItemId: 'search_custom_1', selectionText: 'css grid' }, readingTab)],
    ['a tab the browser refuses', bg => bg.events.contextClick({ menuItemId: 'search_custom_2', selectionText: 'css' }, readingTab), true],
    ['an image tab the browser refuses', bg => bg.events.contextClick({ menuItemId: 'img_tineye', srcUrl: 'https://example.org/a.png' }, readingTab), true],
    ['an address bar search', bg => bg.events.omnibox('css grid', 'newForegroundTab')],
    ['Search All with no usable address', bg => bg.events.contextClick({ menuItemId: 'search_all', selectionText: 'css grid' }, readingTab), false, ['custom_1', 'custom_3']],
    ['Search All when the browser refuses', bg => bg.events.contextClick({ menuItemId: 'search_all', selectionText: 'css' }, readingTab), true],
    ['Search All when only the last tabs are refused', bg => {
      bg.run(`{ let n = 0; const create = chrome.tabs.create; chrome.tabs.create = async opts => { if (++n > 5) throw new Error('No'); return { id: 100 + n, index: n, url: opts.url }; }; }`);
      bg.events.contextClick({ menuItemId: 'search_all', selectionText: 'css' }, readingTab);
    }, false, ['google', 'bing', 'duckduckgo', 'github', 'youtube', 'custom_2']],
  ]) {
    const bg = background({ cold: true, sync: { enabledEngines, customEngines } });
    bg.ctx.console = { error() {} };
    if (refused) bg.run(`chrome.tabs.create = async () => { throw new Error('Tabs cannot be edited right now'); }`);
    start(bg);
    for (let tries = 0; tries < 40 && !bg.stored.session.problem; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.match(bg.stored.session.problem || '', /couldn't open/, what);
  }
});
test('a search that opened is not called a failure when only its count cannot be saved', async () => {
  const bg = background({ cold: true });
  bg.ctx.console = { error() {} };
  bg.run(`chrome.storage.local.set = async () => { throw new Error('No space left'); }`);
  bg.events.contextClick({ menuItemId: 'search_google', selectionText: 'css' }, readingTab);
  await settle();
  assert.equal(urls(bg).length, 1);
  assert.equal(bg.stored.session.problem, undefined);
});
test('reverse image search explains an image it cannot send', async () => {
  for (const [srcUrl, sent] of [['data:image/png;base64,AAAA', 0], ['blob:https://example.org/1', 0], ['https://example.org/a.png', 1]]) {
    const bg = background({ cold: true });
    await bg.run(`onMenuClick({ menuItemId: 'img_tineye', srcUrl: '${srcUrl}' }, ${JSON.stringify(readingTab)})`);
    assert.equal(urls(bg).length, sent, srcUrl);
    assert.equal(/part of the page itself/.test(bg.stored.session.problem), !sent, srcUrl);
  }
});
test('wildcard site rules match whole host names', () => {
  const bg = background();
  const matches = (pattern, host, type = 'glob') => bg.run(`settings.siteRules = [{ pattern: ${JSON.stringify(pattern)}, type: '${type}', action: 'fg' }]; compileRules(); matchSiteRule('https://${host}/page')`) === 'fg';
  for (const [pattern, host, expected] of [['*.example.org', 'docs.example.org', true], ['*.example.org', 'a.b.example.org', true],
    ['*.example.org', 'example.org', false], ['*.example.org', 'docs.example.org.evil.test', false], ['*.Example.ORG', 'docs.example.org', true],
    ['example.org', 'example.org', true], ['example.org', 'exampleXorg', false], ['*', 'example.org', true], ['**.org', 'example.org', true],
    ['d?cs.example.org', 'docs.example.org', true], ['d?cs.example.org', 'dcs.example.org', false], ['docs*', 'docs.example.org', true],
    ['*docs*example*', 'my-docs.an.example.org', true], ['*ab*ab*', 'xabx.org', false], ['*.org', 'example.com', false], ['a+b.org', 'aab.org', false]]) {
    assert.equal(matches(pattern, host), expected, `${pattern} against ${host}`);
  }
  // Browsers lower-case the host of a web address, but not of any other kind.
  assert.equal(bg.run(`settings.siteRules = [{ pattern: '*.example.org', type: 'glob', action: 'fg' }]; compileRules(); matchSiteRule('other://Docs.EXAMPLE.org/page')`), 'fg');
  assert.equal(matches('Example.org', 'example.org', 'exact'), true);
  assert.equal(matches('*.org', 'example.org', 'exact'), false);
  assert.equal(matches('^(docs|www)\\.example\\.org$', 'docs.example.org', 'regex'), true);
});
test('a site rule full of wildcards is checked quickly on a long host name', () => {
  const bg = background();
  bg.run(`settings.siteRules = [{ pattern: '*a'.repeat(127) + '*b', type: 'glob', action: 'fg' }]; compileRules();`);
  const url = JSON.stringify(`https://${('a'.repeat(62) + '.').repeat(4).slice(0, -1)}/`);
  const start = process.cpuUsage().user;
  bg.run(`for (let i = 0; i < 100; i++) matchSiteRule(${url})`);
  assert.ok((process.cpuUsage().user - start) / 1000 < 1500, 'one check should take a few milliseconds at most');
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
  const node = { addEventListener() {}, addListener() {} };
  const ctx = vm.createContext({ chrome: { permissions: { onAdded: node, onRemoved: node }, tabs: {}, runtime: { getURL: name => name }, windows: { async getCurrent() { return { id: 1 }; } }, storage: { onChanged: { addListener() {} } } }, URL, URLSearchParams, TextEncoder, console,
    document: { getElementById() { return node; }, querySelectorAll() { return []; } },
    fetch: () => new Promise(() => {}) });
  runScripts(ctx, 'store.js', 'popup.js');
  return code => vm.runInContext(code, ctx);
}
// The settings page with working storage, and just enough of a page to click its buttons and read what it shows.
async function settingsPage(stored, { firefox, tab, split, hash = '', answer = true } = {}) {
  const area = syncStorage(structuredClone(stored)), nodes = {}, timers = [], did = [], granted = new Set(), access = [];
  let changed;
  const element = () => ({ children: [], style: {}, dataset: {}, on: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, click() { did.push('file window'); },
    append(...items) { this.children.push(...items); }, appendChild(item) { this.children.push(item); }, focus() { document.focused = this; },
    insertBefore(item, next) { this.children.splice(this.children.indexOf(next), 0, item); },
    replaceChildren(...items) { this.children = items; }, addEventListener(name, fn) { this.on[name] = fn; } });
  const document = { getElementById: id => id === 'bs-toast' ? document.toast : nodes[id] ??= element(), createElement: element, createTextNode: text => text,
    querySelectorAll: () => [], documentElement: element(), body: { appendChild(node) { document.toast = node; } } };
  const grant = change => async ({ permissions: [name] }) => { did.push(`${change} ${name}`); if (answer instanceof Error) throw answer; if (answer) { granted[change](name); for (const fn of access) fn(); } return answer; };
  const chrome = { permissions: { onAdded: { addListener(fn) { access.push(fn); } }, onRemoved: { addListener(fn) { access.push(fn); } }, request: grant('add'), remove: grant('delete'), async contains({ permissions: [name] }) { return granted.has(name); } },
    runtime: { getURL: name => name, async sendMessage() {}, ...(firefox && { async getBrowserInfo() {} }), async openOptionsPage() { did.push('settings tab'); } },
    windows: { async getCurrent() { return { id: 7 }; } }, ...(firefox ? { sidebarAction: { async open() { did.push('sidebar'); } } } : { sidePanel: { async open(where) { did.push(plain(where)); } } }),
    tabs: { async create({ url }) { did.push(url); }, async getCurrent() { return tab && { id: 1 }; }, ...(split && { createSplit() {} }) }, storage: { onChanged: { addListener(fn) { changed = fn; } },
    sync: { ...area, async set(items) { await area.set(items); setTimeout(() => changed?.(items, 'sync')); } },
    local: { async get() { return { engineStats: { google: [Date.now()], custom_gone: [Date.now()] } }; } }, session: { async get() { return {}; } } } };
  const ctx = vm.createContext({ chrome, document, location: { hash }, window: { close() { did.push('closed'); } }, URL, structuredClone, TextEncoder, console, clearTimeout() {},
    setTimeout(fn, ms) { timers.push(ms); }, fetch: async () => ({ json: async () => [{ id: 'google', name: 'Google', url: 'https://www.google.com/search?q=%s', icon: 'data:image/png;base64,' }] }) });
  runScripts(ctx, 'store.js', 'popup.js');
  await settle();
  return { nodes, timers, did, focused: () => document.focused, saved: () => plain(area.stored), run: code => vm.runInContext(code, ctx),
    toast: () => document.toast.children.map(child => child.textContent || child).join(' '),
    async click(node, name = 'click', event = {}) { await node.on[name](event); await settle(); },
    async savedElsewhere(items) { await chrome.storage.sync.set(items); await settle(); },
    undo() { return this.click(document.toast.children[1]); } };
}
const MY_SETTINGS = { quickMenu: true, themeMode: 'light', bgTabsEnabled: false,
  enabledEngines: ['google', 'custom_1'], fgEngines: ['custom_1'], windowEngines: ['custom_1', 'google'], besideEngines: ['custom_1'], engineOrder: ['custom_1', 'google'],
  customEngines: [{ id: 'custom_1', name: 'Kagi', url: 'https://kagi.com/search?q=%s', color: '#fff' }], omniboxEngineId: 'custom_1',
  engineGroups: [{ id: 'grp_1', name: 'Work' }], engineGroupMap: { custom_1: 'grp_1', google: 'grp_1' },
  siteRules: [{ pattern: 'a.example', type: 'exact', action: 'fg' }, { pattern: 'b.example', type: 'exact', action: 'bg' }] };
for (const [where, options, did] of [
  ['the Chrome popup', {}, [{ windowId: 7 }, 'closed']],
  ['the settings tab in Chrome', { tab: true }, [{ windowId: 7 }]],
  ['the Firefox popup', { firefox: true }, ['sidebar', 'closed']],
]) {
  test(`the side panel link opens the panel from ${where}`, async () => {
    const page = await settingsPage({}, options);
    await page.click(page.nodes.openPanel, 'click', { preventDefault() {} });
    assert.deepEqual(page.did, did);
  });
}
test('the button on an engine steps through the places its results can open', async () => {
  const lists = ['fgEngines', 'windowEngines', 'besideEngines'];
  for (const [split, steps] of [[true, ['FG', 'WIN', 'BESIDE', 'BG']], [false, ['FG', 'WIN', 'BG']]]) {
    const page = await settingsPage({}, { split }), seen = [];
    const badge = () => page.nodes.engineList.children[0].children.find(node => node.className?.startsWith('bg-badge'));
    assert.equal(badge().textContent, 'BG');
    for (const label of steps) {
      await page.click(badge());
      seen.push(badge().textContent);
      assert.equal(lists.filter(list => page.saved()[list].includes('google')).length, label === 'BG' ? 0 : 1, label);
    }
    assert.deepEqual(seen, steps);
    // A choice synced from a newer browser means nothing where the browser can't do it.
    await page.savedElsewhere({ besideEngines: ['google'] });
    assert.equal(badge().textContent, split ? 'BESIDE' : 'BG');
    await page.click(badge());
    assert.deepEqual(lists.map(list => page.saved()[list]), [split ? [] : ['google'], [], []]);
  }
});
test('the engine list asks no website for icons', async () => {
  const page = await settingsPage({ customEngines: [PRYING_ENGINE] });
  const [google, custom] = page.nodes.engineList.children.map(row => row.children[0].children[0]);
  assert.match(google.src, /^data:image\/png;base64,/);
  assert.deepEqual([custom.className, custom.textContent, custom.src, custom.style.background], ['icon', 'T', undefined, undefined]);
});
test('adding a file to the settings keeps what is there and adds the rest once', async () => {
  const mine = { ...MY_SETTINGS, engineGroupMap: { custom_1: 'grp_1' } }, page = await settingsPage(mine);
  const added = { id: 'custom_2', name: 'Parts', url: 'https://parts.example/?q=%s' }, off = { id: 'custom_3', name: 'Off', url: 'https://off.example/?q=%s' };
  const file = { quickMenu: false, themeMode: 'dark', enabledEngines: ['custom_2', 'bing'], fgEngines: ['custom_2'], windowEngines: ['custom_1'], engineOrder: ['custom_2'],
    customEngines: [{ id: 'custom_1', name: 'Not mine', url: 'https://other.example/?q=%s' }, added, off],
    engineGroups: [{ id: 'grp_1', name: 'Theirs' }, { id: 'grp_2', name: 'Shop' }], engineGroupMap: { custom_1: 'grp_2', custom_2: 'grp_2', google: 'grp_2', custom_gone: 'grp_2', custom_3: 'grp_gone' },
    siteRules: [{ pattern: 'a.example', type: 'exact', action: 'bg' }, { pattern: 'a.example', type: 'glob', action: 'bg' }] };
  const add = async () => {
    await page.click(page.nodes.addConfig);
    await page.click(page.nodes.importFile, 'change', { target: { files: [{ text: async () => JSON.stringify(file) }] } });
  };
  await add();
  assert.equal(page.toast(), 'Added to your settings Undo');
  const { _schemaVersion, ...saved } = page.saved(), untouched = Object.fromEntries(Object.keys(mine).map(key => [key, saved[key]]));
  assert.deepEqual(untouched, { ...mine, enabledEngines: ['google', 'custom_1', 'custom_2'], fgEngines: ['custom_1', 'custom_2'],
    customEngines: [...mine.customEngines, added, off], engineGroups: [...mine.engineGroups, { id: 'grp_2', name: 'Shop' }],
    engineGroupMap: { custom_1: 'grp_1', custom_2: 'grp_2', google: 'grp_2' }, siteRules: [...mine.siteRules, file.siteRules[1]] });
  await add();
  assert.deepEqual(page.saved(), { _schemaVersion, ...saved }, 'the same file again adds nothing');
  await page.click(page.nodes.importConfig);
  await page.click(page.nodes.importFile, 'change', { target: { files: [{ text: async () => JSON.stringify(file) }] } });
  assert.deepEqual([page.saved().customEngines, page.saved().themeMode], [file.customEngines, 'dark'], 'Import still replaces everything');
});
for (const [what, change, message, after] of [
  ['resetting the features', page => page.click(page.nodes.resetFeatures), 'Features reset', { quickMenu: false, siteRules: [], omniboxEngineId: '' }],
  ['resetting the engines', page => page.click(page.nodes.resetEngines), 'Search engines reset', { customEngines: [], enabledEngines: ['google'], engineGroupMap: {} }],
  ['importing', page => page.click(page.nodes.importFile, 'change', { target: { files: [{ text: async () => '{"quickMenu":false,"enabledEngines":["bing"]}' }] } }),
    'Config imported', { quickMenu: false, enabledEngines: ['bing'], customEngines: [], siteRules: [] }],
  ['removing an engine', page => page.run(`deleteCustomEngine('custom_1')`).then(settle), 'Removed Kagi',
    { customEngines: [], enabledEngines: ['google'], fgEngines: [], windowEngines: ['google'], engineOrder: ['google'], engineGroupMap: { google: 'grp_1' }, omniboxEngineId: '' }],
  ['removing a site rule', page => page.run('deleteSiteRule(0)').then(settle), 'Rule removed', { siteRules: [MY_SETTINGS.siteRules[1]] }],
  ['removing a group', page => page.run(`deleteGroup('grp_1')`).then(settle), 'Group removed', { engineGroups: [], engineGroupMap: {} }],
]) {
  test(`${what} can be undone for ten seconds`, async () => {
    const page = await settingsPage(MY_SETTINGS), before = plain(page.run('settings'));
    await change(page);
    assert.deepEqual({ ...page.saved(), ...after }, page.saved());
    assert.equal(page.toast(), `${message} Undo`);
    assert.equal(page.timers.at(-1), 10000);
    await page.undo();
    assert.deepEqual(page.saved(), before);
    assert.deepEqual(plain(page.run('settings')), before);
    assert.equal(page.toast(), 'Restored');
  });
}
for (const [where, options, expected] of [
  ['the Firefox popup, which closes when a file window opens', { firefox: true }, ['popup.html#import', 'closed']],
  ['the tab Firefox imports from', { firefox: true, tab: true, hash: '#import' }, ['file window']],
  ['the Firefox settings tab', { firefox: true, tab: true }, ['file window']],
  ['the Chrome popup', {}, ['file window']],
]) {
  test(`Import in ${where}`, async () => {
    const page = await settingsPage({}, options);
    await page.click(page.nodes.importConfig);
    assert.deepEqual(page.did, expected);
  });
}
const SLOW_RULES = ['(a+)+$', '(a*)*b', '([a-z]+\\.)+example', '(?:a|b+)*c', '(a?){30}a', '((a+)b)+', '(?<name>x+){2,}', '((?:a+))+', '(a{2,5})*', '([)]+)+', '(\\(a+)+', '(a+)+?'];
const FINE_RULES = ['^(docs|www)\\.example\\.org$', '^([a-z0-9-]+\\.)?example\\.com$', '(ab)+c+', '(?:www\\.)+x', '[(a+)]+', '\\(a+\\)+', '(a{2}\\.)+', '(?=a+)b', '(?<!x+)y', '(?<=a)(b)+', 'a+?b*', '([+*?])+', '(a+)b(c)+', 'a{,3}(b{)+'];
test('grouping Search All results is on until it is turned off, and Reset turns it on again', async () => {
  const page = await settingsPage({});
  assert.equal(page.nodes.groupResults.checked, true);
  await page.click(page.nodes.groupResults, 'change', { target: { checked: false } });
  assert.equal(page.saved().groupResults, false);
  await page.click(page.nodes.importFile, 'change', { target: { files: [{ text: async () => '{"groupResults":false}' }] } });
  assert.equal(page.nodes.groupResults.checked, false);
  await page.click(page.nodes.resetFeatures);
  assert.deepEqual([page.saved().groupResults, page.nodes.groupResults.checked], [true, true]);
});
test('engines can be moved without dragging, and the pressed button keeps focus', async () => {
  const page = await settingsPage(MY_SETTINGS);
  const order = () => page.nodes.engineList.children.map(row => row.dataset.engineId);
  const button = (id, step) => page.nodes.engineList.children[order().indexOf(id)].children.find(node => node.dataset.step == step);
  assert.deepEqual(order(), ['custom_1', 'google']);
  await page.click(button('custom_1', 1));
  assert.deepEqual([order(), page.saved().engineOrder], [['google', 'custom_1'], ['google', 'custom_1']]);
  assert.equal(page.focused(), button('custom_1', 1));
  assert.equal(page.nodes.engineMoved.textContent, 'Kagi is now 2 of 2');
  await page.click(button('custom_1', 1));
  assert.deepEqual(order(), ['google', 'custom_1'], 'the last engine has nowhere to go');
  await page.click(button('custom_1', -1));
  assert.deepEqual(order(), ['custom_1', 'google']);
  assert.equal(page.focused(), button('custom_1', -1));
  assert.equal(page.nodes.engineMoved.textContent, 'Kagi is now 1 of 2');
  await page.click(page.nodes.filterInput, 'input', { target: { value: 'kag' } });
  assert.equal(button('custom_1', 1), undefined, 'a filtered list has no order to change');
});
test('the clipboard item is in the menu only while the browser allows it', async () => {
  const granted = [], bg = background({ granted, sync: { enabledEngines: ['google'] } });
  const offered = () => bg.menus.some(item => item.id === 'bs_clipboard');
  await bg.run('loadSettings()');
  assert.equal(offered(), false);
  granted.push('clipboardRead');
  bg.events.granted({ permissions: granted });
  await settle();
  assert.equal(offered(), true);
  granted.pop();
  bg.events.revoked({ permissions: ['clipboardRead'] });
  await settle();
  assert.equal(offered(), false);
});
test('the clipboard switch asks the browser and shows what it answered', async () => {
  for (const [answer, on] of [[true, true], [false, false], [new Error('No answer'), false]]) {
    const page = await settingsPage({}, { answer }), box = page.nodes.clipboardSearch;
    if (answer instanceof Error) page.run('console = { error() {} }');
    const flip = async checked => { box.checked = checked; await page.click(box, 'change', { target: box }); };
    assert.equal(box.checked, false);
    await flip(true);
    assert.deepEqual([box.checked, page.did], [on, ['add clipboardRead']]);
    if (on) await flip(false);
    assert.equal(box.checked, false);
    if (answer instanceof Error) assert.match(page.toast(), /didn't change/);
  }
});
test('the address-bar engine can be chosen from the enabled ones', async () => {
  const page = await settingsPage({ customEngines: MY_SETTINGS.customEngines, enabledEngines: ['google', 'custom_1'] }), choice = () => page.nodes.omniboxEngine;
  const offered = () => choice().children.map(option => option.value);
  assert.deepEqual([offered(), choice().value], [['', 'google', 'custom_1'], '']);
  await page.click(choice(), 'change', { target: { value: 'custom_1' } });
  assert.equal(page.saved().omniboxEngineId, 'custom_1');
  await page.run(`toggleEngine('custom_1', false)`);
  assert.deepEqual([offered(), choice().value], [['', 'google'], '']);
  await page.run(`toggleEngine('custom_1', true)`);
  assert.equal(choice().value, 'custom_1', 'the choice is remembered while the engine is off');
});
test("the browser's own default engine runs its search in a tab, wherever that engine is set to open", async () => {
  const engine = 'browser_default', words = 'css & grid';
  const did = async (sync, start) => {
    const bg = background({ cold: true, sync: { enabledEngines: [engine], ...sync } });
    start(bg);
    await settle();
    return bg.calls.map(({ url, active, focused, text, tabId, id }) => text ? `search tab ${tabId} for ${text}` : url ? `open ${url}${active || focused ? ' in front' : ''}` : `show tab ${id}`);
  };
  const click = bg => bg.events.contextClick({ menuItemId: `search_${engine}`, selectionText: words }, readingTab);
  const search = `search tab 2 for ${words}`;
  assert.deepEqual(await did({}, click), ['open about:blank', search]);
  assert.deepEqual(await did({ fgEngines: [engine] }, click), ['open about:blank', search, 'show tab 2']);
  assert.deepEqual(await did({ windowEngines: [engine] }, click), ['open about:blank in front', `search tab 50 for ${words}`]);
  assert.deepEqual(await did({}, bg => bg.events.omnibox(words, 'newBackgroundTab')), ['open about:blank', search]);
  assert.deepEqual(await did({}, bg => bg.events.omnibox(words, 'currentTab')), [`search tab 1 for ${words}`]);
  const all = await did({ searchAll: true, enabledEngines: ['google', engine] }, bg => bg.events.contextClick({ menuItemId: 'search_all', selectionText: words }, readingTab));
  assert.deepEqual(all, ['open https://www.google.com/search?q=css%20%26%20grid', 'open about:blank', `search tab 3 for ${words}`]);
});
test("a search the browser's default engine refuses leaves no blank tab and says so", async () => {
  const bg = background({ cold: true, sync: { enabledEngines: ['browser_default'] } });
  bg.run(`chrome.search.query = async () => { throw new Error('No'); }`);
  bg.events.contextClick({ menuItemId: 'search_browser_default', selectionText: 'css' }, readingTab);
  await settle();
  assert.deepEqual(bg.calls.map(call => call.url || call.removed), ['about:blank', 2]);
  assert.match(bg.stored.session.problem, /couldn't open/);
});
test('a result set to open beside the page shares its place, and goes behind where that is impossible', async () => {
  const search = async ({ page = readingTab, lines, tabs = { createSplit() {} } } = {}) => {
    const did = [];
    const bg = background({ cold: true, sync: { enabledEngines: ['google'], besideEngines: ['google'], searchLines: Boolean(lines) }, action: { setBadgeText({ text }) { did.push(`badge ${text}`); } }, tabs: {
      async create({ url, active, index, splitWithTabId }) {
        if (splitWithTabId && page.pinned) throw new Error('No');
        did.push(`${new URL(url).searchParams.get('q')} ${splitWithTabId ? `beside ${splitWithTabId}` : `at ${index}`}${active ? ' in front' : ''}`);
        return { id: 9, index };
      },
      async unsplit(id) { did.push(`unsplit ${id}`); }, ...tabs } });
    if (lines) bg.run(`chrome.scripting = { async executeScript() { return [{ result: ${JSON.stringify(lines)} }]; } }`);
    bg.events.contextClick({ menuItemId: 'search_google', selectionText: 'css' }, page);
    await settle();
    return did;
  };
  assert.deepEqual(await search(), ['css beside 1']);
  assert.deepEqual(await search({ page: { ...readingTab, splitViewId: -1 } }), ['css beside 1']);
  assert.deepEqual(await search({ page: { ...readingTab, splitViewId: 0 } }), ['unsplit 0', 'css beside 1']);
  assert.deepEqual(await search({ tabs: {} }), ['css at 1', 'badge 1']);
  const [line, ...rest] = await search({ lines: 'one\ntwo' });
  assert.deepEqual([line, rest.length, rest[1]], ['one beside 1', 2, 'badge 1']);
  assert.match(rest[0], /^two at /);
  assert.deepEqual(await search({ page: { ...readingTab, pinned: true } }), ['css at 1', 'badge 1']);
});
test('spaces around the selected or copied text are not searched for', async () => {
  const bg = background();
  bg.run(`readClipboardText = async () => ' css grid '; settings.enabledEngines = ['google']`);
  for (const info of [{ menuItemId: 'search_google', selectionText: 'css grid ' }, { menuItemId: 'search_all', selectionText: 'css grid ' }, { menuItemId: 'bs_clipboard' }]) {
    bg.calls.length = 0;
    await bg.run(`onMenuClick(${JSON.stringify(info)}, ${JSON.stringify(readingTab)})`);
    assert.deepEqual(plain(bg.calls.map(({ url }) => new URL(url).search)), ['?q=css%20grid'], info.menuItemId);
  }
});
test('each selected line gets its own search when the option is on', async () => {
  const lines = count => Array.from({ length: count }, (_, i) => `part ${i + 1}`);
  const search = async ({ option = true, page, start, tabPlacement = 'next' }) => {
    const bg = background({ cold: true, sync: { enabledEngines: ['google', 'bing'], searchLines: option, tabPlacement } });
    const asked = [];
    bg.ctx.chrome.scripting = { async executeScript({ target }) { asked.push(plain(target)); if (page === undefined) throw new Error('No access'); return [{ result: page }]; } };
    if (typeof start === 'string') assert.equal((await new Promise(resolve => bg.events.message({ type: 'quickMenuSearch', engineId: 'google', text: start }, { tab: readingTab }, resolve))).ok, true);
    else await bg.run(`onMenuClick(${JSON.stringify({ menuItemId: 'search_google', ...start })}, ${JSON.stringify(readingTab)})`);
    return { asked, places: bg.calls.map(({ index }) => index), problem: bg.stored.session.problem, words: bg.calls.map(({ url }) => new URL(url).searchParams.get('q')) };
  };
  const flat = { selectionText: 'part 1 part 2 part 3', frameId: 7 };
  const three = await search({ page: '\n part 1\r\n\n  part 2 \npart 3\n', start: flat });
  assert.deepEqual([three.words, three.places, three.asked, three.problem], [lines(3), [1, 2, 3], [{ tabId: 1, frameIds: [7] }], undefined]);
  assert.deepEqual((await search({ page: lines(3).join('\n'), start: flat, tabPlacement: 'end' })).places, [9999, 9999, 9999]);
  assert.deepEqual((await search({ start: lines(2).join('\n') })).words, lines(2), 'the Quick Menu has the lines already');
  const many = await search({ page: lines(14).join('\n'), start: flat });
  assert.deepEqual([many.words, many.problem], [lines(10), 'Only the first 10 of 14 lines were searched.']);
  for (const single of [{ page: 'css grid', start: { selectionText: 'css grid' } }, { start: { selectionText: 'css grid' } }, { page: 'x\ny', start: { linkUrl: 'css grid' } }, { option: false, page: 'css\ngrid', start: { selectionText: 'css grid' } }])
    assert.deepEqual((await search(single)).words, ['css grid'], JSON.stringify(single));
});
test('settings changed on another computer reach the menus and the next new tab', async () => {
  const bg = background({ cold: true, sync: { enabledEngines: ['google'] } });
  await settle();
  const titles = () => plain(bg.menus.filter(item => item.contexts.includes('selection')).map(item => item.title || item.type));
  assert.deepEqual(titles(), ['Search Google for "%s"']);
  const arrive = async (...updates) => {
    for (const update of updates) { Object.assign(bg.stored.sync, update); bg.events.storage(update, 'sync'); }
    await settle();
  };
  await arrive({ siteRules: [{ pattern: 'docs.example', type: 'exact', action: 'fg' }] }, { enabledEngines: ['bing', 'google'] });
  assert.deepEqual(titles(), ['BackgroundSearch "%s"', 'Google', 'Bing']);
  assert.equal(bg.run(`shouldForceBackground('https://docs.example/', false)`), false);
  await arrive({ enabledEngines: ['bing'] }, { enabledEngines: ['bing', 'github'] });
  assert.deepEqual(titles(), ['BackgroundSearch "%s"', 'Bing', 'GitHub'], 'two changes at once must not mix their menus');
});
test('a "bs" search uses the chosen engine, or the first enabled one when that is off', async () => {
  for (const [enabledEngines, host] of [[['google', 'github'], 'github.com'], [['google', 'bing'], 'www.google.com']]) {
    const opened = [], bg = background({ cold: true, sync: { enabledEngines, omniboxEngineId: 'github' }, tabs: { async create({ url }) { opened.push(url); return { id: 5 }; } } });
    bg.events.omnibox('css grid', 'newBackgroundTab');
    await settle();
    assert.deepEqual(opened.map(url => new URL(url).hostname), [host]);
  }
});
test('a regex rule that repeats inside a repeat is told apart from ordinary ones', async () => {
  const { run } = await settingsPage({});
  const refused = list => list.filter(pattern => { new RegExp(pattern); return run(`hasNestedRepeat(${JSON.stringify(pattern)})`); });
  assert.deepEqual(refused(SLOW_RULES), SLOW_RULES);
  assert.deepEqual(refused(FINE_RULES), []);
});
test('a regex rule that could freeze the browser is refused with a reason', async () => {
  const page = await settingsPage({});
  const add = (newRulePattern, newRuleType) => {
    page.run(`for (const [id, value] of Object.entries(${JSON.stringify({ newRulePattern, newRuleType, newRuleAction: 'fg' })})) document.getElementById(id).value = value;`);
    return page.click(page.nodes.addSiteRuleBtn);
  };
  await add('(a+)+$', 'regex');
  assert.match(page.toast(), /could freeze the browser/);
  assert.equal(page.saved().siteRules, undefined);
  await add('(a+)+$', 'glob');
  await add('^docs\\.', 'regex');
  assert.deepEqual(page.saved().siteRules.map(rule => rule.pattern), ['(a+)+$', '^docs\\.']);
  const file = { quickMenu: true, siteRules: [{ pattern: 'a.example', type: 'exact', action: 'fg' }, { pattern: '(b+)+$', type: 'regex', action: 'bg' }] };
  await page.click(page.nodes.importFile, 'change', { target: { files: [{ text: async () => JSON.stringify(file) }] } });
  assert.match(page.toast(), /^Nothing imported.*\(b\+\)\+\$/);
  assert.equal(page.saved().siteRules.length, 2);
  assert.notEqual(page.saved().quickMenu, true);
});
test('the popup offers the settings tab, and the tab does not', async () => {
  const popup = await settingsPage({}), tab = await settingsPage({}, { tab: true });
  assert.deepEqual([popup.nodes.openInTab.hidden, tab.nodes.openInTab.hidden], [false, true]);
  await popup.click(popup.nodes.openInTab, 'click', { preventDefault() { popup.did.push('stayed put'); } });
  assert.deepEqual(popup.did, ['stayed put', 'settings tab', 'closed']);
});
test('no setting mentions an engine once it is removed', async () => {
  const page = await settingsPage(MY_SETTINGS);
  await page.run(`deleteCustomEngine('custom_1')`);
  assert.doesNotMatch(JSON.stringify(page.saved()), /custom_1/);
});
test('undo keeps what was added to the same list since then', async () => {
  const page = await settingsPage(MY_SETTINGS), added = { pattern: 'new.example', type: 'exact', action: 'bg' };
  await page.run('deleteSiteRule(0)');
  await page.run(`settings.siteRules.push(${JSON.stringify(added)}); save()`);
  await page.undo();
  assert.deepEqual(page.saved().siteRules, [...MY_SETTINGS.siteRules, added]);
  await page.run(`deleteCustomEngine('custom_1')`);
  await page.run(`toggleEngine('github', true)`);
  await page.run(`assignEngineGroup('github', 'grp_1')`);
  await page.run(`assignEngineGroup('google', '')`);
  await page.undo();
  assert.deepEqual(page.saved().enabledEngines, ['google', 'custom_1', 'github']);
  assert.deepEqual(page.saved().engineGroupMap, { custom_1: 'grp_1', github: 'grp_1' });
  assert.deepEqual(page.saved().customEngines, MY_SETTINGS.customEngines);
});
test('settings changed in another window are kept by this one', async () => {
  const page = await settingsPage(MY_SETTINGS), bing = { id: 'custom_2', name: 'Bing', url: 'https://bing.com/search?q=%s', color: '#fff' };
  await page.run('deleteSiteRule(0)');
  await page.savedElsewhere({ customEngines: [...MY_SETTINGS.customEngines, bing], themeMode: 'dark', searchEnabled: false });
  assert.equal(page.nodes.searchEnabled.checked, false);
  await page.click(page.nodes.quickMenu, 'change', { target: { checked: false } });
  await page.undo();
  assert.deepEqual(page.saved().customEngines, [...MY_SETTINGS.customEngines, bing]);
  assert.deepEqual([page.saved().themeMode, page.saved().quickMenu, page.saved().siteRules], ['dark', false, MY_SETTINGS.siteRules]);
});
test('undo keeps an order the user has set since then, and where each engine opens', async () => {
  const customEngines = ['a', 'b', 'c'].map(id => ({ id, name: id, url: `https://${id}.example/?q=%s`, color: '#fff' }));
  const page = await settingsPage({ customEngines, engineOrder: ['a', 'b', 'c', 'google'], fgEngines: ['a'], windowEngines: ['google'] });
  await page.run(`deleteCustomEngine('b')`);
  await page.run(`reorderEngine('google', 'a')`);
  await page.undo();
  assert.deepEqual(page.saved().engineOrder, ['google', 'a', 'b', 'c']);
  await page.run(`deleteCustomEngine('a')`);
  await page.run(`reorderEngine('google', 'c')`);
  await page.undo();
  assert.deepEqual(page.saved().engineOrder, ['b', 'c', 'google', 'a']);
  await page.click(page.nodes.resetEngines);
  await page.run(`cycleEngineTarget('google')`);
  await page.undo();
  assert.deepEqual([page.saved().fgEngines, page.saved().windowEngines], [['a', 'google'], []]);
  await page.click(page.nodes.resetEngines);
  for (let i = 0; i < 2; i++) await page.run(`cycleEngineTarget('a')`);
  await page.undo();
  assert.deepEqual([page.saved().fgEngines, page.saved().windowEngines], [['google'], ['a']]);
});
test('undo leaves out what was removed since then and adds nothing twice', async () => {
  const page = await settingsPage(MY_SETTINGS);
  await page.run(`deleteCustomEngine('custom_1')`);
  await page.run(`toggleEngine('google', false)`);
  await page.undo();
  assert.deepEqual(page.saved().enabledEngines, ['custom_1']);
  await page.run('deleteSiteRule(0)');
  await page.run(`settings.siteRules.push(${JSON.stringify(MY_SETTINGS.siteRules[0])}); save()`);
  await page.run(`toggleEngine('google', true)`);
  for (const on of [false, true]) await page.run(`toggleEngine('custom_1', ${on})`);
  await page.undo();
  assert.deepEqual(page.saved().siteRules, MY_SETTINGS.siteRules);
  assert.deepEqual(page.saved().enabledEngines, ['google', 'custom_1'], 'a list the change never touched');
});
test('the storage warning does not take the Undo button away', async () => {
  const page = await settingsPage(MY_SETTINGS);
  page.run('chrome.storage.sync.getBytesInUse = async () => 100000');
  await page.click(page.nodes.resetEngines);
  await page.click(page.nodes.quickMenu, 'change', { target: { checked: false } });
  assert.equal(page.toast(), 'Search engines reset Undo');
});
test('undo leaves a setting changed since then alone', async () => {
  const page = await settingsPage(MY_SETTINGS);
  await page.click(page.nodes.resetEngines);
  await page.click(page.nodes.quickMenu, 'change', { target: { checked: false } });
  await page.undo();
  assert.equal(page.saved().quickMenu, false);
  assert.deepEqual(page.saved().customEngines, MY_SETTINGS.customEngines);
});
test('importing twice starts from clean defaults each time', async () => {
  const page = await settingsPage({}), file = { target: { files: [{ text: async () => '{}' }] } };
  await page.click(page.nodes.importFile, 'change', file);
  await page.run(`settings.siteRules.push({ pattern: 'a.example', type: 'exact', action: 'fg' }); save()`);
  await page.click(page.nodes.importFile, 'change', file);
  assert.deepEqual(page.saved().siteRules, []);
});
test('an engine that was deleted is left out of the most used list', async () => {
  const page = await settingsPage({});
  assert.deepEqual(page.nodes.topEngines.children.map(chip => chip.children[0]), ['Google']);
});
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
// `commits` are the tab's first page loads; the default is the kind that sends a tab back. `reading` is the page in
// front until then.
async function openFocusedTab(created, settled = created, { link, commits = [{ transitionType: 'link' }], firefox, setup, sync, reading = 'https://example.org/docs' } = {}) {
  const bg = background({ firefox, sync });
  bg.run(`chrome.tabs.get = async id => id === 1 ? { id, windowId: 1, url: ${JSON.stringify(reading)} } : (${JSON.stringify(settled)}); chrome.tabs.query = async () => [${JSON.stringify(settled)}];`);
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
test('a rule set to "From this site" goes by the page that opens the tab', async () => {
  const from = (pattern, action) => ({ pattern, type: 'glob', action, from: true });
  const tab = { id: 7, url: '', pendingUrl: PAGE }, loaded = { id: 7, url: PAGE }, reading = 'https://reader.example/feed';
  for (const [siteRules, options, expected] of [
    [[from('reader.example', 'fg')], {}, []],
    [[from('reader.example', 'bg')], { off: true }, BACK_TO_READING],
    [[from('example.org', 'fg')], {}, BACK_TO_READING],
    [[{ ...from('reader.example', 'fg'), from: false }], {}, BACK_TO_READING],
    [[from('reader.example', 'bg'), ...RULE('fg').siteRules], {}, BACK_TO_READING],
    [[...RULE('fg').siteRules, from('reader.example', 'bg')], {}, []],
    [[from('*', 'fg')], { commits: [{ transitionType: 'start_page' }], outside: true }, BACK_TO_READING],
  ]) {
    const { off, outside, ...rest } = options;
    for (const firefox of outside ? [false] : [false, true]) {
      const changes = await focusChanges(outside ? { ...tab, openerTabId: 1 } : tab, loaded, { link: outside ? undefined : firefox ? 'before' : 'after', firefox, reading, sync: { siteRules, bgTabsEnabled: !off }, ...rest });
      assert.deepEqual(changes, expected, JSON.stringify([siteRules, options, firefox]));
    }
  }
});
test('middle-click capture follows a rule for the page the link is on', async () => {
  for (const [host, active] of [['reader.example', true], ['other.example', false]]) {
    const bg = background({ cold: true, sync: { siteRules: [{ pattern: 'reader.example', type: 'exact', action: 'fg', from: true }] } });
    bg.events.message({ type: 'openTab', url: PAGE }, { tab: { id: 1, index: 0, windowId: 1, url: `https://${host}/feed` } }, () => {});
    await settle();
    assert.equal(bg.calls.some(call => call.active === true), active);
  }
});
test('a rule can be added for the site that opens the tabs, and shows as one', async () => {
  const page = await settingsPage({ siteRules: [{ pattern: 'a.example', type: 'glob', action: 'fg' }] });
  const add = async from => {
    for (const [id, value] of [['newRulePattern', 'a.example'], ['newRuleType', 'glob'], ['newRuleFrom', from], ['newRuleAction', 'bg']]) page.run(`document.getElementById('${id}').value = '${value}'`);
    await page.click(page.nodes.addSiteRuleBtn);
  };
  await add('from');
  await add('');
  assert.deepEqual(page.saved().siteRules.slice(1), [{ pattern: 'a.example', type: 'glob', action: 'bg', from: true }, { pattern: 'a.example', type: 'glob', action: 'bg' }]);
  assert.deepEqual(page.nodes.siteRuleList.children.map(row => row.children.map(cell => cell.textContent)),
    [['a.example', 'glob', 'FG', 'x'], ['a.example', 'from', 'glob', 'BG', 'x'], ['a.example', 'glob', 'BG', 'x']]);
  assert.throws(() => popup()(`sanitizeImport({ siteRules: [{ pattern: 'a.example', type: 'glob', action: 'bg', from: 'reader.example' }] })`), /Invalid site rule/);
});
test('a site rule can be set from the menu of a tab', async () => {
  const wildcard = { pattern: '*.example', type: 'glob', action: 'bg' };
  const bg = background({ sync: { siteRules: [wildcard, { pattern: 'News.example', type: 'exact', action: 'default' }] } });
  await bg.run('loadSettings()');
  assert.deepEqual(plain(bg.menus.filter(item => item.contexts.includes('tab')).map(item => [item.id, item.title])),
    [['rule_fg', 'Always open this site in front'], ['rule_bg', 'Always open this site in back']]);
  const choose = async (menuItemId, url) => { bg.events.contextClick({ menuItemId }, { id: 5, windowId: 1, url }); await settle(); };
  for (const action of ['fg', 'bg']) {
    await choose(`rule_${action}`, 'https://news.example/today?x=1');
    assert.deepEqual(plain(bg.stored.sync.siteRules), [{ pattern: 'news.example', type: 'exact', action }, wildcard]);
    bg.events.storage({ siteRules: {} }, 'sync');
    await settle();
    assert.equal(bg.run(`matchSiteRule('https://news.example/tomorrow')`), action);
  }
  assert.equal(bg.stored.session.problem, undefined);
  await choose('rule_fg', 'chrome://settings/');
  assert.equal(bg.stored.sync.siteRules.length, 2);
  assert.match(bg.stored.session.problem, /website/);
  bg.run(`chrome.storage.sync.set = async () => { throw new Error('QUOTA_BYTES quota exceeded'); }`);
  await choose('rule_fg', 'https://news.example/');
  assert.match(bg.stored.session.problem, /news\.example wasn't saved/);
});
test('a browser with no menu on tabs still gets the other menus', async () => {
  const bg = background({ sync: { enabledEngines: ['google'] } });
  bg.run(`const create = chrome.contextMenus.create; chrome.contextMenus.create = item => { if (item.contexts.includes('tab')) throw new TypeError("Value must be one of action, all"); create(item); };`);
  await bg.run('loadSettings()');
  assert.deepEqual(plain(bg.menus.map(item => item.id)).filter(id => !id.startsWith('img_')), ['bs_img_parent', 'bs_clipboard', 'search_google']);
});
const RULE = action => ({ siteRules: [{ pattern: 'example.org', type: 'exact', action }] });
test('a site rule decides while the tab still says about:blank, because the link names its address', async () => {
  const tab = { id: 7, url: 'about:blank', active: false, openerTabId: 1 }, blank = { id: 7, url: 'about:blank' };
  const options = { link: 'after', firefox: true, commits: [{ transitionType: 'link', url: 'about:blank' }] };
  assert.deepEqual(await focusChanges(tab, blank, { ...options, sync: RULE('fg') }), []);
  assert.deepEqual(await focusChanges(tab, blank, { ...options, sync: { ...RULE('bg'), bgTabsEnabled: false } }), BACK_TO_READING);
});
test('a site rule waits for a page that opens a blank tab and fills in the address later', async () => {
  for (const [sync, expected] of [[RULE('fg'), []], [{ ...RULE('bg'), bgTabsEnabled: false }, BACK_TO_READING], [{}, BACK_TO_READING]]) {
    const bg = background({ sync });
    bg.run(`chrome.tabs.get = async id => ({ id, windowId: 1, url: 'https://example.org/docs' }); chrome.tabs.query = async () => [{ id: 7, url: 'about:blank' }];`);
    bg.events.activated({ tabId: 1, windowId: 1 });
    bg.events.created({ id: 7, windowId: 1, active: true, url: '', openerTabId: 1 });
    bg.events.activated({ tabId: 7, windowId: 1 });
    bg.events.linkTarget({ tabId: 7, sourceTabId: 1, url: 'about:blank' });
    await new Promise(resolve => setTimeout(resolve, 150));
    bg.events.navigating?.({ tabId: 7, frameId: 0, url: 'https://example.org/sign-in' });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(bg.calls, expected);
  }
});
for (const page of ['chrome://bookmarks/?id=1', 'edge://favorites/', 'brave://history/']) {
  test(`a tab the user opens from ${page} keeps focus, and a link from another app still doesn't`, async () => {
    // Chromium reports these as plain links; the bookmark page isn't even named as the opener.
    const tab = { id: 7, url: '', pendingUrl: PAGE };
    assert.deepEqual(await focusChanges(tab, { id: 7, url: PAGE }, { reading: page }), []);
    assert.deepEqual(await focusChanges({ ...tab, openerTabId: 1 }, { id: 7, url: PAGE, openerTabId: 1 }, { reading: page, link: 'after' }), []);
    assert.deepEqual(await focusChanges({ ...tab, openerTabId: 1 }, { id: 7, url: PAGE, openerTabId: 1 }, { reading: page, commits: [{ transitionType: 'start_page' }] }), BACK_TO_READING);
  });
}
test('a link on a site whose name looks like a browser page still goes behind', async () => {
  assert.deepEqual(await focusChanges({ id: 7, url: '', pendingUrl: PAGE }, { id: 7, url: PAGE }, { reading: 'http://history/' }), BACK_TO_READING);
});
test('a tab opened behind the page keeps focus when the user selects it right away', async () => {
  assert.deepEqual(await focusChanges({ id: 7, url: '', pendingUrl: PAGE, active: false, openerTabId: 1 }, { id: 7, url: PAGE }, { link: 'before' }), []);
});
test('nothing is selected once the user has moved to another tab', async () => {
  assert.deepEqual(await focusChanges({ id: 7, url: '', pendingUrl: PAGE, openerTabId: 1 }, undefined, { link: 'after', setup: `chrome.tabs.query = async () => [{ id: 9, url: '${PAGE}' }];` }), []);
});
test('a tab that has not started loading after a while stays in front, and links come back to it', async () => {
  const bg = background({ faster: 25 });
  bg.run(`chrome.tabs.query = async () => [{ id: 7, url: '', pendingUrl: '${PAGE}' }];`);
  bg.events.activated({ tabId: 1, windowId: 1 });
  bg.events.created({ id: 7, windowId: 1, active: true, url: '', pendingUrl: PAGE });
  bg.events.activated({ tabId: 7, windowId: 1 });
  await new Promise(resolve => setTimeout(resolve, 350));
  bg.events.committed({ tabId: 7, frameId: 0, url: PAGE, transitionType: 'start_page' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(bg.calls, []);
  assert.equal(bg.run('lastActiveTabs.get(1)'), 7);
});
test('an explicit foreground result keeps focus when the browser reports it as a new tab', async () => {
  const bg = background({ firefox: true });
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
  bg.events.committed({ tabId: 2, frameId: 0, url: 'about:blank', transitionType: 'link' });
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
test('a middle click made with Shift held is reversed even if Shift is up before the script is ready', async () => {
  const bg = background({ cold: true });
  bg.events.message({ type: 'modifierState', shift: true }, { tab: readingTab }, () => {});
  bg.events.message({ type: 'openTab', url: 'https://example.org/next' }, { tab: readingTab }, () => {});
  bg.events.message({ type: 'modifierState', shift: false }, { tab: readingTab }, () => {});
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
test('a link from another app that wakes the Firefox background script goes behind the reading tab', async () => {
  // Firefox doesn't name an opener for these, but it does say which tab was selected before.
  for (const [previousTabId, expected] of [[1, BACK_TO_READING], [undefined, []]]) {
    const tab = { id: 7, windowId: 1, active: true, url: 'about:blank' };
    const bg = background({ cold: true, firefox: true, tabs: { async query() { return [tab]; }, async get(id) { return { ...readingTab, id }; } } });
    bg.events.created(tab);
    bg.events.committed({ tabId: 7, frameId: 0, url: 'about:blank', transitionType: 'link' });
    bg.events.activated({ tabId: 7, windowId: 1, previousTabId });
    await settle();
    assert.deepEqual(bg.calls, expected);
  }
});
// One window that keeps track of its own tabs, with tab 1 in front, for tabs that open on top of each other.
// Its calls take a moment, as they do in a browser, so two decisions can get in each other's way.
function openWindow({ reading = readingTab.url, ...options } = {}) {
  const tabs = new Map([[1, { ...readingTab, url: reading }]]);
  const view = { front: 1 };
  const lag = () => new Promise(resolve => setImmediate(resolve));
  const bg = background({ ...options, tabs: {
    async query() { await lag(); const tab = { ...tabs.get(view.front) }; await lag(); if (view.leaveNext) { view.select(view.leaveNext); view.leaveNext = 0; } return [tab]; },
    async get(id) { await lag(); if (!tabs.has(id)) throw new Error(`No tab with id: ${id}`); return { ...tabs.get(id) }; },
    async update(id) { await lag(); if (view.broken) throw new Error('Tabs cannot be edited right now'); view.select(id); },
  } });
  view.add = (id, url, windowId = 1) => tabs.set(id, { ...tabs.get(id), id, windowId, url });
  view.select = id => {
    const previousTabId = view.front;
    view.front = id;
    bg.events.activated({ tabId: id, windowId: 1, ...(options.firefox && { previousTabId }) });
  };
  view.open = (id, url, openerTabId) => {
    const tab = { id, windowId: 1, active: true, openerTabId, ...(options.firefox ? { url: 'about:blank' } : { url: '', pendingUrl: url }) };
    tabs.set(id, tab);
    bg.events.created({ ...tab });
    view.select(id);
    if (options.firefox) bg.events.committed({ tabId: id, frameId: 0, url: 'about:blank', transitionType: 'link' });
  };
  view.link = (id, url, openerTabId) => { view.open(id, url, openerTabId); bg.events.linkTarget({ tabId: id, sourceTabId: openerTabId, url }); };
  view.load = (id, url, transitionType = 'link') => {
    Object.assign(tabs.get(id), { url, pendingUrl: undefined });
    bg.events.committed({ tabId: id, frameId: 0, url, transitionType: options.firefox ? 'link' : transitionType });
  };
  // Waits the usual moment, then longer if the computer is busy and the right tab isn't in front yet.
  view.endsOn = async (id, why) => {
    await settle();
    for (let i = 0; i < 60 && view.front !== id; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(view.front, id, why);
  };
  if (!options.cold) view.select(1);
  return Object.assign(view, { bg });
}
const OTHER = 'https://example.com/two';
for (const firefox of [false, true]) for (const cold of [false, true]) {
  const where = `${firefox ? 'Firefox' : 'Chromium'}, script ${cold ? 'waking' : 'running'}`;
  test(`two tabs a page opens at once both go behind it (${where})`, async () => {
    const view = openWindow({ firefox, cold });
    view.link(7, PAGE, 1);
    view.link(8, OTHER, 1);
    await view.endsOn(1);
  });
  test(`two links from another app both go behind the reading tab (${where})`, async () => {
    for (const slow of [false, true]) {
      const view = openWindow({ firefox, cold });
      // Chromium names the tab in front as the opener. Firefox names none.
      view.open(7, PAGE, firefox ? undefined : 1);
      if (!slow) view.load(7, PAGE, 'start_page');
      if (slow) await settle();
      view.open(8, OTHER, firefox ? undefined : 7);
      view.load(8, OTHER, 'start_page');
      if (slow && firefox) view.load(7, PAGE);
      await view.endsOn(1, slow ? 'the first one was slow' : 'both were quick');
    }
  });
  test(`a tab a site rule keeps in front stays there when another opens over it (${where})`, async () => {
    const view = openWindow({ firefox, cold, sync: RULE('fg') });
    view.link(7, PAGE, 1);
    view.link(8, OTHER, 1);
    await view.endsOn(7);
  });
}
for (const firefox of [false, true]) {
  const where = firefox ? 'Firefox' : 'Chromium';
  test(`a tab the user has left can't take focus back when it finally loads (${where})`, async () => {
    // Kept because the user opened it, because of a site rule, or because it never loaded: none of it matters any more.
    for (const sync of [{}, RULE('fg')]) {
      const view = openWindow({ firefox, sync });
      view.open(7, PAGE);
      await settle();
      view.select(1);
      view.link(8, OTHER, 1);
      view.load(7, PAGE, 'typed');
      await view.endsOn(1);
    }
  });
  test(`a link still goes behind when the engine list is slow to load (${where})`, async () => {
    for (const load of [48, 60, 120]) {
      const view = openWindow({ firefox, cold: true, load });
      view.link(7, PAGE, 1);
      view.load(7, PAGE);
      await settle();
      await view.endsOn(1, `${load} ms`);
    }
  });
  test(`a new tab dragged to another window doesn't hold on to the one that opened over it (${where})`, async () => {
    const view = openWindow({ firefox });
    view.open(7, PAGE, firefox ? undefined : 1);
    view.open(8, OTHER, firefox ? undefined : 7);
    view.add(7, PAGE, 2);
    view.load(7, PAGE, 'typed');
    await settle();
    view.load(8, OTHER, 'start_page');
    await view.endsOn(1);
  });
}
for (const firefox of [false, true]) for (const cold of [false, true]) {
  test(`a popup window a page opens keeps focus (${firefox ? 'Firefox' : 'Chromium'}, script ${cold ? 'waking' : 'running'})`, async () => {
    const small = { id: 20, windowId: 2, index: 0, active: true, openerTabId: 1, url: PAGE }, moved = [];
    const bg = background({ firefox, cold, tabs: {
      async query({ windowId } = {}) { return [readingTab, small].filter(tab => windowId === undefined || tab.windowId === windowId); },
      async get(id) { return id === 20 ? small : readingTab; },
      async update(id) { moved.push(id); },
    } });
    if (!cold) bg.events.activated({ tabId: 1, windowId: 1 });
    bg.events.created({ ...small, url: firefox ? 'about:blank' : '', pendingUrl: PAGE });
    bg.events.activated({ tabId: 20, windowId: 2 });
    bg.events.linkTarget({ tabId: 20, sourceTabId: 1, url: PAGE });
    bg.events.committed({ tabId: 20, frameId: 0, url: PAGE, transitionType: 'link' });
    await settle();
    assert.deepEqual(moved, []);
    assert.equal(bg.run('lastActiveTabs.get(2)'), 20);
  });
}
test('switching tabs in another window leaves an undecided tab alone', async () => {
  const view = openWindow();
  view.open(7, PAGE, 1);
  view.bg.events.activated({ tabId: 30, windowId: 2 });
  view.load(7, PAGE, 'start_page');
  await view.endsOn(1);
});
test('leaving a new tab while it is being decided still counts', async () => {
  const view = openWindow();
  view.open(7, PAGE);
  view.leaveNext = 1; // The user goes back to the page just after the script asked which tab is in front.
  view.load(7, PAGE, 'typed');
  await settle();
  view.link(8, OTHER, 1);
  await view.endsOn(1);
});
test('in Firefox a link opened by a page in the background goes back to the tab that was in front', async () => {
  const view = openWindow({ firefox: true, cold: true });
  view.add(5, 'https://example.net/');
  view.front = 5;
  view.link(7, PAGE, 1);
  await view.endsOn(5);
});
test('one tab that cannot be placed does not stop the next', async () => {
  const view = openWindow();
  view.bg.ctx.console = { error() {} };
  view.broken = true;
  view.link(7, PAGE, 1);
  await view.endsOn(7);
  assert.equal(view.bg.run('newTabs.size'), 0, 'a tab is forgotten once it is decided, even if that failed');
  view.broken = false;
  view.select(1);
  view.link(8, OTHER, 1);
  await view.endsOn(1);
});
test('a new tab the script sees in front before hearing about it still goes behind', async () => {
  const view = openWindow();
  view.front = 7;
  view.bg.run('lastActiveTabs.clear(); lastActiveTabs.set(1, 7);');
  view.link(7, PAGE, 1);
  await view.endsOn(1);
});
test('a bookmark that loads late under another one never comes back to the front', async () => {
  const view = openWindow();
  view.open(7, PAGE);
  view.open(8, OTHER);
  view.load(8, OTHER, 'auto_bookmark');
  await view.endsOn(8);
  view.open(9, 'https://a.example/', 8);
  view.load(7, PAGE, 'auto_bookmark');
  await new Promise(resolve => setTimeout(resolve, 120));
  view.bg.events.linkTarget({ tabId: 9, sourceTabId: 8, url: 'https://a.example/' });
  await view.endsOn(8);
});
for (const [what, late] of [['opened under another one and was then picked', 8], ['opened over another one and was then left', 7]]) {
  test(`a new tab that ${what} counts by when it came to the front`, async () => {
    const view = openWindow({ firefox: true }), top = 15 - late;
    // Firefox opens both in the background, then selects one.
    for (const id of late === 8 ? [7, 8] : [8, 7]) {
      view.add(id, `https://example.com/${id}`);
      view.bg.events.created({ id, windowId: 1, active: false, url: 'about:blank' });
    }
    view.select(late);
    view.select(top);
    if (late === 8) { view.load(8, OTHER); await new Promise(resolve => setTimeout(resolve, 150)); }
    view.load(top, PAGE);
    await settle();
    view.add(9, 'https://a.example/');
    view.bg.events.created({ id: 9, windowId: 1, active: false, url: 'about:blank' });
    view.select(9);
    if (late === 7) { view.load(7, OTHER); await new Promise(resolve => setTimeout(resolve, 120)); }
    view.bg.events.linkTarget({ tabId: 9, sourceTabId: top, url: 'https://a.example/' });
    await view.endsOn(top);
  });
}
test('a tab the user leaves while the script is starting is not the one links go back to', async () => {
  const view = openWindow({ cold: true });
  view.add(2, OTHER);
  view.leaveNext = 2;
  await settle();
  assert.equal(view.front, 2);
  view.link(7, PAGE, 2);
  await view.endsOn(2);
});
test('moving to another tab while a new one is undecided leaves later links going back to that tab', async () => {
  const view = openWindow({ sync: RULE('fg') });
  view.open(5, 'chrome://newtab/');
  view.select(1);
  view.link(7, PAGE, 1);
  view.select(5);
  await view.endsOn(5);
  view.link(8, OTHER, 5);
  await view.endsOn(5);
});
test('with site rules, a tab whose address never arrives still goes behind', async () => {
  const view = openWindow({ sync: RULE('fg'), faster: 10 });
  view.open(7, '', 1);
  view.bg.events.linkTarget({ tabId: 7, sourceTabId: 1, url: 'about:blank' });
  await view.endsOn(1);
});
test('a tab a page opens while the user looks at History still goes behind', async () => {
  const view = openWindow({ reading: 'chrome://history/' });
  view.open(5, PAGE);
  view.load(5, PAGE, 'typed');
  await settle();
  view.select(1);
  view.link(7, OTHER, 5);
  await view.endsOn(1);
});
test('a Firefox tab opened behind the page keeps focus when it is selected later', async () => {
  const bg = background({ firefox: true, faster: 10 });
  bg.run(`chrome.tabs.query = async () => [{ id: 7, windowId: 1, url: '${PAGE}' }];`);
  bg.events.activated({ tabId: 1, windowId: 1 });
  bg.events.created({ id: 7, windowId: 1, active: false, openerTabId: 1, url: 'about:blank' });
  bg.events.linkTarget({ tabId: 7, sourceTabId: 1, url: PAGE });
  await new Promise(resolve => setTimeout(resolve, 120));
  bg.events.activated({ tabId: 7, windowId: 1, previousTabId: 1 });
  await settle();
  assert.deepEqual(bg.calls, []);
});
test('address bar suggestions name the engine even when typing wakes the script', async () => {
  const bg = background({ cold: true, sync: { enabledEngines: ['github'] } });
  bg.run('this.shown = []; chrome.omnibox.setDefaultSuggestion = ({ description }) => { shown.push(description); };');
  await bg.events.suggest('css grid', () => {});
  await settle();
  assert.match(bg.run('shown.join()'), /GitHub/);
});
test('a link tab the user selects again while the script is starting keeps focus', async () => {
  const bg = background({ cold: true, tabs: { async query() { return [{ id: 7, windowId: 1, openerTabId: 1, url: PAGE }]; }, async get(id) { return { ...readingTab, id }; } } });
  bg.events.created({ id: 7, windowId: 1, active: true, openerTabId: 1, url: '' });
  bg.events.linkTarget({ tabId: 7, sourceTabId: 1, url: PAGE });
  for (const tabId of [7, 1, 7]) bg.events.activated({ tabId, windowId: 1 });
  await settle();
  assert.deepEqual(bg.calls, []);
});
test('a link that opens a new window never selects a tab in the old one', async () => {
  assert.deepEqual(await linkThatWakes({ openerWindow: 2 }), []);
});
test('clearing the badge right after the background script restarts starts the count over', async () => {
  const badge = [];
  const bg = background({ cold: true, action: { async getBadgeText() { return '3'; }, async setBadgeText({ text }) { badge.push(text); } } });
  bg.events.message({ type: 'resetBadge' }, {}, () => {});
  await settle();
  bg.events.contextClick({ menuItemId: 'search_google', selectionText: 'css grid' }, readingTab);
  await settle();
  assert.equal(badge.at(-1), '1');
});
test('the badge keeps counting after the background script restarts', async () => {
  const badge = [];
  const bg = background({ cold: true, action: { async getBadgeText() { return '3'; }, async setBadgeText({ text }) { badge.push(text); } } });
  bg.events.contextClick({ menuItemId: 'search_google', selectionText: 'css grid' }, readingTab);
  await settle();
  assert.equal(badge.at(-1), '4');
});
