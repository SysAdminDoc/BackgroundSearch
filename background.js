// BackgroundSearch v2.7.1
// Forces new tabs to open in the background + custom context menu search.

const api = globalThis.browser || globalThis.chrome;

// Firefox loads store.js from the manifest instead.
if (typeof importScripts === "function") importScripts("store.js");

let ENGINES = [];

let statsQueue = Promise.resolve();

function trackEngineUse(engineId, tab) {
  if (tab?.incognito) return Promise.resolve(); // Nothing from a private window is stored.
  statsQueue = statsQueue.then(() => recordEngineUse(engineId)).catch(error => console.error('Could not save engine usage', error));
  return statsQueue;
}

async function recordEngineUse(engineId) {
  const { engineStats = {} } = await api.storage.local.get({ engineStats: {} });
  const now = Date.now();
  if (!engineStats[engineId]) engineStats[engineId] = [];
  engineStats[engineId].push(now);
  const weekAgo = now - 7 * 86400000;
  for (const id of Object.keys(engineStats)) {
    engineStats[id] = engineStats[id].filter((t) => t > weekAgo);
    if (engineStats[id].length === 0) delete engineStats[id];
  }
  await api.storage.local.set({ engineStats });
}

const SCHEMA_VERSION = 1;

const DEFAULTS = {
  _schemaVersion: SCHEMA_VERSION,
  bgTabsEnabled: true,
  searchEnabled: true,
  searchAll: false,
  groupResults: true,
  searchLines: false,
  editSearch: false,
  tabPlacement: "next",
  omniboxEngineId: "",
  enabledEngines: ["google"],
  fgEngines: [],
  customEngines: [],
  engineGroups: [],
  engineGroupMap: {},
  windowEngines: [],
  besideEngines: [],
  siteRules: [],
  engineOrder: [],
  middleClickCapture: false,
  quickMenu: false,
};

let settings = { ...DEFAULTS };
const lastActiveTabs = new Map();
// New tabs that may have to go behind the previous one, until it's known who opened them.
const newTabs = new Map();
// Tabs a page opened: the address, and the tab that page is in. Firefox can report this before the new tab itself.
const linkTabs = new Map();
// Tabs this extension is bringing to the front on purpose (foreground engines).
const selfActivatedTabs = new Set();
let shiftHeld = false;
let bgTabCount = 0;

// The browser stops an idle background script and starts it again for the next event, with nothing loaded.
// Handlers wait for this before they use engines, settings or the badge count.
let ready = null;
function whenReady() {
  ready ??= Promise.all([loadEngines(), readSettings(), readBadge()]).catch((error) => { ready = null; throw error; });
  return ready;
}

async function loadEngines() {
  if (ENGINES.length) return;
  const resp = await fetch(api.runtime.getURL("engines.json"));
  ENGINES = await resp.json();
}

async function readSettings() {
  settings = await readSynced(api.storage.sync, DEFAULTS);
  compileRules();
}

async function readBadge() {
  bgTabCount = Number(await api.action?.getBadgeText?.({})) || 0;
}

// Badge

function updateBadge() {
  const text = bgTabCount > 0 ? String(bgTabCount) : "";
  callOptional(api.action, "setBadgeText", { text });
  callOptional(api.action, "setBadgeBackgroundColor", { color: "#89b4fa" });
  callOptional(api.action, "setBadgeTextColor", { color: "#1e1e2e" });
}

// Say why something the user asked for didn't happen: a mark on the toolbar button, and the reason in the popup.
async function showProblem(message) {
  callOptional(api.action, "setBadgeText", { text: "!" });
  callOptional(api.action, "setBadgeBackgroundColor", { color: "#f38ba8" });
  callOptional(api.action, "setBadgeTextColor", { color: "#1e1e2e" });
  await api.storage.session?.set({ problem: message });
}

function reportFailure(error) {
  console.error("The search could not open", error);
  return showProblem("That search couldn't open. If it keeps happening, check the engine's address in the settings.");
}

function callOptional(target, method, args) {
  if (!target?.[method]) return;
  try {
    const result = target[method](args);
    if (result?.catch) result.catch(() => {});
  } catch {}
}

// The user grants this with a switch in the settings, and can take it back there or in the browser's own settings.
const CLIPBOARD = { permissions: ["clipboardRead"] };

async function readClipboardText(tabId) {
  // Chrome drops errors from injected code, so the page has to report back whether the text could be read.
  const [{ result }] = await api.scripting.executeScript({
    target: { tabId },
    func: async () => {
      try { return { text: await navigator.clipboard.readText() }; } catch { return null; }
    },
  });
  if (!result) throw new Error('The page did not allow it.');
  return result.text;
}

// Site Rule Matching

let compiledRules = [];

