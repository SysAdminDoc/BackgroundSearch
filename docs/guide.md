# BackgroundSearch v2.7.1 guide

Start with the [installation steps](../README.md#install-in-a-few-minutes). An offline setup guide is also included in both download ZIPs.

## Choose your engines

Open the toolbar popup and filter the list by name. If you'd like more room, **Open in a tab** at the bottom shows the same settings on a full page. Enabling an engine adds it to the right-click menu and optional Quick Menu. The BG button keeps results in a background tab. Click it to cycle through FG (foreground tab), WIN (new window), then BG again.

Chrome 155 and newer have one more step, BESIDE. It shows the result next to your page in a split view. Search again from that page and the new result takes the place, while the earlier one becomes a normal tab. If the browser can't split the page, the result opens in a background tab.

**Browser default**, at the end of the list, searches with the engine you've chosen in the browser's own settings. If you change it there, this one follows.

Drag an engine row to change its order, or use its arrow buttons. Filtering turns both off until you clear the filter. For named submenus, open **Tab behavior, appearance and site rules**, add a group, then assign engines using the dropdown on each row. Groups affect the right-click menu, not Quick Menu's compact layout.

Address-bar searches (`bs`, a space, then your words) and clipboard search use the first enabled engine. To use another one, choose it next to **Address bar** under **Tab behavior, appearance and site rules**.

Quick Menu displays at most 12 enabled engines. It opens for text you select with the mouse, or with Shift and the arrow keys, including text inside an embedded frame such as a post or a comment box. Press Tab to step into it, the arrow keys to move between engines and Escape to close it. With Search All on, it gets a button for that too. Search All uses every enabled engine, opens results in batches of five and puts them in a tab group where the browser has them. Chrome keeps a closed group in its list of saved groups, and an extension can't remove it from there. If those pile up, turn off **Group Search All Results** under **Tab behavior, appearance and site rules**. Search All uses result tabs even for engines set to WIN or BESIDE.

Got a list of names or part numbers? Turn on **Search Each Selected Line** in the same place. Select 2 to 10 lines, pick one engine, and each line gets its own search. If you select more, the first 10 open and the toolbar button tells you so. Search All still looks up the whole selection as one search.

To add or change a word first, turn on **Edit Before Searching**. The right-click menu gets an **Edit and search** item that opens the side panel with your text in the box. Change it and press Enter.

## Page-aware and POST engines

Use **Add custom engine** and give it a name and an HTTP or HTTPS URL containing `%s`. Prefer HTTPS for remote providers. The optional request-method selector supports POST, with a default form body of `q=%s`.

| Placeholder | Value sent to the selected engine |
| --- | --- |
| `%s` | The selected text, link URL or typed query |
| `%url` | Current page URL |
| `%title` | Current page title |
| `%host` | Current page hostname |

Values are URL-encoded. For example, `https://example.org/search?q=%s&site=%host` sends the query and current hostname to that engine. Use page-aware templates only with providers you trust.

For a custom POST body, export the settings, add a `postParams` string to the relevant custom engine, then import the JSON. Keep its existing ID. A body such as `query=%s&source=%host` sends two fields. The URL editor still requires `%s` in the URL template, including for POST engines.

OpenSearch import supports HTTP(S) descriptors with a GET `Url` of type `text/html` and a `{searchTerms}` placeholder. Descriptors with separate `Param` elements or POST methods need manual setup. The site has to allow the extension's cross-origin request, and import can't get around that.

## Tab rules

A rule set to **To this site** matches the hostname a tab is going to. **From this site** matches the page that opens the tab instead, so links from your feed reader can stay behind wherever they lead. `example.org` matches exactly. `*.example.org` matches subdomains but not the bare domain. A wildcard `*` matches any number of characters and `?` matches one. Regex rules are limited to 256 characters, so keep them to simple anchored expressions.

The quickest way to add a rule is to right-click a tab and choose **Always open this site in front** or **Always open this site in back**. That saves an exact rule for the tab's site, above your other rules. Choosing the other one later replaces it. Chrome has this menu from version 150.

A regex that repeats a group which already repeats, like `(a+)+$`, can take a very long time on some addresses, so Settings won't add or import one. A wildcard rule never has that problem.

The first matching rule wins. An explicit foreground or background rule takes priority over the global toggle and Shift. The default action falls back to the global toggle and current Shift state.

Tabs you open yourself stay in front, even for a site with a background rule. That includes a New Tab page from the + button or Ctrl+T, an address or search you open with Alt+Enter, a bookmark or History entry opened in front, and a tab you duplicate or reopen with Ctrl+Shift+T.

The browser's own pages stay in front as well: Settings, Extensions, History, Downloads, view-source and an extension's options page. In Firefox, about:preferences and about:addons count too.

Links follow the background setting. That means a link on a page that opens its own tab, and a link another app sends to the browser. The one from another app moves behind your current tab once its page starts loading. If that takes more than five seconds, the tab stays where it is.

Some pages open a blank tab and fill in the address a moment later. If you have site rules, the extension waits up to a second for that address before it decides.

## Feature limits

- Browser settings pages and extension stores restrict page scripts. Grant the extension access to the normal sites where you need selection and tab handling. Reload pages after an extension update.
- Search-provider results, accounts and paid access depend on the provider. Presets don't provide subscriptions or bypass restrictions.
- Clipboard search is off until you turn on **Search Clipboard Text** under **Tab behavior, appearance and site rules**. The browser asks for your permission then, on each computer separately. After that, right-click an empty part of a page to find it. It reads only after you request it, and the page has to allow it. Pages served over plain HTTP don't allow it at all. If a clipboard or image search can't open, the toolbar icon shows an exclamation mark and the popup says why.
- Reverse-image search sends a publicly reachable image URL. An image built into the page itself has no address to send. A provider usually can't fetch an image behind your login or a local file URL either.
- In Firefox, Import in the popup opens the settings in a tab first, because Firefox closes the popup when a file window opens.
- Firefox uses an unsigned temporary installation. No permanent signed Firefox package is included.
- Browser sync holds about 100 KB of settings, which is room for several hundred custom engines or rules. If saving fails, the popup keeps your last saved settings and says which list to shorten. There's no local-only fallback. Export a backup before you shorten it.
- Import replaces your settings with the ones in the file. **Add to My Settings** keeps yours and adds the custom engines, groups and site rules you don't have yet, which is handy when someone shares a few engines with you.
- Reset, Import, Add to My Settings and the remove buttons show an Undo button for ten seconds. After that, an exported backup is the way back.
- Site permissions, browser policy or other extensions can affect tab activation. A new-window engine opens a separate browser window.

## Build and verification

Run `python -B build_extension.py` for separate Chrome and Firefox packages. It cleans only the verified `dist` path in this repository. The ZIPs contain a root manifest, runtime files, an offline installation guide and the MIT license.

For the installed Chromium checks, run `npm ci`, `npx playwright install chromium`, then `npm run test:browser`. That lane uses a fresh owned profile with `--headless=new`, blocks outside traffic through a local proxy and preserves screenshots under ignored `test-results/`. It doesn't use your personal browser or clipboard. Provider destinations are verified against browser tab URLs, not live search results.

The optional secondary CRX is built with `node tools/package-crx.mjs`. It's signed with `.keys/BackgroundSearch/BackgroundSearch-selfhost.pem` in your home folder, outside this repository. Keep that file private and stable. Restore it from your private backup for later releases. `--create-key` is only for the first self-hosted package. Replacing the key changes the CRX identity.

See [verification notes](verification.md) for the tested browsers and remaining external checks.
