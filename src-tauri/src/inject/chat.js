/*
 * Injected into the remote Google Chat page.
 *
 * This is the Tauri equivalent of electron's src/preload/*.ts. It is injected
 * twice on purpose -- once as an initialization script (document-start, the
 * real mechanism) and again from on_page_load(Finished) as a fallback -- so
 * everything below must be idempotent per document.
 *
 * It is attached to the *webview* rather than to the Chat page, though: Tauri
 * runs an initialization script at document-start on every top-level navigation
 * this window makes, and this window goes a good deal further afield than Chat.
 * So the sections below only define their half of the app. The boot block at
 * the end is what decides how much of it the document in front of us has any
 * business receiving.
 *
 * No bundler and no build step: what is written here is what runs, so it has to
 * be what every supported webview already understands. The floors are WebKitGTK
 * on Ubuntu 24.04, WKWebView on macOS 15 (Safari 18) and evergreen WebView2, so
 * anything through ES2020 -- including `?.` and `??` -- is safe. The code below
 * predates the macOS 15 floor and mostly sticks to ES2015-2018; that is habit,
 * not a constraint.
 */
(function () {
  'use strict';

  if (window.__gchat_init) return;
  window.__gchat_init = true;

  // Main frame only. Tauri injects initialization scripts into the main frame
  // on Linux/macOS, but "Windows: scripts are always added to subframes" -- and
  // none of this (unread counts, link policy, notifications) makes sense inside
  // one of Google's embedded iframes.
  if (window.top !== window.self) return;

  /* ---------------------------------------------------------- where we are */

  // Keep this scope aligned with capabilities/remote-chat.json.
  const CHAT_ORIGINS = ['https://mail.google.com', 'https://chat.google.com'];
  const [gmailOrigin, chatOrigin] = CHAT_ORIGINS;

  function isChatPage() {
    return location.origin === chatOrigin ||
      (location.origin === gmailOrigin &&
        (location.pathname === '/chat' || location.pathname.startsWith('/chat/')));
  }

  /* A document with no origin of its own. The webview's failed-load page is
   * what arrives this way: `location.href` is still the URL that failed, but
   * the document is opaque and `location.origin` reads "null" -- which is also
   * why Tauri refuses every invoke from it, capability or no capability.
   * Whether it really is that page is settled later by the fingerprint in
   * `isWebviewErrorPage`. This only says it is not a page anything else in here
   * has any business touching. */
  const onOpaqueDocument = location.origin === 'null' || !location.origin;

  /* ---------------------------------------------------------------- bridge */

  // Errors here are worth seeing. Swallowing them silently makes an ACL
  // rejection (which is what happens on any origin outside the capability's
  // remote.urls) indistinguishable from "the script never ran". Report the
  // first failure per command, then go quiet so a polling loop cannot spam.
  const reportedFailures = new Set();

  function invoke(command, args) {
    const tauri = window.__TAURI__;
    const invokeFn =
      (tauri && tauri.core && tauri.core.invoke) ||
      (window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke);
    if (!invokeFn) return Promise.reject(new Error('tauri ipc not ready'));

    return invokeFn(command, args || {}).catch((err) => {
      if (!reportedFailures.has(command)) {
        reportedFailures.add(command);
        if (command === 'show_notification') {
          console.error('[gchat] could not send a desktop notification');
        } else {
          console.error(`[gchat] invoke(${command}) failed:`, err);
        }
      }
      throw err;
    });
  }

  const ignore = () => {};

  const log = (level, message) =>
    invoke('page_log', { level, message: String(message) }).catch(ignore);

  /* A URL with nothing identifying left in it.
   *
   * Every URL on this page is one someone is looking at: the fragment names the
   * conversation they have open (`#chat/dm/...`), the query on an attachment
   * link carries a bearer token, and a link they clicked can be anything at
   * all. The origin and the path shape are what a bug report needs -- they say
   * which branch ran -- so keep those and drop the rest. Logs are written to be
   * attached to a public issue; see `redact.rs` for the Rust half of this. */
  function redactUrl(value) {
    if (!value) return '<no url>';
    let url;
    try {
      url = new URL(String(value), location.href);
    } catch (err) {
      // Not a URL at all: whatever it is came from the page, so do not print it.
      return '<unparseable url>';
    }

    let out = url.origin && url.origin !== 'null' ? url.origin : `${url.protocol}//`;
    // The path is dropped, not kept. Every URL this file logs came from the
    // page, so the path is content. This includes links someone clicked and
    // the address the window is on. A real log read `link intercepted:` followed by an employer,
    // a private repository and a pull request number. Chat's own paths are no
    // safer: `/room/<id>` names a conversation as plainly as the fragment
    // does. `redact::foreign_url` in Rust is this same rule; `redact::url`,
    // which keeps the path, is only for URLs the app itself built.
    if (url.pathname && url.pathname !== '/') out += '/<path>';
    if (url.search) out += `?<${url.searchParams ? [...url.searchParams].length : 1} params>`;
    if (url.hash) out += '#<fragment>';
    return out;
  }

  // Ordering against Tauri's own init scripts is not guaranteed, so wait for
  // the IPC internals rather than assuming they are already there.
  function whenReady(callback) {
    if (window.__TAURI_INTERNALS__) return callback();

    let tries = 0;
    const timer = setInterval(() => {
      if (window.__TAURI_INTERNALS__ || ++tries > 100) {
        clearInterval(timer);
        if (window.__TAURI_INTERNALS__) callback();
      }
    }, 50);
  }

  /* --------------------------------------------------------- compact layout */

  const PRESENCE_CONTROLS = 'button, [role="button"], [aria-haspopup="menu"]';
  const PRESENCE_STATES = [
    ['active', /^(?:active|available|attiv[oa]|disponibile)$/i],
    ['busy', /^(?:do not disturb|busy|non disturbare|occupat[oa])$/i],
    ['away', /^(?:away|set as away|idle|assente|imposta come assente|inattiv[oa])$/i],
    ['offline', /^(?:offline|invisible|non in linea|invisibile)$/i]
  ];

  function presenceState(control) {
    for (const label of [
      control.getAttribute('aria-label'),
      control.getAttribute('title'),
      control.textContent
    ]) {
      if (!label) continue;
      const name = label.trim()
        .replace(/^(?:(?:your |chat |availability )?status|stato(?: di disponibilità)?)\s*[:.]\s*/i, '')
        .split(/[.,;\n]/, 1)[0].trim();
      const state = PRESENCE_STATES.find(([, match]) => match.test(name));
      if (state) return state[0];
    }
    return null;
  }

  const CHAT_BRAND_LINK = [
    'a[aria-label="Chat logo" i]', 'a[aria-label="Chat" i]', 'a[aria-label="Google Chat" i]',
    'a[title="Chat" i]', 'a[href="/home"]', 'a[href="https://chat.google.com/home"]',
    'a:has(img[alt="Chat" i], img[src*="/productlogos/chat_"])',
    ':is(a[href="/chat"], a[href^="/chat/"], a[href^="https://mail.google.com/chat/"]):has(img)'
  ].join(', ');

  function paintChatLogo(canvas) {
    const bytes = Uint8Array.from(atob(CHAT_BRAND_IMAGE.split(',')[1]), (value) => value.charCodeAt(0));
    const drawing = canvas.getContext('2d');
    if (!drawing) return Promise.resolve(false);

    function paint(image) {
      canvas.width = image.width;
      canvas.height = image.height;
      drawing.drawImage(image, 0, 0);
      return true;
    }

    function browserImage() {
      return new Promise((resolve) => {
        const image = new Image();
        image.onload = () => resolve(paint(image));
        image.onerror = () => resolve(false);
        image.src = CHAT_BRAND_IMAGE;
      });
    }

    if (typeof createImageBitmap !== 'function') return browserImage();
    return createImageBitmap(new Blob([bytes], { type: 'image/png' })).then((bitmap) => {
      try {
        return paint(bitmap);
      } finally {
        bitmap.close();
      }
    }).catch(browserImage);
  }

  const NEW_CHAT_CONTROL = [
    ':is(button, [role="button"]):not([data-gchat-new-chat]):is(',
    '[aria-label="New chat" i], [title="New chat" i], [data-tooltip="New chat" i],',
    '[aria-label="Nuova chat" i], [title="Nuova chat" i], [data-tooltip="Nuova chat" i])'
  ].join('');

  let originalNewChat = null;

  function findNewChatControl() {
    if (originalNewChat?.isConnected) return originalNewChat;
    originalNewChat = document.querySelector(NEW_CHAT_CONTROL) ||
      Array.from(document.querySelectorAll('button:not([data-gchat-new-chat]), [role="button"]:not([data-gchat-new-chat])'))
        .find((button) => /^(?:New chat|Nuova chat)$/i.test(button.textContent.trim()));
    return originalNewChat;
  }

  let headerActions = null;

  function mountBrandActions(group, toolbar) {
    if (group.parentElement !== toolbar) toolbar.append(group);
  }

  function updateHeaderActions(header) {
    header.setAttribute('data-gchat-account-bar', '');
    const nativeButton = findNewChatControl();

    if (headerActions?.header !== header) {
      headerActions?.group.remove();
      const group = document.createElement('div');
      group.setAttribute('data-gchat-header-actions', '');
      const brand = document.createElement('button');
      brand.type = 'button';
      brand.setAttribute('data-gchat-brand', '');
      brand.setAttribute('aria-label', 'Rocco’s Chat');
      brand.textContent = 'Rocco’s Chat';
      brand.addEventListener('click', goChatHome);
      const canvas = document.createElement('canvas');
      canvas.setAttribute('data-gchat-brand-image', '');
      canvas.setAttribute('aria-hidden', 'true');
      const compose = document.createElement('button');
      compose.type = 'button';
      compose.setAttribute('data-gchat-new-chat', '');
      compose.setAttribute('aria-label', 'New chat');
      compose.title = 'New chat';
      compose.textContent = '+';
      compose.addEventListener('click', () => findNewChatControl()?.click());
      group.append(brand, compose);
      header.prepend(group);
      headerActions = { header, group, compose };
      paintChatLogo(canvas).then((ok) => {
        if (!ok) return;
        brand.textContent = '';
        brand.append(canvas);
      }).catch(ignore);
    }

    const brands = [...header.querySelectorAll(CHAT_BRAND_LINK)];
    const { group } = headerActions;
    // Google's logo slot can be hidden even while the header is visible.
    // The sidebar owns our controls and survives changes to that slot.
    if (conversationToolbar) mountBrandActions(group, conversationToolbar.toolbar);
    else if (group.isConnected === false) header.prepend(group);
    if (conversationToolbar && conversationToolbar.tools.parentElement !== group) {
      group.append(conversationToolbar.tools);
    }
    for (const brand of brands) {
      if (!brand.hasAttribute('data-gchat-original-logo')) brand.setAttribute('data-gchat-original-logo', '');
    }
    headerActions.compose.hidden = !nativeButton;
    if (nativeButton && !nativeButton.hasAttribute('data-gchat-original-new-chat')) {
      nativeButton.setAttribute('data-gchat-original-new-chat', '');
      nativeButton.setAttribute('aria-hidden', 'true');
      nativeButton.tabIndex = -1;
    }
  }

  function trackChatHeader() {
    // Limit presence matching to controls in Google's top bar. Keep the
    // original button, accessible name and popup handling.
    let marked = null;
    let queued = false;
    const observer = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        refresh();
      });
    });

    function clearPresence() {
      if (!marked) return;
      marked.removeAttribute('data-gchat-presence');
      marked.querySelector('[data-gchat-dot]')?.remove();
    }

    function refresh() {
      const header = document.querySelector('#gb') ||
        document.querySelector('[role="banner"]') || document.querySelector('header');
      if (!isChatPage()) {
        clearPresence();
        observer.disconnect();
        return;
      }

      if (!header) return;
      updateHeaderActions(header);
      const controls = Array.from(header.querySelectorAll(PRESENCE_CONTROLS));
      // Avoid matching options inside the popup or unrelated header buttons.
      const candidate = controls.find((button) =>
        button.hasAttribute('aria-haspopup') && !button.closest('[role="menu"], [role="listbox"]') &&
        presenceState(button)
      ) || controls.find((button) => {
        const label = button.getAttribute('aria-label') || '';
        return /^(?:(?:your |chat |availability )?status|stato(?: di disponibilità)?)\s*[:.]/i.test(label) &&
          presenceState(button);
      });

      if (marked && marked !== candidate) clearPresence();
      if (candidate) {
        candidate.setAttribute('data-gchat-presence', presenceState(candidate));
        if (!candidate.querySelector('[data-gchat-dot]')) {
          const dot = document.createElement('span');
          dot.setAttribute('data-gchat-dot', '');
          dot.setAttribute('aria-hidden', 'true');
          candidate.append(dot);
        }
      }
      marked = candidate || null;

      observer.disconnect();
      observer.observe(header, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-label', 'title', 'aria-haspopup']
      });
      // Watch direct replacement of the header without observing the chat feed.
      if (header.parentElement) observer.observe(header.parentElement, { childList: true });
    }

    observer.observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener('resize', refresh, { passive: true });
    refresh();
  }

  const CHAT_LAYOUT = `
    /* Toolbar buttons only. Attachment actions inside a message stay available. */
    :is(#gb, header, [role="banner"])
      :is(button, a, [role="button"], [role="link"]):is(
        [aria-label="Support" i], [title="Support" i], [data-tooltip="Support" i],
        [aria-label="Help" i], [data-tooltip="Help" i], [aria-label="Assistenza" i],
        [aria-label="Google apps" i], [title="Google apps" i], [data-tooltip="Google apps" i],
        [aria-label="App Google" i], [title="App Google" i], [data-tooltip="App Google" i],
        [aria-label="Studio" i], [title="Studio" i], [data-tooltip="Studio" i],
        [aria-label="Google Workspace Studio" i], [title="Google Workspace Studio" i],
        [aria-label="Open Google Drive" i], [data-tooltip="Open Google Drive" i]
      ) {
      display: none !important;
    }

    /* Preserve a way to open the conversations when Google collapses them. */
    @media (min-width: 800px) {
      html:has([data-section-type]) :is(#gb, header, [role="banner"])
        :is(button, [role="button"]):is(
          [aria-label="Main menu" i], [title="Main menu" i], [data-tooltip="Main menu" i],
          [aria-label="Menu principale" i], [title="Menu principale" i]
        ):not([aria-expanded="false"]) {
        display: none !important;
      }
    }

    /* Workspace side panel and its reveal handle. Match the panel by its
       label or by the combination of Calendar and companion apps. */
    :is(aside, div, section, [role="complementary"], [role="toolbar"], [role="tablist"]):is(
      [aria-label="Side panel" i], [aria-label="Google Workspace side panel" i],
      [aria-label="Pannello laterale" i], [aria-label="Pannello laterale di Google Workspace" i]
    ):not(:has([data-section-type], main, [role="main"])),
    :is(aside, [role="complementary"], [role="toolbar"], [role="tablist"], .bAw, .bq9)
      :is([aria-label="Show side panel" i], [aria-label="Hide side panel" i],
          [data-tooltip="Show side panel" i], [data-tooltip="Hide side panel" i]),
    :is(button, [role="button"]):is(
      [aria-label="Show side panel" i], [aria-label="Hide side panel" i],
      [title="Show side panel" i], [title="Hide side panel" i],
      [data-tooltip="Show side panel" i], [data-tooltip="Hide side panel" i],
      [aria-label="Mostra pannello laterale" i], [aria-label="Nascondi pannello laterale" i]
    ),
    :is(aside, [role="complementary"], [role="toolbar"], [role="tablist"], .bAw, .bq9):not(
      :has([data-section-type], main, [role="main"])
    ):has(
      :is([aria-label="Calendar" i], [aria-label="Google Calendar" i], [aria-label="Calendario" i],
        [aria-label="Open Calendar" i], [data-tooltip="Calendar" i], [data-tooltip="Google Calendar" i])
    ):has(
      :is([aria-label="Keep" i], [aria-label="Tasks" i], [aria-label="Google Keep" i],
        [aria-label="Google Tasks" i], [aria-label="Open Keep" i], [aria-label="Open Tasks" i],
        [data-tooltip="Keep" i], [data-tooltip="Tasks" i])
    ) {
      display: none !important;
    }

    [data-gchat-presence="active"] { --gchat-dot-color: #34a853; }
    [data-gchat-presence="busy"] { --gchat-dot-color: #ea4335; }
    [data-gchat-presence="away"] { --gchat-dot-color: #fbbc04; }
    [data-gchat-presence="offline"] { --gchat-dot-color: #9aa0a6; }

    [data-gchat-presence] {
      position: relative !important;
      box-sizing: border-box;
      inline-size: 42px !important;
      min-inline-size: 42px !important;
      max-inline-size: 42px !important;
      block-size: 48px !important;
      align-self: center !important;
      vertical-align: middle !important;
      margin-block: 0 !important;
      background: transparent !important;
      padding: 0 !important;
      border-radius: 50% !important;
      font-size: 0 !important;
    }

    /* Preserve the native popup and accessible name. The dot is our own
       element because Google's button can already use its pseudo-elements. */
    [data-gchat-presence] > :not(
      [data-gchat-dot], [role="menu"], [role="listbox"], [role="dialog"],
      :has([role="menu"], [role="listbox"], [role="dialog"])
    ) {
      opacity: 0 !important;
      pointer-events: none;
    }

    [data-gchat-presence] > [data-gchat-dot] {
      position: absolute !important;
      display: block !important;
      visibility: visible !important;
      opacity: 1 !important;
      inset: 50% auto auto 50% !important;
      transform: translate(-50%, -50%) !important;
      inline-size: 12px !important;
      block-size: 12px !important;
      border-radius: 50% !important;
      background: var(--gchat-dot-color, #9aa0a6) !important;
      box-shadow: 0 0 0 1px color-mix(in srgb, currentColor 45%, transparent);
      z-index: 1;
      pointer-events: none;
    }

    [data-gchat-presence]:hover,
    :is([data-gchat-new-chat], [data-gchat-tool]):hover {
      background: color-mix(in srgb, currentColor 12%, transparent) !important;
    }

    [data-gchat-header-actions] {
      display: inline-flex !important;
      position: relative;
      align-items: center;
      box-sizing: border-box;
      flex: 0 0 auto;
      gap: 4px;
      padding-inline: 8px;
      vertical-align: middle;
      color: var(--gm3-sys-color-on-surface, CanvasText);
    }

    [data-gchat-navigation] > [data-gchat-header-actions] {
      order: -1; flex-wrap: nowrap; gap: 4px; padding: 4px 0;
    }
    body:has([data-gchat-account-button]) [data-gchat-account-bar]:not(:has([data-gchat-search-open], [role="search"]:focus-within)) {
      display: none !important;
    }
    body:has([data-gchat-account-button]) [data-gchat-account-bar][data-gchat-account-open] {
      display: block !important;
      position: fixed !important;
      inset: 50% auto auto 50% !important;
      transform: translate(-50%, -50%);
      width: min(390px, calc(100vw - 32px)) !important;
      min-width: 0 !important;
      background: var(--rail-bg, var(--gm3-sys-color-surface, Canvas)) !important;
      border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
      border-radius: 14px;
      box-shadow: 0 0 0 150vmax rgb(0 0 0 / 48%);
      z-index: 20;
    }
    [data-gchat-account-close] {
      position: absolute;
      inset: 16px auto auto 12px;
      z-index: 1;
      width: 32px;
      height: 32px;
      border: 0;
      border-radius: 6px;
      color: inherit;
      background: transparent;
      cursor: pointer;
      font-size: 19px;
    }
    [data-gchat-account-close][hidden] { display: none !important; }
    [data-gchat-account-button] { order: 6; align-self: flex-start; margin: 4px 10px 10px; cursor: pointer; }
    [data-gchat-sidebar], [data-gchat-sidebar] *, :has(> [data-gchat-sidebar]) { scrollbar-width: none; }
    body:has([data-gchat-find]) :is(#gb,header,[role="banner"]) [role="search"]:has(input[name="q"]):not([data-gchat-search-open]):not(:focus-within) {
      display: none !important;
    }
    [data-gchat-header-actions] [data-gchat-brand] { max-width: 105px; padding: 0; }
    [data-gchat-brand] {
      appearance: none;
      border: 0;
      padding: 0;
      background: transparent;
      color: inherit;
      flex: 1 1 auto;
      min-inline-size: 0;
      inline-size: 105px;
      cursor: pointer;
      font: 600 14px/1 system-ui;
    }

    [data-gchat-original-logo] {
      display: none !important;
    }

    [data-gchat-brand-image] {
      display: block !important;
      inline-size: 100% !important;
      block-size: auto !important;
      pointer-events: none;
    }

    :is([data-gchat-new-chat], [data-gchat-tool]) {
      display: inline-grid !important;
      place-items: center;
      flex: none;
      vertical-align: middle;
      inline-size: 32px;
      block-size: 32px;
      margin: 0;
      padding: 0;
      border: 0;
      border-radius: 9px;
      background: color-mix(in srgb, currentColor 12%, transparent);
      color: inherit;
      font: 400 24px/1 system-ui;
      cursor: pointer;
    }

    :is([data-gchat-new-chat], [data-gchat-tool])[hidden] {
      display: none !important;
    }

    [data-gchat-brand]:focus-visible,
    :is([data-gchat-new-chat], [data-gchat-tool]):focus-visible {
      outline: 2px solid AccentColor;
      outline-offset: -2px;
    }

    /* Leave Google's control mounted so the New chat menu can anchor to it. */
    [data-gchat-original-new-chat] {
      position: absolute !important;
      opacity: 0 !important;
      pointer-events: none !important;
    }

    [data-gchat-sidebar-width] {
      inline-size: var(--gchat-sidebar-width, 224px) !important;
      min-inline-size: 0 !important;
      max-inline-size: var(--gchat-sidebar-width, 224px) !important;
    }

    [data-gchat-sidebar-width="row"] {
      flex-basis: var(--gchat-sidebar-width, 224px) !important;
    }

    [data-gchat-sidebar-resizer] {
      position: fixed !important;
      z-index: 20;
      inline-size: 10px;
      transform: translateX(-50%);
      cursor: col-resize;
      touch-action: none;
      user-select: none;
      color: var(--gm3-sys-color-on-surface, CanvasText);
    }

    body:has([data-gchat-sidebar-resizer]:not([hidden]))
      :is([role="slider"], input[type="range"])[aria-label="Resize side navigation" i] {
      visibility: hidden !important;
    }

    [data-gchat-sidebar-resizer][hidden] { display: none !important; }

    [data-gchat-sidebar-resizer]::before {
      content: '';
      position: absolute;
      inset: 0 auto 0 calc(50% - .5px);
      inline-size: 1px;
      background: color-mix(in srgb, currentColor 19%, transparent);
    }

    [data-gchat-sidebar-resizer]:is(:hover, :focus-visible, [data-dragging])::before {
      inline-size: 2px;
      background: AccentColor;
    }

    [data-gchat-sidebar] {
      display: flex !important;
      flex-direction: column !important;
      --gchat-row-height: 30px;
      --gchat-preview-height: 40px;
      --gchat-divider: color-mix(in srgb, currentColor 14%, transparent);
    }

    /* Keep search and its popup inside Google's flexible header column. */
    @media (min-width: 1000px) {
      :is(#gb, header, [role="banner"]) [role="search"]:has(input[name="q"]) {
        box-sizing: border-box;
        max-inline-size: min(440px, 100%) !important;
        margin-inline: 0 auto !important;
      }
    }

    @media (max-width: 820px) {
      [data-gchat-header-actions] { gap: 2px; padding-inline: 4px; }
      [data-gchat-brand] { inline-size: 64px; }
      [data-gchat-tools] { gap: 2px; }
    }

    /* Sidebar palettes adapted from spicetify-themes/Sleek/color.ini. */
    [data-gchat-finder], [data-gchat-appearance] {
      box-sizing: border-box; width: min(440px, calc(100vw - 32px)); max-height: 80vh;
      padding: 16px; border: 1px solid color-mix(in srgb, CanvasText 20%, Canvas);
      border-radius: 14px; background: Canvas; color: CanvasText; font: 14px/1.45 system-ui;
    }
    :is([data-gchat-finder], [data-gchat-appearance])::backdrop { background: rgb(0 0 0 / 40%); }
    [data-gchat-finder] input, [data-gchat-appearance] textarea { width: 100%; box-sizing: border-box; padding: 8px; font: inherit; }
    [data-gchat-results] { max-height: 50vh; overflow-y: auto; margin-block: 8px; }
    [data-gchat-results] h3 { font: 600 12px system-ui; margin: 12px 6px 4px; }
    [data-gchat-results] button { display: block; width: 100%; text-align: start; overflow-wrap: anywhere; }
    :is([data-gchat-finder], [data-gchat-appearance]) button { font: inherit; color: inherit; background: transparent; padding: 6px 8px; border: 0; border-radius: 6px; cursor: pointer; }
    :is([data-gchat-finder], [data-gchat-appearance]) button:hover { background: color-mix(in srgb, currentColor 12%, transparent); }
    [data-gchat-finder] footer, [data-gchat-appearance] footer { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px; }
    [data-gchat-theme="light"], html[data-gchat-shell="light"] { --rail-bg: #f5f6fa; --rail-text: #242632; --rail-accent: #7898eb; color-scheme: light; }
    [data-gchat-theme="dark"], html[data-gchat-shell="dark"] { --rail-bg: #25272c; --rail-text: #eceef3; --rail-accent: #a7b9f1; }
    [data-gchat-theme="midnight"], html[data-gchat-shell="midnight"] { --rail-bg: #111827; --rail-text: #e4e9f4; --rail-accent: #93c5fd; }
    [data-gchat-theme="system"], html[data-gchat-shell="system"] { --rail-bg: Canvas; --rail-text: CanvasText; --rail-accent: Highlight; color-scheme: light dark; }
    [data-gchat-theme="cherry"], html[data-gchat-shell="cherry"] { --rail-bg: #131c26; --rail-text: #d7d7d7; --rail-accent: #ff84ac; }
    [data-gchat-theme="coral"], html[data-gchat-shell="coral"] { --rail-bg: #131c26; --rail-text: #d7d7d7; --rail-accent: #f88379; }
    [data-gchat-theme="wealthy"], html[data-gchat-shell="wealthy"] { --rail-bg: #202020; --rail-text: #dedede; --rail-accent: #8bc34a; }
    html[data-gchat-shell] { --chat-panel: color-mix(in srgb,var(--rail-bg) 96%,var(--rail-text)); }
    html[data-gchat-shell] :is(body,#gb,header,[role="banner"],main,[role="main"],[data-gchat-finder],[data-gchat-appearance],[role="dialog"],[role="menu"],[role="listbox"]) {
      background-color: var(--rail-bg) !important;
      color: var(--rail-text) !important;
      --gm3-sys-color-background: var(--rail-bg);
      --gm3-sys-color-surface-container: var(--chat-panel);
      --gm3-sys-color-surface-container-low: var(--chat-panel);
      --gm3-sys-color-surface-container-high: color-mix(in srgb,var(--rail-bg) 90%,var(--rail-text));
      --gm3-sys-color-on-surface-variant: var(--rail-text);
      --gm3-sys-color-surface: var(--rail-bg);
      --gm3-sys-color-on-surface: var(--rail-text);
      --gm3-sys-color-primary: var(--rail-accent);
    }
    html[data-gchat-shell] :is([role="search"],[contenteditable="true"][role="textbox"],[role="list"]:has([data-group-type]),[role="listitem"][data-group-type]) {
      background-color: var(--chat-panel) !important; color: var(--rail-text) !important;
    }
    html[data-gchat-shell] [data-gchat-navigation] button[aria-current="page"] {
      background: color-mix(in srgb,var(--rail-accent) 18%,var(--rail-bg)); color: var(--rail-text);
      box-shadow: inset 3px 0 var(--rail-accent);
    }
    [data-gchat-theme] { background-color: var(--rail-bg) !important; color: var(--rail-text) !important; }
    [data-gchat-theme] [data-gchat-navigation] { background-color: var(--rail-bg); }
    [data-gchat-theme] [data-gchat-navigation] button[aria-current="page"] {
      background: var(--rail-accent); color: var(--rail-bg);
    }
    [data-gchat-theme] :focus-visible { outline-color: var(--rail-accent) !important; }
    [data-gchat-appearance-button] { order: 5; align-self: flex-start; margin-inline: 10px; cursor: pointer; }
    [data-gchat-palette-sample] { margin-block: 10px; padding: 12px; border-radius: 8px; }
    [data-gchat-palette-sample] > * { display: block; padding: 5px 8px; }
    [data-gchat-palette-sample] div { background: var(--rail-accent, Highlight); color: var(--rail-bg, HighlightText); border-radius: 6px; }
    [data-gchat-palette-sample] input { margin-top: 6px; }
    [data-gchat-appearance] > input { margin: 8px 0; max-width: 100%; }
    [data-gchat-theme-picker] {
      order: 4; align-self: flex-start; margin: 4px 10px 10px; padding: 4px;
      border: 1px solid var(--gchat-divider); border-radius: 6px;
      background: var(--rail-bg, Canvas); color: var(--rail-text, CanvasText); font: inherit;
      font-size: 12px; cursor: pointer;
    }

    [data-gchat-sidebar][data-gchat-compact] {
      --gchat-row-height: 28px;
    }

    [data-gchat-navigation] {
      position: sticky;
      inset-block-start: 0;
      z-index: 2;
      background: var(--gchat-nav-surface, var(--gm3-sys-color-surface, Canvas));
      padding: 4px 8px 7px;
      display: grid;
      gap: 4px;
      flex: none;
      order: -3;
    }

    [data-gchat-navigation] > div {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 2px;
    }

    [data-gchat-navigation] button {
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      min-block-size: 28px;
      padding: 3px 6px;
      min-inline-size: 0;
      white-space: nowrap;
      cursor: pointer;
    }

    [data-gchat-navigation] button[hidden], [data-gchat-native-shortcuts],
    [data-gchat-tools][hidden], [data-gchat-sidebar] > [data-gchat-tool-section] {
      display: none !important;
    }

    [data-gchat-find] {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      text-align: start;
      min-block-size: 32px !important;
      border: 1px solid var(--gchat-divider) !important;
    }

    [data-gchat-find] kbd {
      font: inherit;
      font-size: 10px;
      opacity: .7;
    }

    [data-gchat-shortcut-actions] > button {
      flex: 1 1 auto;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    [data-gchat-navigation] button:hover, [data-gchat-mode]:hover {
      background: color-mix(in srgb, currentColor 12%, transparent);
    }

    [data-gchat-navigation] button:focus-visible,
    [data-gchat-mode]:focus-visible {
      outline: 2px solid AccentColor;
      outline-offset: -2px;
    }

    [data-gchat-navigation] button[aria-current="page"] {
      background: color-mix(in srgb, AccentColor 24%, transparent);
    }

    [data-gchat-sidebar] > [data-gchat-spaces] { order: -2; }
    [data-gchat-sidebar] > [data-gchat-chats] { order: -1; }


    [data-gchat-sidebar] > :is([data-gchat-spaces], [data-gchat-chats]) {
      border-block-start: 1px solid var(--gchat-divider);
      border-radius: 0 !important;
      margin: 0 !important;
      padding-block: 2px;
      flex-shrink: 0;
    }

    [data-gchat-sidebar] [data-gchat-list-full],
    [data-gchat-sidebar] [data-gchat-list-full] > div:first-child,
    [data-gchat-list-full] div[jsslot][aria-labelledby],
    [data-gchat-list-full] c-wiz[data-world-section-type] {
      block-size: auto !important;
      min-block-size: 0 !important;
      overflow: visible !important;
    }

    [data-gchat-list-full] > [data-gchat-list-panel] {
      translate: 0 var(--gchat-list-offset, 0px);
      z-index: 3 !important;
    }

    [data-gchat-list-full] [role="list"]:has(> [data-group-id]) {
      max-block-size: clamp(140px, 42vh, 360px);
      overflow-y: auto !important;
      scrollbar-width: thin;
    }

    [data-gchat-list-toggle] {
      min-block-size: 29px;
    }

    [data-gchat-section-heading] {
      position: relative !important;
      min-block-size: 28px;
      min-inline-size: 0;
      border-radius: 6px;
      cursor: pointer;
    }

    [data-gchat-section-heading]:hover {
      background-color: color-mix(in srgb, currentColor 7%, transparent);
    }

    [data-gchat-section-heading]:focus-visible {
      outline: 2px solid AccentColor;
      outline-offset: -2px;
    }

    [data-gchat-section-heading] > :not([data-gchat-section-content]) {
      opacity: 0 !important;
    }

    [data-gchat-section-content] {
      position: absolute;
      inset: 0 8px 0 9px;
      display: grid;
      grid-template-columns: 12px minmax(0, 1fr) !important;
      align-items: center;
      column-gap: 9px !important;
      text-align: start;
      pointer-events: none;
    }

    [data-gchat-section-content]::before {
      content: '';
      justify-self: center;
      inline-size: 5px;
      block-size: 5px;
      border: solid currentColor;
      border-width: 0 1.5px 1.5px 0;
      opacity: .7;
      transform: translateX(-1px) rotate(-45deg);
    }

    [data-gchat-section-heading][aria-expanded="true"] > [data-gchat-section-content]::before {
      transform: translateY(-1px) rotate(45deg);
    }

    [data-gchat-section-title] {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
      font: 600 12px/1.2 system-ui, sans-serif;
    }

    [data-gchat-section-count] {
      box-sizing: border-box;
      display: inline-grid !important;
      place-items: center;
      align-self: center;
      inline-size: max-content !important;
      min-inline-size: 19px;
      block-size: 16px;
      border-radius: 8px;
      padding-inline: 5px;
      background: color-mix(in srgb, currentColor 10%, transparent);
      font: 600 10px/1 system-ui, sans-serif;
      font-variant-numeric: tabular-nums;
    }

    [data-gchat-section-count="empty"] { display: none !important; }

    [data-gchat-sidebar] [role="listitem"][data-group-id] {
      min-block-size: var(--gchat-row-height);
    }

    [data-gchat-sidebar] [role="listitem"][data-group-id] [role="link"] {
      border-radius: 7px !important;
      box-sizing: border-box;
      min-block-size: var(--gchat-row-height);
      padding-inline: 4px !important;
    }

    [data-gchat-sidebar]:not([data-gchat-compact]) [data-gchat-row-preview],
    [data-gchat-sidebar]:not([data-gchat-compact]) [data-gchat-row-preview] [role="link"] {
      min-block-size: var(--gchat-preview-height);
    }

    /* Leave the native click target mounted while adjusting its contents. */
    [data-gchat-sidebar] [role="listitem"][data-group-id] [role="link"] > div:first-child {
      padding-inline-start: 4px !important;
    }

    [data-gchat-sidebar] [role="listitem"][data-group-id] [role="link"] > div:first-child > div:first-child > :first-child {
      transform: scale(1.16);
      transform-origin: center;
    }

    [data-gchat-sidebar] [data-gchat-spaces] [role="listitem"][data-group-id] [role="link"] > div:first-child > div:first-child > :first-child {
      transform: scale(1.25);
    }

    [data-gchat-sidebar]:not([data-gchat-compact]) [data-gchat-row-preview] [role="link"] > div:first-child > div:first-child {
      transform: translateY(-7px);
    }

    [data-gchat-sidebar]:not([data-gchat-compact]) [data-gchat-row-preview] [role="link"] > div:first-child > div:first-child > :first-child {
      translate: 0 7px;
    }

    [data-gchat-sidebar] [data-gchat-row-preview] [role="link"],
    [data-gchat-sidebar] [data-gchat-row-time] [role="link"] {
      position: relative !important;
    }

    [data-gchat-sidebar]:not([data-gchat-compact]) [data-gchat-row-time] [role="link"] > div:first-child {
      flex: 1 1 0% !important;
      min-inline-size: 0;
    }

    /* Put the inline time before Google's trailing controls, including when
       the unread dot gives way to the hover actions. */
    [data-gchat-sidebar]:not([data-gchat-compact]) [data-gchat-row-time] [role="link"] > :nth-child(n + 2):not([data-gchat-preview]) {
      order: 1;
    }

    [data-gchat-preview] {
      position: absolute;
      inset: auto 30px 3px 40px;
      display: flex;
      gap: 5px;
      justify-content: space-between;
      color: color-mix(in srgb, currentColor 74%, transparent);
      font: 400 10px/13px system-ui, sans-serif;
      pointer-events: none;
    }

    [data-gchat-row-time] [data-gchat-preview] {
      position: static;
      flex: none;
      align-self: center;
      padding-inline: 5px;
    }

    [data-gchat-preview] > span {
      min-inline-size: 0;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }

    [data-gchat-preview] > time {
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }

    [data-gchat-preview] > [hidden], [data-gchat-compact] [data-gchat-preview] {
      display: none !important;
    }



    [data-gchat-sidebar] [role="listitem"][data-group-id] [role="link"]:hover {
      background-color: color-mix(in srgb, currentColor 8%, transparent);
    }

    [data-gchat-tools] { display: flex; gap: 4px; align-items: center; }
    [data-gchat-tools] button { background: transparent; }
    [data-gchat-tools] button::before { content: ''; width: 18px; height: 18px; }
    [data-gchat-tool="drive"]::before {
      background: conic-gradient(from 28deg, #fbbc04 0 33%, #4285f4 33% 67%, #34a853 67%);
      clip-path: polygon(evenodd, 33% 4%, 66% 4%, 100% 64%, 82% 94%, 18% 94%, 0 64%, 33% 4%, 50% 34%, 33% 64%, 67% 64%, 50% 34%);
    }
    [data-gchat-tool="gemini"]::before {
      background: linear-gradient(135deg, #669df6, #a487ea 60%, #ed9ca0);
      border-radius: 0;
      clip-path: polygon(50% 0, 60% 28%, 72% 40%, 100% 50%, 72% 60%, 60% 72%, 50% 100%, 40% 72%, 28% 60%, 0 50%, 28% 40%, 40% 28%);
    }

    [data-gchat-mode] {
      order: 3;
      flex-shrink: 0;
      background: transparent;
      border: 0;
      border-radius: 6px;
      color: inherit;
      font: inherit;
      font-size: 11px;
      min-block-size: 26px;
      text-align: start;
      padding-inline: 10px;
      cursor: pointer;
    }
  `;

  function installChatLayout() {
    // Chat itself may still be mounting when DOMContentLoaded fires.
    if (!isChatPage() || !document.head || !document.body || document.getElementById('gchat-layout')) return;

    const style = document.createElement('style');
    style.id = 'gchat-layout';
    style.textContent = CHAT_LAYOUT;
    document.head.appendChild(style);
    trackChatHeader();
    document.addEventListener('click', (event) => {
      const row = event.target.closest?.(SIDEBAR_ITEM);
      if (row && event.target.closest('[role="link"]')) rememberConversation(row.getAttribute('data-group-id'));
    }, true);
    document.addEventListener('pointerover', showConversationName, { passive: true });
  }

  /* ------------------------------------------------- unread message counter */
  /* Each sidebar section is a `data-section-type` block: 1 is Direct
   * messages, 2 is Spaces, 10 is Shortcuts. Its header toggle is labelled by
   * two ids -- the section name, then the count -- so the count is found
   * through `aria-labelledby` rather than through Google's generated class
   * names or its English labels. Shortcuts is left out: its count repeats the
   * other two. Read from the signed-in page on 2026-09-24. */

  const UNREAD_SECTIONS = '[data-section-type="1"],[data-section-type="2"]';

  // The layout before that one: a role="group" per section, named by tooltip,
  // with the count right after the heading. Kept for accounts still on it.
  const LEGACY_SECTIONS = [
    'div[data-tooltip="Chat"][role="group"]',
    'div[data-tooltip="Spaces"][role="group"]'
  ].join(',');

  // What the last read found: the sections it added up, and the elements their
  // counts were read from. The watcher below is aimed at these.
  let sections = [];
  let badges = [];

  const SECTION_TOGGLE = '[role="button"][aria-labelledby][aria-controls]';

  function sectionLabelIds(toggle) {
    return toggle?.getAttribute('aria-labelledby')?.trim().split(/\s+/) || [];
  }

  function sectionBadge(section) {
    const ids = sectionLabelIds(section.querySelector(SECTION_TOGGLE));
    return ids.length > 1 ? document.getElementById(ids[ids.length - 1]) : null;
  }

  function legacyBadge(group) {
    const heading = group.querySelector('span[role="heading"]');
    return heading && heading.nextElementSibling;
  }

  function readUnreadCount() {
    sections = [];
    badges = [];
    if (!document.body) return 0;

    let found = document.body.querySelectorAll(UNREAD_SECTIONS);
    let badgeOf = sectionBadge;
    let parse = (badge) => parseInt(badge.textContent, 10);
    if (found.length === 0) {
      found = document.body.querySelectorAll(LEGACY_SECTIONS);
      badgeOf = legacyBadge;
      parse = (badge) => Number(badge.textContent);
    }
    sections = Array.from(found);

    let total = 0;
    for (const section of sections) {
      const badge = badgeOf(section);
      if (!badge) continue;
      badges.push(badge);
      const count = parse(badge);
      if (!isNaN(count)) total += count;
    }
    return total;
  }

  /* Google swaps the favicon between two published variants --
   * "..._no_dot_64px.png" when everything is read and "..._dot_64px.png" when
   * something is not. That is a far more dependable signal than the DOM:
   *
   *  - it survives the window being hidden to the tray, which is this app's
   *    main use case. Chat does not render its navigation while the window is
   *    unmapped, so the selectors below find nothing and the count silently
   *    reads zero -- exactly when the tray is the only thing you can see.
   *  - it does not depend on Google's internal markup staying still.
   *
   * The favicon only says whether there is anything unread, not how many, so
   * both signals are reported: the favicon drives the tray, the count fills in
   * the window title when the DOM is available. */

  function readHasUnread() {
    const icon = document.querySelector('link[rel~="icon" i]');
    const href = (icon && icon.href) || '';
    if (!href) return null; // unknown -- do not overwrite what we last knew
    return /_dot_/.test(href) && !/_no_dot_/.test(href);
  }

  /* When to read. Both signals are watched rather than polled: the favicon
   * through <head>, the count through the part of the sidebar it was last
   * found in. Watching is aimed narrowly on purpose -- an observer on the whole
   * page would be handed every keystroke in the compose box, which is where
   * Chat's main thread is already busiest.
   *
   * Chat removes the sidebar while the window is hidden and rebuilds it on
   * show, and has redrawn its markup before, so a watcher can be left holding
   * a subtree that is no longer in the page. Three things cover that: every
   * read re-aims the watcher, a page with no sidebar is watched for nodes
   * being added (no text changes) until one appears, and a slow rescan runs
   * regardless. See Workarounds.md. */

  const SETTLE_MS = 200; // let a burst of mutations land before reading
  const MIN_GAP_MS = 1000; // and never more than once a second
  const RESCAN_MS = 15000; // the safety net, for whatever the watchers miss
  const MISMATCH_MS = 30000; // see `updateUnread`
  const STATS_MS = 60 * 60 * 1000;

  const CONTENT = { childList: true, subtree: true, characterData: true };

  let readTimer = null;
  let lastRead = 0;

  function scheduleRead() {
    if (readTimer !== null) return;
    const wait = Math.max(SETTLE_MS, lastRead + MIN_GAP_MS - Date.now());
    readTimer = setTimeout(() => {
      readTimer = null;
      updateUnread();
    }, wait);
  }

  // Made by `watchUnread`, so a page that is not Chat never gets them.
  let faviconWatch = null;
  let sidebarWatch = null;
  let watchedHead = null;

  // The smallest element holding every section, starting one level up so that
  // a lone section's siblings are inside it too and a new one arriving is seen.
  function sidebarRoot() {
    if (sections.length === 0) return null;
    let root = sections[0].parentElement || sections[0];
    while (root && !sections.every((section) => root.contains(section))) root = root.parentElement;
    // A container that is the whole page would hear the compose box too.
    if (!root || root === document.body || root === document.documentElement) return null;
    return root;
  }

  // Only ids are remembered. Resolve names and actions against the current sidebar.
  let recentIds = [];
  let recentAccount = '';
  function finderAccount() {
    return location.origin + (location.pathname.match(/\/u\/\d+(?=\/|$)/)?.[0] || '');
  }

  function rememberConversation(id) {
    if (recentAccount !== finderAccount()) recentIds = [];
    recentAccount = finderAccount();
    recentIds = [id, ...recentIds.filter((previous) => previous !== id)].slice(0, 6);
  }

  function openConversationFinder() {
    const root = conversationToolbar?.root;
    if (!root || typeof HTMLDialogElement === 'undefined') return focusSearch();
    if (document.querySelector('[data-gchat-finder][open]')) return true;
    const account = finderAccount();
    if (recentAccount !== account) recentIds = [];
    const dialog = document.createElement('dialog');
    dialog.setAttribute('data-gchat-finder', '');
    dialog.setAttribute('aria-label', 'Find people or spaces');
    const input = document.createElement('input');
    input.type = 'search';
    input.placeholder = 'Find people or spaces';
    input.setAttribute('aria-label', input.placeholder);
    const results = document.createElement('div');
    results.setAttribute('data-gchat-results', '');
    const fullSearch = sidebarButton('Search all Google Chat', () => {
      const query = input.value.trim();
      dialog.close();
      focusSearch(query);
    });
    const close = sidebarButton('Close', () => dialog.close());
    const footer = document.createElement('footer');
    footer.append(fullSearch, close);
    const rows = new Map();
    for (const row of root.querySelectorAll(SIDEBAR_ITEM)) {
      const id = row.getAttribute('data-group-id');
      const link = row.querySelector('[role="link"]');
      const name = row.querySelector('[jsname="ZlM1Wd"]')?.firstElementChild?.lastElementChild?.textContent.trim() ||
        link?.getAttribute('aria-label') || row.getAttribute('aria-label');
      if (!id || !link || !name) continue;
      const group = row.closest('[data-gchat-spaces]') ? 'Spaces' :
        (row.querySelector('a[href*="/room/"]') ? 'Group chats' : row.querySelector('a[href*="/dm/"]') ? 'People' : 'Chats');
      rows.set(id, { id, name, link, group });
    }
    function render() {
      results.replaceChildren();
      const query = input.value.trim().toLocaleLowerCase();
      const grouped = new Map();
      const recent = recentIds.map((id) => rows.get(id)).filter(Boolean);
      if (!query && recent.length) grouped.set('Recent', recent);
      for (const row of rows.values()) {
        if (!row.name.toLocaleLowerCase().includes(query) || (!query && recent.includes(row))) continue;
        if (!grouped.has(row.group)) grouped.set(row.group, []);
        grouped.get(row.group).push(row);
      }
      for (const [label, entries] of grouped) {
        const heading = document.createElement('h3');
        heading.textContent = label;
        results.append(heading);
        for (const { id, name, link } of entries.slice(0, query ? 40 : 6)) {
          results.append(sidebarButton(name, () => {
            dialog.close();
            if (account !== finderAccount() || !link.isConnected) return;
            rememberConversation(id);
            link.click();
          }));
        }
      }
      if (!results.childElementCount) results.textContent = 'No matching conversations in the sidebar.';
    }
    input.addEventListener('input', render);
    dialog.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dialog.close();
        return;
      }
      const choices = [...results.querySelectorAll('button'), fullSearch];
      const index = choices.indexOf(document.activeElement);
      if (event.key === 'Enter' && document.activeElement === input) {
        event.preventDefault();
        choices[0].click();
      } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        const next = event.key === 'ArrowDown' ? index + 1 : (index < 0 ? choices.length - 1 : index - 1);
        choices[(next + choices.length) % choices.length].focus();
      }
    });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.append(input, results, footer);
    document.body.append(dialog);
    render();
    dialog.showModal();
    input.focus();
    return true;
  }

  const SHORTCUTS = [
    { key: 'home', title: 'Home', name: /^(?:Home|Pagina iniziale)$/i },
    { key: 'mentions', title: 'Mentions', name: /^(?:Mentions|Menzioni)(?:\s*\d+.*)?$/i },
    { key: 'starred', title: 'Starred', name: /^(?:Starred|Speciali)$/i },
    { key: 'drafts', title: 'Drafts', name: /^(?:Drafts|Bozze)(?:\s*\d+.*)?$/i }
  ];
  const SHORTCUT_CONTROLS = 'a, button, [role="treeitem"], [role="link"], [role="button"], [role="option"], [role="menuitem"], [tabindex]';

  function nativeShortcutSection() {
    return document.querySelector('[data-section-type="10"]');
  }

  function findChatShortcut(section, shortcut) {
    if (!section) return null;
    const { key, name } = shortcut;
    const linked = section.querySelector(
      'a[href$="/app/' + key + '"], a[href$="/chat/' + key + '"], a[href$="#chat/' + key + '"]'
    );
    if (linked) return linked;
    const controls = section.querySelectorAll(SHORTCUT_CONTROLS);
    for (const control of controls) {
      const labelledBy = (control.getAttribute('aria-labelledby') || '').split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent.trim()).filter(Boolean).join(' ');
      const labels = [control.getAttribute('aria-label'), labelledBy, control.getAttribute('data-tooltip'), control.textContent];
      if (labels.some((label) => label && name.test(label.trim()))) return control;
    }
    // Some releases label only the text inside Google's clickable row.
    for (const label of section.querySelectorAll('span, div')) {
      if (!name.test(label.textContent?.trim() || '')) continue;
      const row = label.closest(SHORTCUT_CONTROLS);
      if (row && row !== section && section.contains(row)) return row;
    }
    return null;
  }

  function goChatHome() {
    if (!isChatPage()) return;
    if (location.hash === '#chat/home' || /\/app\/home\/?$/.test(location.pathname)) return;
    const native = findChatShortcut(nativeShortcutSection(), SHORTCUTS[0]);
    if (native) {
      native.click();
      return;
    }

    // Use the current account and current document. Navigation through
    // WebviewWindow::navigate sends this host through Google's start redirect.
    if (location.origin === CHAT_ORIGINS[0]) {
      if (location.hash !== '#chat/home') location.hash = 'chat/home';
    } else {
      const account = location.pathname.match(/^\/u\/\d+(?=\/|$)/)?.[0] || '';
      const home = account + '/app/home';
      if (location.pathname === home) return;
      const state = history.state;
      history.pushState(state, '', home);
      window.dispatchEvent(new PopStateEvent('popstate', { state }));
    }
  }

  let conversationToolbar = null;
  let compactSidebar = false;
  const appShortcuts = [
    { key: 'drive', title: 'Google Drive', name: /^(?:Google Drive|Drive)$/i },
    { key: 'gemini', title: 'Gemini', name: /^(?:(?:Ask|Chiedi a) )?Gemini$/i }
  ];
  const openedToolSections = new WeakSet();
  const initializedSections = new Map();

  function sidebarButton(label, action) {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = label;
    control.addEventListener('click', action);
    return control;
  }

  const SIDEBAR_DEFAULT_WIDTH = 224;
  const SIDEBAR_MIN_WIDTH = 196;
  const SIDEBAR_MAX_WIDTH = 420;
  const SIDEBAR_WIDTH_KEY = 'gchat.sidebarWidth';
  let sidebarResize = null;

  function savedSidebarWidth() {
    try {
      return Number(window.localStorage.getItem(SIDEBAR_WIDTH_KEY)) || SIDEBAR_DEFAULT_WIDTH;
    } catch {
      return SIDEBAR_DEFAULT_WIDTH;
    }
  }

  function removeSidebarResizer() {
    if (!sidebarResize) return;
    sidebarResize.observer.disconnect();
    window.removeEventListener('resize', sidebarResize.refresh);
    sidebarResize.handle.remove();
    for (const wrapper of sidebarResize.wrappers) wrapper.removeAttribute('data-gchat-sidebar-width');
    sidebarResize = null;
  }

  function installSidebarResizer(shell) {
    if (!shell || sidebarResize?.shell === shell) return;
    removeSidebarResizer();

    // Only the equal-width wrappers belong to the sidebar. A flex basis
    // must apply along the horizontal axis or it also chops off the list.
    const originalWidth = shell.offsetWidth;
    const wrappers = [];
    for (let node = shell; originalWidth > 0 && node?.parentElement && node.offsetWidth === originalWidth; node = node.parentElement) {
      wrappers.push(node);
    }
    if (!wrappers.length) return;
    for (const node of wrappers) {
      const parent = getComputedStyle(node.parentElement);
      const isHorizontal = parent.display.includes('flex') && parent.flexDirection.startsWith('row');
      node.setAttribute('data-gchat-sidebar-width', isHorizontal ? 'row' : '');
    }

    const handle = document.createElement('div');
    handle.setAttribute('data-gchat-sidebar-resizer', '');
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-label', 'Resize sidebar');
    handle.tabIndex = 0;
    document.body.append(handle);
    let preferred = savedSidebarWidth();
    let drag = null;

    function maxWidth() {
      return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, window.innerWidth - 360));
    }

    function refresh() {
      const width = Math.min(maxWidth(), Math.max(SIDEBAR_MIN_WIDTH, Math.round(preferred)));
      document.documentElement.style.setProperty('--gchat-sidebar-width', width + 'px');
      const bounds = shell.getBoundingClientRect();
      handle.hidden = !bounds.width || !bounds.height;
      handle.style.left = bounds.right + 'px';
      handle.style.top = bounds.top + 'px';
      handle.style.height = bounds.height + 'px';
      handle.setAttribute('aria-valuemin', SIDEBAR_MIN_WIDTH);
      handle.setAttribute('aria-valuemax', maxWidth());
      handle.setAttribute('aria-valuenow', width);
      handle.setAttribute('aria-valuetext', width + ' pixels');
      const panel = conversationToolbar?.root.querySelector('[data-gchat-list-full] > [data-gchat-list-panel]');
      if (panel) alignListPanel(panel);
    }

    function save() {
      preferred = Number(handle.getAttribute('aria-valuenow'));
      try { window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(preferred)); } catch {}
    }

    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || drag) return;
      drag = { id: event.pointerId, x: event.clientX, width: Number(handle.getAttribute('aria-valuenow')) };
      handle.setPointerCapture(event.pointerId);
      handle.setAttribute('data-dragging', '');
      event.preventDefault();
    });
    handle.addEventListener('pointermove', (event) => {
      if (event.pointerId !== drag?.id) return;
      preferred = drag.width + event.clientX - drag.x;
      refresh();
    });
    handle.addEventListener('lostpointercapture', (event) => {
      if (event.pointerId !== drag?.id) return;
      drag = null;
      handle.removeAttribute('data-dragging');
      save();
    });
    handle.addEventListener('keydown', (event) => {
      const width = Number(handle.getAttribute('aria-valuenow'));
      const step = event.shiftKey ? 24 : 8;
      const widths = { ArrowLeft: width - step, ArrowRight: width + step, Home: SIDEBAR_MIN_WIDTH, End: maxWidth() };
      if (!Object.hasOwn(widths, event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      preferred = widths[event.key];
      refresh();
      save();
    });
    handle.addEventListener('dblclick', () => {
      preferred = SIDEBAR_DEFAULT_WIDTH;
      refresh();
      save();
    });

    const observer = new ResizeObserver(refresh);
    observer.observe(shell);
    window.addEventListener('resize', refresh, { passive: true });
    sidebarResize = { shell, wrappers, observer, refresh, handle };
    refresh();
  }

  function refreshChatNavigation() {
    if (!isChatPage() || sections.length < 2) {
      removeSidebarResizer();
      return;
    }

    const root = sidebarRoot();
    const direct = sections.find((section) => section.getAttribute?.('data-section-type') === '1');
    const spaces = sections.find((section) => section.getAttribute?.('data-section-type') === '2');
    if (!root || direct?.parentElement !== root || spaces?.parentElement !== root) {
      removeSidebarResizer();
      return;
    }

    installSidebarResizer(root.closest?.('c-wiz[data-ogpc]'));
    if (conversationToolbar?.root !== root || !root.contains(conversationToolbar.toolbar)) {
      if (conversationToolbar) {
        const { tools, toolbar, mode, themePicker, appearance, account } = conversationToolbar;
        for (const control of [tools, toolbar, mode, themePicker, appearance, account]) control.remove();
        document.querySelector('[data-gchat-appearance][open]')?.close();
        document.querySelector('[data-gchat-finder][open]')?.close();
      }
      root.setAttribute('data-gchat-sidebar', '');
      const toolbar = document.createElement('nav');
      toolbar.setAttribute('data-gchat-navigation', '');
      toolbar.setAttribute('aria-label', 'Chat navigation');
      for (let surface = root; surface; surface = surface.parentElement) {
        const color = getComputedStyle(surface).backgroundColor;
        if (color && color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)') {
          toolbar.style.setProperty('--gchat-nav-surface', color);
          break;
        }
      }
      const find = sidebarButton('Find people or spaces', openConversationFinder);
      find.setAttribute('data-gchat-find', '');
      const key = document.createElement('kbd');
      key.textContent = onMac ? '⌘K' : 'Ctrl+K';
      key.setAttribute('aria-hidden', 'true');
      find.append(key);

      const shortcutRow = document.createElement('div');
      shortcutRow.setAttribute('data-gchat-shortcut-actions', '');
      const home = sidebarButton('Home', goChatHome);
      shortcutRow.append(home);
      const shortcutButtons = SHORTCUTS.slice(1).map((shortcut) => {
        const control = sidebarButton(shortcut.title, () => {
          findChatShortcut(nativeShortcutSection(), shortcut)?.click();
        });
        control.hidden = true;
        shortcutRow.append(control);
        return { shortcut, control };
      });

      const tools = document.createElement('div');
      tools.setAttribute('data-gchat-tools', '');
      const appButtons = appShortcuts.map((shortcut) => {
        const entry = { shortcut, target: null };
        const button = sidebarButton('', () => entry.target?.click());
        button.setAttribute('aria-label', shortcut.title);
        button.title = shortcut.title;
        button.setAttribute('data-gchat-tool', shortcut.key);
        tools.append(button);
        return Object.assign(entry, { button });
      });
      const mode = sidebarButton('Compact rows', () => {
        compactSidebar = !compactSidebar;
        updateSidebarControls();
        updateUnread();
      });
      mode.setAttribute('data-gchat-mode', '');
      toolbar.append(find, shortcutRow);
      (headerActions?.group || toolbar).append(tools);
      if (headerActions) mountBrandActions(headerActions.group, toolbar);
      root.prepend(toolbar);
      const themePicker = document.createElement('select');
      themePicker.setAttribute('data-gchat-theme-picker', '');
      themePicker.setAttribute('aria-label', 'Sidebar theme');
      themePicker.title = 'Sidebar theme';
      const themes = ['Default', 'System', 'Light', 'Dark', 'Midnight', 'Cherry', 'Coral', 'Wealthy', 'Custom'];
      for (const name of themes) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = 'Theme · ' + name;
        themePicker.append(option);
      }
      // Accept only literal colors so imported palettes cannot load resources.
      function parsePalette(raw) {
        if (typeof raw !== 'string' || raw.length > 2048) return null;
        try {
          const values = JSON.parse(raw);
          const keys = ['background', 'text', 'accent'];
          if (!values || Object.keys(values).length !== keys.length ||
              !keys.every((key) => typeof values[key] === 'string' && /^#[\da-f]{6}$/i.test(values[key]))) return null;
          return values;
        } catch { return null; }
      }
      let palette;
      try { palette = parsePalette(window.localStorage.getItem('gchat.customPalette')); } catch {}
      function paintPalette(element, values) {
        for (const [key, css] of Object.entries({ background: 'bg', text: 'text', accent: 'accent' })) {
          element.style.setProperty('--rail-' + css, values[key]);
        }
      }
      function openAppearance() {
        const dialog = document.createElement('dialog');
        dialog.setAttribute('data-gchat-appearance', '');
        dialog.setAttribute('aria-label', 'Appearance');
        const preview = document.createElement('section');
        preview.setAttribute('data-gchat-palette-sample', '');
        const message = document.createElement('strong');
        message.textContent = 'Unread conversation';
        const selected = document.createElement('div');
        selected.textContent = 'Selected conversation';
        const composer = document.createElement('input');
        composer.placeholder = 'Write a message';
        composer.readOnly = true;
        composer.setAttribute('aria-label', 'Composer preview');
        preview.append(message, selected, composer);
        const choice = themePicker.cloneNode(true);
        choice.removeAttribute('data-gchat-theme-picker');
        choice.setAttribute('aria-label', 'Preview theme');
        choice.value = themePicker.value;
        const editor = document.createElement('textarea');
        editor.rows = 4;
        editor.setAttribute('aria-label', 'Palette JSON');
        const file = document.createElement('input');
        file.type = 'file';
        file.accept = '.json,application/json';
        file.setAttribute('aria-label', 'Import palette file');
        const note = document.createElement('div');
        note.setAttribute('role', 'status');
        function sample() {
          preview.removeAttribute('style');
          preview.setAttribute('data-gchat-theme', choice.value.toLowerCase());
          if (choice.value === 'Custom' && palette) paintPalette(preview, palette);
          const css = getComputedStyle(preview);
          const colors = {
            background: css.getPropertyValue('--rail-bg').trim(),
            text: css.getPropertyValue('--rail-text').trim(),
            accent: css.getPropertyValue('--rail-accent').trim()
          };
          // Resolve system colors into portable hex before exporting.
          const context = document.createElement('canvas').getContext('2d');
          for (const key of Object.keys(colors)) {
            context.fillStyle = colors[key] || ({background:'Canvas', text:'CanvasText', accent:'Highlight'})[key];
            colors[key] = context.fillStyle;
          }
          editor.value = JSON.stringify(colors, null, 2);
          note.textContent = '';
        }
        function validateEditor() {
          const values = parsePalette(editor.value);
          if (values) {
            choice.value = 'Custom';
            preview.setAttribute('data-gchat-theme', 'custom');
            paintPalette(preview, values);
          }
          note.textContent = values ? '' : 'Use six-digit hex colors for background, text and accent.';
          return values;
        }
        editor.addEventListener('input', validateEditor);
        file.addEventListener('change', async () => {
          const upload = file.files[0];
          if (!upload) return;
          if (upload.size > 2048) { note.textContent = 'Choose a palette smaller than 2 KB.'; return; }
          try { editor.value = await upload.text(); validateEditor(); }
          catch { note.textContent = 'Could not read the file.'; }
        });
        choice.addEventListener('change', sample);
        const footer = document.createElement('footer');
        footer.append(sidebarButton('Export JSON', () => {
          if (!parsePalette(editor.value)) return;
          const link = document.createElement('a');
          link.href = URL.createObjectURL(new Blob([editor.value], { type: 'application/json' }));
          link.download = 'chat-palette.json';
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        }), sidebarButton('Reset', () => { choice.value = 'Default'; sample(); }),
        sidebarButton('Cancel', () => dialog.close()), sidebarButton('Apply', () => {
          const colors = parsePalette(editor.value);
          if (!colors) { validateEditor(); return; }
          if (choice.value === 'Custom') {
            palette = colors;
            try { window.localStorage.setItem('gchat.customPalette', JSON.stringify(colors)); } catch {}
          }
          applyTheme(choice.value);
          try { window.localStorage.setItem('gchat.sidebarTheme', themePicker.value); } catch {}
          dialog.close();
        }));
        dialog.append(choice, preview, editor, file, note, footer);
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
        document.body.append(dialog);
        dialog.showModal();
        sample();
      }
      function applyTheme(name) {
        themePicker.value = themes.includes(name) ? name : 'Default';
        if (themePicker.value === 'Custom' && !palette) themePicker.value = 'Default';
        for (const name of ['--rail-bg', '--rail-text', '--rail-accent']) root.style.removeProperty?.(name);
        const shell = document.documentElement;
        for (const name of ['--rail-bg', '--rail-text', '--rail-accent']) shell.style.removeProperty?.(name);
        if (themePicker.value === 'Custom') {
          paintPalette(root, palette);
          paintPalette(shell, palette);
        }
        if (themePicker.value === 'Default') shell.removeAttribute('data-gchat-shell');
        else shell.setAttribute('data-gchat-shell', themePicker.value.toLowerCase());
        if (themePicker.value === 'Default') root.removeAttribute('data-gchat-theme');
        else root.setAttribute('data-gchat-theme', themePicker.value.toLowerCase());
      }
      let savedTheme;
      try { savedTheme = window.localStorage.getItem('gchat.sidebarTheme'); } catch {}
      applyTheme(savedTheme);
      themePicker.addEventListener('change', () => {
        applyTheme(themePicker.value);
        try { window.localStorage.setItem('gchat.sidebarTheme', themePicker.value); } catch {}
      });
      const appearance = sidebarButton('Appearance…', openAppearance);
      appearance.setAttribute('data-gchat-appearance-button', '');
      const account = sidebarButton('Account & settings', () => {
        const header = headerActions?.header;
        if (!header) return;
        const close = sidebarButton('×', closeAccount);
        close.setAttribute('aria-label', 'Close account controls');
        close.setAttribute('data-gchat-account-close', '');
        function closeAccount() {
          header.removeAttribute('data-gchat-account-open');
          header.removeEventListener('keydown', onEscape);
          close.remove();
          account.setAttribute('aria-expanded', 'false');
          account.focus();
        }
        function onEscape(event) {
          if (event.key === 'Escape' && event.target === close) closeAccount();
        }
        if (header.hasAttribute('data-gchat-account-open')) {
          header.querySelector('[data-gchat-account-close]')?.click();
          return;
        }
        header.setAttribute('data-gchat-account-open', '');
        account.setAttribute('aria-expanded', 'true');
        header.prepend(close);
        header.addEventListener('keydown', onEscape);
        close.focus();
      });
      account.setAttribute('data-gchat-account-button', '');
      account.setAttribute('aria-expanded', 'false');
      root.append(mode, themePicker, appearance, account);
      conversationToolbar = { root, toolbar, home, shortcutButtons, tools, appButtons, mode, themePicker, appearance, account };
      updateSidebarControls();
    }

    // Match keyboard and VoiceOver order to the visible Spaces-first order.
    if ([...root.children].indexOf(spaces) > [...root.children].indexOf(direct)) {
      root.insertBefore(spaces, direct);
    }
    styleConversationSection(spaces, 'spaces');
    styleConversationSection(direct, 'chats');
    refreshListExtent(spaces);
    refreshListExtent(direct);
    refreshConversationPreviews(root);
    const { appButtons, tools } = conversationToolbar;
    for (const entry of appButtons) entry.target = null;
    for (const section of root.children) {
      if (!section.hasAttribute('data-section-type') || section === direct || section === spaces ||
          section.getAttribute('data-section-type') === '10') continue;
      const toggle = section.querySelector(SECTION_TOGGLE);
      const heading = document.getElementById(sectionLabelIds(toggle)[0] || '')?.textContent.trim();
      const toolSection = /^(?:Apps?|Agents?|Agenti|Applicazioni)$/i.test(heading || '');
      if (heading && !toolSection) continue;
      let found = false;
      for (const entry of appButtons) {
        const target = findChatShortcut(section, entry.shortcut);
        if (target) {
          entry.target = target;
          found = true;
        }
      }
      if (!found && toolSection && toggle?.getAttribute('aria-expanded') === 'false' &&
          !openedToolSections.has(section)) {
        openedToolSections.add(section);
        toggle.click();
      }
      section.toggleAttribute('data-gchat-tool-section', found || toolSection);
    }
    for (const { button, target } of appButtons) button.hidden = !target;
    tools.hidden = appButtons.every(({ target }) => !target);
    if (headerActions?.compose.hidden) updateHeaderActions(headerActions.header);
    refreshShortcutButtons(conversationToolbar);
  }

  function updateSidebarControls() {
    const { root, mode } = conversationToolbar;
    root.toggleAttribute('data-gchat-compact', compactSidebar);
    mode.setAttribute('aria-pressed', compactSidebar);
  }

  function styleConversationSection(section, type) {
    section.setAttribute('data-gchat-' + type, '');
    const toggle = section.querySelector(SECTION_TOGGLE);
    if (!toggle?.setAttribute) return;
    const heading = document.getElementById(sectionLabelIds(toggle)[0] || '');
    if (type === 'chats' && heading && /^(?:Direct messages|Messaggi diretti)$/i.test(heading.textContent.trim())) {
      heading.textContent = 'Chats';
    }
    if (heading?.textContent.trim()) updateSectionHeading(toggle, heading, sectionBadge(section));
    if (initializedSections.get(type) === section) return;
    const previous = initializedSections.get(type);
    const previousToggle = previous?.querySelector(SECTION_TOGGLE);
    const shouldExpand = !previousToggle || previousToggle.getAttribute('aria-expanded') !== 'false';
    initializedSections.set(type, section);
    if (shouldExpand && toggle.getAttribute('aria-expanded') === 'false') toggle.click();
  }

  function updateSectionHeading(toggle, heading, badge) {
    // The native button still owns disclosure, keyboard focus and the
    // aria-labelledby text. Draw the label and arrow together, and style
    // Google's existing unread count in its own trailing control.
    let content = toggle.querySelector('[data-gchat-section-content]');
    if (!content) {
      content = document.createElement('span');
      content.setAttribute('data-gchat-section-content', '');
      content.setAttribute('aria-hidden', 'true');
      const title = document.createElement('span');
      title.setAttribute('data-gchat-section-title', '');
      content.append(title);
      toggle.append(content);
      toggle.setAttribute('data-gchat-section-heading', '');
    }
    const title = content.firstElementChild;
    const name = heading.textContent.trim();
    if (title.textContent !== name) title.textContent = name;
    if (badge) {
      badge.setAttribute('data-gchat-section-count', Number.parseInt(badge.textContent, 10) > 0 ? '' : 'empty');
    }
  }

  function refreshListExtent(section) {
    for (const control of section.querySelectorAll('button, [role="button"]')) {
      if (control.closest('[data-group-id]')) continue;
      const label = control.getAttribute('aria-label') || control.textContent.trim();
      if (!/^(?:Show (?:all|fewer)(?: for .+)?|Mostra (?:tutt[ie]|meno)(?: .+)?)$/i.test(label)) continue;
      control.setAttribute('data-gchat-list-toggle', '');
      const expanded = /^(?:Show fewer|Mostra meno)\b/i.test(label);
      section.toggleAttribute('data-gchat-list-full', expanded);
      const panel = section.firstElementChild;
      if (expanded && panel?.contains(control)) alignListPanel(panel);
      else if (panel?.hasAttribute('data-gchat-list-panel')) panel.removeAttribute('data-gchat-list-panel');
      return;
    }
    section.removeAttribute('data-gchat-list-full');
    section.firstElementChild?.removeAttribute('data-gchat-list-panel');
  }

  function alignListPanel(panel) {
    // When Google opens its full list it places the panel above the section.
    // Keep its title and first items below the app's sticky navigation.
    const { root, toolbar } = conversationToolbar;
    const applied = Number(panel.getAttribute('data-gchat-list-panel'));
    const bounds = panel.getBoundingClientRect();
    const naturalTop = bounds.top - applied;
    const top = toolbar.getBoundingClientRect().bottom;
    const bottom = root.getBoundingClientRect().bottom;
    const offset = Math.round(Math.max(top, Math.min(naturalTop, bottom - bounds.height)) - naturalTop);
    if (!panel.hasAttribute('data-gchat-list-panel') || offset !== applied) {
      panel.setAttribute('data-gchat-list-panel', offset);
      panel.style.setProperty('--gchat-list-offset', offset + 'px');
    }
  }

  function refreshShortcutButtons(navigation) {
    const section = nativeShortcutSection();
    const home = findChatShortcut(section, SHORTCUTS[0]);
    const shortcuts = navigation.shortcutButtons.map(({ shortcut, control }) => ({
      control, native: findChatShortcut(section, shortcut)
    }));
    const grouped = !!(home && shortcuts.slice(0, 2).every(({ native }) => native));
    for (const { control, native } of shortcuts) {
      const show = grouped && !!native;
      if (control.hidden === show) control.hidden = !show;
      updateShortcutSelection(control, native);
    }
    updateShortcutSelection(navigation.home, home);
    // Keep Google's section visible if its controls can't all be resolved.
    if (section) {
      if (grouped && !section.hasAttribute('data-gchat-native-shortcuts')) {
        section.setAttribute('data-gchat-native-shortcuts', '');
      } else if (!grouped && section.hasAttribute('data-gchat-native-shortcuts')) {
        section.removeAttribute('data-gchat-native-shortcuts');
      }
    }
  }

  function updateShortcutSelection(control, native) {
    const route = location.hash.startsWith('#chat/') ? location.hash.split('/').pop() : location.pathname.split('/').pop();
    const shortcut = SHORTCUTS.find((item) => item.key === route);
    const active = shortcut ? control.textContent === shortcut.title :
      native?.matches?.('[aria-current="page"], [aria-current="true"], [aria-selected="true"]');
    if (active && !control.hasAttribute('aria-current')) control.setAttribute('aria-current', 'page');
    else if (!active && control.hasAttribute('aria-current')) control.removeAttribute('aria-current');
  }

  // Home and the sidebar share data-group-id and a millisecond timestamp.
  // Read only Google's rendered snippet for that conversation and keep it in
  // this document. The cache is never logged, persisted or sent to Rust.
  const PREVIEW_LIMIT = 200;
  const SNIPPET_ROW = '[role="listitem"][data-group-id][data-display-timestamp]';
  const SNIPPET = '[jsname="JzStRd"]';
  const SIDEBAR_ITEM = ':is([data-gchat-chats], [data-gchat-spaces]) [role="listitem"][data-group-id]';
  const previews = new Map();
  let previewAccount;
  let previewWatch = null;
  let previewLists = new Set();

  function collectRenderedPreviews() {
    const account = location.origin + (location.pathname.match(/\/u\/\d+(?=\/|$)/)?.[0] || '');
    if (previewAccount !== account) {
      recentIds = [];
      recentAccount = account;
      document.querySelector('[data-gchat-finder]')?.close();
      previews.clear();
      previewAccount = account;
    }
    const lists = new Set();
    for (const snippet of document.querySelectorAll(SNIPPET_ROW + ' ' + SNIPPET)) {
      const row = snippet.closest(SNIPPET_ROW);
      if (!row) continue;
      const list = row.closest('[role="list"]');
      if (list) lists.add(list);
      const id = row.getAttribute('data-group-id');
      const timestamp = row.getAttribute('data-display-timestamp');
      const message = snippet.textContent.replace(/\s+/g, ' ').trim().slice(0, 240);
      if (!id || !/^\d{13}$/.test(timestamp) || !message) continue;
      const previous = previews.get(id);
      if (previous && Number(previous.timestamp) > Number(timestamp)) continue;
      previews.delete(id);
      previews.set(id, { timestamp, message });
    }
    if (lists.size !== previewLists.size || [...lists].some((list) => !previewLists.has(list))) {
      if (!previewWatch) previewWatch = new MutationObserver(scheduleRead);
      previewWatch.disconnect();
      for (const list of lists) previewWatch.observe(list, CONTENT);
      previewLists = lists;
    }
    while (previews.size > PREVIEW_LIMIT) previews.delete(previews.keys().next().value);
  }

  const sidebarTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const sidebarDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

  function previewTime(timestamp) {
    if (!/^\d{13}$/.test(timestamp)) return '';
    const date = new Date(Number(timestamp));
    return (date.toDateString() === new Date().toDateString() ? sidebarTime : sidebarDate).format(date);
  }

  function refreshConversationPreviews(root) {
    collectRenderedPreviews();
    const rows = root.querySelectorAll(SIDEBAR_ITEM);
    for (const row of rows) {
      const link = row.querySelector('[role="link"]');
      if (!link) continue;
      const id = row.getAttribute('data-group-id');
      const timestamp = row.getAttribute('data-display-timestamp');
      const cached = previews.get(id);
      const message = cached && (!timestamp || Number(cached.timestamp) >= Number(timestamp)) ? cached.message : '';
      const time = previewTime(timestamp || cached?.timestamp || '');
      row.toggleAttribute('data-gchat-row-preview', !!message);
      row.toggleAttribute('data-gchat-row-time', !message && !!time);
      let preview = link.querySelector('[data-gchat-preview]');
      if (!message && !time) {
        preview?.remove();
        continue;
      }
      if (!preview) {
        preview = document.createElement('span');
        preview.setAttribute('data-gchat-preview', '');
        preview.append(document.createElement('span'), document.createElement('time'));
        link.append(preview);
      }
      const [text, stamp] = preview.children;
      if (text.textContent !== message) text.textContent = message;
      if (stamp.textContent !== time) stamp.textContent = time;
      text.hidden = !message;
      stamp.hidden = !time;
    }
  }

  function showConversationName(event) {
    const row = event.target.closest?.('[data-gchat-sidebar] [role="listitem"][data-group-id], [data-gchat-sidebar] [role="treeitem"]');
    if (!row || row.hasAttribute('title') || row.hasAttribute('data-tooltip')) return;
    const name = row.getAttribute('aria-label') ||
      row.querySelector('[role="link"]')?.getAttribute('aria-label') ||
      row.querySelector('[jsname="ZlM1Wd"]')?.firstElementChild?.lastElementChild?.textContent.trim();
    if (name) row.title = name;
  }

  // Re-aimed after every read, which is cheap and means a sidebar that Chat has
  // rebuilt since is picked up on the next read rather than never. Records
  // dropped by `disconnect` predate the read that just ran, so none is lost.
  function aimWatchers() {
    if (document.head && document.head !== watchedHead) {
      faviconWatch.disconnect();
      faviconWatch.observe(document.head, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['href', 'rel']
      });
      watchedHead = document.head;
    }

    sidebarWatch.disconnect();
    const root = sidebarRoot();
    if (root) sidebarWatch.observe(root, CONTENT);
    // The count can live outside its section: it is found by id.
    for (const badge of badges) {
      if (!root || !root.contains(badge)) sidebarWatch.observe(badge, CONTENT);
    }
    if (!root && document.body) {
      // No sidebar to aim at: wait for one to be added. Nodes only -- text
      // changes are what typing makes, and none of them can add a section.
      sidebarWatch.observe(document.body, { childList: true, subtree: true });
    }
  }

  let lastCount = -1;
  let lastHasUnread = null;
  let mismatchSince = 0; // 0 when the signals agree, Infinity once reported

  // How long a read takes on a page that has been open for hours, which is the
  // number that says whether any of this is worth its complexity.
  let stats = { since: Date.now(), reads: 0, slowest: 0 };

  function updateUnread() {
    const started = Date.now();
    const count = readUnreadCount();
    lastRead = Date.now();
    stats.reads++;
    stats.slowest = Math.max(stats.slowest, lastRead - started);

    refreshChatNavigation();
    aimWatchers();

    let hasUnread = readHasUnread();
    if (hasUnread === null) hasUnread = lastHasUnread === null ? count > 0 : lastHasUnread;

    // The favicon says unread, the window is on screen, yet the sidebar gave
    // no number: the markup has moved again. Say so once, or the dock badge
    // and the title count just quietly stop. Only after thirty seconds of it,
    // so a page still drawing its sidebar does not count.
    if (hasUnread && count === 0 && !document.hidden) {
      if (mismatchSince === 0) {
        mismatchSince = lastRead;
      } else if (mismatchSince !== Infinity && lastRead - mismatchSince >= MISMATCH_MS) {
        log('warn', `unread: favicon shows unread but the sidebar count read 0 (${sections.length} section(s) matched)`);
        mismatchSince = Infinity;
      }
    } else if (mismatchSince !== Infinity) {
      mismatchSince = 0;
    }

    if (count === lastCount && hasUnread === lastHasUnread) return;
    lastCount = count;
    lastHasUnread = hasUnread;

    invoke('set_unread_count', { count, hasUnread }).catch(ignore);
  }

  function rescan() {
    updateUnread();

    const now = Date.now();
    if (now - stats.since < STATS_MS) return;
    const nodes = document.getElementsByTagName ? document.getElementsByTagName('*').length : -1;
    log('info', `unread: ${stats.reads} reads in ${Math.round((now - stats.since) / 60000)} min, ` +
      `slowest ${stats.slowest} ms, page has ${nodes} elements`);
    stats = { since: now, reads: 0, slowest: 0 };
  }

  function watchUnread() {
    faviconWatch = new MutationObserver(scheduleRead);
    sidebarWatch = new MutationObserver(scheduleRead);
    updateUnread();
    setInterval(rescan, RESCAN_MS);

    // A document-start boot has no body yet, so nothing to aim at; and a
    // window coming back from the tray is when Chat redraws the sidebar.
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scheduleRead);
    document.addEventListener('visibilitychange', scheduleRead);
    window.addEventListener('focus', scheduleRead);
  }

  /* ------------------------------------------------------- external links */
  /* Ported from electron src/main/features/externalLinks.ts, which used
   * setWindowOpenHandler. Tauri has no equivalent hook for window.open, so the
   * interception happens here and the policy decision stays in Rust. */

  /* The IPC only answers on the origins named in the app's capability, and
   * Google can leave this window somewhere else entirely: a sign-in hop through
   * a country domain, an external identity provider, one of its own marketing
   * pages after a sign out. There the ACL rejects the hand-off -- and a
   * rejection swallowed after `preventDefault()` is a link that does nothing at
   * all, the "Sign in" link included, which is the only way back and is why
   * someone ends up wiping the profile to log in again.
   *
   * Outside Chat, keep HTTP(S) popups in the current window so sign-in can
   * continue. Inside Chat, the native link policy owns the outcome. */
  function handOff(url) {
    if (!url) return;
    let target;
    try {
      target = new URL(String(url), location.href);
    } catch (err) {
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return;

    if (!isChatPage()) {
      location.href = target.href;
      return;
    }
    invoke('open_external_url', { url: target.href }).catch(ignore);
  }

  function isCrossOrigin(href) {
    try {
      const target = new URL(href, location.href);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
      return target.origin !== location.origin;
    } catch (err) {
      return false;
    }
  }

  /* Which clicks this window takes off the page -- and it is not the same set
   * in both places it runs.
   *
   * On Chat the allow-list is the entire point: someone pastes a Docs link into
   * a conversation and it belongs in their real browser, so every cross-origin
   * click is handed to Rust to be judged.
   *
   * In transit there is no allow-list left to enforce, because
   * `open_external_url` is refused there anyway -- and the page in front of us
   * is an identity provider or a sign-in form, not somewhere colleagues paste
   * links. Taking an ordinary cross-origin click there buys nothing and costs
   * the page its own click handler, which is how a sign-in button that does its
   * work in JavaScript gets broken. What is still worth taking is a link asking
   * for a second window, because wry has no handler to give it one: nothing
   * opens at all, and the link looks dead. `handOff` navigates this window
   * instead, which is where the user was going. */

  const opensNewWindow = (anchor) => anchor.target === '_blank' || anchor.target === '_new';

  const everyForeignLink = (anchor) => opensNewWindow(anchor) || isCrossOrigin(anchor.href);

  function installLinkPolicy(needsHandOff) {
    const nativeOpen = window.open;
    window.open = function (url) {
      if (isChatPage()) log('info', `window.open intercepted: ${redactUrl(url)}`);
      handOff(url);
      // Returning null makes some Google flows throw; hand back an inert stub.
      return {
        closed: false,
        close: ignore,
        focus: ignore,
        blur: ignore,
        postMessage: ignore,
        document: null,
        location: { href: url || '' }
      };
    };
    window.open.__gchat_native = nativeOpen;

    document.addEventListener(
      'click',
      (event) => {
        let anchor = event.target;
        while (anchor && anchor.tagName !== 'A') anchor = anchor.parentElement;
        if (!anchor || !anchor.href) return;

        // Chat's own SPA routing, or a link the page it is on can follow
        // perfectly well without us. Leave it be.
        if (!needsHandOff(anchor)) return;

        event.preventDefault();
        event.stopPropagation();
        if (isChatPage()) log('info', `link intercepted: ${redactUrl(anchor.href)}`);
        // Rust decides whether this opens in the system browser or navigates
        // the main window -- one source of truth for the allow-list.
        handOff(anchor.href);
      },
      true
    );
  }

  /* --------------------------------------------------- keyboard shortcuts */
  /* This used to say that GTK menu accelerators never arrive while focus is in
   * the webview. They do -- the measurement behind that claim used Ctrl+Plus,
   * which had no accelerator registered at all because "Plus" is not a key name
   * muda parses and Tauri drops what it cannot parse. Re-measured: Ctrl+Q, and
   * Ctrl+W and Ctrl+= reach the menu with focus in the page.
   *
   * GTK consumes the accelerator first, so on Linux nothing below fires for a
   * key the menu claims -- one press is still one action, not two.
   *
   * Windows is the other way round: its menu accelerators never reach tao's
   * message loop while the webview has focus, so the menu delivers none of
   * them and this table is what actually runs. Zoom and history are served
   * here. Ctrl+W is not, any more -- `features::accelerators` takes it from
   * WebView2 before the page, because forwarding only works on an origin the
   * capability names and Ctrl+W has to work on the sign-in page too. Measured:
   * with that hook installed the probe page sees Ctrl+= and does not see
   * Ctrl+W. The mapping below stays anyway, as cover for macOS, where nobody
   * has yet checked whether WKWebView lets the menu have the key.
   *
   * Ctrl+F is handled locally (it just focuses an input) and is the one
   * shortcut deliberately not on a menu item, so the page keeps receiving it.
   * The rest are forwarded to Rust, which owns zoom persistence and
   * navigation. */

  const isVisible = (element) =>
    !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);

  const searchInput = () => document.querySelector('input[name="q"]');

  /* Chat collapses its search to a single button, and the input behind it is in
   * the DOM the whole time but hidden -- measured on the signed-in page with
   * the box shut: `input[name="q"]` count 1, `isVisible` false. So the plain
   * lookup below found nothing in precisely the state Ctrl+F is pressed in, and
   * this returned false; on Linux that meant Ctrl+F did nothing, and on Windows
   * it meant WebView2 opened its own find-on-page bar instead. Ctrl+F only ever
   * worked with the box already open, which is when nobody needs it.
   *
   * Expanding it means clicking Chat's own button, and the handle for that is
   * the `[role="search"]` landmark rather than the button's label: there is
   * exactly one landmark, it holds the input, and it holds three buttons of
   * which the first is a *hidden* "Close search" -- so "the visible one" is the
   * rule, and it survives the app being used in a language where the label is
   * not "Search chat". */
  function expandSearch() {
    const region = document.querySelector('[role="search"]');
    if (!region) return false;

    for (const button of region.querySelectorAll('button')) {
      if (isVisible(button)) {
        button.click();
        return true;
      }
    }
    return false;
  }

  /* Expanding is Chat's own animation, so the input is not focusable in the
   * tick that asks for it -- and taking the focus is not optional: Chat closes
   * the box again when nothing is focused inside it, so giving up early looks
   * exactly like the click never landed.
   *
   * The budget is wall-clock, not a count of frames. Counting frames was the
   * first attempt and it was wrong on the machine this was measured on: a
   * VirtualBox guest with no 3D acceleration composites through llvmpipe, the
   * box took about 300 ms to draw, and twenty frames ran out first -- so the
   * search opened, was never focused, and shut again. A frame is not a unit of
   * time on a software-rendered desktop. rAF still does the waiting, because
   * it is the thing that fires when a frame is actually painted; only the
   * stopping condition is a clock. */
  const EXPAND_BUDGET_MS = 1500;

  function focusWhenExpanded(deadline, query) {
    const search = searchInput();
    if (search && isVisible(search)) {
      focusSearchInput(search, query);
      return;
    }
    if (Date.now() < deadline) {
      requestAnimationFrame(() => focusWhenExpanded(deadline, query));
    }
  }

  function focusSearchInput(search, query) {
    search.focus();
    if (query) {
      search.value = query;
      search.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function focusSearch(query = '') {
    const region = searchInput()?.closest?.('[role="search"]');
    if (region) {
      region.setAttribute('data-gchat-search-open', '');
      region.addEventListener('focusin', () => region.removeAttribute('data-gchat-search-open'), { once: true });
    }
    const search = searchInput();
    if (search && isVisible(search)) {
      focusSearchInput(search, query);
      return true;
    }

    if (!expandSearch()) return false;
    focusWhenExpanded(Date.now() + EXPAND_BUDGET_MS, query);
    return true;
  }

  /* History keys differ by platform, as they do on the menu items in
   * `app_menu.rs`. On macOS Option+Left/Right moves the caret a word, and this
   * listener runs in the capture phase -- so claiming them there took word
   * movement away from the composer and went back a conversation instead.
   * macOS gets Safari's keys: Cmd+[ and Cmd+] mean nothing to a text field.
   * `navigator.platform` rather than the user agent, which is spoofed. */
  const onMac = /Mac/.test(navigator.platform);

  function historyShortcutFor(event, key) {
    if (onMac) {
      if (!event.metaKey || event.ctrlKey || event.altKey) return null;
      if (!event.shiftKey && key === '[') return 'back';
      if (!event.shiftKey && key === ']') return 'forward';
      if (event.shiftKey && key === 'h') return 'home';
      return null;
    }

    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (key === 'arrowleft') return 'back';
      if (key === 'arrowright') return 'forward';
      // Alt+Home is declared on the History menu item, and a menu accelerator
      // never arrives while focus is in the webview -- so without this line it
      // is a shortcut the menu advertises and nothing answers.
      if (key === 'home') return 'home';
    }
    return null;
  }

  function shortcutFor(event) {
    const mod = event.ctrlKey || event.metaKey;
    const key = String(event.key).toLowerCase();

    if (mod && !event.altKey && !event.shiftKey) {
      if (key === 'f' || key === 'k') return 'search';
      if (key === '=' || key === '+') return 'zoom-in';
      if (key === '-' || key === '_') return 'zoom-out';
      if (key === '0') return 'zoom-reset';
      if (key === 'w') return 'close-to-tray';
    }
    // Ctrl+Shift+= is how "+" arrives on many layouts.
    if (mod && event.shiftKey && !event.altKey && (key === '+' || key === '=')) return 'zoom-in';

    return historyShortcutFor(event, key);
  }

  function installShortcuts() {
    document.addEventListener(
      'keydown',
      (event) => {
        const action = shortcutFor(event);
        if (!action) return;

        if (action === 'search') {
          // Only swallow the key if there is actually a search box to focus,
          // so Chat's own find-in-page behaviour is not broken when there isn't.
          if (event.key.toLowerCase() === 'k' ? openConversationFinder() : focusSearch()) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }

        event.preventDefault();
        event.stopPropagation();
        invoke('menu_action', { action }).catch(ignore);
      },
      true
    );
  }

  /* ---------------------------------------------------------- image paste */
  /* WebKitGTK leaves images out of the paste event. Measured on Mint 22.3 /
   * WebKitGTK 2.52.6 in the signed-in app, pasting a screenshot: the event
   * fires, but its clipboardData has no types, no items and no files -- while
   * `navigator.clipboard.read()` from inside that same event returns the image
   * as image/png. Text arrives in the event as it should. Chat reads a pasted
   * image from the event and nowhere else, so Ctrl+V did nothing at all.
   *
   * So when a real paste arrives empty, read the clipboard the other way and
   * paste again with the image in hand. Chat accepts the replay although it is
   * not trusted -- measured: it calls preventDefault on it, the image lands in
   * the draft, and it sends.
   *
   * Linux only. The read needs no permission there, because the keypress is
   * the user gesture; WKWebView answers the same read with a "Paste" callout of
   * its own, and neither it nor WebView2 is known to drop images from the
   * event. `navigator.platform` is the real platform -- the user agent is
   * spoofed, this is not. */

  const onLinux = /Linux/.test(navigator.platform);

  async function replayImagePaste(target) {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (!type) continue;

        const blob = await item.getType(type);
        const data = new DataTransfer();
        data.items.add(new File([blob], `image.${type.slice(6).split('+')[0]}`, { type }));

        // The clipboard is read asynchronously, and Chat can re-render the
        // compose box meanwhile; aim at wherever the caret went if so.
        const at = target.isConnected ? target : document.activeElement || document.body;
        const replay = new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true
        });
        const handled = !at.dispatchEvent(replay);
        log('debug', `image paste: replayed ${type}, ${blob.size} bytes, handled=${handled}`);
        return;
      }
    } catch (err) {
      log('warn', `image paste: clipboard unreadable: ${err.name}`);
    }
  }

  function installImagePaste() {
    if (!onLinux || !navigator.clipboard || !navigator.clipboard.read) return;

    document.addEventListener(
      'paste',
      (event) => {
        // Only a real paste with nothing in it. The replay is untrusted, and
        // it carries the image, so it never comes back through here.
        if (!event.isTrusted || !event.clipboardData) return;
        if (event.clipboardData.types.length) return;
        replayImagePaste(event.target);
      },
      true
    );
  }

  /* ------------------------------------------------------ notifications */
  /* Replaces electron src/preload/overrideNotifications.ts.
   *
   * Electron only had to *wrap* window.Notification, because Chromium
   * implements it. None of the three system webviews can be used directly:
   * WebKitGTK denies permission (measured: requestPermission() -> "denied",
   * because Tauri 2.11 cannot handle WebKitWebView::permission-request),
   * WKWebView has no Notification API at all, and WebView2 drops notifications
   * unless the host handles NotificationReceived. So this replaces the API
   * wholesale and forwards to Rust.
   *
   * Reporting "granted" is what makes it work: Chat only ever asks the shim. */

  let notifySeq = 0;
  const liveNotifications = new Map();

  // Notification objects are kept so a click can be dispatched back onto the
  // one Chat created. Chat does not reliably call close(), and this app runs
  // for days, so without a cap the map grows for every message ever received.
  // Anything older than this is far past the point where clicking its
  // notification is possible -- the desktop stopped showing it long ago.
  const MAX_LIVE_NOTIFICATIONS = 50;

  function rememberNotification(notification) {
    liveNotifications.set(notification._id, notification);

    // Ids increment, so anything at or below the cutoff is stale. Only the
    // boundary is checked each time; earlier ones were dropped on their turn.
    const cutoff = notification._id - MAX_LIVE_NOTIFICATIONS;
    if (cutoff > 0) liveNotifications.delete(cutoff);
  }

  // Chat constructs notifications with `new`, so this is a class.
  class GChatNotification {
    constructor(title, options) {
      options = options || {};

      // Underscored because these ride on an object Google's own code holds:
      // the standard Notification interface has no `_id`, and nothing of ours
      // should collide with a field Chat decides to set later.
      this._id = ++notifySeq;
      this._listeners = { click: [], close: [], show: [], error: [] };

      this.title = String(title);
      this.body = options.body || '';
      this.icon = options.icon || '';
      this.tag = options.tag || '';
      this.data = options.data;
      this.onclick = null;
      this.onclose = null;
      this.onshow = null;
      this.onerror = null;

      rememberNotification(this);

      invoke('show_notification', {
        id: this._id,
        title: this.title,
        body: options.body || null
      }).catch(ignore);
    }

    addEventListener(type, handler) {
      if (this._listeners[type] && typeof handler === 'function') {
        this._listeners[type].push(handler);
      }
    }

    removeEventListener(type, handler) {
      const list = this._listeners[type];
      if (!list) return;

      const at = list.indexOf(handler);
      if (at !== -1) list.splice(at, 1);
    }

    close() {
      liveNotifications.delete(this._id);
      this._dispatch('close');
    }

    // Returns how many handlers ran, which is the only way to tell a click that
    // Chat acted on from one that went nowhere.
    _dispatch(type) {
      const event = {
        type,
        target: this,
        currentTarget: this,
        preventDefault: ignore,
        stopPropagation: ignore
      };

      const handlers = [];
      if (typeof this[`on${type}`] === 'function') handlers.push(this[`on${type}`]);
      handlers.push(...(this._listeners[type] || []));

      for (const handler of handlers) {
        try {
          handler.call(this, event);
        } catch {
          console.error('[gchat] notification handler failed');
        }
      }

      return handlers.length;
    }

    static requestPermission(callback) {
      if (typeof callback === 'function') callback('granted');
      return Promise.resolve('granted');
    }
  }

  GChatNotification.permission = 'granted';
  GChatNotification.maxActions = 0;

  function installNotifications() {
    window.Notification = GChatNotification;

    // Chat may deliver notifications through a service worker rather than
    // constructing them directly; route those to the same place.
    const registration = window.ServiceWorkerRegistration;
    if (registration && registration.prototype.showNotification) {
      registration.prototype.showNotification = function (title, options) {
        new GChatNotification(title, options);
        return Promise.resolve();
      };
      registration.prototype.getNotifications = () => Promise.resolve([]);
    }
  }

  // A notification created through the service worker registration has no
  // handler on the object -- the page never sees the click, the worker's own
  // `notificationclick` listener would, and that is out of reach from here. Any
  // Chat link the payload carries is the next best thing. (Measured: what Chat
  // actually sends is a tag of <message id>/<sender id> and no link, so this
  // fallback has nothing to work with -- it stays for the day that changes.)
  const CHAT_LINK = /https:\/\/chat\.google\.com\/[^\s"']+/;
  // Avatars and emoji come from the same host; navigating to one would be worse
  // than doing nothing.
  const IMAGE_LINK = /\.(png|jpe?g|gif|webp|svg|ico)($|[?#])/i;

  function findChatLink(value, depth) {
    if (value === null || value === undefined || depth > 4) return null;

    if (typeof value === 'string') {
      const match = value.match(CHAT_LINK);
      return match && !IMAGE_LINK.test(match[0]) ? match[0] : null;
    }
    if (typeof value !== 'object') return null;

    for (const nested of Object.values(value)) {
      const found = findChatLink(nested, depth + 1);
      if (found) return found;
    }
    return null;
  }

  // Rust reports a click here (Linux only -- macOS/Windows have no such hook).
  // Dispatching on the original object runs Google's own handler, if it has
  // one. Rust raises the window before sending this, because Chat's router does
  // nothing while the page is hidden.
  function listenForActivation() {
    const events = window.__TAURI__ && window.__TAURI__.event;
    if (!events || !events.listen) return;

    events
      .listen('notification-activated', (message) => {
        const notification = liveNotifications.get(message.payload);
        if (!notification || notification._dispatch('click')) return;

        const link = findChatLink(notification.data, 0) || findChatLink(notification.tag, 0);
        if (link) location.assign(link);
      })
      .catch(ignore);
  }

  /* ------------------------------------------------- failed-load error page */
  /* Launch with no network and the window shows whatever the webview shows for
   * a load that failed. On WebKitGTK that is literally
   *
   *     <html><body>Could not connect to server</body></html>
   *
   * with no stylesheet of any kind -- the template is in the shipped
   * libwebkit2gtk-4.1, and that is the whole of it: one unstyled line saying
   * what went wrong, and no way to try again.
   *
   * Electron answers this with `did-fail-load` and a local error page. wry
   * exposes no equivalent hook, so Rust has nothing to hang a replacement on --
   * but the document is ours to rewrite once it is here, and doing it from the
   * page needs no IPC, which matters because the URL that failed may be an
   * origin the ACL rejects.
   *
   * The fingerprint is deliberately narrow. WKWebView leaves the document empty
   * rather than writing a message into it, and WebView2 draws its own styled
   * page; neither matches, and neither is touched. */

  function isWebviewErrorPage() {
    if (!document.body || !document.head) return false;
    // An empty head, and a body holding text and no elements at all. Every real
    // page brings a <title> at the very least. Only ever asked once loading has
    // finished, because a page that is still parsing looks like this too.
    if (document.head.children.length || document.body.children.length) return false;
    return !!String(document.body.textContent).trim();
  }

  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (ch) => ESCAPES[ch]);

  // Google's dark surface colour, as Chat uses in dark mode.
  const ERROR_PAGE_CSS = `
    :root { color-scheme: dark; }
    body { margin: 0; background: #202124; color: #e8eaed;
           font: 15px/1.6 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif; }
    main { box-sizing: border-box; min-height: 100vh; padding: 24px; text-align: center;
           display: flex; flex-direction: column; align-items: center; justify-content: center; }
    h1 { margin: 0 0 12px; font-size: 20px; font-weight: 500; }
    p { margin: 0 0 8px; max-width: 34em; color: #9aa0a6; }
    .reason { font-size: 13px; color: #80868b; word-break: break-word; }
    .retry { margin-top: 20px; padding: 9px 22px; border: 0; border-radius: 4px;
             font: inherit; font-weight: 500; cursor: pointer;
             background: #8ab4f8; color: #202124; }
  `;

  /* Chat's canonical address, which is where the retry aims.
   *
   * With the trailing slash, because that is Google's own spelling: measured,
   * `https://mail.google.com/chat/u/0` answers 302 to `.../0/`. Kept in step
   * with `urls::APP_URL` by a test over there. */
  const CHAT_URL = 'https://mail.google.com/chat/u/0/';

  /* Retrying from inside a failed-load document is harder than it looks, and
   * both of the obvious routes are closed. Measured against a local server
   * brought up only after the load had already failed:
   *
   *  - The page cannot navigate to the URL it is standing in for. An `<a>`
   *    pointing at it, `location.href = location.href` and `location.reload()`
   *    all do nothing whatsoever -- the click lands, the handler runs, and the
   *    page never moves. Any *other* URL navigates immediately.
   *  - The bridge cannot be asked either. Tauri's IPC is injected and present,
   *    but the document has an opaque origin -- `location.origin` is the string
   *    "null" -- and every invoke comes back "Origin header is not a valid
   *    URL". No capability entry changes that; it is rejected before the ACL is
   *    consulted.
   *
   * What is left is a URL spelled differently, and Google gives us one for
   * free: with and without the trailing slash are the same page. So aim at
   * whichever of the two is not the one that failed.
   *
   * The first version of this was an anchor, which had a second problem on top
   * of the first: the opaque origin makes `isCrossOrigin` call every link on
   * this page external, so the interceptor swallowed the click. That
   * interceptor is no longer installed here -- see the boot block -- but an
   * anchor still cannot navigate to the URL it is standing in for, so a button
   * with a handler it remains. */
  function tryAgain() {
    location.href = location.href === CHAT_URL ? CHAT_URL.replace(/\/$/, '') : CHAT_URL;
  }

  function replaceWebviewErrorPage() {
    if (!isWebviewErrorPage()) return false;

    // Keep the webview's own sentence. It is the only thing that says *why* --
    // no route to the host, a name that would not resolve, a certificate -- and
    // that is worth more than a tidier message of our own.
    const reason = String(document.body.textContent).trim();

    // This never arrives from a real error page -- the opaque origin below sees
    // to that -- and it is worth sending anyway: if the fingerprint ever
    // matched something that was not an error page, the bridge would be open
    // and this line would be the only warning that it had.
    log('warn', `load failed, showing the offline page: ${reason}`);

    document.body.innerHTML =
      `<style>${ERROR_PAGE_CSS}</style>` +
      '<main>' +
      '<h1>Google Chat is out of reach</h1>' +
      '<p>Check the network connection. Nothing has been lost; this window ' +
      'picks up where it left off.</p>' +
      `<p class="reason">${escapeHtml(reason)}</p>` +
      '<button class="retry" type="button">Try again</button>' +
      '</main>';

    const button = document.querySelector('button.retry');
    if (button) button.addEventListener('click', tryAgain);

    // Best-effort on top of the button: WebKitGTK backs navigator.onLine with
    // the system's network monitor, so rejoining wifi can retry without anyone
    // clicking. If the event never arrives, the button is still there.
    window.addEventListener('online', tryAgain);
    return true;
  }

  /* ------------------------------------------------------------------ boot */

  function whenLoaded(callback) {
    if (document.readyState === 'complete') callback();
    else window.addEventListener('load', callback);
  }

  // Install Chat integrations only where the capability permits them.
  if (isChatPage()) {
    // Chat itself. All of it.
    installLinkPolicy(everyForeignLink);
    window.addEventListener('gchat-home', goChatHome);
    installShortcuts();
    installImagePaste();
    installNotifications();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', installChatLayout, { once: true });
    } else {
      installChatLayout();
    }

    whenReady(() => {
      log('info', `chat.js attached to ${redactUrl(location.href)}`);
      listenForActivation();
      watchUnread();
    });
  } else if (onOpaqueDocument) {
    // The failed-load page. Rewriting it needs no bridge, which is just as
    // well, because it has none -- and it wants a finished document rather than
    // a ready one, because a page still parsing looks exactly like a page that
    // never arrived.
    whenLoaded(replaceWebviewErrorPage);
  } else {
    /* In transit: a country sign-in domain, an employer's identity provider
     * while the link grant is open, a Google marketing page after a sign out.
     *
     * One thing runs here, and only because the alternative is a dead link.
     * The rest would be this app rearranging a page that is not its own for no
     * gain at all: the shortcuts are swallowed and then refused, the shim
     * promises a notification permission it cannot honour, the unread watcher
     * scrapes a page that has no unread count in it, and the click interceptor
     * takes clicks the page could serve better itself. */
    installLinkPolicy(opensNewWindow);
  }
})();