function compileRules() {
  compiledRules = (settings.siteRules || []).map((rule) => {
    const pattern = rule.pattern.toLowerCase();
    let matches = null;
    if (rule.type === "exact") {
      matches = (host) => host === pattern;
    } else if (rule.type === "glob") {
      matches = (host) => matchesGlob(pattern, host.toLowerCase());
    } else if (rule.type === "regex") {
      try { const re = new RegExp(rule.pattern, "i"); matches = (host) => re.test(host); } catch {}
    }
    return { matches, action: rule.action, from: rule.from };
  }).filter((r) => r.matches);
}

// Walks both strings and only ever goes back to the last star. As a regular expression, a rule with several stars
// could take seconds on a long host name.
function matchesGlob(pattern, host) {
  let p = 0, h = 0, star = -1, retry = 0;
  while (h < host.length) {
    if (pattern[p] === "*") { star = p++; retry = h; }
    else if (pattern[p] === "?" || pattern[p] === host[h]) { p++; h++; }
    else if (star >= 0) { p = star + 1; h = ++retry; }
    else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return null; }
}

// Most rules look at where a tab is going. One set to "From this site" looks at the page that opened it.
function matchSiteRule(url, openedBy) {
  const target = hostOf(url), source = hostOf(openedBy);
  for (const { matches, action, from } of compiledRules) {
    const host = from ? source : target;
    if (host !== null && matches(host)) return action;
  }
  return null;
}

// Background Tab Logic

function shouldForceBackground(url, shift = shiftHeld, openedBy) {
  const ruleAction = matchSiteRule(url, openedBy);
  if (ruleAction === "fg") return false;  // always foreground for this site
  if (ruleAction === "bg") return true;   // always background for this site
  // "default" or no match: use global toggle + shift modifier
  return settings.bgTabsEnabled !== shift;
}

