# BackgroundSearch

![Version](https://img.shields.io/badge/version-v2.7.1-blue) ![License](https://img.shields.io/badge/license-MIT-green) ![Platform](https://img.shields.io/badge/platform-Chrome%20%7C%20Firefox-lightgrey)

<p align="center">
  <a href="https://ko-fi.com/X8K126YVER">
    <img height="42" src="https://storage.ko-fi.com/cdn/kofi2.png?v=3" alt="Buy me a coffee on Ko-fi" />
  </a>
</p>

<p align="center">
  <sub><em>If this project helps you, a coffee helps me keep working on it.</em></sub>
</p>

## What it does

<img src="icon.png" width="224" align="right" alt="BackgroundSearch blue browser and magnifying-glass artwork">

BackgroundSearch opens search results behind the page you're reading. Select text and choose an engine from the right-click menu, or turn on the small Quick Menu beside your selection. You can also decide which sites should open new tabs in the foreground.

[Download for Chrome](https://github.com/SysAdminDoc/BackgroundSearch/releases/download/v2.7.1/BackgroundSearch-v2.7.1-chrome.zip) · [Firefox temporary package](https://github.com/SysAdminDoc/BackgroundSearch/releases/download/v2.7.1/BackgroundSearch-v2.7.1-firefox.zip) · [Setup guide](docs/guide.md)

![Quick Menu beside selected text on a local demonstration page](assets/screenshots/quick-menu.png)

*Quick Menu from the installed extension, shown on a local demo page.*

## Features

Start with Google or choose from 29 presets, including DuckDuckGo, GitHub, YouTube, MDN and Kagi. **Browser default** searches with whatever engine your browser itself is set to use. Only enabled engines appear in search menus.

- The optional Quick Menu puts your chosen engines beside selected text. Results use each engine's background, foreground or new-window setting. Chrome 155 and newer can also show a result beside the page.
- Put several engines in a named right-click submenu. Search All opens results for every enabled engine and puts the result tabs in a group.
- Set a hostname rule for a site that should always open a foreground tab. Rules can be exact names, wildcards or regular expressions.
- Add your own GET or POST engine, import a compatible OpenSearch descriptor, or back up the entire configuration to JSON.

![BackgroundSearch settings with engine choices and tab controls](assets/screenshots/settings-dark.png)

*Installed Chrome extension in a fresh test profile.*

## Install in a few minutes

### Chrome and Chromium

The Chrome package requires **version 116 or newer** of Chrome, Edge, Brave or another Chromium browser.

1. Download and extract the **Chrome ZIP** into a permanent folder.
2. Open `chrome://extensions` and enable **Developer mode**. In Edge, use `edge://extensions`.
3. Click **Load unpacked** and select the extracted folder that contains `manifest.json`.
4. Pin BackgroundSearch, open its settings, and enable the engines you use.

Leave Developer mode on. From version 134, Chrome turns the extension off when Developer mode is off, and it comes back once you switch the mode on again.

Keep that folder in place. To update, export your configuration, replace the files in the same folder with the new Chrome package, then click **Reload** on the extension card. Reload existing web pages so they receive the updated content scripts.

The secondary CRX is intended for compatible self-hosted distribution systems. Use the ZIP for the setup above.

### Firefox

The separate Firefox package requires **Firefox 142 or newer**. Extract it, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, then select its `manifest.json`.

**This is an unsigned temporary add-on. Firefox removes it at restart.** There is no permanent signed Firefox installer in this release. [Mozilla's temporary-installation guide](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/) explains this limitation.

## Useful controls

| Task | Where to find it |
| --- | --- |
| Search from selected text or a link | The page's right-click menu |
| Search without right-clicking | Enable Quick Menu on Selection |
| Open results next to the current tab or at the end | Tab behavior, appearance and site rules |
| Change an engine's result destination | Click its BG, FG or WIN button |
| Always open a site in front or in back | Right-click one of its tabs (Chrome 150 or newer, and Firefox) |
| Search an image URL | Right-click an image and choose a reverse-image provider |
| Search from the address bar | Type `bs`, a space, then the query |
| Look up a query while keeping a page visible | **Side panel** at the bottom of the popup. Firefox shows it as a sidebar |
| Back up settings or restore them | Export and Import in Search Engines |
| Add engines someone shared with you | Add to My Settings in Search Engines |

With YouTube enabled, `bs !yt browser tabs` chooses YouTube. `bs !gh browser tabs` chooses GitHub when enabled. Engine-name prefixes also work. Hold Shift on a normal web page to invert the default foreground/background behavior. An explicit site rule still wins.

Tabs you open yourself stay in front. That covers a New Tab page from the + button or Ctrl+T, an address or search opened with Alt+Enter, a bookmark or History entry opened in front, and a tab you duplicate or reopen with Ctrl+Shift+T. Settings, Extensions, History, Downloads and extension options pages stay in front too.

The background-tab toggle is on initially. Context-menu search is on with Google selected. Quick Menu, Search All and middle-click capture start off.

![BackgroundSearch side panel with local search history](assets/screenshots/sidepanel.png)

*Installed side-panel content at a narrow panel width, with demonstration searches. The browser's surrounding side-panel frame isn't shown.*

## Privacy and permissions

There is no developer-operated search service. Your selected provider receives the query when you search. Providers have their own privacy policies.

Settings use browser sync storage. If browser sync is enabled, its provider may sync those settings between your devices. The extension keeps engine-use timestamps locally and retains up to 50 side-panel searches in the current browser profile. Searches from a private window aren't recorded. **Clear** removes that local side-panel list.

Engine icons come with the extension, so no website is asked for them. Custom templates can send the current page URL, title or hostname to your chosen provider.

The extension requests tab access for tab placement and page templates, navigation events to tell a link's tab from one you opened yourself, and page access for selection and modifier handling. It asks for clipboard access only if you turn on **Search Clipboard Text**, and it never reads the clipboard by itself. [Full privacy details](docs/privacy.md) and [feature limits](docs/guide.md#feature-limits) cover the rest.

## Build and check locally

The extension has no runtime package dependencies. Python 3.11 or newer builds the installable ZIPs, and Node.js 22 or newer runs the runtime checks.

```text
python -B -m unittest discover -s tests -p test_build.py
node --test tests/runtime.test.cjs
python -B build_extension.py
```

The builder validates both manifests, safely replaces its own `dist` directory and writes separate reloadable folders and ZIPs. It doesn't install or launch a browser. See the [verification notes](docs/verification.md) for real-browser checks and explicit limits.

## Support and project materials

[Report a problem](https://github.com/SysAdminDoc/BackgroundSearch/issues) with your browser version and the steps that reproduce it. Remove private URLs and search terms before sharing a configuration file.

The [concept archive](assets/concepts/README.md) holds the original artwork, a source snapshot and earlier screenshot attempts. Released under the MIT license (see [LICENSE](LICENSE)). Search engine names and icons belong to their owners.
