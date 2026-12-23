// BackgroundSearch v2.7.1: Popup Settings

const api = globalThis.browser || globalThis.chrome;

let ENGINES = [];

const DEFAULTS = {
  _schemaVersion: 1,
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
  themeMode: "system",
  siteRules: [],
  engineOrder: [],
  middleClickCapture: false,
  quickMenu: false,
};

// Where an engine's results open, in the order its button steps through them. An engine in none of the lists opens in
// back. Only Chrome 155 and later can put a result beside the page.
const TARGETS = [
  { label: "BG" },
  { label: "FG", list: "fgEngines", look: "fg" },
  { label: "WIN", list: "windowEngines", look: "win" },
  { label: "BESIDE", list: "besideEngines", look: "beside" },
];
const TARGET_LISTS = TARGETS.slice(1).map(({ list }) => list);
if (!api.tabs.createSplit) TARGETS.pop();

let settings = {};
let inTab = false; // The same page is the toolbar popup and the settings tab.
let addToSettings = false; // Whether the file being picked adds to the settings or replaces them.

function applyTheme(mode) {
  document.documentElement.dataset.theme = mode || "system";
}

async function load() {
  inTab = Boolean(await api.tabs.getCurrent());
  document.documentElement.classList.toggle("in-tab", inTab);
  document.getElementById("openInTab").hidden = inTab;

  const resp = await fetch(api.runtime.getURL("engines.json"));
  ENGINES = await resp.json();

  settings = await readSynced(api.storage.sync, DEFAULTS);
  showSettings();
  await showClipboard();
}

function showSettings() {
  document.getElementById("bgTabsEnabled").checked = settings.bgTabsEnabled;
  document.getElementById("searchEnabled").checked = settings.searchEnabled;
  document.getElementById("searchAll").checked = settings.searchAll || false;
  document.getElementById("groupResults").checked = settings.groupResults;
  document.getElementById("searchLines").checked = settings.searchLines;
  document.getElementById("editSearch").checked = settings.editSearch;
  document.getElementById("middleClickCapture").checked = settings.middleClickCapture || false;
  document.getElementById("quickMenu").checked = settings.quickMenu || false;

  const tabPlacement = settings.tabPlacement || "next";
  document.querySelectorAll("#tabPlacementCtrl .seg-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.val === tabPlacement);
  });

  const themeMode = settings.themeMode || "system";
  applyTheme(themeMode);
  document.querySelectorAll("#themeCtrl .seg-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.val === themeMode);
  });

  const engines = document.getElementById("enginesSection");
  engines.style.opacity = settings.searchEnabled ? "1" : "0.4";
  engines.style.pointerEvents = settings.searchEnabled ? "auto" : "none";
  renderEngines(document.getElementById("filterInput").value);
  renderGroups();
  renderSiteRules();
  renderTopEngines();
}

// The background script leaves a note here when something the user asked for couldn't be done.
async function showProblem() {
  const { problem } = await api.storage.session.get({ problem: "" });
  if (!problem) return;
  showNote(problem);
  await api.storage.session.remove("problem");
}

function showNote(text) {
  const note = document.getElementById("problem");
  note.textContent = text;
  note.hidden = false;
}

function getOrderedEngines() {
  const all = [...ENGINES, ...(settings.customEngines || [])];
  const order = settings.engineOrder || [];
  if (order.length === 0) return all;
  const byId = new Map(all.map((e) => [e.id, e]));
  const ordered = [];
  for (const id of order) {
    if (byId.has(id)) { ordered.push(byId.get(id)); byId.delete(id); }
  }
  // Append any engines not in the order list (new engines)
  for (const e of byId.values()) ordered.push(e);
  return ordered;
}

// The engine for "bs" searches. With none chosen, or the chosen one turned off, it's the first enabled engine.
function renderOmniboxEngine() {
  const select = document.getElementById("omniboxEngine");
  const enabled = getOrderedEngines().filter((e) => settings.enabledEngines.includes(e.id));
  select.replaceChildren(...[{ id: "", name: "First enabled engine" }, ...enabled].map(({ id, name }) => {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = name;
    return option;
  }));
  select.value = enabled.some((e) => e.id === settings.omniboxEngineId) ? settings.omniboxEngineId : "";
}

document.getElementById("omniboxEngine").addEventListener("change", async (e) => {
  settings.omniboxEngineId = e.target.value;
  if (!(await save())) return;
});