// The browser's own pages (New Tab, Settings, Extensions, History, Downloads, view-source, about:preferences)
// and extension pages only open in front because the user asked for them, so they keep focus.
// about:blank and about:srcdoc stay out: Firefox starts a link's new tab on about:blank.
const BROWSER_PAGE = /^(?:(?:chrome|brave|edge|opera|vivaldi|chrome-search|chrome-extension|moz-extension):\/\/|view-source:|about:(?!(?:blank|srcdoc)(?:[?#]|$))[a-z])/i;

function isBrowserPage(url) {
  return typeof url === "string" && BROWSER_PAGE.test(url);
}

// How Chromium says a tab's first page was reached when the user opened the tab: the address bar, a bookmark,
// or a tab that was reopened or duplicated. Links from other apps arrive as "start_page".
const USER_LOADS = new Set(["typed", "generated", "keyword", "keyword_generated", "auto_bookmark", "reload"]);

function isUserLoad({ url, transitionType }) {
  // Firefox calls every one of these a "link". It starts tabs for links and other apps on about:blank, while
  // tabs from the address bar, bookmarks and history go straight to their page.
  if (api.runtime.getBrowserInfo) return url !== "about:blank";
  return USER_LOADS.has(transitionType);
}

const wait = (ms, value) => new Promise((resolve) => setTimeout(resolve, ms, value));

function trackNewTab(tabId, opener) {
  const opened = { activated: false, kept: false, fromOutside: false, opener, under: undefined };
  opened.byUser = new Promise((resolve) => { opened.settle = resolve; });
  opened.address = new Promise((resolve) => { opened.arrive = resolve; });
  newTabs.set(tabId, opened);
  if (linkTabs.has(tabId)) noteLink(tabId);
  // A tab that isn't selected by then was opened in the background and is left alone.
  setTimeout(() => { if (!opened.activated) newTabs.delete(tabId); }, 500);
}

function noteLink(tabId) {
  const { url, sourceTabId } = linkTabs.get(tabId), opened = newTabs.get(tabId);
  if (opened) opened.source = sourceTabId;
  opened?.settle(false);
  noteAddress(tabId, url);
}

// Where a new tab is headed. The tab itself can say about:blank for a while, and site rules need the address.
function noteAddress(tabId, url) {
  if (url && url !== "about:blank") newTabs.get(tabId)?.arrive(url);
}

// Firefox reports a link's new tab as inactive here and selects it a moment later, so track it either way.
// In Chromium an inactive tab was opened behind the page, and only the user brings it forward.
// Keep this listener first: when an event wakes the script, Firefox replays them in the order they're registered.
api.tabs.onCreated.addListener((tab) => {
  if (tab.active === false && !api.runtime.getBrowserInfo) return;
  if (!isBrowserPage(tab.pendingUrl || tab.url)) trackNewTab(tab.id, tab.openerTabId);
});

api.webNavigation.onCreatedNavigationTarget.addListener(({ tabId, url, sourceTabId }) => {
  linkTabs.set(tabId, { url, sourceTabId });
  setTimeout(() => linkTabs.delete(tabId), 500);
  noteLink(tabId);
});

api.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId, url }) => {
  if (frameId === 0) noteAddress(tabId, url);
});

api.webNavigation.onCommitted.addListener((details) => {
  const opened = details.frameId === 0 && newTabs.get(details.tabId);
  if (!opened) return;
  if (details.transitionType === "start_page") opened.fromOutside = true;
  opened.settle(isUserLoad(details));
  noteAddress(details.tabId, details.url);
});

api.tabs.onActivated.addListener(({ tabId, windowId, previousTabId }) => {
  if (selfActivatedTabs.delete(tabId)) newTabs.delete(tabId);
  const opened = newTabs.get(tabId);
  if (opened && !opened.activated) {
    opened.activated = true;
    opened.windowId = windowId;
    // Keep the list in the order the tabs came to the front, which isn't always the order they opened in.
    newTabs.delete(tabId);
    newTabs.set(tabId, opened);
    // Startup can note this tab as the one in front before its own events arrive.
    if (lastActiveTabs.get(windowId) === tabId) lastActiveTabs.delete(windowId);
    // A script that just woke up doesn't know which tab was in front. Firefox says so here, and in Chromium a
    // link's tab names the one it came from. If that's a new tab too, look under it.
    const from = previousTabId ?? opened.opener;
    const below = newTabs.get(from);
    opened.under = below?.activated ? below.under : from;
    settleNewTab(tabId, windowId, opened, shiftHeld)
      .catch((error) => console.error('Could not restore the previous tab', error))
      .finally(() => { if (newTabs.get(tabId) === opened) newTabs.delete(tabId); });
  } else {
    // The user, or this script, has left the tabs that were still being decided. They no longer compete for the front.
    for (const [id, other] of newTabs) if (id !== tabId && other.windowId === windowId) newTabs.delete(id);
    // Selecting a new tab a second time is the user's own choice.
    if (opened) { opened.kept = true; opened.settle(true); }
    lastActiveTabs.set(windowId, tabId);
  }
});

let placing = Promise.resolve();

// Decide whether a new tab that came to the front stays there.
async function settleNewTab(tabId, windowId, opened, shift) {
  // A page that takes this long to start loading isn't pulled away from someone waiting for it.
  const [byUser] = await Promise.all([Promise.race([opened.byUser, wait(5000, true)]), whenReady(), wait(50)]);
  // Some pages open a blank tab first and fill in the address later.
  const address = byUser || !compiledRules.length ? undefined : await Promise.race([opened.address, wait(1000)]);
  // One at a time, so a tab that opened over another new one goes back to whichever that one left in front.
  const turn = placing.then(() => placeNewTab(tabId, windowId, opened, shift, byUser, address));
  placing = turn.catch(() => {});
  return turn;
}

async function placeNewTab(tabId, windowId, opened, shift, byUser, address) {
  const [active] = await api.tabs.query({ active: true, windowId });
  const covered = active?.id !== tabId;
  if (covered && !newTabs.has(active?.id)) return;
  const tab = covered ? await getTab(tabId) : active;
  if (!tab || (covered && tab.windowId !== windowId)) return;
  const previous = lastActiveTabs.get(windowId) ?? ((await getTab(opened.under))?.windowId === windowId ? opened.under : undefined);
  const shown = tab.pendingUrl || tab.url;
  const url = shown && shown !== "about:blank" ? shown : address || shown;
  // Another app's link names a tab as well, but no page opened that one.
  const openedBy = !opened.fromOutside && compiledRules.some((rule) => rule.from) ? await getTab(opened.source ?? opened.opener) : null;
  const stays = byUser || opened.kept || previous === undefined || isBrowserPage(url) || !shouldForceBackground(url, shift, openedBy?.url)
    || (!opened.fromOutside && await isPickedFromList(opened.opener ?? previous));
  if (newTabs.get(tabId) !== opened) return; // The user closed or left it in the meantime.
  if (stays) {
    lastActiveTabs.set(windowId, tabId);
    // Older tabs that are still being decided are underneath this one now, and no longer compete for the front.
    for (const [id, other] of newTabs) {
      if (id === tabId) break;
      if (other.windowId === windowId) newTabs.delete(id);
    }
  } else if (covered) lastActiveTabs.set(windowId, previous);
  else await api.tabs.update(previous, { active: true });
}

async function getTab(tabId) {
  return tabId === undefined ? null : api.tabs.get(tabId).catch(() => null);
}

// Chromium's bookmark and history pages open tabs as plain links, but only when the user picks an entry.
async function isPickedFromList(sourceId) {
  const source = await getTab(sourceId);
  return isBrowserPage(source?.url) && /:\/\/(?:bookmarks|favorites|history)(?:\/|$)/i.test(source.url);
}

api.tabs.onRemoved.addListener((tabId) => {
  newTabs.delete(tabId);
  for (const [windowId, activeId] of lastActiveTabs) {
    if (tabId === activeId) lastActiveTabs.delete(windowId);
  }
});

// Context Menu Search

const IMAGE_ENGINES = [
  { id: "img_google", name: "Google", url: "https://lens.google.com/uploadbyurl?url=%s" },
  { id: "img_yandex", name: "Yandex", url: "https://yandex.com/images/search?rpt=imageview&url=%s" },
  { id: "img_tineye", name: "TinEye", url: "https://tineye.com/search?url=%s" },
  { id: "img_bing", name: "Bing", url: "https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:%s" },
];

function getAllEngines() {
  const all = [...ENGINES, ...(settings.customEngines || [])];
  const order = settings.engineOrder || [];
  if (order.length === 0) return all;
  const byId = new Map(all.map((e) => [e.id, e]));
  const ordered = [];
  for (const id of order) {
    if (byId.has(id)) { ordered.push(byId.get(id)); byId.delete(id); }
  }
  for (const e of byId.values()) ordered.push(e);
  return ordered;
}

// Menus read "&" as an access key and "%s" as the selected text. A name shows both as they're written.
const WORD_JOINER = String.fromCharCode(0x2060); // Takes no space, and splits "%s" so the browser leaves it alone.
function menuName(name) {
  return String(name).replace(/&/g, "&&").replace(/%s/g, `%${WORD_JOINER}s`);
}

// Config snapshot for skipping redundant rebuilds
let currentMenuConfig = null;

async function buildContextMenus() {
  const allEngines = getAllEngines();
  const enabled = settings.searchEnabled
    ? allEngines.filter((e) => settings.enabledEngines.includes(e.id))
    : [];
  const groupMap = settings.engineGroupMap || {};
  const groups = settings.engineGroups || [];
  const clipboard = await api.permissions.contains(CLIPBOARD);

  // Build a config snapshot to detect whether anything actually changed
  const newConfig = JSON.stringify({
    searchEnabled: settings.searchEnabled,
    searchAll: settings.searchAll,
    editSearch: settings.editSearch,
    clipboard,
    enabledIds: enabled.map((e) => e.id),
    enabledNames: enabled.map((e) => e.name),
    groups,
    groupMap,
  });

  if (newConfig === currentMenuConfig) return;
  currentMenuConfig = newConfig;

  await api.contextMenus.removeAll();

  // On a tab in the tab strip. Chrome before 150 has no menu there and refuses the items.
  try {
    api.contextMenus.create({ id: "rule_fg", title: "Always open this site in front", contexts: ["tab"] });
    api.contextMenus.create({ id: "rule_bg", title: "Always open this site in back", contexts: ["tab"] });
  } catch {}

  if (enabled.length === 0 && !settings.searchEnabled) return;

  if (settings.searchEnabled) {
    api.contextMenus.create({ id: "bs_img_parent", title: "Reverse image search", contexts: ["image"] });
    for (const eng of IMAGE_ENGINES) {
      api.contextMenus.create({ id: eng.id, parentId: "bs_img_parent", title: eng.name, contexts: ["image"] });
    }
  }

  if (clipboard) api.contextMenus.create({ id: "bs_clipboard", title: "Search clipboard text", contexts: ["page"] });

  if (enabled.length === 0) return;

  const ctxs = ["selection", "link"];

  if (enabled.length === 1 && !settings.editSearch) {
    api.contextMenus.create({
      id: `search_${enabled[0].id}`,
      title: `Search ${menuName(enabled[0].name)} for "%s"`,
      contexts: ctxs,
    });
    return;
  }

  api.contextMenus.create({
    id: "bs_parent",
    title: `BackgroundSearch "%s"`,
    contexts: ctxs,
  });

  const searchAll = settings.searchAll && enabled.length > 1;
  if (searchAll) {
    api.contextMenus.create({
      id: "search_all",
      parentId: "bs_parent",
      title: `Search all ${enabled.length} engines`,
      contexts: ctxs,
    });
  }
  if (settings.editSearch) {
    api.contextMenus.create({ id: "bs_edit", parentId: "bs_parent", title: "Edit and search", contexts: ctxs });
  }
  if (searchAll || settings.editSearch) {
    api.contextMenus.create({
      id: "bs_sep",
      parentId: "bs_parent",
      type: "separator",
      contexts: ctxs,
    });
  }

  // Partition engines into groups and ungrouped
  const usedGroups = new Set();
  const grouped = {};   // groupId -> [engine]
  const ungrouped = [];

  for (const engine of enabled) {
    const gid = groupMap[engine.id];
    if (gid && groups.some((g) => g.id === gid)) {
      usedGroups.add(gid);
      if (!grouped[gid]) grouped[gid] = [];
      grouped[gid].push(engine);
    } else {
      ungrouped.push(engine);
    }
  }

  for (const group of groups) {
    if (!usedGroups.has(group.id)) continue;
    api.contextMenus.create({
      id: `group_${group.id}`,
      parentId: "bs_parent",
      title: menuName(group.name),
      contexts: ctxs,
    });
    for (const engine of grouped[group.id]) {
      api.contextMenus.create({
        id: `search_${engine.id}`,
        parentId: `group_${group.id}`,
        title: menuName(engine.name),
        contexts: ctxs,
      });
    }
  }

  if (usedGroups.size > 0 && ungrouped.length > 0) {
    api.contextMenus.create({
      id: "bs_group_sep",
      parentId: "bs_parent",
      type: "separator",
      contexts: ctxs,
    });
  }

  for (const engine of ungrouped) {
    api.contextMenus.create({
      id: `search_${engine.id}`,
      parentId: "bs_parent",
      title: menuName(engine.name),
      contexts: ctxs,
    });
  }
}

function expandTemplate(template, query, tab) {
  let url = template.replace(/%s/g, query);
  const pageUrl = tab?.url || "";
  const pageTitle = tab?.title || "";
  let host = "";
  try { host = new URL(pageUrl).hostname; } catch {}
  url = url.replace(/%url/g, encodeURIComponent(pageUrl));
  url = url.replace(/%title/g, encodeURIComponent(pageTitle));
  url = url.replace(/%host/g, encodeURIComponent(host));
  return url;
}

function isWebUrl(url) {
  try { return ['http:', 'https:'].includes(new URL(url).protocol); } catch { return false; }
}

function engineNavigationUrl(engine, text, tab) {
  if (engine.id === "browser_default") return "about:blank";
  const query = encodeURIComponent(text);
  const url = expandTemplate(engine.url, query, tab);
  if (!isWebUrl(url)) throw new Error('Search engines must use an HTTP or HTTPS URL.');
  if (engine.method !== 'POST') return url;
  const body = expandTemplate(engine.postParams || 'q=%s', query, tab);
  return api.runtime.getURL('post.html') + '#action=' + encodeURIComponent(url) + '&' + body;
}

// Browsers clamp a position past the last tab. With no position, Firefox puts a result beside the page that opened it.
function resultIndex(tab) {
  return settings.tabPlacement === "end" ? 9999 : tab.index + 1;
}

const MAX_LINES = 10;

// With the option on, a list of names or part numbers becomes one search per line.
async function searchText(engine, text, tab) {
  const lines = settings.searchLines ? text.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean) : [];
  if (lines.length < 2) return searchWithEngine(engine, text, tab);
  let last = tab;
  for (const line of lines.slice(0, MAX_LINES)) last = await searchWithEngine(engine, line, tab, last);
  if (lines.length > MAX_LINES) await showProblem(`Only the first ${MAX_LINES} of ${lines.length} lines were searched.`);
}

