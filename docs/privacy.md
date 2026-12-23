# BackgroundSearch privacy

Applies to BackgroundSearch v2.7.1. Updated December 23, 2026.

BackgroundSearch is a browser extension. It doesn't operate a search server, load remote executable code or send usage reports to its developer. That doesn't make browsing or searching anonymous.

## What is stored

- **Browser sync storage:** feature settings, enabled and custom engines, site rules, groups, theme and result-tab preferences. If you enable browser sync, your browser's provider can sync those settings to your other devices. Custom engine URLs and site-rule patterns are part of those settings.
- **Local extension storage:** engine-use timestamps and up to 50 recent side-panel searches, including the query, engine name and time. These aren't copied into the settings export or sync storage. Old usage timestamps are pruned whenever a new search is recorded, and the popup shows only the past seven days. Searches made from a private window are left out of both.
- The toolbar counter and short-lived tab state are kept in memory and can reset when the extension's background process restarts. If a search can't open, a short note saying why is kept in memory until you open the popup or close the browser. It doesn't include what you searched for. Text you send to the side panel with **Edit and search** also waits in memory until the panel picks it up.
- An exported configuration is a JSON file wherever you choose to save it. Treat private engine URLs and hostname rules in that file as private information.

## What leaves your browser

A search opens the selected provider directly. That provider receives the query, ordinary browser connection information and any cookies its site normally receives. POST engines submit their configured form fields. Reverse-image search sends the image URL to the provider. BackgroundSearch doesn't upload the image itself.

Engine icons come with the extension, so Settings, Quick Menu and the side panel ask no website for them. A custom engine shows the first letter of its name.

Importing an OpenSearch descriptor fetches the URL you enter. The target server receives that request. The extension doesn't bypass a site's cross-origin restrictions.

A custom template may include `%url`, `%title` or `%host`. Those placeholders send information about the current page to the engine you configured when the search path supports them. Check the template before using it on a private page.

When you install it, Firefox lists the kinds of data an extension sends anywhere, and for BackgroundSearch it names three. **Search terms** are what you search for. **Website content** is the text or image address you pick on a page, and the page title when a template uses `%title`. **Browsing activity** is the page address or site name when a template uses `%url` or `%host`. All of it goes to the search engine you chose, only when you search, and none of it goes to the developer.

## Clipboard and page access

The extension has no access to the clipboard until you turn on **Search Clipboard Text** in its settings and your browser asks you to allow it. Turning it off takes the access away again. Clipboard text is requested only after you choose **Search clipboard text**. That text becomes a query sent to the selected engine. It isn't polled or read in the background. Your browser or the active page can block access.

Content scripts observe text selection, Shift state and optional middle-click links on pages where you allow them. Tab access lets the extension read the current tab's URL and title and manage tab placement. It doesn't have the browser-history API permission and doesn't export your browsing history.

## Permissions

**tabs** and **activeTab** support tab management and page-aware search. **webNavigation** tells the extension how a new tab was opened and which address it's headed for, so a link's tab can go to the background, your site rules apply, and a tab you opened yourself stays in front. Nothing from it is saved or sent. Chrome shows no extra prompt for it. Firefox lists it as "Access browser activity during navigation". **contextMenus** adds right-click actions. **search** hands your text to the browser when you use **Browser default**, and the browser sends it to its own default engine. **storage** saves your settings and the local data described above. **scripting** reads your selection when each selected line gets its own search, and the clipboard when you ask for that. **clipboardRead** isn't granted at install. The browser asks for it when you turn on clipboard search. **tabGroups** names the group Search All puts its results in. Chrome lists it as "View and manage your tab groups", and Firefox doesn't list it. Chrome also uses **sidePanel** for the panel. Firefox needs no permission for its sidebar.

## Clear or remove data

Click **Clear** in the side panel to remove its recent-search list. Reset buttons restore their named settings sections. To remove all local extension data, uninstall the extension. Delete exported JSON files separately and manage browser sync through your browser's settings. Your browser's ordinary browsing history is separate from the extension's local list.

[Source and support](https://github.com/SysAdminDoc/BackgroundSearch) · [Installation guide](../README.md#install-in-a-few-minutes)