function renderEngines(filter = "") {
  renderOmniboxEngine();
  const list = document.getElementById("engineList");
  list.replaceChildren();
  const lower = filter.toLowerCase();
  const allEngines = getOrderedEngines();
  const groups = settings.engineGroups || [];
  const groupMap = settings.engineGroupMap || {};

  for (const engine of allEngines) {
    if (lower && !engine.name.toLowerCase().includes(lower)) continue;

    const row = document.createElement("div");
    row.className = "toggle-row";
    row.draggable = !lower; // disable drag while filtering
    row.dataset.engineId = engine.id;

    const isCustom = engine.id.startsWith("custom_");
    const target = targetOf(engine.id);

    const toggleLabel = document.createElement("div");
    toggleLabel.className = "toggle-label";

    if (isCustom) {
      const letter = document.createElement("div");
      letter.className = "icon";
      letter.style.backgroundColor = engine.color || "#89b4fa";
      letter.textContent = engine.name.charAt(0);
      toggleLabel.appendChild(letter);
    } else {
      const img = document.createElement("img");
      img.className = "icon-img";
      img.src = engine.icon;
      img.alt = "";
      img.width = 20;
      img.height = 20;
      img.style.borderRadius = "4px";
      toggleLabel.appendChild(img);
    }

    const nameSpan = document.createElement("span");
    nameSpan.textContent = engine.name;
    toggleLabel.appendChild(nameSpan);
    row.appendChild(toggleLabel);

    let groupSelect = null;
    if (groups.length > 0) {
      groupSelect = document.createElement("select");
      groupSelect.className = "group-select";
      groupSelect.dataset.engine = engine.id;
      groupSelect.title = "Assign group";
      groupSelect.setAttribute('aria-label', `Group for ${engine.name}`);
      const emptyOption = document.createElement("option");
      emptyOption.value = "";
      emptyOption.textContent = "-";
      groupSelect.appendChild(emptyOption);
      const curGroup = groupMap[engine.id] || "";
      for (const g of groups) {
        const option = document.createElement("option");
        option.value = g.id;
        option.textContent = g.name;
        option.selected = g.id === curGroup;
        groupSelect.appendChild(option);
      }
      row.appendChild(groupSelect);
    }

    const badge = document.createElement("button");
    badge.className = target.look ? `bg-badge ${target.look}` : "bg-badge";
    badge.title = `Cycle: ${TARGETS.map(({ label }) => label).join(" / ")}`;
    badge.setAttribute('aria-label', `Open ${engine.name} results: ${target.label}. Click to change.`);
    badge.dataset.engine = engine.id;
    badge.textContent = target.label;
    row.appendChild(badge);

    let deleteBtn = null;
    if (isCustom) {
      deleteBtn = document.createElement("button");
      deleteBtn.className = "delete-btn";
      deleteBtn.title = "Remove engine";
      deleteBtn.setAttribute("aria-label", `Remove ${engine.name}`);
      deleteBtn.textContent = "x";
      row.appendChild(deleteBtn);
    }

    const toggleSwitch = document.createElement("label");
    toggleSwitch.className = "toggle-switch";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.setAttribute('aria-label', `Enable ${engine.name}`);
    checkbox.dataset.engine = engine.id;
    checkbox.checked = settings.enabledEngines.includes(engine.id);
    const track = document.createElement("div");
    track.className = "toggle-track";
    const thumb = document.createElement("div");
    thumb.className = "toggle-thumb";
    toggleSwitch.append(checkbox, track, thumb);
    row.appendChild(toggleSwitch);

    if (!lower) {
      for (const [step, sign, where] of [[-1, "↑", "up"], [1, "↓", "down"]]) {
        const button = document.createElement("button");
        button.className = "move-btn";
        button.dataset.step = step;
        button.title = `Move ${where}`;
        button.setAttribute("aria-label", `Move ${engine.name} ${where}`);
        button.textContent = sign;
        button.addEventListener("click", () => moveEngine(engine.id, step));
        row.insertBefore(button, toggleSwitch);
      }
    }

    badge.addEventListener("click", () => cycleEngineTarget(engine.id));

    if (isCustom) {
      deleteBtn.addEventListener("click", () => deleteCustomEngine(engine.id));
    }

    if (groupSelect) groupSelect.addEventListener("change", (e) => assignEngineGroup(engine.id, e.target.value));

    checkbox.addEventListener("change", (e) => {
      toggleEngine(engine.id, e.target.checked);
    });

    // Drag-and-drop reorder
    row.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("text/plain", engine.id);
      row.classList.add("dragging");
    });
    row.addEventListener("dragend", () => row.classList.remove("dragging"));
    row.addEventListener("dragover", (e) => {
      e.preventDefault();
      row.classList.add("drag-over");
    });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", async (e) => {
      e.preventDefault();
      row.classList.remove("drag-over");
      const fromId = e.dataTransfer.getData("text/plain");
      const toId = engine.id;
      if (fromId === toId) return;
      await reorderEngine(fromId, toId);
    });

    list.appendChild(row);
  }
}

async function toggleEngine(id, on) {
  if (on && !settings.enabledEngines.includes(id)) {
    settings.enabledEngines.push(id);
  } else if (!on) {
    settings.enabledEngines = settings.enabledEngines.filter((e) => e !== id);
  }
  renderOmniboxEngine();
  if (!(await save())) return;
}