// The browser takes the line breaks out of the text it gives a menu, so ask the page for the selection itself.
async function readSelection(tabId, frameId = 0) {
  const [answer] = await api.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: () => {
      const box = document.activeElement;
      return getSelection().toString() || (typeof box?.selectionStart === "number" ? box.value.slice(box.selectionStart, box.selectionEnd) : "");
    },
  }).catch(() => []);
  return (answer?.result || "").trim();
}

// Chrome 155 can show a result beside its page. A page shares its place with one tab at most, so an earlier result
// makes room and becomes an ordinary tab. Where this isn't possible, the result opens in back.
async function openBeside(url, engine, text, tab) {
  if (!api.tabs.createSplit || !tab || !settings.besideEngines.includes(engine.id)) return null;
  try {
    if (tab.splitViewId >= 0) await api.tabs.unsplit(tab.splitViewId);
    return await createResultTab({ url, openerTabId: tab.id, splitWithTabId: tab.id }, engine, text);
  } catch (error) {
    console.error("The result could not open beside the page", error);
    return null;
  }
}

// Opens the result after the given tab, which is the one the search came from unless there are several.
async function searchWithEngine(engine, text, tab, after = tab) {
  const url = engineNavigationUrl(engine, text, tab);
  // Of several results, only the first fits beside the page.
  const beside = after === tab && await openBeside(url, engine, text, tab);
  if (beside) {
    after = beside;
  } else if ((settings.windowEngines || []).includes(engine.id)) {
    const { tabs: [first] } = await api.windows.create({ url, focused: true });
    await searchBlankTab(first.id, engine, text);
  } else {
    const active = (settings.fgEngines || []).includes(engine.id);
    const opts = { url, active };
    if (tab) { opts.openerTabId = tab.id; opts.windowId = tab.windowId; }
    if (!active && tab) opts.index = resultIndex(after);
    const created = await createResultTab(opts, engine, text);
    if (!active) { bgTabCount++; updateBadge(); after = created; }
  }
  await trackEngineUse(engine.id, tab);
  return after;
}

