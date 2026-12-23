// BackgroundSearch: Quick Menu
// Floating engine buttons near text selection. Injected as Shadow DOM.

(function () {
  const api = globalThis.browser || globalThis.chrome;

  let enabled = false;
  let engines = [];
  let enabledIds = [];
  let searchAll = false;
  let menuEl = null;
  let shadow = null;
  let loads = 0;
  let returnTo = null; // What had focus before the menu opened.
  let selecting = false; // Shift is down and keys are changing the selection.
  const SELECTION_KEYS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"];

  async function loadConfig() {
    const load = ++loads;
    enabled = false;
    const data = await readSynced(api.storage.sync, {
      quickMenu: false,
      searchAll: false,
      enabledEngines: ["google"],
      customEngines: [],
      engineOrder: [],
    });
    // Asking for the engines starts the background script, so pages only do it when the menu is on.
    if (!data.quickMenu) return;
    const builtIn = await api.runtime.sendMessage({ type: 'getEngines' });
    if (load !== loads) return; // The settings changed again in the meantime.
    if (!Array.isArray(builtIn)) throw new Error('Could not load search engines.');
    enabledIds = data.enabledEngines;
    searchAll = data.searchAll;
    const custom = data.customEngines || [];
    const all = [...builtIn, ...custom];
    const order = data.engineOrder || [];
    if (order.length > 0) {
      const byId = new Map(all.map((e) => [e.id, e]));
      engines = [];
      for (const id of order) {
        if (byId.has(id)) { engines.push(byId.get(id)); byId.delete(id); }
      }
      for (const e of byId.values()) engines.push(e);
    } else {
      engines = all;
    }
    enabled = true;
  }

  function createMenu() {
    if (menuEl) return;
    menuEl = document.createElement("bs-quickmenu");
    shadow = menuEl.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      :host { position: fixed; z-index: 2147483647; pointer-events: none; }
      .qm { display: none; position: absolute; width: max-content; background: #1e1e2e; border: 1px solid #45475a;
             border-radius: 8px; padding: 6px; gap: 4px; flex-wrap: wrap; max-width: 280px;
             box-shadow: 0 4px 16px rgba(0,0,0,0.4); pointer-events: auto; }
      .qm.show { display: flex; }
      .qm-btn { min-width: 28px; min-height: 32px; border: 1px solid #45475a; border-radius: 4px; cursor: pointer;
                 font: 12px system-ui,sans-serif; color: #e5edff; background: #273146; display: flex; padding: 4px 8px; gap: 6px;
                 align-items: center; justify-content: center; transition: opacity 0.15s; }
      .qm-btn:hover { opacity: 0.75; }
      .qm-btn:focus-visible { outline: 2px solid #89b4fa; outline-offset: 1px; }
      .qm-btn img, .qm-btn span { width: 16px; height: 16px; border-radius: 2px; }
      .qm-btn span { color: #11111b; font-size: 11px; font-weight: 700; line-height: 16px; text-align: center; }
    `;
    const menu = document.createElement("div");
    menu.className = "qm";
    menu.id = "menu";
    menu.setAttribute("role", "toolbar");
    menu.setAttribute("aria-label", "Search the selected text");
    menu.addEventListener("keydown", moveInMenu);
    shadow.append(style, menu);
    document.documentElement.appendChild(menuEl);
  }

  // Only packaged icons are drawn, so no site is asked for one.
  function drawIcon(engine) {
    const isCustom = engine.id.startsWith("custom_");
    const icon = document.createElement(isCustom ? "span" : "img");
    if (isCustom) {
      icon.style.backgroundColor = engine.color || "#89b4fa";
      icon.textContent = engine.name.charAt(0);
    } else {
      icon.src = engine.icon;
      icon.alt = "";
    }
    return icon;
  }

  function showMenu(x, y, selectedText) {
    const active = engines.filter((e) => enabledIds.includes(e.id));
    if (!active.length) return hideMenu();
    const choices = active.slice(0, 12);
    // Like the item in the right-click menu, this uses every enabled engine, not only the ones shown here.
    if (searchAll && active.length > 1) choices.push({ id: "search_all", name: `all ${active.length} engines` });
    if (!menuEl) createMenu();
    const menu = shadow.getElementById("menu");
    menu.replaceChildren();
    returnTo = document.activeElement;

    for (const engine of choices) {
      const btn = document.createElement("button");
      btn.className = "qm-btn";
      btn.tabIndex = menu.children.length ? -1 : 0;
      btn.title = engine.name;
      btn.setAttribute('aria-label', `Search ${engine.name}`);

      if (engine.id === "search_all") btn.append(`Search ${engine.name}`);
      else btn.append(drawIcon(engine), engine.name);

      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!e.isTrusted) return;
        try {
          const result = await api.runtime.sendMessage({ type: "quickMenuSearch", text: selectedText, engineId: engine.id });
          if (!result?.ok) throw new Error(result?.error || 'Search could not open.');
          hideMenu();
        } catch (error) {
          btn.title = error.message;
          btn.textContent = '!';
          console.error('BackgroundSearch could not open search', error);
        }
      });
      menu.appendChild(btn);
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    menu.classList.add('show');
    const mx = Math.max(4, Math.min(x, vw - menu.offsetWidth - 8));
    const my = Math.max(4, Math.min(y + 10, vh - menu.offsetHeight - 8));
    menuEl.style.left = mx + "px";
    menuEl.style.top = my + "px";
    menu.classList.add("show");
  }

  function isOpen() {
    return Boolean(shadow?.getElementById("menu").classList.contains("show"));
  }

  function hideMenu() {
    if (!isOpen()) return;
    const focused = shadow.activeElement;
    if (focused) {
      focused.blur();
      returnTo?.focus({ preventScroll: true });
    }
    shadow.getElementById("menu").classList.remove("show");
  }

  // Every frame of a page has its own menu. When the user goes to another frame, the one here closes. It must not
  // hand focus back, because that would pull the user out of the frame they went to.
  window.addEventListener("blur", (e) => {
    if (!e.isTrusted || !isOpen()) return;
    shadow.getElementById("menu").classList.remove("show");
  });

  // The whole menu is one Tab stop. Arrow keys move along its buttons.
  function moveInMenu(e) {
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === "Tab") {
      // Focus goes back to where it was. Tab then carries on from there.
      if (e.shiftKey) e.preventDefault();
      return hideMenu();
    }
    const buttons = [...e.currentTarget.children];
    const at = buttons.indexOf(shadow.activeElement);
    const to = { ArrowRight: at + 1, ArrowDown: at + 1, ArrowLeft: at - 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    focusButton(buttons.at(to % buttons.length));
  }

  function focusButton(button) {
    for (const other of button.parentNode.children) other.tabIndex = other === button ? 0 : -1;
    button.focus({ preventScroll: true });
  }

  function showForSelection(x, y) {
    const text = window.getSelection()?.toString().trim();
    if (text) showMenu(x, y, text);
    else hideMenu();
  }

  document.addEventListener("mouseup", (e) => {
    // Web pages can send clicks of their own. Only the user's count.
    if (!enabled || !e.isTrusted || e.button !== 0) return;
    // A click on the menu isn't a new selection. Drawing it again would wipe the "!" on a search that failed.
    if (e.target === menuEl) return;
    setTimeout(() => showForSelection(e.clientX, e.clientY), 10);
  });

  window.addEventListener("keydown", (e) => {
    if (!enabled || !e.isTrusted) return;
    if (e.key === "Escape") {
      // From inside the menu, Escape closes only the menu and not something on the page as well.
      if (e.target === menuEl) e.stopPropagation();
      return hideMenu();
    }
    if (e.target === menuEl || ["Shift", "Control", "Alt", "Meta", "Tab"].includes(e.key)) return;
    if (e.shiftKey && SELECTION_KEYS.includes(e.key)) selecting = true;
    // Typing or moving on makes the menu out of date. Copying doesn't.
    if (selecting || !(e.ctrlKey || e.altKey || e.metaKey)) hideMenu();
  }, true);

  // A selection made with the keyboard is finished when Shift comes up.
  window.addEventListener("keyup", (e) => {
    if (e.key !== "Shift" || !e.isTrusted || !selecting) return;
    selecting = false;
    if (!enabled) return;
    let box = window.getSelection()?.rangeCount && window.getSelection().getRangeAt(0).getBoundingClientRect();
    // Text selected inside a text box has no box of its own.
    if (!box?.width) box = (document.activeElement || document.documentElement).getBoundingClientRect();
    showForSelection(box.left, box.bottom);
  }, true);

  // Tab steps into an open menu, unless the page has its own use for the key, as an editor does.
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Tab" || e.shiftKey || !e.isTrusted || e.defaultPrevented || e.target === menuEl || !isOpen()) return;
    e.preventDefault();
    focusButton(shadow.getElementById("menu").children[0]);
  });

  document.addEventListener("mousedown", (e) => {
    if (!menuEl) return;
    if (!menuEl.contains(e.target)) hideMenu();
  });

  document.addEventListener("scroll", hideMenu, true);

  api.storage.onChanged.addListener((changes, areaName) => {
    if (areaName && areaName !== "sync") return;
    // A long list is saved in parts, as in "customEngines.2".
    const changed = Object.keys(changes).map(key => key.split('.')[0]);
    if (['quickMenu', 'searchAll', 'enabledEngines', 'customEngines', 'engineOrder'].some(key => changed.includes(key))) {
      hideMenu();
      loadConfig().catch(error => console.error('BackgroundSearch settings could not load', error));
    }
  });

  loadConfig().catch(() => {});
})();