// Name the list to shorten, so the message is something the user can act on.
function whyNotSaved(error) {
  const reason = String(error?.message || error);
  if (/MAX_WRITE_OPERATIONS/.test(reason)) return "Not saved. The browser limits how often settings can change. Wait a minute, then try again.";
  if (!/quota/i.test(reason)) return "Not saved. Close this window, open it again and retry.";
  const lists = { customEngines: "custom engines", siteRules: "site rules", engineGroups: "engine groups" };
  const oversized = Object.keys(lists).find((key) => (settings[key] || []).some((entry) => bytesOf([entry]) + key.length > SYNC_ITEM_QUOTA));
  if (oversized) return `Not saved. One of your ${lists[oversized]} is too long.`;
  const longest = Object.keys(lists).sort((a, b) => bytesOf(settings[b] || []) - bytesOf(settings[a] || []))[0];
  return `Not saved. Your ${lists[longest]} take up too much space. Export your settings, then remove some.`;
}

const SYNC_QUOTA = 102400;
const SYNC_ITEM_QUOTA = 8192;
const SYNC_WARN_THRESHOLD = 0.8;

let saving = 0;

// The import tab stays open while settings change in the popup. Saving from it must not bring the old ones back.
api.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "sync" || saving) return;
  const stored = await readSynced(api.storage.sync, DEFAULTS);
  if (saving || JSON.stringify(stored) === JSON.stringify(settings)) return;
  settings = stored;
  showSettings();
});

async function save() {
  saving++;
  try {
    await writeSynced(api.storage.sync, settings).finally(() => { saving--; });
  } catch (err) {
    console.error('Settings were not saved', err);
    const message = whyNotSaved(err);
    await load();
    showToast(message, true);
    return false;
  }
  if (api.storage.sync.getBytesInUse) {
    const used = await api.storage.sync.getBytesInUse(null);
    if (used > SYNC_QUOTA * SYNC_WARN_THRESHOLD && !undoOffered) {
      showToast(`Storage ${Math.round(used / SYNC_QUOTA * 100)}% full`, true);
    }
  }
  return true;
}

// A setting the way it was before a change, except for anything added, removed or set since then.
function withoutChange(before, after, now) {
  const text = JSON.stringify;
  if (text(before) === text(after)) return now;
  if (text(after) === text(now)) return before;
  if (Array.isArray(before)) {
    const without = (list, others) => { const known = new Set(others.map(text)); return list.filter((item) => !known.has(text(item))); };
    const added = without(now, after);
    if (text(without(now, added)) === text(without(after, without(after, now)))) {
      return [...without(before, without(after, now)), ...without(added, before)];
    }
    // The list is in another order now. Keep that, and put each missing entry back behind the one it used to follow.
    const restored = without(now, without(after, before));
    const missing = new Set(without(without(before, after), now).map(text));
    before.forEach((item, i) => {
      if (missing.has(text(item))) restored.splice(restored.findIndex((other) => text(other) === text(before[i - 1])) + 1, 0, item);
    });
    return restored;
  }
  if (typeof before !== "object") return now;
  const restored = { ...before };
  for (const key of Object.keys({ ...after, ...now })) {
    if (now[key] === after[key]) continue;
    if (key in now) restored[key] = now[key]; else delete restored[key];
  }
  return restored;
}

// Makes a change that removes something, then offers to put it back for ten seconds.
async function changeWithUndo(message, change) {
  const before = structuredClone(settings);
  change();
  const after = structuredClone(settings);
  if (!(await save())) return;
  showSettings();
  showToast(message, false, async () => {
    for (const key of Object.keys(DEFAULTS)) settings[key] = withoutChange(before[key], after[key], settings[key]);
    // An engine set to open another way since then keeps that, instead of ending up in two lists.
    const listsWith = (state, id) => TARGET_LISTS.filter((key) => state[key].includes(id)).length;
    for (const key of TARGET_LISTS) {
      settings[key] = settings[key].filter((id) => listsWith(settings, id) < 2 || listsWith(before, id) !== 1 || !before[key].includes(id));
    }
    if (!(await save())) return;
    showSettings();
    showToast("Restored", false);
  });
}

document.getElementById("bgTabsEnabled").addEventListener("change", async (e) => {
  settings.bgTabsEnabled = e.target.checked;
  if (!(await save())) return;
});

document.getElementById("searchEnabled").addEventListener("change", async (e) => {
  settings.searchEnabled = e.target.checked;
  document.getElementById("enginesSection").style.opacity = e.target.checked ? "1" : "0.4";
  document.getElementById("enginesSection").style.pointerEvents = e.target.checked ? "auto" : "none";
  if (!(await save())) return;
});

document.getElementById("filterInput").addEventListener("input", (e) => {
  renderEngines(e.target.value);
});

document.getElementById("enableAll").addEventListener("click", async () => {
  const allIds = [...ENGINES, ...(settings.customEngines || [])].map((e) => e.id);
  settings.enabledEngines = allIds;
  renderEngines(document.getElementById("filterInput").value);
  if (!(await save())) return;
});

document.getElementById("disableAll").addEventListener("click", async () => {
  settings.enabledEngines = [];
  renderEngines(document.getElementById("filterInput").value);
  if (!(await save())) return;
});