// The browser keeps the address of its own default engine to itself, so that search starts from a blank tab.
async function searchBlankTab(tabId, engine, text) {
  if (engine?.id !== "browser_default") return;
  try {
    await api.search.query({ text, tabId });
  } catch (error) {
    await api.tabs.remove(tabId);
    throw error;
  }
}

async function createResultTab(options, engine, text) {
  // Create inactive first so the general new-tab rule cannot override an explicit foreground choice.
  const created = await api.tabs.create({ ...options, active: false });
  await searchBlankTab(created.id, engine, text);
  if (options.active) {
    selfActivatedTabs.add(created.id);
    setTimeout(() => selfActivatedTabs.delete(created.id), 500);
    await api.tabs.update(created.id, { active: true });
  }
  return created;
}

api.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "bs_edit") editInPanel(info.selectionText || info.linkUrl || "", tab);
  else if (/^rule_[fb]g$/.test(info.menuItemId)) setSiteRule(tab, info.menuItemId.slice(5));
  else onMenuClick(info, tab).catch(reportFailure);
});

// The browser opens the panel only as the direct answer to a click, so nothing may come before that.
async function editInPanel(text, tab) {
  try {
    const opened = api.sidebarAction ? api.sidebarAction.open() : api.sidePanel.open({ windowId: tab.windowId });
    // Firefox keeps line breaks in the selected text. The panel's one-line box would drop them and join the words.
    await Promise.all([opened, api.storage.session.set({ panelText: { text: text.trim().replace(/\s*[\r\n]+\s*/g, " "), windowId: tab.windowId } })]);
  } catch (error) {
    console.error("The side panel did not open", error);
    await api.storage.session.remove("panelText");
    await showProblem("The side panel didn't open, so there was nowhere to edit the text.");
  }
}