// Search All & Tab Placement

document.getElementById("searchAll").addEventListener("change", async (e) => {
  settings.searchAll = e.target.checked;
  if (!(await save())) return;
});

document.getElementById("groupResults").addEventListener("change", async (e) => {
  settings.groupResults = e.target.checked;
  if (!(await save())) return;
});

document.getElementById("searchLines").addEventListener("change", async (e) => {
  settings.searchLines = e.target.checked;
  if (!(await save())) return;
});

document.getElementById("editSearch").addEventListener("change", async (e) => {
  settings.editSearch = e.target.checked;
  if (!(await save())) return;
});

// The switch is the browser's permission itself, so there's nothing to save or sync. The browser asks the user only in
// direct answer to a click, and some close the popup to do it. The background script adds the menu item either way.
const CLIPBOARD = { permissions: ["clipboardRead"] };

async function showClipboard() {
  document.getElementById("clipboardSearch").checked = await api.permissions.contains(CLIPBOARD);
}
api.permissions.onAdded.addListener(showClipboard);
api.permissions.onRemoved.addListener(showClipboard);

document.getElementById("clipboardSearch").addEventListener("change", async (e) => {
  try {
    await (e.target.checked ? api.permissions.request(CLIPBOARD) : api.permissions.remove(CLIPBOARD));
  } catch (error) {
    console.error("Clipboard access did not change", error);
    showToast("Clipboard access didn't change. Try the switch in the browser's own page for this extension.", true);
  }
  await showClipboard();
});

document.getElementById("middleClickCapture").addEventListener("change", async (e) => {
  settings.middleClickCapture = e.target.checked;
  if (!(await save())) return;
});

document.getElementById("quickMenu").addEventListener("change", async (e) => {
  settings.quickMenu = e.target.checked;
  if (!(await save())) return;
});

document.querySelectorAll("#tabPlacementCtrl .seg-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    document.querySelectorAll("#tabPlacementCtrl .seg-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    settings.tabPlacement = btn.dataset.val;
    if (!(await save())) return;
  });
});

// Theme

document.querySelectorAll("#themeCtrl .seg-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    document.querySelectorAll("#themeCtrl .seg-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    settings.themeMode = btn.dataset.val;
    applyTheme(settings.themeMode);
    if (!(await save())) return;
  });
});

// Custom Engines

const SAFE_PROTOCOLS = ["http:", "https:"];
const VALID_SETTINGS_KEYS = new Set(Object.keys(DEFAULTS));

function isValidEngineUrl(url) {
  if (typeof url !== 'string' || !url.includes("%s")) return false;
  try {
    const test = new URL(url.replace("%s", "test"));
    return SAFE_PROTOCOLS.includes(test.protocol);
  } catch { return false; }
}

function sanitizeImport(imported) {
  if (!imported || Array.isArray(imported) || typeof imported !== 'object') throw new Error('Expected a settings object.');
  const clean = {};
  for (const key of Object.keys(imported)) {
    if (!VALID_SETTINGS_KEYS.has(key)) continue;
    const value = imported[key];
    const template = DEFAULTS[key];
    if (Array.isArray(template)) {
      if (!Array.isArray(value)) throw new Error(`Invalid ${key}.`);
    } else if (typeof value !== typeof template || value === null) {
      throw new Error(`Invalid ${key}.`);
    }
    clean[key] = imported[key];
  }
  for (const key of ['enabledEngines', ...TARGET_LISTS, 'engineOrder']) {
    if (clean[key]?.some(id => typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id))) throw new Error(`Invalid ${key}.`);
  }
  const ids = new Set();
  for (const engine of clean.customEngines || []) {
    if (!engine || typeof engine.id !== 'string' || !/^custom_[a-zA-Z0-9_-]+$/.test(engine.id) || ids.has(engine.id)
      || typeof engine.name !== 'string' || !engine.name.trim() || !isValidEngineUrl(engine.url)
      || (engine.method && !['GET', 'POST'].includes(engine.method))
      || (engine.postParams !== undefined && typeof engine.postParams !== 'string')) throw new Error('Invalid custom engine.');
    ids.add(engine.id);
  }
  for (const rule of clean.siteRules || []) {
    if (!rule || typeof rule.pattern !== 'string' || rule.pattern.length > 256
      || ![undefined, true, false].includes(rule.from) || !['glob', 'exact', 'regex'].includes(rule.type) || !['fg', 'bg', 'default'].includes(rule.action)) throw new Error('Invalid site rule.');
    if (rule.type === 'regex') new RegExp(rule.pattern);
  }
  if ((clean.engineGroups || []).some(group => !group || typeof group.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(group.id) || typeof group.name !== 'string')) throw new Error('Invalid group.');
  if (clean.engineGroupMap && (Array.isArray(clean.engineGroupMap) || Object.values(clean.engineGroupMap).some(id => typeof id !== 'string'))) throw new Error('Invalid group assignments.');
  if (clean.tabPlacement && !['next', 'end'].includes(clean.tabPlacement)) throw new Error('Invalid placement.');
  if (clean.themeMode && !['dark', 'light', 'system'].includes(clean.themeMode)) throw new Error('Invalid theme.');
  return clean;
}

let undoOffered = false;

function showToast(msg, isError, undo) {
  undoOffered = Boolean(undo);
  let toast = document.getElementById("bs-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "bs-toast";
    toast.setAttribute('role', 'status');
    toast.style.cssText = "position:fixed;bottom:12px;left:50%;transform:translateX(-50%);padding:6px 14px;border-radius:6px;font-size:11px;z-index:999;transition:opacity 0.3s,visibility 0.3s;";
    document.body.appendChild(toast);
  }
  toast.replaceChildren(msg);
  if (undo) {
    const button = document.createElement("button");
    button.textContent = "Undo";
    button.style.cssText = "margin-left:10px;padding:0 4px;border:0;background:none;color:inherit;font:inherit;font-weight:700;text-decoration:underline;cursor:pointer;";
    button.addEventListener("click", undo, { once: true });
    toast.appendChild(button);
  }
  toast.style.pointerEvents = undo ? "auto" : "none";
  toast.style.background = isError ? "var(--red)" : "var(--green)";
  toast.style.color = "var(--crust)";
  toast.style.opacity = "1";
  toast.style.visibility = "visible";
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { toast.style.opacity = "0"; toast.style.visibility = "hidden"; undoOffered = false; }, undo ? 10000 : 2500);
}

function randomEngineColor() {
  const palette = ["#cba6f7", "#89b4fa", "#94e2d5", "#a6e3a1", "#f9e2af", "#fab387", "#f38ba8", "#74c7ec"];
  return palette[Math.floor(Math.random() * palette.length)];
}

async function addCustomEngine() {
  const nameInput = document.getElementById("newEngineName");
  const urlInput = document.getElementById("newEngineUrl");
  const name = nameInput.value.trim();
  const url = urlInput.value.trim();

  let valid = true;
  if (!name) { nameInput.style.borderColor = "var(--red)"; valid = false; }
  if (!isValidEngineUrl(url)) { urlInput.style.borderColor = "var(--red)"; valid = false; }
  if (!valid) {
    if (url && !isValidEngineUrl(url)) showToast("Use an HTTP or HTTPS URL with a %s placeholder.", true);
    return;
  }

  nameInput.style.borderColor = "";
  urlInput.style.borderColor = "";

  const method = document.getElementById("newEngineMethod").value;
  const engine = {
    id: `custom_${Date.now()}`,
    name,
    url,
    color: randomEngineColor(),
  };
  if (method === "POST") engine.method = "POST";

  if (!settings.customEngines) settings.customEngines = [];
  settings.customEngines.push(engine);
  if (!settings.enabledEngines.includes(engine.id)) {
    settings.enabledEngines.push(engine.id);
  }

  if (!(await save())) return;
  nameInput.value = "";
  urlInput.value = "";
  document.getElementById("newEngineMethod").value = "GET";
  document.getElementById("addEngineForm").classList.remove("open");
  renderEngines(document.getElementById("filterInput").value);
}

function deleteCustomEngine(id) {
  const { name } = settings.customEngines.find((e) => e.id === id);
  return changeWithUndo(`Removed ${name}`, () => {
    settings.customEngines = settings.customEngines.filter((e) => e.id !== id);
    for (const key of ["enabledEngines", ...TARGET_LISTS, "engineOrder"]) {
      settings[key] = settings[key].filter((e) => e !== id);
    }
    delete settings.engineGroupMap[id];
    if (settings.omniboxEngineId === id) settings.omniboxEngineId = "";
  });
}

document.getElementById("toggleAddEngine").addEventListener("click", () => {
  document.getElementById("addEngineForm").classList.toggle("open");
  document.getElementById("openSearchForm").classList.remove("open");
});

document.getElementById("toggleOpenSearch").addEventListener("click", () => {
  document.getElementById("openSearchForm").classList.toggle("open");
  document.getElementById("addEngineForm").classList.remove("open");
});

document.getElementById("addEngineBtn").addEventListener("click", addCustomEngine);