async function setSiteRule(tab, action) {
  if (!isWebUrl(tab?.url)) return showProblem("That tab isn't on a website, so it can't have a site rule.");
  const pattern = new URL(tab.url).hostname;
  try {
    const { siteRules } = await readSynced(api.storage.sync, { siteRules: [] });
    const others = siteRules.filter((rule) => rule.from || rule.type !== "exact" || rule.pattern.toLowerCase() !== pattern);
    // The first rule that fits a site decides, so this one goes above any wildcard.
    await writeSynced(api.storage.sync, { siteRules: [{ pattern, type: "exact", action }, ...others] });
  } catch (error) {
    console.error("The site rule was not saved", error);
    await showProblem(`The rule for ${pattern} wasn't saved. Try adding it in the settings.`);
  }
}

async function onMenuClick(info, tab) {
  await whenReady();
  if (info.menuItemId === "bs_clipboard" && tab?.id) {
    const engine = getOmniboxEngine();
    if (!engine) return showProblem("Turn on a search engine first.");
    let clipText;
    try {
      clipText = (await readClipboardText(tab.id)).trim();
    } catch {
      return showProblem("This page doesn't let the clipboard be read. Select the text and right-click it instead.");
    }
    if (!clipText) return showProblem("There's no text on the clipboard.");
    await searchWithEngine(engine, clipText, tab);
    return;
  }

  if (info.menuItemId.startsWith("img_") && info.srcUrl) {
    const engine = IMAGE_ENGINES.find((e) => e.id === info.menuItemId);
    if (engine) {
      if (!isWebUrl(info.srcUrl)) return showProblem("That image is part of the page itself, so an image search can't fetch it.");
      const url = engine.url.replace("%s", encodeURIComponent(info.srcUrl));
      const opts = { url, active: false, openerTabId: tab?.id };
      if (tab) opts.index = resultIndex(tab);
      await api.tabs.create(opts);
      bgTabCount++; updateBadge();
    }
    return;
  }

  // On Windows, a double-click in Firefox selects the space after the word too.
  const text = (info.selectionText || info.linkUrl || "").trim();
  if (!text) return;

  if (info.menuItemId === "search_all") return searchAllEngines(text, tab);

  const engineId = info.menuItemId.replace("search_", "");
  const engine = getAllEngines().find((e) => e.id === engineId);
  if (!engine) return;

  const lines = settings.searchLines && info.selectionText && tab ? await readSelection(tab.id, info.frameId) : "";
  await searchText(engine, lines || text, tab);
}