document.getElementById("importOpenSearchBtn").addEventListener("click", async () => {
  const urlInput = document.getElementById("openSearchUrl");
  const url = urlInput.value.trim();
  if (!url) { urlInput.style.borderColor = "var(--red)"; return; }
  urlInput.style.borderColor = "";

  try {
    if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Use an HTTP or HTTPS descriptor URL.');
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`Descriptor returned HTTP ${resp.status}.`);
    const text = await resp.text();
    const doc = new DOMParser().parseFromString(text, "application/xml");
    const name = doc.querySelector("ShortName")?.textContent?.trim();
    const urlNode = doc.querySelector('Url[type="text/html"]');
    const template = urlNode?.getAttribute("template");
    if (doc.querySelector('parsererror') || (urlNode?.getAttribute('method') || 'GET').toUpperCase() !== 'GET'
      || urlNode?.querySelector('Param')) { showToast('Use Add custom engine for POST or parameter-based descriptors.', true); return; }

    if (!name || !template) { showToast("Invalid OpenSearch descriptor", true); return; }

    const engineUrl = template.replaceAll("{searchTerms}", "%s");
    if (!isValidEngineUrl(engineUrl)) { showToast("Engine URL not valid", true); return; }

    const engine = {
      id: `custom_${Date.now()}`,
      name,
      url: engineUrl,
      color: randomEngineColor(),
    };

    if (!settings.customEngines) settings.customEngines = [];
    settings.customEngines.push(engine);
    if (!settings.enabledEngines.includes(engine.id)) {
      settings.enabledEngines.push(engine.id);
    }

    if (!(await save())) return;
    urlInput.value = "";
    document.getElementById("openSearchForm").classList.remove("open");
    renderEngines(document.getElementById("filterInput").value);
    showToast(`Imported "${name}"`, false);
  } catch (error) {
    console.error('OpenSearch import failed', error);
    showToast("Could not import. The URL must allow cross-origin access.", true);
  }
});

document.getElementById("openSearchUrl")?.addEventListener("input", (e) => {
  e.target.style.borderColor = "";
});

document.getElementById("newEngineName").addEventListener("input", (e) => {
  e.target.style.borderColor = "";
});

document.getElementById("newEngineUrl").addEventListener("input", (e) => {
  e.target.style.borderColor = "";
});

// Engine Target Cycle

function targetOf(id) {
  return TARGETS.findLast(({ list }) => settings[list]?.includes(id)) || TARGETS[0];
}

async function cycleEngineTarget(id) {
  const next = TARGETS[(TARGETS.indexOf(targetOf(id)) + 1) % TARGETS.length];
  for (const key of TARGET_LISTS) settings[key] = settings[key].filter((e) => e !== id);
  if (next.list) settings[next.list].push(id);
  if (!(await save())) return;
  renderEngines(document.getElementById("filterInput").value);
}

// Drag-to-Reorder

async function moveEngine(id, step) {
  const ordered = getOrderedEngines(), place = ordered.findIndex((e) => e.id === id) + step;
  if (!ordered[place]) return;
  await reorderEngine(id, ordered[place].id);
  // The list was drawn again. Stay on the same button, and tell a screen reader where the engine is now.
  const row = document.getElementById("engineList").children[place];
  [...row.children].find((node) => Number(node.dataset.step) === step).focus();
  document.getElementById("engineMoved").textContent = `${ordered[place - step].name} is now ${place + 1} of ${ordered.length}`;
}

async function reorderEngine(fromId, toId) {
  const ordered = getOrderedEngines().map((e) => e.id);
  const fromIdx = ordered.indexOf(fromId);
  const toIdx = ordered.indexOf(toId);
  if (fromIdx === -1 || toIdx === -1) return;
  ordered.splice(fromIdx, 1);
  ordered.splice(toIdx, 0, fromId);
  settings.engineOrder = ordered;
  if (!(await save())) return;
  renderEngines(document.getElementById("filterInput").value);
}

// Site Rules

function renderSiteRules() {
  const list = document.getElementById("siteRuleList");
  if (!list) return;
  list.replaceChildren();
  const rules = settings.siteRules || [];
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    const row = document.createElement("div");
    row.className = "rule-row";
    const actionLabel = rule.action === "fg" ? "FG" : rule.action === "bg" ? "BG" : "DEF";
    const actionClass = rule.action === "fg" ? "fg" : rule.action === "bg" ? "bg" : "default";
    const pattern = document.createElement("span");
    pattern.className = "rule-pattern";
    pattern.title = rule.pattern;
    pattern.textContent = rule.pattern;
    const from = document.createElement("span");
    from.className = "rule-type-badge";
    from.textContent = "from";
    const type = document.createElement("span");
    type.className = "rule-type-badge";
    type.textContent = rule.type;
    const action = document.createElement("span");
    action.className = `rule-action-badge ${actionClass}`;
    action.textContent = actionLabel;
    const deleteBtn = document.createElement("button");
    deleteBtn.className = "delete-btn";
    deleteBtn.title = "Remove rule";
    deleteBtn.setAttribute("aria-label", "Remove rule");
    deleteBtn.textContent = "x";
    row.append(pattern, ...(rule.from ? [from] : []), type, action, deleteBtn);
    const idx = i;
    deleteBtn.addEventListener("click", () => deleteSiteRule(idx));
    list.appendChild(row);
  }
}

// True for a pattern such as (a+)+, where a repeated group holds something that also repeats or may be left out.
// Browsers can need minutes to turn down an address for one of those, and web pages choose the addresses.
function hasNestedRepeat(pattern) {
  const groups = [false]; // For each group still open: does it hold such a part?
  let ended = false; // The same, for a group that closed just before this point.
  // In order: escapes, character classes, the start of a group, repeats, anything else.
  for (const [part] of pattern.matchAll(/\\[^]|\[(?:\\[^]|[^\]\\])*\]|\((?:\?(?:<?[=!]|<[^>]*>|[a-z-]*:))?|[*+?]|\{\d+(?:,\d*)?\}|[^]/g)) {
    const repeats = /^(?:[*+]|\{\d)/.test(part);
    if (repeats && ended) return true;
    if (part[0] === "(") groups.push(false);
    if ((repeats && !/^\{\d+\}$/.test(part)) || part === "?") groups[groups.length - 1] = true;
    ended = part === ")" && groups.pop();
    if (ended) groups[groups.length - 1] = true;
  }
  return false;
}

async function addSiteRule() {
  const patternInput = document.getElementById("newRulePattern");
  const typeSelect = document.getElementById("newRuleType");
  const actionSelect = document.getElementById("newRuleAction");
  const pattern = patternInput.value.trim();
  if (!pattern) { patternInput.style.borderColor = "var(--red)"; return; }
  try {
    if (pattern.length > 256) throw new Error('Rule is too long.');
    if (typeSelect.value === 'regex') new RegExp(pattern);
  } catch { showToast('Enter a valid pattern of up to 256 characters.', true); return; }
  if (typeSelect.value === 'regex' && hasNestedRepeat(pattern)) {
    showToast("This rule repeats a group that repeats inside, so it could freeze the browser. Try a wildcard rule.", true);
    return;
  }
  patternInput.style.borderColor = "";

  if (!settings.siteRules) settings.siteRules = [];
  settings.siteRules.push({
    pattern,
    type: typeSelect.value,
    action: actionSelect.value,
    ...(document.getElementById("newRuleFrom").value && { from: true }),
  });
  if (!(await save())) return;
  patternInput.value = "";
  renderSiteRules();
}

function deleteSiteRule(index) {
  return changeWithUndo("Rule removed", () => settings.siteRules.splice(index, 1));
}

document.getElementById("addSiteRuleBtn")?.addEventListener("click", addSiteRule);
document.getElementById("newRulePattern")?.addEventListener("input", (e) => {
  e.target.style.borderColor = "";
});
document.getElementById("newRulePattern")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") addSiteRule();
});

// Engine Groups

async function assignEngineGroup(engineId, groupId) {
  if (!settings.engineGroupMap) settings.engineGroupMap = {};
  if (groupId) {
    settings.engineGroupMap[engineId] = groupId;
  } else {
    delete settings.engineGroupMap[engineId];
  }
  if (!(await save())) return;
}

function renderGroups() {
  const list = document.getElementById("groupList");
  if (!list) return;
  list.replaceChildren();
  const groups = settings.engineGroups || [];
  for (const group of groups) {
    const row = document.createElement("div");
    row.className = "group-row";
    const name = document.createElement("span");
    name.className = "group-name";
    name.textContent = group.name;
    const deleteBtn = document.createElement("button");
    deleteBtn.className = "delete-btn";
    deleteBtn.title = "Remove group";
    deleteBtn.setAttribute("aria-label", `Remove ${group.name}`);
    deleteBtn.textContent = "x";
    row.append(name, deleteBtn);
    deleteBtn.addEventListener("click", () => deleteGroup(group.id));
    list.appendChild(row);
  }
}

async function addGroup() {
  const input = document.getElementById("newGroupName");
  const name = input.value.trim();
  if (!name) { input.style.borderColor = "var(--red)"; return; }
  input.style.borderColor = "";

  if (!settings.engineGroups) settings.engineGroups = [];
  settings.engineGroups.push({ id: `grp_${Date.now()}`, name });
  if (!(await save())) return;
  input.value = "";
  renderGroups();
  renderEngines(document.getElementById("filterInput").value);
}

function deleteGroup(groupId) {
  return changeWithUndo("Group removed", () => {
    settings.engineGroups = settings.engineGroups.filter((g) => g.id !== groupId);
    // Remove group assignments for deleted group
    const map = settings.engineGroupMap;
    for (const key of Object.keys(map)) {
      if (map[key] === groupId) delete map[key];
    }
  });
}

// Reset

function resetSettings(message, keys) {
  return changeWithUndo(message, () => {
    const fresh = structuredClone(DEFAULTS);
    for (const key of keys) settings[key] = fresh[key];
  });
}

document.getElementById("resetFeatures").addEventListener("click", () => resetSettings("Features reset",
  ["bgTabsEnabled", "searchEnabled", "searchAll", "groupResults", "searchLines", "editSearch", "middleClickCapture", "quickMenu", "tabPlacement", "omniboxEngineId", "themeMode", "siteRules"]));
document.getElementById("resetEngines").addEventListener("click", () => resetSettings("Search engines reset",
  ["enabledEngines", ...TARGET_LISTS, "customEngines", "engineGroups", "engineGroupMap", "engineOrder"]));

// Export / Import