async function searchAllEngines(text, tab) {
  const enabled = getAllEngines().filter((e) => settings.enabledEngines.includes(e.id));
  const tabIds = [];
  const BATCH = 5;
  let i = 0;
  const inSameWindow = async (id) => { const found = await getTab(id); return found?.windowId === tab.windowId ? found : null; };
  const openBatch = async () => {
    const batch = enabled.slice(i, i + BATCH);
    for (const eng of batch) {
      let url;
      try { url = engineNavigationUrl(eng, text, tab); } catch { continue; }
      const isFg = (settings.fgEngines || []).includes(eng.id);
      const opts = { url, active: isFg };
      if (tab) {
        // Each result goes after the one before it, so they read in the order of the engine list. Ask where that one
        // is: the browser puts it past any pinned tabs, and the user may have moved or closed tabs since.
        const opener = await inSameWindow(tab.id);
        let last = null;
        for (let n = tabIds.length - 1; n >= 0 && !last; n--) last = await inSameWindow(tabIds[n]);
        if (opener) opts.openerTabId = opener.id;
        if (last || opener) Object.assign(opts, { windowId: tab.windowId, index: resultIndex(last || opener) });
      }
      const created = await createResultTab(opts, eng, text);
      tabIds.push(created.id);
      if (!isFg) { bgTabCount++; updateBadge(); }
      trackEngineUse(eng.id, tab);
    }
    i += BATCH;
    if (i < enabled.length) { setTimeout(() => openBatch().catch(reportFailure), 100); return; }
    if (!tabIds.length) throw new Error("No engine has an address that works");
    if (settings.groupResults && tabIds.length > 1 && api.tabs.group && api.tabGroups?.update) {
      try {
        const groupId = await api.tabs.group({ tabIds });
        const label = text.length > 20 ? text.slice(0, 20) + "..." : text;
        await api.tabGroups.update(groupId, { title: `BS: ${label}`, color: "blue" });
      } catch {}
    }
  };
  await openBatch();
}

// Settings Sync

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || (sender.id && sender.id !== api.runtime.id)) return;
  if (msg.type === 'getEngines') {
    if (ENGINES.length) { sendResponse(ENGINES); return; }
    fetch(api.runtime.getURL('engines.json')).then(response => response.json())
      .then(sendResponse).catch(() => sendResponse([]));
    return true;
  }
  if (msg.type === "modifierState") {
    shiftHeld = !!msg.shift;
  } else if (msg.type === "openTab") {
    if (!isWebUrl(msg.url)) return;
    const shift = shiftHeld;
    whenReady().then(async () => {
      const tab = sender.tab;
      const bg = shouldForceBackground(msg.url, shift, tab?.url);
      const opts = { url: msg.url, active: !bg };
      if (bg && tab) opts.index = resultIndex(tab);
      if (tab) opts.openerTabId = tab.id;
      await createResultTab(opts);
      if (bg) { bgTabCount++; updateBadge(); }
    }).catch(error => console.error('Could not open link', error));
  } else if (msg.type === "quickMenuSearch" || msg.type === 'panelSearch') {
    (async () => {
      await whenReady();
      await loadSettings();
      if (msg.engineId === "search_all" && settings.searchAll) {
        await searchAllEngines(msg.text.trim(), sender.tab);
        return { ok: true };
      }
      const engine = getAllEngines().find(e => e.id === msg.engineId && settings.enabledEngines.includes(e.id));
      if (!engine || typeof msg.text !== 'string' || !msg.text.trim()) throw new Error('Choose an enabled search engine.');
      const tab = sender.tab || (await api.tabs.query({ active: true, currentWindow: true }))[0];
      await searchText(engine, msg.text.trim(), tab);
      return { ok: true, engineName: engine.name, isPrivate: Boolean(tab?.incognito) };
    })().then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  } else if (msg.type === "resetBadge") {
    whenReady().then(() => { bgTabCount = 0; updateBadge(); }).catch(() => {});
  }
});

async function migrateSettings() {
  const data = await api.storage.sync.get(null);
  const version = data._schemaVersion || 0;
  if (version >= SCHEMA_VERSION) return;

  const merged = { ...DEFAULTS };
  for (const key of Object.keys(data)) {
    if (key in DEFAULTS) merged[key] = data[key];
  }
  merged._schemaVersion = SCHEMA_VERSION;
  await api.storage.sync.set(merged);
}

// Runs one at a time. Two at once would mix their menus.
let loading = Promise.resolve();
function loadSettings() {
  loading = loading.catch(() => {}).then(async () => {
    await readSettings();
    await buildContextMenus();
    await updateIcon();
  });
  return loading;
}

// The popup saves its changes here, and so does the browser when another computer made them.
api.storage.onChanged.addListener((changes, area) => {
  if (area === "sync") loadSettings().catch(error => console.error('Could not load the new settings', error));
});