function exportConfig() {
  const data = JSON.stringify(settings, null, 2);
  const blob = new Blob([data], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "background-search-config.json";
  a.click();
  URL.revokeObjectURL(url);
}

// Firefox closes the popup when a file window opens, and the import stops with it. There, it runs in a tab.
async function pickFile(add) {
  if (api.runtime.getBrowserInfo && !inTab) {
    await api.tabs.create({ url: api.runtime.getURL("popup.html#import") });
    window.close();
    return;
  }
  addToSettings = add;
  document.getElementById("importFile").click();
}

// Adds the engines, groups and rules that aren't here yet. Where both have one, the user's own stays as it is.
function addImported(imported) {
  const isNew = (list, key) => { const have = new Set(list.map(key)); return (item) => !have.has(key(item)); };
  const byId = ({ id }) => id, byPattern = ({ pattern, type, from }) => `${from ? "from " : ""}${type} ${pattern}`;
  const engines = (imported.customEngines || []).filter(isNew(settings.customEngines, byId));
  const groups = (imported.engineGroups || []).filter(isNew(settings.engineGroups, byId));
  const rules = (imported.siteRules || []).filter(isNew(settings.siteRules, byPattern));
  settings.customEngines.push(...engines);
  settings.engineGroups.push(...groups);
  settings.siteRules.push(...rules);
  // A new engine arrives the way the file had it: on or off, and with its own way of opening.
  for (const key of ["enabledEngines", ...TARGET_LISTS]) {
    settings[key].push(...engines.map(byId).filter((id) => imported[key]?.includes(id) && !settings[key].includes(id)));
  }
  for (const [id, group] of Object.entries(imported.engineGroupMap || {})) {
    const fits = settings.engineGroups.some((g) => g.id === group) && getOrderedEngines().some((e) => e.id === id);
    if (fits) settings.engineGroupMap[id] ??= group;
  }
}

document.getElementById("openInTab").addEventListener("click", async (e) => {
  e.preventDefault();
  await api.runtime.openOptionsPage();
  window.close();
});

// The browser opens the panel only as the direct answer to a click, so the window is looked up beforehand.
let windowId;
api.windows.getCurrent().then(({ id }) => { windowId = id; });
document.getElementById("openPanel").addEventListener("click", async (e) => {
  e.preventDefault();
  try {
    await (api.sidebarAction ? api.sidebarAction.open() : api.sidePanel.open({ windowId }));
  } catch (error) {
    console.error('The side panel did not open', error);
    showToast("The side panel didn't open. Look for BackgroundSearch in the browser's own side panel menu.", true);
    return;
  }
  if (!inTab) window.close();
});

document.getElementById("exportConfig").addEventListener("click", exportConfig);
document.getElementById("importConfig").addEventListener("click", () => pickFile(false));
document.getElementById("addConfig").addEventListener("click", () => pickFile(true));

document.getElementById("importFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const raw = JSON.parse(text);
    const imported = sanitizeImport(raw);
    const slow = imported.siteRules?.find((rule) => rule.type === "regex" && hasNestedRepeat(rule.pattern));
    if (slow) showToast(`Nothing imported. The rule ${slow.pattern} repeats a group that repeats inside, so it could freeze the browser.`, true);
    else if (addToSettings) await changeWithUndo("Added to your settings", () => addImported(imported));
    else await changeWithUndo("Config imported", () => { settings = { ...structuredClone(DEFAULTS), ...imported }; });
  } catch {
    showToast("Invalid config file", true);
  }
  e.target.value = "";
});

// Group UI listeners

document.getElementById("addGroupBtn")?.addEventListener("click", addGroup);
document.getElementById("newGroupName")?.addEventListener("input", (e) => {
  e.target.style.borderColor = "";
});
document.getElementById("newGroupName")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") addGroup();
});

async function renderTopEngines() {
  const { engineStats = {} } = await api.storage.local.get({ engineStats: {} });
  const all = getOrderedEngines();
  // An engine that was deleted has nothing left to name, so it isn't shown.
  const sorted = Object.entries(engineStats)
    .filter(([id]) => all.some((e) => e.id === id))
    .map(([id, times]) => ({ id, count: Array.isArray(times) ? times.filter(time => time > Date.now() - 7 * 86400000).length : 0 }))
    .filter(item => item.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const el = document.getElementById("topEngines");
  if (sorted.length === 0) { el.style.display = "none"; return; }
  el.style.display = "flex";
  el.replaceChildren();
  for (const s of sorted) {
    const engine = all.find((e) => e.id === s.id);
    const chip = document.createElement("span");
    chip.className = "stat-chip";
    chip.append(document.createTextNode(engine.name));
    const count = document.createElement("span");
    count.className = "stat-count";
    count.textContent = s.count;
    chip.appendChild(count);
    el.appendChild(chip);
  }
}

load().then(() => {
  api.runtime.sendMessage({ type: "resetBadge" }).catch(() => {});
  if (location.hash === "#import") {
    showNote("Click Import or Add to My Settings below to choose your file. Firefox closes the small settings window when a file window opens, so importing happens here.");
  }
  showProblem();
});