for (const event of [api.permissions.onAdded, api.permissions.onRemoved]) {
  event.addListener(() => loadSettings().catch(error => console.error('Could not update the menus', error)));
}

// Icon Drawing

async function updateIcon() {
  const active = settings.bgTabsEnabled || settings.searchEnabled;
  if (!api.action) return;
  if (typeof OffscreenCanvas === "undefined") {
    callOptional(api.action, "setTitle", {
      title: `BackgroundSearch${active ? "" : " (disabled)"}`,
    });
    return;
  }

  const canvas = new OffscreenCanvas(128, 128);
  const ctx = canvas.getContext("2d");

  const color = active ? "#89b4fa" : "#585b70";

  // Magnifying glass circle (transparent background)
  ctx.strokeStyle = color;
  ctx.lineWidth = 14;
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.arc(52, 52, 36, 0, Math.PI * 2);
  ctx.stroke();

  // Handle
  ctx.beginPath();
  ctx.moveTo(78, 78);
  ctx.lineTo(114, 114);
  ctx.stroke();

  const sizes = [16, 32, 48, 128];
  const imageData = {};
  for (const size of sizes) {
    const s = new OffscreenCanvas(size, size);
    const sc = s.getContext("2d");
    sc.drawImage(canvas, 0, 0, size, size);
    imageData[size] = sc.getImageData(0, 0, size, size);
  }

  if (api.action.setIcon) await api.action.setIcon({ imageData });
  if (api.action.setTitle) await api.action.setTitle({
    title: `BackgroundSearch${active ? "" : " (disabled)"}`,
  });
}

// Omnibox

function escXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function getOmniboxEngine() {
  const allEngines = getAllEngines();
  const enabled = allEngines.filter((e) => settings.enabledEngines.includes(e.id));
  return enabled.find((e) => e.id === settings.omniboxEngineId) || enabled[0] || null;
}

function parseBang(text) {
  const match = text.match(/^!(\S+)\s+(.*)/);
  if (!match) return null;
  const typed = match[1].toLowerCase();
  const bang = ({ yt: 'youtube', gh: 'github', ddg: 'duckduckgo' })[typed] || typed;
  const query = match[2];
  const allEngines = getAllEngines();
  const enabled = allEngines.filter((e) => settings.enabledEngines.includes(e.id));
  const engine = enabled.find((e) =>
    e.id.toLowerCase() === bang ||
    e.name.toLowerCase().startsWith(bang) ||
    e.id.toLowerCase().startsWith(bang)
  );
  return engine ? { engine, query } : null;
}

api.omnibox.onInputChanged.addListener(async (text, suggest) => {
  await whenReady();
  const bang = parseBang(text);
  if (bang) {
    api.omnibox.setDefaultSuggestion({
      description: `Search <dim>${escXml(bang.engine.name)}</dim> for <match>${escXml(bang.query)}</match>`,
    });
    return;
  }
  const engine = getOmniboxEngine();
  if (!engine) return;
  api.omnibox.setDefaultSuggestion({
    description: `Search <dim>${escXml(engine.name)}</dim> for <match>${escXml(text)}</match>`,
  });
});

api.omnibox.onInputEntered.addListener((text, disposition) => searchFromAddressBar(text, disposition).catch(reportFailure));

async function searchFromAddressBar(text, disposition) {
  await whenReady();
  const bang = parseBang(text.trim());
  const engine = bang ? bang.engine : getOmniboxEngine();
  const query = bang ? bang.query : text.trim();
  if (!engine || !query) return;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  const url = engineNavigationUrl(engine, query, tab);
  trackEngineUse(engine.id, tab);

  if (disposition === "currentTab" && tab) {
    if (engine.id === "browser_default") await api.search.query({ text: query, tabId: tab.id });
    else await api.tabs.update(tab.id, { url });
    return;
  }

  const fg = disposition === "newForegroundTab";
  const opts = { url, active: fg };
  if (!fg && tab) opts.index = resultIndex(tab);
  await createResultTab(opts, engine, query);
  if (!fg) { bgTabCount++; updateBadge(); }
}

// Init

async function init(doMigrate) {
  await loadEngines();
  if (doMigrate) await migrateSettings();
  try {
    const tabs = await api.tabs.query({ active: true });
    // A new tab that hasn't been decided yet isn't the one being read, and an event says more than this answer does.
    for (const tab of tabs) if (!newTabs.has(tab.id) && !lastActiveTabs.has(tab.windowId)) lastActiveTabs.set(tab.windowId, tab.id);
  } catch {}
  await loadSettings();
}

function runInit(doMigrate) {
  init(doMigrate).catch(() => {});
}

api.runtime.onStartup.addListener(() => runInit(false));
api.runtime.onInstalled.addListener((details) => runInit(details.reason === "update" || details.reason === "install"));
runInit(false);
