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
          console.error(`[gchat] invoke(${command}) failed`);
        }
      }
      throw err;
    });
  }

  const ignore = () => {};

  const logEvent = (event) => invoke('page_log', { event }).catch(ignore);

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
      brand.setAttribute('aria-label', 'Google Chat home');
      const brandLabel = document.createElement('span');
      brandLabel.setAttribute('data-gchat-brand-label', '');
      brandLabel.textContent = 'Chat';
      brand.append(brandLabel);
      addUiIcon(brand, 'chat');
      brand.addEventListener('click', goChatHome);
      const compose = document.createElement('button');
      compose.type = 'button';
      compose.setAttribute('data-gchat-new-chat', '');
      compose.setAttribute('aria-label', 'New chat');
      compose.title = 'New chat';
      compose.textContent = '+';
      compose.addEventListener('click', () => findNewChatControl()?.click());
      group.append(brand, compose);
      header.prepend(group);
      headerActions = { header, group, brandLabel, compose };
    }

    const brands = [...header.querySelectorAll(CHAT_BRAND_LINK)];
    const { group, brandLabel } = headerActions;
    const firstName = profileFirstName(header.querySelector(GOOGLE_PROFILE));
    const label = firstName ? firstName + '’s Chat' : 'Chat';
    if (brandLabel.textContent !== label) brandLabel.textContent = label;
    if (firstName !== reportedFirstName) {
      reportedFirstName = firstName;
      whenReady(() => {
        if (reportedFirstName === firstName && isChatPage()) {
          invoke('set_first_name', { name: firstName }).catch(ignore);
        }
      });
    }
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
      updateProfilePresence(candidate?.getAttribute('data-gchat-presence'));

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
    body:has([data-gchat-account-button]) [data-gchat-account-bar]:not([data-gchat-account-open]):not(:has([data-gchat-search-open], [role="search"]:focus-within)) {
      display: none !important;
    }
    body:has([data-gchat-account-button]) [data-gchat-account-bar][data-gchat-account-open] {
      display:block !important; position:fixed !important; inset:6px auto auto min(50%,calc(100vw - 460px)) !important;
      transform:translateX(-50%);
      width:min(390px,calc(100vw - 12px)) !important; min-width:0 !important;
      background:transparent !important; border:0 !important; box-shadow:none !important;
      visibility:hidden; pointer-events:none; z-index:20;
    }
    [data-gchat-account-open] :is([data-gchat-presence], [data-gchat-google-trigger],
      [aria-label^="Google Account:" i], [aria-label^="Account Google:" i],
      [aria-label="Settings" i], [aria-label="Impostazioni" i]) { opacity:0 !important; }
    [data-gchat-account-open] :is(iframe, [role="menu"], [role="dialog"], [role="listbox"]) {
      visibility:visible; pointer-events:auto;
    }
    [data-gchat-panes] { column-gap: 0 !important; padding-inline-end: 0 !important; }
    [data-gchat-conversation-pane] {
      box-sizing: border-box !important;
      block-size: calc(100dvh - var(--gchat-pane-top, 0px)) !important;
      min-block-size: calc(100dvh - var(--gchat-pane-top, 0px)) !important;
      max-block-size: none !important;
      border-radius: 0 !important;
      margin-block-end: 0 !important;
      margin-inline-end: 0 !important;
      padding-inline-end: 0 !important;
    }
    [data-gchat-following-send] {
      overflow-anchor: none !important;
      scroll-behavior: auto !important;
      scroll-snap-type: y mandatory !important;
    }
    [data-gchat-following-send]::after {
      content: '';
      display: block;
      flex: none;
      block-size: 1px;
      scroll-snap-align: end;
    }
    [data-gchat-conversation-pane] [contenteditable="true"][role="textbox"] {
      background: transparent !important;
    }
    [data-gchat-fill-window] { block-size: calc(100dvh - var(--gchat-content-top)) !important; max-block-size:none !important; }
    html[data-gchat-prefer-grid][data-gchat-home-route]:not([data-gchat-marking-unread])
      :is([role="list"][aria-label="Home" i], [role="list"]:has([data-group-type] [jsname="JzStRd"])):not([data-gchat-sidebar] *) {
      visibility: hidden !important;
    }
    [data-gchat-grid-host] { position:relative; }
    [data-gchat-grid-source] { visibility:hidden; pointer-events:none; }
    [data-gchat-home-grid] {
      position:absolute; inset:0; z-index:1; overflow:auto;
      display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,255px),1fr));
      gap:10px; padding:12px; align-content:start;
      background:var(--chat-panel, var(--gm3-sys-color-surface, Canvas));
    }
    [data-gchat-daily-host] { --gchat-cat-height:clamp(98px,15vh,132px); }
    [data-gchat-daily-host] > [data-gchat-home-grid] {
      inset-block-start:calc(var(--gchat-cat-height) + 10px);
    }
    [data-gchat-daily-cat] {
      position:relative; height:var(--gchat-cat-height); min-height:var(--gchat-cat-height);
      margin:0 12px 10px;
      border:1px solid color-mix(in srgb,currentColor 14%,transparent); border-radius:9px;
      overflow:hidden; background:var(--chat-panel,Canvas); color:inherit;
    }
    [data-gchat-cat-viewport] {
      height:100%; overflow-x:auto; overflow-y:hidden; scrollbar-width:none;
      overscroll-behavior-inline:contain; scroll-behavior:auto !important;
    }
    [data-gchat-cat-track], [data-gchat-cat-group] {
      display:flex; gap:5px; height:100%; width:max-content;
    }
    [data-gchat-cat-track] { position:relative; will-change:transform; }
    [data-gchat-cat-tile] {
      appearance:none; position:relative; isolation:isolate; display:block; overflow:hidden;
      inline-size:calc(var(--gchat-cat-height) * 1.53); block-size:100%; padding:0;
      flex:none; border:0; border-radius:6px; cursor:pointer;
      background:color-mix(in srgb,currentColor 9%,var(--chat-panel,Canvas)); color:inherit;
    }
    [data-gchat-cat-tile] canvas {
      display:block; inline-size:100%; block-size:100%; object-fit:cover; object-position:center 42%;
    }
    [data-gchat-cat-name] {
      position:absolute; inset:auto 0 0; padding:22px 9px 7px;
      text-align:start; font:650 13px/1.2 system-ui,sans-serif; color:#fff;
      background:linear-gradient(transparent,rgb(0 0 0 / 80%)); opacity:0;
      transform:translateY(4px); pointer-events:none;
    }
    [data-gchat-cat-tile]:focus-visible [data-gchat-cat-name] {
      opacity:1; transform:none;
    }
    @media(hover:hover) {
      [data-gchat-cat-tile]:hover [data-gchat-cat-name] { opacity:1; transform:none; }
    }
    [data-gchat-cat-tile][data-gchat-cat-unavailable]::before {
      content:'Photo unavailable'; position:absolute; inset:0; display:grid;
      place-items:center; font:11px system-ui,sans-serif; pointer-events:none;
    }
    [data-gchat-cat-controls] {
      position:absolute; inset:4px 4px auto auto; display:grid; gap:2px;
      padding:2px; border-radius:7px; background:rgb(18 24 33 / 86%); color:#fff;
    }
    @media(hover:hover) {
      [data-gchat-daily-cat]:not(:hover,:focus-within) [data-gchat-cat-controls] {
        opacity:0; pointer-events:none;
      }
    }
    [data-gchat-cat-controls] button {
      appearance:none; border:0; border-radius:5px; background:transparent; color:inherit;
      width:26px; height:26px; padding:0; display:grid; place-items:center; cursor:pointer;
    }
    [data-gchat-cat-controls] button[hidden] { display:none !important; }
    [data-gchat-cat-controls] button:hover { background:color-mix(in srgb,currentColor 13%,transparent); }
    [data-gchat-cat-controls] button:focus-visible, [data-gchat-cat-tile]:focus-visible,
    [data-gchat-cat-viewport]:focus-visible { outline:2px solid AccentColor; outline-offset:-2px; }
    @media(prefers-reduced-motion:no-preference) {
      [data-gchat-cat-name] { transition:opacity 170ms ease-out,transform 170ms ease-out; }
      [data-gchat-cat-tile] canvas { transition:transform 230ms ease-out; }
      [data-gchat-cat-tile]:focus-visible canvas { transform:scale(1.055); }
      @media(hover:hover) {
        [data-gchat-cat-tile]:hover canvas { transform:scale(1.055); }
      }
    }
    [data-gchat-cat-spark] {
      position:fixed; inset:0 auto auto 0; z-index:2147483646;
      width:0; height:0; pointer-events:none; user-select:none;
    }
    [data-gchat-cat-spark] span {
      position:absolute; inset:0 auto auto 0; line-height:1;
      font-family:"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif;
      font-size:var(--spark-size); filter:drop-shadow(0 1px 5px #ff56a66b);
      animation:gchat-cat-spark 520ms cubic-bezier(.15,.55,.3,1) both;
    }
    @keyframes gchat-cat-spark {
      0% { opacity:0; transform:translate(-50%,-50%) scale(.25); }
      16% { opacity:1; }
      75% { opacity:.9; }
      100% { opacity:0; transform:translate(calc(-50% + var(--spark-x)),calc(-50% + var(--spark-y))) rotate(var(--spark-rotation)) scale(.82); }
    }
    [data-gchat-home-grid] > button {
      text-align:start; min-width:0; min-height:84px; padding:11px;
      display:grid; grid-template-columns:40px minmax(0,1fr) auto; gap:4px 9px;
      grid-template-areas:"avatar title time" "avatar preview preview"; align-content:center;
      border:1px solid color-mix(in srgb,currentColor 17%,transparent); border-radius:12px;
      background:color-mix(in srgb,currentColor 5%,transparent); color:inherit; font:inherit; cursor:pointer;
    }
    [data-gchat-home-grid] > button:hover { background:color-mix(in srgb,currentColor 9%,transparent); }
    [data-gchat-grid-avatar] {
      grid-area:avatar; display:grid; place-items:center; overflow:hidden; width:40px; height:40px;
      border-radius:10px; background:color-mix(in srgb,var(--rail-accent,AccentColor) 18%,transparent);
      font-size:14px; font-weight:700;
    }
    [data-gchat-grid-avatar] img { width:100%; height:100%; object-fit:cover; }
    [data-gchat-home-grid] strong {
      grid-area:title; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:13px;
    }
    [data-gchat-grid-preview] {
      grid-area:preview; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2;
      overflow:hidden; opacity:.8; font-size:12px; line-height:1.35; overflow-wrap:anywhere;
    }
    [data-gchat-home-grid] > button > time { grid-area:time; font-size:10px; opacity:.8; white-space:nowrap; }
    [data-gchat-home-grid] > [data-gchat-card-unread] {
      border-color:color-mix(in srgb,var(--rail-accent,AccentColor) 46%,transparent);
      background:color-mix(in srgb,var(--rail-accent,AccentColor) 16%,var(--chat-panel,Canvas));
      box-shadow:inset 3px 0 var(--rail-accent,AccentColor);
    }
    [data-gchat-native-home] [data-gchat-native-unread] [role="link"] {
      border-radius:8px;
      background:color-mix(in srgb,var(--rail-accent,AccentColor) 13%,var(--chat-panel,Canvas)) !important;
      box-shadow:inset 3px 0 var(--rail-accent,AccentColor);
    }
    [data-gchat-card-unread] > time::after { content:' •'; color:var(--rail-accent,AccentColor); }
    [data-gchat-tool] { position:relative; }
    [data-gchat-app-badge] {
      position:absolute; inset-block-start:-2px; inset-inline-end:-3px; min-width:15px; height:15px;
      display:grid; place-items:center; box-sizing:border-box; padding:0 3px; border-radius:10px;
      background:var(--rail-accent,AccentColor); color:var(--rail-bg,Canvas);
      font:700 9px/1 system-ui; pointer-events:none;
    }
    [data-gchat-app-badge][hidden] { display:none !important; }
    [data-gchat-sidebar] :is([data-gchat-spaces],[data-gchat-chats]) [role="listitem"][data-group-id]:not([data-gchat-meeting-source]),
    [data-gchat-sidebar] :is([data-gchat-spaces],[data-gchat-chats]) [role="listitem"][data-group-id] [role="link"] {
      visibility:visible !important; opacity:1 !important; content-visibility:visible !important;
    }
    [data-gchat-home-toolbar] [data-gchat-home-thread] { display: none !important; }
    [data-gchat-views] { display: inline-flex; gap: 2px; margin-inline-start: 8px; }
    [data-gchat-views] button, [data-gchat-section-menu] {
      appearance:none; border:0; color:inherit; background:transparent; border-radius:6px; cursor:pointer;
      min-height:28px; min-width:28px; display:inline-grid; place-items:center;
    }
    [data-gchat-views] button[aria-pressed="true"], [data-gchat-mode][aria-pressed="true"] {
      background:color-mix(in srgb,var(--rail-accent,AccentColor) 25%,transparent);
    }
    [data-gchat-icon] { width:16px; height:16px; flex:none; }
    [data-gchat-mode], [data-gchat-appearance-button], [data-gchat-account-button] {
      display:inline-flex; align-items:center; gap:7px; min-height:28px;
      border:0; border-radius:6px; background:transparent; color:inherit;
    }
    [data-gchat-meet-status] {
      position:fixed; z-index:2147483647; inset-inline-end:16px; inset-block-end:16px;
      padding:10px 14px; border-radius:8px; color:CanvasText; background:Canvas;
      border:1px solid GrayText;
    }
    [data-gchat-meet] { order: 2; border-block-start:1px solid var(--gchat-divider); padding:4px 8px 8px; }
    [data-gchat-sidebar] [data-gchat-meeting-source] { display:none !important; }
    [data-gchat-meet] summary { padding:7px 4px; cursor:pointer; font-weight:600; }
    [data-gchat-meet] button { display:block; width:100%; text-align:start; border:0; color:inherit; background:transparent; padding:7px; cursor:pointer; }
    [data-gchat-meet] button:hover { background:color-mix(in srgb,currentColor 10%,transparent); }
    [data-gchat-section-menu] { margin-inline-start:auto; order:4; }
    [data-gchat-navigation] > [data-gchat-header-actions] { width:100%; display:grid !important; grid-template-columns:minmax(0,1fr) auto auto; }
    [data-gchat-header-actions] [data-gchat-tools] { display:inline-flex; align-items:center; gap:4px; }
    [data-gchat-palette-sample] { margin: 12px 0; border:1px solid color-mix(in srgb,currentColor 18%,transparent); border-radius:10px; padding:10px; }
    [data-gchat-palette-sample] > * { padding:7px; }
    [data-gchat-appearance] details { margin:10px 0; }
    [data-gchat-appearance] details > * { margin-block: 4px; }
    [data-gchat-profile-footer] {
      position:sticky; inset-block-end:0; z-index:20; order:6; flex:none;
      display:flex; align-items:center; gap:4px;
      padding-block:2px 0; padding-inline:0 6px;
      background:var(--rail-bg,var(--gm3-sys-color-surface,Canvas));
      border-block-start:1px solid var(--gchat-divider);
    }
    [data-gchat-profile-footer] button {
      color:inherit; border:0; border-radius:8px; background:transparent; font:inherit; cursor:pointer;
      display:flex; align-items:center; gap:9px; text-align:start; padding:7px 8px; width:100%;
    }
    [data-gchat-profile-footer] > [data-gchat-account-button] {
      min-height:30px; min-width:0; flex:1; margin:0; padding:3px 7px; gap:7px; font-size:12px; line-height:1.2;
    }
    [data-gchat-profile-unread] {
      display:flex; align-items:center; gap:3px; flex:none; padding-inline:4px 1px;
      color:inherit; font-size:11px; line-height:1; white-space:nowrap;
    }
    [data-gchat-profile-unread] > button {
      width:26px; height:26px; display:grid; place-items:center; padding:0;
    }
    [data-gchat-profile-unread] > button:disabled { opacity:.55; cursor:progress; }
    [data-gchat-profile-unread][data-gchat-unread-fade] { animation:gchat-unread-fade 170ms ease-out forwards; }
    @keyframes gchat-unread-fade { to { opacity:0; } }
    @media(prefers-reduced-motion:reduce) {
      [data-gchat-profile-unread][data-gchat-unread-fade] { animation-duration:1ms; }
    }
    [data-gchat-profile-unread][hidden], [data-gchat-native-color] { display:none !important; }
    [data-gchat-profile-name] { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    [data-gchat-account-button] > [data-gchat-icon] {
      margin-inline-start:auto; width:15px; height:15px; flex:none;
    }
    [data-gchat-account-button][aria-expanded="true"] > [data-gchat-icon] { transform:rotate(180deg); }
    [data-gchat-profile-footer] { --gchat-profile-dot:#929aa5; }
    [data-gchat-profile-presence="active"] { --gchat-profile-dot:#39ba72; }
    [data-gchat-profile-presence="busy"] { --gchat-profile-dot:#fa7373; }
    [data-gchat-profile-presence="away"] { --gchat-profile-dot:#f5ae45; }
    [data-gchat-profile-dot] {
      width:8px; height:8px; flex:none; border-radius:50%; background:var(--gchat-profile-dot);
      box-shadow:0 0 0 1px color-mix(in srgb,currentColor 28%,transparent);
    }
    [data-gchat-profile-menu] > button { padding:5px 7px; font-size:12px; min-height:28px; }
    [data-gchat-profile-menu] [data-gchat-profile-dot] { margin-inline:4px; }
    [data-gchat-profile-footer] button:is(:hover,[aria-expanded="true"]) {
      background:color-mix(in srgb,currentColor 10%,transparent);
    }
    [data-gchat-profile-avatar] {
      display:grid; place-items:center; overflow:hidden; width:22px; height:22px; flex:none; border-radius:50%;
      background:color-mix(in srgb,var(--rail-accent,AccentColor) 22%,Canvas); font-size:12px;
    }
    [data-gchat-profile-avatar] img { width:100%; height:100%; object-fit:cover; }
    [data-gchat-profile-menu] {
      position:absolute; inset:auto 8px calc(100% + 6px); padding:6px;
      background:color-mix(in srgb,var(--rail-bg,Canvas) 94%,currentColor);
      border:1px solid color-mix(in srgb,currentColor 24%,transparent); border-radius:11px;
      box-shadow:0 12px 30px rgb(0 0 0 / 32%);
    }
    @media(prefers-reduced-motion:no-preference) {
      [data-gchat-profile-menu]:not([hidden]) { animation:gchat-profile-in 130ms ease-out; }
      @keyframes gchat-profile-in {
        from { opacity:0; transform:translateY(3px); }
      }
    }
    [data-gchat-profile-menu][hidden], [data-gchat-settings-pane][hidden] { display:none !important; }
    dialog[data-gchat-appearance] { width:min(660px,calc(100vw - 32px)); padding:0; overflow:hidden; }
    [data-gchat-settings-heading] {
      margin:0; padding:15px 17px; border-bottom:1px solid color-mix(in srgb,currentColor 15%,transparent);
      font-size:16px; font-weight:650;
    }
    [data-gchat-settings-body] { display:grid; grid-template-columns:125px minmax(0,1fr); min-height:300px; max-height:58vh; }
    [data-gchat-settings-tabs] { padding:8px; border-inline-end:1px solid color-mix(in srgb,currentColor 15%,transparent); }
    [data-gchat-settings-tabs] button {
      display:flex; gap:6px; align-items:center; width:100%; text-align:start; white-space:nowrap;
    }
    [data-gchat-settings-tabs] [aria-selected="true"],
    [data-gchat-themes] [aria-pressed="true"] { background:color-mix(in srgb,var(--rail-accent,AccentColor) 19%,transparent); }
    [data-gchat-settings-pane] { padding:13px 15px; overflow:auto; min-width:0; }
    [data-gchat-settings-pane] h3 { margin:0 0 10px; font-size:17px; }
    [data-gchat-themes] { display:grid; grid-template-columns:repeat(auto-fit,minmax(74px,1fr)); gap:5px; }
    [data-gchat-themes] button { border:1px solid color-mix(in srgb,currentColor 18%,transparent); }
    [data-gchat-swatch] {
      display:block; height:14px; margin-block-end:3px; border-radius:4px;
      background:linear-gradient(to right,var(--swatch-bg) 72%,var(--swatch-accent) 72%);
    }
    [data-gchat-appearance] > footer { padding:9px 13px; border-top:1px solid color-mix(in srgb,currentColor 15%,transparent); }
    [data-gchat-appearance] > footer button:first-child { margin-inline-end:auto; }
    [data-gchat-appearance] > footer button:last-child { background:var(--rail-accent,AccentColor); color:var(--rail-bg,Canvas); }
    [data-gchat-settings-pane] label:not([hidden]) {
      display:flex; justify-content:space-between; align-items:center; gap:6px;
      padding:10px 0; border-bottom:1px solid color-mix(in srgb,currentColor 15%,transparent);
    }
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
      display: flex;
      align-items: center;
      gap: 8px;
    }

    [data-gchat-original-logo] {
      display: none !important;
    }

    [data-gchat-brand-label] {
      min-inline-size: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    [data-gchat-brand] > [data-gchat-icon] { width:20px; height:20px; color:var(--rail-accent,AccentColor); }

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
    html[data-gchat-shell] :is(body,#gb,header,[role="banner"],main,[role="main"],[data-gchat-finder],[data-gchat-appearance],[role="dialog"],[role="menu"],[role="listbox"]):not([data-gchat-account-open]) {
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
    html[data-gchat-shell] :is([role="search"],[role="list"]:has([data-group-type]),[role="listitem"][data-group-type]) {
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
      background: transparent !important;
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

    [data-gchat-sidebar] > :is([data-gchat-spaces], [data-gchat-chats]) > div:first-child {
      background-color: transparent !important;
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

    [data-gchat-section-header-row] {
      display:grid !important; grid-template-columns:minmax(0,1fr) 24px; gap:5px;
      align-items:center; min-width:0; padding-inline:5px;
    }

    [data-gchat-section-content]::after {
      content:''; block-size:1px; min-inline-size:0;
      background:color-mix(in srgb,currentColor 24%,transparent);
    }

    [data-gchat-section-header-row] > [data-gchat-section-heading] { width:100%; min-width:0; }
    [data-gchat-section-header-row] > [data-gchat-section-menu] {
      margin:0; order:0; min-width:24px; min-height:24px;
      background:color-mix(in srgb,currentColor 8%,transparent);
    }
    [data-gchat-section-header-row] > :not([data-gchat-section-heading], [data-gchat-section-menu]) {
      position:absolute !important; clip-path:inset(50%); pointer-events:none;
    }

    [data-gchat-section-content] {
      position:absolute; inset:0;
      display:grid; grid-template-columns:auto minmax(0,1fr); align-items:center; column-gap:8px;
      padding-inline-start:5px;
      pointer-events:none;
    }
    [data-gchat-section-title] {
      display:flex; align-items:center; gap:5px;
      white-space:nowrap; font:600 12px/1.2 system-ui,sans-serif;
    }
    [data-gchat-section-title][data-gchat-count]::after {
      content:attr(data-gchat-count); border-radius:8px; padding:2px 4px;
      background:color-mix(in srgb,currentColor 10%,transparent);
      font:600 10px/1 system-ui,sans-serif;
    }
    [data-gchat-section-count] { position:absolute !important; clip-path:inset(50%); }
    [data-gchat-section-count="empty"] { display:none !important; }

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
    watchHomeLayout();
    document.addEventListener('click', (event) => {
      const row = event.target.closest?.(SIDEBAR_ITEM);
      if (row && event.target.closest('[role="link"]')) rememberConversation(row.getAttribute('data-group-id'));
    }, true);
    document.addEventListener('pointerover', showConversationName, { passive: true });
    window.addEventListener('pointerdown', followSentMessage, true);
    window.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || !event.target?.closest?.(CHAT_SEND_BUTTON)) return;
      // Preserve the composer focus when the mouse activates Send. WebKit's
      // default focus transfer can bring an old message back into view.
      if (document.activeElement?.matches(CHAT_EDITOR)) event.preventDefault();
    }, true);
    window.addEventListener('keydown', followSentMessage, true);
    window.addEventListener('click', followSentMessage, true);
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
  const COMPACT_ROWS_KEY = 'gchat.sidebarCompact';
  let compactSidebar = false;
  try { compactSidebar = window.localStorage.getItem(COMPACT_ROWS_KEY) === 'true'; } catch {}
  const appShortcuts = [
    { key: 'drive', title: 'Google Drive', name: /^(?:Google Drive|Drive)(?:\s*[,·]?\s*\d+\+?(?:\s+.*)?)?$/i },
    { key: 'gemini', title: 'Gemini', name: /^(?:(?:Ask|Chiedi a) )?Gemini(?:\s*[,·]?\s*\d+\+?(?:\s+.*)?)?$/i }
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
    sidebarResize = { shell, wrappers, observer, refresh, handle, setWidth(width) {
      preferred = width;
      refresh();
      save();
    } };
    refresh();
  }

  let conversationPanes = [];
  let panesHost;
  let paneLayoutRoute;
  function fitConversationPane(root) {
    // The full-height sidebar and conversation are separate branches of the
    // workspace. Google reserves the banner height on the conversation branch
    // even after the banner is moved out of the layout.
    const route = location.pathname + location.hash;
    const editor = document.querySelector(CHAT_EDITOR);
    const anchor = editor || (isHomeRoute() && document.querySelector('[data-gchat-home-toolbar]'));
    // Sending can temporarily replace the composer without changing the route.
    // Keep the existing layout through that gap instead of flashing Google's
    // original pane size and immediately applying ours again.
    const retainLayout = paneLayoutRoute === route && conversationPanes.some((pane) => pane.isConnected);
    if (!anchor && retainLayout) return;
    const next = [];
    let host = root.parentElement;
    if (anchor && !root.contains(anchor)) {
      while (host && !host.contains(anchor)) host = host.parentElement;
    }
    if (host && anchor && !root.contains(anchor)) {
      const rail = root.getBoundingClientRect();
      const availableWidth = window.innerWidth - rail.right;
      for (let panel = anchor.parentElement; panel && panel !== host; panel = panel.parentElement) {
        const bounds = panel.getBoundingClientRect();
        if (bounds.width < availableWidth - 80 || bounds.height < window.innerHeight * .55 ||
            bounds.left < rail.right - 20 || bounds.top > 100) continue;
        next.push(panel);
        const top = Math.max(0, Math.round(bounds.top)) + 'px';
        if (panel.getAttribute('data-gchat-conversation-pane') !== top) {
          panel.style.setProperty('--gchat-pane-top', top);
          panel.setAttribute('data-gchat-conversation-pane', top);
        }
      }
    }
    if (!next.length && retainLayout) return;
    for (const old of conversationPanes) {
      if (!next.includes(old)) old.removeAttribute('data-gchat-conversation-pane');
    }
    conversationPanes = next;
    paneLayoutRoute = route;
    if (panesHost && (panesHost !== host || !next.length)) panesHost.removeAttribute('data-gchat-panes');
    panesHost = next.length && host !== document.body && host !== document.documentElement ? host : null;
    if (panesHost && !panesHost.hasAttribute('data-gchat-panes')) panesHost.setAttribute('data-gchat-panes', '');
  }

  const CHAT_EDITOR = '[contenteditable="true"][role="textbox"]';
  const CHAT_SEND_BUTTON = [
    '[aria-label="Send message" i]', '[data-tooltip="Send message" i]',
    '[aria-label="Invia messaggio" i]', '[data-tooltip="Invia messaggio" i]'
  ].join(',');
  const TIMELINE_MARKERS = '[role="log"], [data-message-id], [data-local-message-id]';
  let pendingSentScroll;

  function editorAtControl(control) {
    for (let branch = control?.parentElement; branch && branch !== document.body; branch = branch.parentElement) {
      const editor = branch.querySelector(CHAT_EDITOR);
      if (editor) return editor;
    }
    return null;
  }

  function conversationTimeline(editor, sentText) {
    const pane = [...conversationPanes].reverse().find((element) => element.contains(editor)) ||
      editor.closest('[role="main"], main');
    if (!pane) return null;
    const editorBounds = editor.getBoundingClientRect();
    const editorTop = editorBounds.top;
    const editorCenter = editorBounds.left + editorBounds.width / 2;
    function scrollParent(origin, allowUnfilled = false) {
      for (let node = origin; node && pane.contains(node); node = node.parentElement) {
        const bounds = node.getBoundingClientRect();
        if (bounds.height < 80 || bounds.top >= editorTop - 48 ||
            editorCenter < bounds.left || editorCenter > bounds.right ||
            (!allowUnfilled && node.scrollHeight <= node.clientHeight)) continue;
        const css = getComputedStyle(node);
        if (/^(auto|scroll|overlay)$/.test(css.overflowY)) return node;
      }
      return null;
    }

    const knownTimeline = [...pane.querySelectorAll('.Bl2pUd')]
      .map((node) => scrollParent(node, true)).find((node) => node && !node.contains(editor));
    if (knownTimeline && !knownTimeline.contains(editor)) return knownTimeline;

    // Use the rendered outgoing message when available, since a side thread
    // and the main conversation can both have independently scrollable lists.
    if (sentText) {
      const messages = [...pane.querySelectorAll('[data-message-id], [data-local-message-id]')];
      const message = messages.reverse().find((node) => !node.contains(editor) && node.textContent.includes(sentText));
      const scroller = scrollParent(message);
      if (scroller) return scroller;
    }
    const bounds = pane.getBoundingClientRect();
    const available = editorTop - Math.max(0, bounds.top);
    if (available < 80) return null;
    for (const log of pane.querySelectorAll(TIMELINE_MARKERS)) {
      if (!log.contains(editor) && log.getBoundingClientRect().width > bounds.width * .3) {
        const scroller = scrollParent(log);
        if (scroller) return scroller;
      }
    }

    // Some Workspace variants render the timeline without identifying roles.
    // Probe the visible area above the composer, away from the top toolbar.
    const probes = new Map();
    for (const height of [.35, .58, .78]) {
      const y = Math.max(0, bounds.top) + available * height;
      for (const width of [.23, .5, .76]) {
        const x = bounds.left + bounds.width * width;
        const scroller = scrollParent(document.elementFromPoint(x, y));
        if (scroller) probes.set(scroller, (probes.get(scroller) || 0) + 1);
      }
    }
    return [...probes.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] || null;
  }

  function followSentMessage(event) {
    const target = event.target;
    const keySend = event.type === 'keydown';
    if (keySend && (event.key !== 'Enter' || event.shiftKey || event.isComposing)) return;
    if (event.type === 'pointerdown' && event.button !== 0) return;
    const control = keySend ? null : target?.closest?.(CHAT_SEND_BUTTON);
    if (!keySend && !control) return;
    const editor = keySend ? target?.closest?.(CHAT_EDITOR) : editorAtControl(control);
    const original = editor?.textContent.trim();
    if (!original) return;

    if (event.type === 'click' && control === pendingSentScroll?.control) return;
    pendingSentScroll?.controller.abort();
    const pending = new AbortController();
    pendingSentScroll = { controller:pending, control };
    const { signal } = pending;
    const route = location.pathname + location.hash;
    const editorRegion = editor.closest('[data-gchat-conversation-pane], [role="main"], main');
    const deadline = Date.now() + 4000;
    let clearedAt = 0;
    let scroller;
    let timer;
    let lastPosition;
    let lastMovement;
    let lastCorrection;
    let corrections = 0;
    let keepAtEnd = false;
    function timelineEnd() {
      return getComputedStyle(scroller).flexDirection === 'column-reverse' ? 0 : scroller.scrollHeight - scroller.clientHeight;
    }
    function selectTimeline(next) {
      scroller?.removeAttribute('data-gchat-following-send');
      scroller = next;
      if (keepAtEnd) pinTimeline();
    }
    function pinTimeline() {
      if (scroller && getComputedStyle(scroller).flexDirection !== 'column-reverse') {
        scroller.setAttribute('data-gchat-following-send', '');
      }
    }
    function finish() { pending.abort(); }
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      selectTimeline(null);
      if (pendingSentScroll?.controller === pending) pendingSentScroll = null;
    }, { once:true });
    function stopForManualScroll(input) {
      if (input === event || (control && control.contains(input.target))) return;
      if (scroller?.contains(input.target) || editorRegion?.contains(input.target)) finish();
    }
    window.addEventListener('wheel', stopForManualScroll, { capture:true, passive:true, signal });
    window.addEventListener('touchstart', stopForManualScroll, { capture:true, passive:true, signal });
    window.addEventListener('pointerdown', stopForManualScroll, { capture:true, passive:true, signal });
    selectTimeline(conversationTimeline(editor));
    keepAtEnd = Boolean(scroller && Math.abs(scroller.scrollTop - timelineEnd()) <= 3);
    if (keepAtEnd) pinTimeline();
    window.addEventListener('scroll', (input) => {
      if (!keepAtEnd || input.target !== scroller || !scroller.isConnected) return;
      const end = timelineEnd();
      if (Math.abs(scroller.scrollTop - end) > 2) scroller.scrollTo({ top:end, behavior:'instant' });
    }, { capture:true, passive:true, signal });
    window.addEventListener('keydown', (input) => {
      if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown)$/.test(input.key)) stopForManualScroll(input);
    }, { capture:true, signal });

    function follow() {
      const now = Date.now();
      if (location.pathname + location.hash !== route || now >= deadline) { finish(); return; }
      const active = editor.isConnected ? editor : editorRegion?.querySelector(CHAT_EDITOR);
      const draft = active?.textContent.trim();
      if (draft && draft !== original) { finish(); return; }
      if (active && !draft) {
        if (!clearedAt) clearedAt = now;
        if (!scroller?.isConnected) selectTimeline(conversationTimeline(active, original));
        if (scroller) {
          const position = scroller.scrollTop;
          const end = timelineEnd();
          if (keepAtEnd && Math.abs(position - end) > 2) {
            scroller.scrollTo({ top:end, behavior:'instant' });
          }
          if (position !== lastPosition) {
            lastPosition = position;
            lastMovement = now;
          }
          // The web app can restore an older scroll position after it renders
          // the outgoing message. Wait for movement to stop before correcting
          // that reset, and stop following as soon as the user takes over.
          const firstCorrection = corrections === 0;
          const canCorrect = firstCorrection
            ? now - clearedAt >= 120
            : now - lastMovement >= 160 && now - lastCorrection >= 320;
          if (!keepAtEnd && canCorrect && corrections < 3 && Math.abs(position - end) > 2) {
            scroller.scrollTo({ top:end, behavior:'instant' });
            lastPosition = scroller.scrollTop;
            lastCorrection = now;
            corrections++;
          }
          if (now - clearedAt >= 1500 && now - (lastCorrection || clearedAt) >= 320) {
            finish();
            return;
          }
        }
      }
      timer = setTimeout(follow, 90);
    }
    timer = setTimeout(follow, 90);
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
    const workspace = sidebarResize?.wrappers.find((wrapper) => wrapper.getAttribute('data-gchat-sidebar-width') === 'row')?.parentElement;
    if (workspace?.getBoundingClientRect && workspace !== document.body) {
      const top = Math.max(0, Math.round(workspace.getBoundingClientRect().top));
      if (workspace.getAttribute('data-gchat-fill-window') !== String(top)) {
        workspace.setAttribute('data-gchat-fill-window', top);
        workspace.style.setProperty('--gchat-content-top', top + 'px');
      }
    }
    if (conversationToolbar?.root !== root || !root.contains(conversationToolbar.toolbar)) {
      if (conversationToolbar) {
        const { tools, toolbar, profile } = conversationToolbar;
        for (const control of [tools, toolbar, profile]) control.remove();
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
        const badge = document.createElement('span');
        badge.setAttribute('data-gchat-app-badge', '');
        badge.setAttribute('aria-hidden', 'true');
        badge.hidden = true;
        button.append(badge);
        tools.append(button);
        return Object.assign(entry, { button, badge });
      });
      toolbar.append(find, shortcutRow);
      (headerActions?.group || toolbar).append(tools);
      if (headerActions) mountBrandActions(headerActions.group, toolbar);
      root.prepend(toolbar);
      const themes = ['Default', 'System', 'Light', 'Dark', 'Midnight', 'Cherry', 'Coral', 'Wealthy', 'Custom'];
      let themeName = 'Default';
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
        dialog.setAttribute('aria-label', 'App settings');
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
        let chosenTheme = themeName;
        const swatches = document.createElement('div');
        swatches.setAttribute('data-gchat-themes', '');
        const colorsByTheme = [
          ['#272f3a','#80aadd'],['#414955','#e2e8f4'],['#f5f6fa','#7898eb'],
          ['#25272c','#a7b9f1'],['#111827','#93c5fd'],['#131c26','#ff84ac'],
          ['#131c26','#f88379'],['#202020','#8bc34a'],['#594963','#e4bcf1']
        ];
        for (const [index, name] of themes.entries()) {
          const button = sidebarButton(name, () => { chosenTheme = name; sample(); });
          const swatch = document.createElement('span');
          swatch.setAttribute('data-gchat-swatch', '');
          swatch.style.setProperty('--swatch-bg', colorsByTheme[index][0]);
          swatch.style.setProperty('--swatch-accent', colorsByTheme[index][1]);
          button.prepend(swatch);
          button.value = name;
          swatches.append(button);
        }
        const editor = document.createElement('textarea');
        editor.rows = 4;
        editor.setAttribute('aria-label', 'Palette JSON');
        const file = document.createElement('input');
        file.type = 'file';
        file.accept = '.json,application/json';
        file.setAttribute('aria-label', 'Import palette file');
        const note = document.createElement('div');
        note.setAttribute('role', 'status');
        function reflectSelection() {
          for (const button of swatches.children) button.setAttribute('aria-pressed', String(button.value === chosenTheme));
        }
        function sample() {
          preview.removeAttribute('style');
          preview.setAttribute('data-gchat-theme', chosenTheme.toLowerCase());
          if (chosenTheme === 'Custom' && palette) paintPalette(preview, palette);
          reflectSelection();
          const css = getComputedStyle(preview);
          const colors = {
            background: css.getPropertyValue('--rail-bg').trim(),
            text: css.getPropertyValue('--rail-text').trim(),
            accent: css.getPropertyValue('--rail-accent').trim()
          };
          // Resolve system colors into portable hex before exporting.
          const context = document.createElement('canvas').getContext('2d');
          for (const key of Object.keys(colors)) {
            if (context) {
              context.fillStyle = colors[key] || ({ background: 'Canvas', text: 'CanvasText', accent: 'Highlight' })[key];
              colors[key] = context.fillStyle;
            }
          }
          editor.value = JSON.stringify(colors, null, 2);
          note.textContent = '';
        }
        function validateEditor() {
          const values = parsePalette(editor.value);
          if (values) {
            chosenTheme = 'Custom';
            reflectSelection();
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
        const advanced = document.createElement('details');
        const advancedTitle = document.createElement('summary');
        advancedTitle.textContent = 'Custom palette';
        const footer = document.createElement('footer');
        advanced.append(advancedTitle, editor, file, note, sidebarButton('Export JSON', () => {
          if (!parsePalette(editor.value)) return;
          const link = document.createElement('a');
          link.href = URL.createObjectURL(new Blob([editor.value], { type: 'application/json' }));
          link.download = 'chat-palette.json';
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        }));
        const compact = document.createElement('input');
        compact.type = 'checkbox';
        compact.checked = compactSidebar;
        const showCats = document.createElement('input');
        showCats.type = 'checkbox';
        showCats.checked = dailyCatEnabled;
        const catsField = document.createElement('label');
        catsField.append(document.createTextNode('Show Daily Cat'), showCats);
        const catsSource = document.createElement('p');
        catsSource.textContent = 'Photos load from CATAAS. The gallery pauses while you browse. A dismissal lasts until tomorrow.';
        let restoreToday = false;
        const restoreCats = sidebarButton('Show again today', () => {
          restoreToday = true;
          showCats.checked = true;
          restoreCats.disabled = true;
        });
        restoreCats.hidden = dailyCatDismissed !== String(dailyCatDay());
        const meetDestination = document.createElement('select');
        for (const [value, name] of [
          ['browser', 'Default browser'],
          ['meet-app', 'Google Meet app, if installed']
        ]) {
          const option = document.createElement('option');
          option.value = value;
          option.textContent = name;
          meetDestination.append(option);
        }
        meetDestination.value = preferMeetApp ? 'meet-app' : 'browser';
        const meetField = document.createElement('label');
        meetField.append(document.createTextNode('Open Google Meet links in'), meetDestination);
        const meetNote = document.createElement('p');
        meetNote.textContent = 'On macOS, the installed Google Meet app can open links. The default browser is used if the app is unavailable.';
        const tonePresets = [
          ['messenger', 'Classic Messenger'],
          ['tone-2', 'Tone 2'],
          ['tone-3', 'Tone 3'],
          ['gentle-chime', 'Gentle Chime'],
          ['studio-tone-1', 'Studio Tone 1'],
          ['studio-tone-2', 'Studio Tone 2']
        ];
        const toneSelect = document.createElement('select');
        const toneField = document.createElement('label');
        toneField.hidden = true;
        toneField.append(document.createTextNode('Tone presets'), toneSelect);
        toneSelect.addEventListener('change', () => changeTone(toneSelect.value));
        function showToneSelection(result) {
          const preset = tonePresets[result - 10];
          toneSelect.value = preset?.[0] || '';
          toneStatus.textContent = preset?.[1] ||
            (result === 0 ? 'System alert sound' : 'Custom alert sound');
        }
        async function loadTonePresets() {
          const available = await invoke('notification_settings', { action: 'presets' });
          if (!available) return;
          const empty = document.createElement('option');
          empty.value = '';
          empty.textContent = 'Select a preset';
          empty.disabled = true;
          toneSelect.append(empty);
          for (const [index, [value, label]] of tonePresets.entries()) {
            if (!(available & (1 << index))) continue;
            const option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            toneSelect.append(option);
          }
          toneField.hidden = false;
        }
        const toneStatus = document.createElement('p');
        toneStatus.setAttribute('role', 'status');
        const notificationPermission = document.createElement('p');
        const toneControls = [
          ['Choose tone…', 'choose'],
          ['Preview tone', 'preview'],
          ['Use system sound', 'reset']
        ].map(([label, action]) => sidebarButton(label, () => changeTone(action)));
        const testNotification = sidebarButton('Send test notification', () => {
          invoke('test_notification').catch(() => {
            toneStatus.textContent = 'Could not send the test notification.';
          });
          window.setTimeout(refreshNotificationPermission, 1000);
        });
        async function changeTone(action) {
          toneSelect.disabled = true;
          toneControls.forEach((button) => { button.disabled = true; });
          try {
            const result = await invoke('notification_settings', { action });
            if (result >= 0) {
              showToneSelection(result);
            } else {
              const selected = await invoke('notification_settings', { action: 'tone' });
              showToneSelection(selected);
              toneStatus.textContent = {
                '-3': 'Could not reset the tone.',
                '-2': action === 'choose' ? 'Choose a mono or stereo WAV or AIFF file under 30 seconds.' :
                  'This tone could not be loaded.',
                '-1': 'Finish choosing a tone first.'
              }[result] || 'Tone unavailable.';
            }
          } catch {
            toneStatus.textContent = 'Could not access notification tones.';
          } finally {
            toneSelect.disabled = false;
            toneControls.forEach((button) => { button.disabled = false; });
          }
        }
        async function refreshNotificationPermission() {
          try {
            const status = await invoke('notification_settings', { action: 'permission' });
            notificationPermission.textContent = {
              1: 'Notifications are off. Enable them for Swag GChat Client in System Settings → Notifications.',
              2: 'Notification banners are off in macOS System Settings.',
              6: 'Send a test to allow notifications in macOS.',
              7: 'Notification sounds are off in macOS System Settings.'
            }[status] || '';
          } catch {
            notificationPermission.textContent = '';
          }
        }
        if (onMac) {
          loadTonePresets().catch(ignore).then(() => changeTone('tone'));
          refreshNotificationPermission();
        }
        const width = document.createElement('input');
        width.type = 'range';
        width.min = SIDEBAR_MIN_WIDTH;
        width.max = sidebarResize?.handle.getAttribute('aria-valuemax') || SIDEBAR_MAX_WIDTH;
        width.value = savedSidebarWidth();
        const widthLabel = document.createElement('span');
        function reportWidth() { widthLabel.textContent = 'Sidebar width · ' + width.value + ' px'; }
        width.addEventListener('input', reportWidth);
        reportWidth();
        const compactLabel = document.createElement('label');
        compactLabel.append(document.createTextNode('Compact rows'), compact);
        const widthField = document.createElement('label');
        widthField.append(widthLabel, width);
        const heading = document.createElement('h2');
        heading.textContent = 'App settings';
        heading.setAttribute('data-gchat-settings-heading', '');
        const body = document.createElement('div');
        body.setAttribute('data-gchat-settings-body', '');
        const tabs = document.createElement('nav');
        tabs.setAttribute('data-gchat-settings-tabs', '');
        tabs.setAttribute('aria-label', 'Settings sections');
        const panel = document.createElement('div');
        const panels = [];
        for (const [label, icon, content] of [
          ['Appearance', 'appearance', [swatches, preview, advanced]],
          ['Home', 'home', [catsField, catsSource, restoreCats]],
          ['Links', 'links', [meetField, meetNote]],
          ...(onMac ? [['Notifications', 'bell', [toneField, toneStatus, ...toneControls, testNotification, notificationPermission]]] : []),
          ['Sidebar', 'sidebar', [compactLabel, widthField]]
        ]) {
          const pane = document.createElement('section');
          pane.setAttribute('data-gchat-settings-pane', '');
          const name = document.createElement('h3');
          name.textContent = label;
          pane.append(name, ...content);
          panel.append(pane);
          const tab = sidebarButton(label, () => selectSection(pane));
          addUiIcon(tab, icon);
          tabs.append(tab);
          panels.push({ pane, tab });
        }
        function selectSection(selected) {
          for (const { pane, tab } of panels) {
            pane.hidden = pane !== selected;
            tab.setAttribute('aria-selected', String(pane === selected));
          }
        }
        selectSection(panels[0].pane);
        body.append(tabs, panel);
        footer.append(sidebarButton('Restore defaults', () => {
          chosenTheme = 'Default';
          compact.checked = false;
          showCats.checked = true;
          meetDestination.value = 'browser';
          width.value = SIDEBAR_DEFAULT_WIDTH;
          reportWidth();
          sample();
        }), sidebarButton('Cancel', () => dialog.close()), sidebarButton('Apply', () => {
          if (chosenTheme === 'Custom') {
            const colors = parsePalette(editor.value);
            if (!colors) { selectSection(panels[0].pane); advanced.open = true; validateEditor(); return; }
            palette = colors;
            try { window.localStorage.setItem('gchat.customPalette', JSON.stringify(colors)); } catch {}
          }
          applyTheme(chosenTheme);
          dailyCatEnabled = showCats.checked;
          preferMeetApp = meetDestination.value === 'meet-app';
          if (restoreToday) {
            dailyCatDismissed = '';
            try { window.localStorage.removeItem(DAILY_CAT_DISMISS_KEY); } catch {}
          }
          syncDailyCat();
          compactSidebar = compact.checked;
          updateSidebarControls();
          sidebarResize?.setWidth(Number(width.value));
          try {
            window.localStorage.setItem('gchat.sidebarTheme', themeName);
            window.localStorage.setItem(COMPACT_ROWS_KEY, String(compactSidebar));
            window.localStorage.setItem(DAILY_CAT_KEY, String(dailyCatEnabled));
            window.localStorage.setItem(MEET_APP_KEY, String(preferMeetApp));
          } catch {}
          dialog.close();
          updateUnread();
        }));
        dialog.append(heading, body, footer);
        dialog.addEventListener('close', () => dialog.remove(), { once: true });
        document.body.append(dialog);
        dialog.showModal();
        sample();
      }
      function applyTheme(name) {
        themeName = themes.includes(name) ? name : 'Default';
        if (themeName === 'Custom' && !palette) themeName = 'Default';
        for (const name of ['--rail-bg', '--rail-text', '--rail-accent']) root.style.removeProperty?.(name);
        const shell = document.documentElement;
        for (const name of ['--rail-bg', '--rail-text', '--rail-accent']) shell.style.removeProperty?.(name);
        if (themeName === 'Custom') {
          paintPalette(root, palette);
          paintPalette(shell, palette);
        }
        if (themeName === 'Default') shell.removeAttribute('data-gchat-shell');
        else shell.setAttribute('data-gchat-shell', themeName.toLowerCase());
        if (themeName === 'Default') root.removeAttribute('data-gchat-theme');
        else root.setAttribute('data-gchat-theme', themeName.toLowerCase());
      }
      let savedTheme;
      try { savedTheme = window.localStorage.getItem('gchat.sidebarTheme'); } catch {}
      applyTheme(savedTheme);
      const profile = createSidebarProfile(openAppearance);
      root.append(profile);
      conversationToolbar = { root, toolbar, home, shortcutButtons, tools, appButtons, profile };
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
    refreshMeetSection(root, direct);
    fitConversationPane(root);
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
    for (const entry of appButtons) refreshAppBadge(entry);
    tools.hidden = appButtons.every(({ target }) => !target);
    if (headerActions?.compose.hidden) updateHeaderActions(headerActions.header);
    refreshShortcutButtons(conversationToolbar);
  }

  const GOOGLE_PROFILE = '[aria-label^="Google Account:" i], [aria-label^="Account Google:" i]';
  let reportedFirstName = null;

  function profileFirstName(identity) {
    const label = identity?.getAttribute('aria-label') || '';
    const candidate = label.slice(label.indexOf(':') + 1).trim().split(/[\s(]/u, 1)[0];
    return /^\p{L}[\p{L}\p{M}'’-]*$/u.test(candidate) && [...candidate].length <= 32 ? candidate : null;
  }

  const PROFILE_STATUS_NAMES = { active: 'Active', busy: 'Do not disturb', away: 'Away', offline: 'Offline' };

  function updateProfilePresence(state, footer = conversationToolbar?.profile) {
    if (!footer) return;
    const name = PROFILE_STATUS_NAMES[state];
    const presence = name ? state : 'unknown';
    if (footer.getAttribute('data-gchat-profile-presence') === presence) return;
    footer.setAttribute('data-gchat-profile-presence', presence);
    const button = footer.querySelector('[data-gchat-account-button]');
    button.setAttribute('aria-label', name ? 'Profile menu, ' + name : 'Profile menu');
    const status = footer.querySelector('[data-gchat-profile-status-label]');
    status.textContent = name ? 'Status · ' + name : 'Status';
    footer.querySelector('[data-gchat-profile-dot]').title = name || 'Status unavailable';
  }

  function profileStatusDot() {
    const dot = document.createElement('span');
    dot.setAttribute('data-gchat-profile-dot', '');
    dot.setAttribute('aria-hidden', 'true');
    return dot;
  }

  function createSidebarProfile(openSettings) {
    const footer = document.createElement('div');
    footer.setAttribute('data-gchat-profile-footer', '');
    const profile = sidebarButton('', () => {
      menu.hidden = !menu.hidden;
      profile.setAttribute('aria-expanded', String(!menu.hidden));
      if (!menu.hidden) {
        menu.firstElementChild.focus();
      }
    });
    profile.setAttribute('data-gchat-account-button', '');
    profile.setAttribute('aria-label', 'Profile menu');
    profile.setAttribute('aria-expanded', 'false');
    const avatar = document.createElement('span');
    avatar.setAttribute('data-gchat-profile-avatar', '');
    avatar.setAttribute('aria-hidden', 'true');
    const identity = headerActions?.header.querySelector(GOOGLE_PROFILE);
    const firstName = profileFirstName(identity);
    if (firstName) avatar.textContent = [...firstName][0];
    else addUiIcon(avatar, 'account');
    const photo = [...(identity?.querySelectorAll('img') || [])].at(-1)?.currentSrc;
    if (/^https:\/\//.test(photo || '')) {
      const image = document.createElement('img');
      image.alt = '';
      image.addEventListener('error', () => image.remove(), { once: true });
      image.src = photo;
      avatar.prepend(image);
    }
    const label = document.createElement('span');
    label.textContent = firstName || 'Profile';
    label.setAttribute('data-gchat-profile-name', '');
    profile.append(avatar, label, profileStatusDot());
    addUiIcon(profile, 'up', 'end');
    const menu = document.createElement('div');
    menu.setAttribute('data-gchat-profile-menu', '');
    menu.setAttribute('aria-label', 'Profile and settings');
    menu.hidden = true;
    function closeMenu() {
      menu.hidden = true;
      profile.setAttribute('aria-expanded', 'false');
      profile.focus();
    }
    function openGoogleControls(selector, anchored = true) {
      const header = headerActions?.header;
      const target = header?.querySelector(selector);
      if (!target) { closeMenu(); return; }
      closeMenu();
      header.setAttribute('data-gchat-account-open', '');
      target.setAttribute('data-gchat-google-trigger', '');
      target.click();
      function dismiss() {
        header.removeAttribute('data-gchat-account-open');
        target.removeAttribute('data-gchat-google-trigger');
        document.removeEventListener('keydown', onEscape);
        document.removeEventListener('pointerdown', onOutside);
      }
      function onEscape(event) {
        if (event.key === 'Escape') requestAnimationFrame(dismiss);
      }
      function onOutside(event) {
        if (!header.contains(event.target) && !event.target.closest('[role="menu"], [role="dialog"], [role="listbox"]')) {
          requestAnimationFrame(dismiss);
        }
      }
      if (!anchored) {
        requestAnimationFrame(dismiss);
        return;
      }
      document.addEventListener('keydown', onEscape);
      document.addEventListener('pointerdown', onOutside);
    }
    const account = sidebarButton('Google Account', () => openGoogleControls(GOOGLE_PROFILE));
    const status = sidebarButton('', () => openGoogleControls('[data-gchat-presence]'));
    const statusLabel = document.createElement('span');
    statusLabel.setAttribute('data-gchat-profile-status-label', '');
    status.append(profileStatusDot(), statusLabel);
    const googleSettings = sidebarButton('Google Chat settings', () =>
      openGoogleControls('[aria-label="Settings" i], [aria-label="Impostazioni" i], button[title="Settings" i]', false));
    const settings = sidebarButton('App settings', () => { closeMenu(); openSettings(); });
    addUiIcon(account, 'account');
    addUiIcon(googleSettings, 'appearance');
    addUiIcon(settings, 'appearance');
    menu.append(account, status, googleSettings, settings);
    menu.addEventListener('pointerdown', (event) => {
      if (event.button === 0 && event.target.closest('button')) event.preventDefault();
    });
    const unread = document.createElement('div');
    unread.setAttribute('data-gchat-profile-unread', '');
    const unreadLabel = document.createElement('span');
    unreadLabel.setAttribute('data-gchat-profile-unread-label', '');
    unreadLabel.setAttribute('role', 'status');
    const markRead = sidebarButton('', () => markAllChatsRead(markRead, unreadLabel));
    markRead.title = 'Mark all as read';
    markRead.setAttribute('aria-label', markRead.title);
    markRead.setAttribute('data-gchat-mark-read-button', '');
    addUiIcon(markRead, 'read');
    unread.append(unreadLabel, markRead);
    unread.hidden = true;
    unread.addEventListener('animationend', () => {
      if (unread.hasAttribute('data-gchat-unread-fade')) unread.hidden = true;
    });
    footer.append(profile, unread, menu);
    footer.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !menu.hidden) closeMenu();
    });
    footer.addEventListener('focusout', (event) => {
      if (!footer.contains(event.relatedTarget)) {
        menu.hidden = true;
        profile.setAttribute('aria-expanded', 'false');
      }
    });
    const presence = headerActions?.header.querySelector('[data-gchat-presence]');
    updateProfilePresence(presence?.getAttribute('data-gchat-presence'), footer);
    return footer;
  }

  const UI_ICONS = {
    chat: 'M20 5H4v12h4v4l5-4h7zM8 9h8m-8 4h5',
    list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
    grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    compact: 'M4 7h16M4 12h16M4 17h16',
    sidebar: 'M3 4h18v16H3zM9 4v16',
    appearance: 'M4 5h16v12H4zM9 21h6m-3-4v4',
    up: 'm6 15 6-6 6 6',
    pause: 'M9 5v14m6-14v14',
    play: 'm8 5 11 7-11 7z',
    close: 'm6 6 12 12M18 6 6 18',
    home: 'm3 11 9-7 9 7M5 10v10h14V10m-9 10v-6h4v6',
    bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0',
    links: 'M10 13a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-2 2m2 6a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l2-2',
    read: 'm2 12 4 4 9-9m-4 9 2 2 9-9',
    account: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7 8v-2a7 5 0 0 1 14 0v2'
  };

  function addUiIcon(control, name, placement = 'start') {
    if (!document.createElementNS) return;
    const ns = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(ns, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    icon.setAttribute('data-gchat-icon', '');
    const shape = document.createElementNS(ns, 'path');
    shape.setAttribute('d', UI_ICONS[name]);
    shape.setAttribute('fill', 'none');
    shape.setAttribute('stroke', 'currentColor');
    shape.setAttribute('stroke-width', '2');
    shape.setAttribute('stroke-linecap', 'round');
    shape.setAttribute('stroke-linejoin', 'round');
    icon.append(shape);
    if (placement === 'end') control.append(icon);
    else control.prepend(icon);
  }

  function appUnreadCount(target) {
    if (!target) return '';
    const row = target.closest?.('[data-group-id], [role="listitem"]') || target;
    for (const element of new Set([target, row, ...(row.querySelectorAll?.('[data-unread-count], [aria-label], [title]') || [])])) {
      const explicit = element.getAttribute('data-unread-count');
      if (/^\d+\+?$/.test(explicit || '')) return Number.parseInt(explicit, 10) > 0 ? explicit : '';
      for (const attribute of ['aria-label', 'title']) {
        const label = element.getAttribute(attribute) || '';
        const match = label.match(/(?:^|\D)(\d+\+?)\s+(?:unread(?: messages?)?|notifications?|messaggi non letti|notifiche)\b/i);
        if (match) return Number.parseInt(match[1], 10) > 0 ? match[1] : '';
      }
    }
    return '';
  }

  function refreshAppBadge({ button, badge, target, shortcut }) {
    const count = appUnreadCount(target);
    if (badge.textContent !== count) badge.textContent = count;
    if (badge.hidden !== !count) badge.hidden = !count;
    button.hidden = !target;
    const label = count ? shortcut.title + ', ' + count + ' unread' : shortcut.title;
    if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
  }

  const HOME_LIST = '[role="list"][aria-label="Home" i], [role="list"]:has([data-group-type] [jsname="JzStRd"])';

  const DAILY_CAT_KEY = 'gchat.dailyCat';
  const DAILY_CAT_DISMISS_KEY = 'gchat.dailyCatDismissed';
  const DAILY_CAT_PHOTOS = [
    ['Mochi', 'tabby kitten looking up'],
    ['Domino', 'black-and-white cat'],
    ['Cleo', 'calico cat'],
    ['Pickle', 'cat sticking its tongue out'],
    ['Marmalade', 'sleepy orange cat outdoors'],
    ['Biscuit', 'orange cat on a blanket']
  ];
  const DAILY_CAT_SPEED = 9; // CSS pixels per second.
  let dailyCatEnabled = true;
  let dailyCatDismissed = '';
  let dailyCatPaused = false;
  let dailyCatPanel = null;
  try {
    dailyCatEnabled = window.localStorage.getItem(DAILY_CAT_KEY) !== 'false';
    dailyCatDismissed = window.localStorage.getItem(DAILY_CAT_DISMISS_KEY) || '';
  } catch {}

  function dailyCatDay() {
    const date = new Date();
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
  }

  function removeDailyCat() {
    if (!dailyCatPanel) return;
    dailyCatPanel.stop();
    dailyCatPanel.host.removeAttribute('data-gchat-daily-host');
    dailyCatPanel.panel.remove();
    dailyCatPanel = null;
  }

  async function paintDailyCat(index, tiles, panel) {
    try {
      const bytes = await invoke('daily_cat_photo', { index });
      // WKWebView's IPC fallback returns raw responses as JSON byte arrays.
      const imageBytes = Array.isArray(bytes) ? Uint8Array.from(bytes) : bytes;
      const bitmap = await createImageBitmap(new Blob([imageBytes], { type:'image/jpeg' }));
      try {
        if (!panel.isConnected) return;
        for (const tile of tiles) {
          const image = tile.firstElementChild;
          const drawing = image.getContext('2d');
          if (!drawing) throw new Error('Photo canvas unavailable');
          const scale = Math.min(1, 420 / bitmap.width);
          image.width = Math.round(bitmap.width * scale);
          image.height = Math.round(bitmap.height * scale);
          drawing.drawImage(bitmap, 0, 0, image.width, image.height);
          image.hidden = false;
        }
      } finally {
        bitmap.close();
      }
    } catch {
      if (panel.isConnected) {
        for (const tile of tiles) tile.setAttribute('data-gchat-cat-unavailable', '');
      }
    }
  }

  function sparkCatHearts(event, tile) {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const burst = document.createElement('span');
    burst.setAttribute('data-gchat-cat-spark', '');
    burst.setAttribute('aria-hidden', 'true');
    const bounds = tile.getBoundingClientRect();
    burst.style.left = (event.detail ? event.clientX : bounds.left + bounds.width / 2) + 'px';
    burst.style.top = (event.detail ? event.clientY : bounds.top + bounds.height / 2) + 'px';
    const emojis = ['🩷', '💗', '💕', '✨', '🩷'];
    const spin = Math.random() * Math.PI * 2;
    emojis.forEach((emoji, index) => {
      const angle = spin + index * Math.PI * 2 / emojis.length + (Math.random() - .5) * .8;
      const distance = 15 + Math.random() * 27;
      const particle = document.createElement('span');
      particle.textContent = emoji;
      particle.style.setProperty('--spark-x', Math.round(Math.cos(angle) * distance) + 'px');
      particle.style.setProperty('--spark-y', Math.round(Math.sin(angle) * distance - 7) + 'px');
      particle.style.setProperty('--spark-rotation', Math.round(Math.random() * 72 - 36) + 'deg');
      particle.style.setProperty('--spark-size', Math.round(11 + Math.random() * 10) + 'px');
      burst.append(particle);
    });
    document.body.append(burst);
    window.setTimeout(() => burst.remove(), 550);
  }

  function syncDailyCat(list = isHomeRoute() ? document.querySelector(HOME_LIST) : null) {
    const day = dailyCatDay();
    const host = list?.parentElement;
    if (!host || !dailyCatEnabled || dailyCatDismissed === String(day) || list.closest('[data-gchat-sidebar]')) {
      removeDailyCat();
      return;
    }
    if (dailyCatPanel?.host === host && dailyCatPanel.day === day && dailyCatPanel.panel.isConnected) return;
    removeDailyCat();

    const panel = document.createElement('section');
    panel.setAttribute('data-gchat-daily-cat', '');
    panel.setAttribute('aria-label', 'Daily Cat');
    const viewport = document.createElement('div');
    viewport.setAttribute('data-gchat-cat-viewport', '');
    viewport.setAttribute('role', 'group');
    viewport.setAttribute('aria-label', 'Cat photos. Use the left and right arrow keys to scroll.');
    viewport.tabIndex = 0;
    const track = document.createElement('div');
    track.setAttribute('data-gchat-cat-track', '');
    const photos = DAILY_CAT_PHOTOS.map(() => []);
    const groups = [];
    // The accessible set is in the middle. Identical sets on either side let
    // the scroll position wrap by one full set without changing what is seen.
    for (let copy = 0; copy < 5; copy++) {
      const group = document.createElement('div');
      group.setAttribute('data-gchat-cat-group', '');
      if (copy !== 1) group.setAttribute('aria-hidden', 'true');
      for (let slot = 0; slot < DAILY_CAT_PHOTOS.length; slot++) {
        const index = (day + slot) % DAILY_CAT_PHOTOS.length;
        const [name, description] = DAILY_CAT_PHOTOS[index];
        const tile = sidebarButton('', (event) => sparkCatHearts(event, tile));
        tile.setAttribute('data-gchat-cat-tile', '');
        tile.setAttribute('aria-label', name + ', ' + description);
        // Keep keyboard focus usable, but a mouse click shouldn't pin the hover
        // overlay or keep the gallery paused after the pointer moves away.
        tile.addEventListener('mousedown', (event) => event.preventDefault());
        if (copy !== 1) tile.tabIndex = -1;
        const image = document.createElement('canvas');
        image.hidden = true;
        image.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.setAttribute('data-gchat-cat-name', '');
        label.setAttribute('aria-hidden', 'true');
        label.textContent = name;
        tile.append(image, label);
        group.append(tile);
        photos[index].push(tile);
      }
      track.append(group);
      groups.push(group);
    }
    viewport.append(track);

    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const controls = document.createElement('div');
    controls.setAttribute('data-gchat-cat-controls', '');
    const pause = sidebarButton('', () => {
      dailyCatPaused = !dailyCatPaused;
      updatePause();
    });
    const close = sidebarButton('', () => {
      dailyCatDismissed = String(day);
      try { window.localStorage.setItem(DAILY_CAT_DISMISS_KEY, dailyCatDismissed); } catch {}
      removeDailyCat();
      conversationToolbar?.home.focus({ preventScroll:true });
    });
    close.title = 'Hide until tomorrow';
    close.setAttribute('aria-label', close.title);
    addUiIcon(close, 'close');
    controls.append(close, pause);
    panel.append(viewport, controls);

    const listeners = new AbortController();
    const { signal } = listeners;
    let period = 0;
    let animation = null;
    let hovered = false;
    let visible = true;
    let manualTimer = 0;
    function shouldMove() {
      return period && !dailyCatPaused && !motion.matches && !hovered && !document.hidden &&
        visible && !manualTimer && !panel.querySelector(':focus-visible');
    }
    function reconcileMotion() {
      if (!animation) return;
      if (shouldMove()) animation.play();
      else animation.pause();
    }
    function wrapPosition() {
      if (!period) return;
      const position = viewport.scrollLeft;
      if (position < period * .5) viewport.scrollLeft += period;
      if (position >= period * 2) viewport.scrollLeft -= period;
    }
    function measure() {
      const first = groups[0].getBoundingClientRect();
      const second = groups[1].getBoundingClientRect();
      const nextPeriod = second.left - first.left;
      if (nextPeriod === period || nextPeriod <= 0) return;
      const progress = animation?.effect.getComputedTiming().progress ?? 0;
      animation?.cancel();
      if (!period) viewport.scrollLeft = nextPeriod;
      period = nextPeriod;
      // The WebView interpolates the track at subpixel precision rather than
      // receiving occasional one-pixel scroll updates at this slow speed.
      const duration = period * 1000 / DAILY_CAT_SPEED;
      animation = track.animate([
        { transform:'translate3d(0,0,0)' },
        { transform:'translate3d(' + (-period) + 'px,0,0)' }
      ], { duration, easing:'linear', iterations:Infinity });
      animation.pause();
      animation.currentTime = progress * duration;
      wrapPosition();
      reconcileMotion();
    }
    function pauseForInput() {
      window.clearTimeout(manualTimer);
      manualTimer = window.setTimeout(() => {
        manualTimer = 0;
        reconcileMotion();
      }, 1800);
      reconcileMotion();
    }
    function updatePause() {
      pause.hidden = motion.matches;
      pause.title = dailyCatPaused ? 'Play cat gallery' : 'Pause cat gallery';
      pause.setAttribute('aria-label', pause.title);
      pause.replaceChildren();
      addUiIcon(pause, dailyCatPaused ? 'play' : 'pause');
      reconcileMotion();
    }

    panel.addEventListener('pointerenter', () => { hovered = true; reconcileMotion(); }, { signal });
    panel.addEventListener('pointerleave', () => { hovered = false; reconcileMotion(); }, { signal });
    panel.addEventListener('focusin', reconcileMotion, { signal });
    panel.addEventListener('focusout', () => queueMicrotask(() => {
      if (panel.isConnected) reconcileMotion();
    }), { signal });
    viewport.addEventListener('scroll', wrapPosition, { passive:true, signal });
    viewport.addEventListener('wheel', (event) => {
      pauseForInput();
      if (event.shiftKey && !event.deltaX && event.deltaY) {
        event.preventDefault();
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientWidth : 1;
        viewport.scrollLeft += event.deltaY * unit;
      }
    }, { signal });
    viewport.addEventListener('touchstart', pauseForInput, { passive:true, signal });
    viewport.addEventListener('touchend', pauseForInput, { passive:true, signal });
    viewport.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      event.stopPropagation();
      viewport.scrollLeft += (event.key === 'ArrowRight' ? 1 : -1) * Math.round(period / photos.length);
    }, { signal });
    document.addEventListener('visibilitychange', reconcileMotion, { signal });
    motion.addEventListener('change', updatePause, { signal });

    const sizing = new ResizeObserver(measure);
    const viewing = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      reconcileMotion();
    });
    dailyCatPanel = {
      host, panel, day,
      stop() {
        listeners.abort();
        sizing.disconnect();
        viewing.disconnect();
        animation?.cancel();
        window.clearTimeout(manualTimer);
      }
    };
    host.setAttribute('data-gchat-daily-host', '');
    host.insertBefore(panel, list);
    sizing.observe(viewport);
    viewing.observe(panel);
    measure();
    updatePause();
    photos.forEach((tiles, index) => paintDailyCat(index, tiles, panel));
  }

  function isHomeRoute() {
    return /\/app\/home\/?$/.test(location.pathname) || location.hash === '#chat/home';
  }

  function watchHomeLayout() {
    function refresh() {
      const home = isHomeRoute();
      document.documentElement?.toggleAttribute?.('data-gchat-home-route', home);
      if (home) refreshHomeLayout();
      else removeDailyCat();
      hideNativeColorSettings();
    }
    // A native Home list can mount on an SPA return between sidebar refreshes.
    // Run before paint when that list mounts, while CSS suppresses its native rows.
    const observer = new MutationObserver(refresh);
    if (document.documentElement) observer.observe(document.documentElement, {
      ...CONTENT, attributes: true, attributeFilter: ['data-unread', 'data-unread-count']
    });
    window.addEventListener('popstate', refresh);
    window.addEventListener('hashchange', refresh);
    refresh();
  }

  function findHomeUnreadFilter() {
    return [...document.querySelectorAll('[role="switch"][aria-checked]')].find((control) => {
      const ids = (control.getAttribute('aria-labelledby') || '').split(/\s+/);
      const label = control.getAttribute('aria-label') ||
        ids.map((id) => document.getElementById(id)?.textContent || '').join(' ').trim();
      return /^(?:Unread|Non letti)$/i.test(label);
    });
  }
  const CHAT_MARK_READ = [
    '[aria-label="Mark as read" i]', '[title="Mark as read" i]',
    '[data-tooltip="Mark as read" i]', '[aria-label="Segna come letto" i]',
    '[aria-label="Segna come letta" i]'
  ].join(',');
  const CHAT_ROW_OPTIONS = '[aria-haspopup="menu"]:is([aria-label="Options" i], [aria-label="More options" i], [aria-label="Opzioni" i])';

  async function waitForChatControl(find, timeout = 1000) {
    const limit = Date.now() + timeout;
    do {
      const match = find();
      if (match) return match;
      await new Promise((resolve) => window.setTimeout(resolve, 50));
    } while (Date.now() < limit);
    return null;
  }

  async function markAllChatsRead(button, label) {
    if (button.disabled) return;
    const shell = document.documentElement;
    const account = location.pathname.match(/\/u\/\d+(?=\/|$)/)?.[0] || '';
    const sameHome = () => isHomeRoute() && (location.pathname.match(/\/u\/\d+(?=\/|$)/)?.[0] || '') === account;
    let filter;
    let restoreFilter = false;
    let processed = 0;
    button.disabled = true;
    shell.setAttribute('data-gchat-marking-unread', '');
    try {
      goChatHome();
      filter = await waitForChatControl(() => sameHome() && findHomeUnreadFilter(), 2000);
      if (!filter) return;
      restoreFilter = filter.getAttribute('aria-checked') === 'false';
      if (restoreFilter) filter.click();
      if (!await waitForChatControl(() => sameHome() && filter.getAttribute('aria-checked') === 'true')) return;
      refreshHomeLayout();

      const seen = new Set();
      const findUnread = () => {
        if (!sameHome()) return null;
        const home = document.querySelector(HOME_LIST);
        if (!home) return null;
        return [...home.querySelectorAll('[role="listitem"][data-group-id]')]
          .map((row) => ({ row, id: row.getAttribute('data-group-id'), link: row.querySelector('[role="link"], a[href]') }))
          .find(({ row, id, link }) => id && !seen.has(id) && homeRowIsUnread(row, link));
      };

      for (let attempt = 0; attempt < 160 && sameHome(); attempt++) {
        const item = await waitForChatControl(findUnread, attempt === 0 ? 1200 : 550);
        if (!item || !sameHome()) break;
        const { row, id, link } = item;
        seen.add(id);
        link?.focus();
        let action = await waitForChatControl(() => row.querySelector(CHAT_MARK_READ), 250);
        if (!action) {
          const options = row.querySelector(CHAT_ROW_OPTIONS);
          if (!options) continue;
          options.click();
          action = await waitForChatControl(() =>
            [...document.querySelectorAll('[role="menuitem"]')].find((entry) =>
              entry.getClientRects().length &&
              /^(?:Mark as read|Segna come lett[oa])$/i.test((entry.getAttribute('aria-label') || entry.textContent).trim())
            ), 650);
          if (!action) {
            if (options.getAttribute('aria-expanded') === 'true') options.click();
            continue;
          }
        }
        if (!sameHome()) break;
        action.click();
        processed++;
        await waitForChatControl(() => !row.isConnected || !homeRowIsUnread(row, link), 800);
      }
    } catch {
      // Keep Google's remaining unread count and leave the button available for retry.
    } finally {
      if (sameHome() && restoreFilter && filter?.isConnected && filter.getAttribute('aria-checked') === 'true') {
        filter.click();
      }
      shell.removeAttribute('data-gchat-marking-unread');
      if (sameHome()) refreshHomeLayout();
      updateUnread();
      button.disabled = false;
      const remaining = !label.parentElement?.hasAttribute('data-gchat-unread-fade') && !label.parentElement?.hidden;
      button.title = remaining
        ? (processed ? 'Mark all as read · Some chats are still unread' : 'Mark all as read · Google Chat could not clear unread chats')
        : 'Mark all as read';
      const profile = conversationToolbar?.profile.querySelector('[data-gchat-account-button]');
      if (document.activeElement === document.body || document.activeElement === button) profile?.focus({ preventScroll:true });
    }
  }

  function hideNativeColorSettings() {
    const colors = document.querySelector('[aria-label="Select a seed color" i], [aria-label="Select a seed colour" i], [aria-label="Seleziona un colore di base" i]');
    if (!colors || colors.hasAttribute('data-gchat-native-color')) return;
    const headingSelector = 'h2, [role="heading"][aria-level="2"]';
    for (let group = colors.parentElement; group; group = group.parentElement) {
      const headings = [...group.querySelectorAll(headingSelector)];
      if (!headings.length) continue;
      if (headings.length === 1 && /^(?:colou?r|colore)\s*:/i.test(headings[0].textContent.trim())) {
        while (group.parentElement?.querySelectorAll(headingSelector).length === 1) {
          group = group.parentElement;
        }
        group.setAttribute('data-gchat-native-color', '');
      } else {
        const heading = headings.find((node) => /^(?:colou?r|colore)\s*:/i.test(node.textContent.trim()));
        if (heading) heading.setAttribute('data-gchat-native-color', '');
        colors.setAttribute('data-gchat-native-color', '');
      }
      break;
    }
  }

  function setHomeLayoutPreference(layout) {
    document.documentElement?.toggleAttribute?.('data-gchat-prefer-grid', layout === 'grid');
  }

  function refreshHomeLayout() {
    const home = document.querySelector(HOME_LIST);
    if (!home || home.closest('[data-gchat-sidebar]')) return;
    syncDailyCat(home);
    home.setAttribute('data-gchat-native-home', '');
    for (const row of home.querySelectorAll('[role="listitem"][data-group-id]')) {
      const link = row.querySelector('[role="link"], a[href]');
      row.toggleAttribute('data-gchat-native-unread', homeRowIsUnread(row, link));
    }
    let toolbar = document.querySelector('[aria-label="Home filter" i]');
    if (!toolbar) {
      const thread = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')]
        .find((button) => /^(?:Thread|Conversation par fil)$/i.test(button.getAttribute('aria-label')) &&
          !button.closest('[data-gchat-sidebar]'));
      toolbar = thread?.parentElement;
    }
    if (!toolbar) return;
    toolbar.setAttribute('data-gchat-home-toolbar', '');
    let views = toolbar.querySelector('[data-gchat-views]');
    function apply(layout) {
      setHomeLayoutPreference(layout);
      const list = document.querySelector(HOME_LIST);
      if (list && !list.closest('[data-gchat-sidebar]')) {
        renderHomeGrid(list, layout === 'grid' && !document.documentElement.hasAttribute('data-gchat-marking-unread'));
      }
      for (const button of views.children) button.setAttribute('aria-pressed', String(button.value === layout));
    }
    for (const button of toolbar.querySelectorAll('button, [role="button"]')) {
      if (/^(?:Thread|Conversation par fil)$/i.test(button.getAttribute('aria-label') || button.textContent.trim())) {
        button.setAttribute('data-gchat-home-thread', '');
      }
    }
    if (!views) {
      views = document.createElement('span');
      views.setAttribute('data-gchat-views', '');
      for (const layout of ['list', 'grid']) {
        const button = sidebarButton('', () => {
          try { localStorage.setItem('gchat.homeLayout', layout); } catch {}
          apply(layout);
        });
        button.value = layout;
        button.title = layout === 'list' ? 'List view' : 'Grid view';
        button.setAttribute('aria-label', button.title);
        addUiIcon(button, layout);
        views.append(button);
      }
      toolbar.append(views);
    }
    let layout;
    try { layout = localStorage.getItem('gchat.homeLayout'); } catch {}
    apply(layout === 'grid' ? 'grid' : 'list');
  }

  function homeRowIsUnread(row, link) {
    if (row.getAttribute('data-unread') === 'true' || Number(row.getAttribute('data-unread-count')) > 0) return true;
    const unreadLabel = /(?:^|\n)\s*(?:Unread|Non lett[oa])(?:\s|$)/;
    if ([row, link].some((node) => {
      if (!node) return false;
      const labels = (node.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
      return unreadLabel.test(node.getAttribute('aria-label') || '') ||
        labels.some((id) => unreadLabel.test(document.getElementById(id)?.textContent || ''));
    })) return true;
    const snippet = row.querySelector(SNIPPET);
    if (unreadLabel.test(snippet?.textContent || '')) return true;
    for (const marker of row.querySelectorAll('span, [aria-label]')) {
      if (unreadLabel.test(marker.getAttribute('aria-label') || '')) return true;
      if (!marker.firstElementChild && /^(?:Unread|Non lett[oa])$/.test(marker.textContent.trim()) &&
          !marker.closest(SNIPPET)) return true;
    }
    // Google also signals unread rows by rendering the native message preview in bold.
    return Boolean(snippet && Number(getComputedStyle(snippet).fontWeight) >= 600);
  }

  let openingHomeCard = 0;
  function openHomeCard(list, card) {
    const row = [...list.querySelectorAll('[role="listitem"][data-group-id]')]
      .find((item) => item.getAttribute('data-group-id') === card.id);
    if (!row || !isHomeRoute()) return;
    const before = location.href;
    const attempt = ++openingHomeCard;
    rememberConversation(card.id);
    const sidebarRow = [...(conversationToolbar?.root.querySelectorAll(SIDEBAR_ITEM) || [])]
      .find((item) => item.getAttribute('data-group-id') === card.id);
    const sidebarLink = sidebarRow?.querySelector('[role="link"], a[href]');
    const link = row.querySelector('[role="link"], a[href]');
    (sidebarLink || link)?.click();

    // Home can render a virtual row whose synthetic link never opens a chat.
    // Use a same-account Chat route if the native action did not navigate.
    window.setTimeout(() => {
      if (attempt !== openingHomeCard || before !== location.href || !isHomeRoute()) return;
      const account = location.pathname.match(/(?:^|\/)u\/(\d+)(?=\/|$)/)?.[1] || '0';
      let destination;
      for (const anchor of [row.querySelector('a[href]'), sidebarRow?.querySelector('a[href]')]) {
        const href = anchor?.getAttribute('href');
        if (!href) continue;
        let candidate;
        try { candidate = new URL(href, before); } catch { continue; }
        const sameAccount = candidate.pathname.match(/(?:^|\/)u\/(\d+)(?=\/|$)/)?.[1] === account;
        const conversationPath = /\/app\/chat\/[\w-]+(?:\/|$)/.test(candidate.pathname) ||
          /^#chat\/(?:dm|room)\/[\w-]+/.test(candidate.hash);
        if (candidate.origin === location.origin && sameAccount && conversationPath) {
          destination = candidate;
          break;
        }
      }
      if (!destination && location.origin === chatOrigin && /^[A-Za-z0-9_-]+$/.test(card.id)) {
        destination = new URL('/u/' + account + '/app/chat/' + card.id, before);
      }
      if (!destination) return;
      if (destination.pathname === location.pathname && destination.search === location.search) {
        location.hash = destination.hash;
      } else {
        const state = history.state;
        history.pushState(state, '', destination.href);
        window.dispatchEvent(new PopStateEvent('popstate', { state }));
        window.setTimeout(() => {
          if (attempt === openingHomeCard && location.href === destination.href &&
              !document.querySelector(CHAT_EDITOR)) location.replace(destination.href);
        }, 1700);
      }
    }, 140);
  }

  function renderHomeGrid(list, enabled) {
    const host = list.parentElement;
    if (!host) return;
    let grid = host.querySelector(':scope > [data-gchat-home-grid]');
    list.toggleAttribute('data-gchat-grid-source', enabled);
    host.toggleAttribute('data-gchat-grid-host', enabled);
    if (!enabled) { grid?.remove(); return; }
    if (!grid) {
      grid = document.createElement('div');
      grid.setAttribute('data-gchat-home-grid', '');
      grid.setAttribute('aria-label', 'Home conversations');
      host.append(grid);
    }
    const cards = [];
    for (const row of list.querySelectorAll('[role="listitem"][data-group-id]')) {
      const link = row.querySelector('[role="link"], a[href]');
      const snippet = row.querySelector(SNIPPET)?.textContent.trim();
      const label = link?.getAttribute('aria-label') || row.getAttribute('aria-label') || link?.textContent.trim();
      if (!link || !label) continue;
      const prefix = label.split('\n')[0].trim();
      const names = [...link.querySelectorAll('span, div')]
        .filter((node) => !node.children.length && !node.closest('[aria-hidden="true"]'))
        .map((node) => node.textContent.trim())
        .filter((text) => text.length > 1 && prefix.startsWith(text) && (!snippet || !text.includes(snippet)));
      const name = names.sort((left, right) => right.length - left.length)[0] ||
        prefix.replace(/(?:Yesterday|Today|\d+ min|\d{1,2}:\d{2})[^]*$/i, '').trim() || prefix;
      cards.push({
        id: row.getAttribute('data-group-id'),
        name, snippet, avatar: link.querySelector('img')?.currentSrc || '',
        timestamp: normalizePreviewTimestamp(row.getAttribute('data-display-timestamp')),
        unread: homeRowIsUnread(row, link)
      });
    }
    const signature = JSON.stringify(cards);
    if (grid.homeCards === signature) return;
    grid.homeCards = signature;
    grid.replaceChildren();
    for (const card of cards) {
      const button = sidebarButton('', () => openHomeCard(list, card));
      const avatar = document.createElement('span');
      avatar.setAttribute('data-gchat-grid-avatar', '');
      avatar.setAttribute('aria-hidden', 'true');
      avatar.textContent = card.name.split(/\s+/).slice(0, 2).map((word) => [...word][0] || '').join('').toLocaleUpperCase();
      if (/^https:\/\//.test(card.avatar)) {
        const image = document.createElement('img');
        image.alt = '';
        image.addEventListener('error', () => image.remove(), { once: true });
        image.src = card.avatar;
        avatar.prepend(image);
      }
      const title = document.createElement('strong');
      title.textContent = card.name;
      if (card.unread) button.setAttribute('data-gchat-card-unread', '');
      const preview = document.createElement('span');
      preview.setAttribute('data-gchat-grid-preview', '');
      preview.textContent = card.snippet || '';
      const time = document.createElement('time');
      time.textContent = previewTime(card.timestamp);
      button.append(avatar, title, time, preview);
      grid.append(button);
    }
  }

  function refreshMeetSection(root, direct) {
    const meetings = [...direct.querySelectorAll('[role="listitem"][data-group-id]')]
      .filter((row) => row.querySelector('[aria-label="Meeting conversation" i], [data-tooltip="Meeting conversation" i], [aria-label="Conversazione della riunione" i]'))
      .map((row) => {
        const link = row.querySelector('[role="link"]');
        const name = link?.getAttribute('aria-label') || link?.textContent.trim();
        return { row, name, id: row.getAttribute('data-group-id') };
      }).filter(({ name }) => name);
    const key = JSON.stringify(meetings.map(({ id, name }) => [id, name]));
    const moved = new Set(meetings.map(({ row }) => row));
    for (const row of direct.querySelectorAll('[role="listitem"][data-group-id]')) {
      row.toggleAttribute('data-gchat-meeting-source', moved.has(row));
    }
    let section = root.querySelector('[data-gchat-meet]');
    if (!meetings.length) { section?.remove(); return; }
    if (!section) {
      section = document.createElement('details');
      section.setAttribute('data-gchat-meet', '');
      section.open = true;
      const title = document.createElement('summary');
      title.textContent = 'From Meet Calls';
      section.append(title, document.createElement('div'));
      root.append(section);
    }
    if (section.getAttribute('data-gchat-meet') === key) return;
    section.setAttribute('data-gchat-meet', key);
    section.lastElementChild.replaceChildren();
    for (const { id, name } of meetings) {
      section.lastElementChild.append(sidebarButton(name, () => {
        [...direct.querySelectorAll('[role="listitem"][data-group-id]')]
          .find((item) => item.getAttribute('data-group-id') === id)?.querySelector('[role="link"]')?.click();
      }));
    }
  }

  function updateSidebarControls() {
    conversationToolbar.root.toggleAttribute('data-gchat-compact', compactSidebar);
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
    if (document.createElementNS && toggle.parentElement && !toggle.parentElement.querySelector('[data-gchat-section-menu]')) {
      const menu = sidebarButton('', () => {
        section.querySelector('[data-gchat-list-toggle]')?.click();
      });
      menu.title = 'Show more or fewer ' + type;
      menu.setAttribute('aria-label', menu.title);
      menu.setAttribute('data-gchat-section-menu', '');
      addUiIcon(menu, 'more');
      toggle.parentElement.setAttribute('data-gchat-section-header-row', '');
      toggle.after(menu);
    }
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
      const count = Number.parseInt(badge.textContent, 10);
      badge.setAttribute('data-gchat-section-count', count > 0 ? '' : 'empty');
      if (count > 0) title.setAttribute('data-gchat-count', String(count));
      else title.removeAttribute('data-gchat-count');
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
      const timestamp = normalizePreviewTimestamp(row.getAttribute('data-display-timestamp'));
      const message = snippet.textContent.replace(/\s+/g, ' ').trim().slice(0, 240);
      if (!id || !timestamp || !message) continue;
      const previous = previews.get(id);
      if (previous && Number(previous.timestamp) > Number(timestamp)) continue;
      previews.delete(id);
      previews.set(id, { timestamp, message });
    }
    if (lists.size !== previewLists.size || [...lists].some((list) => !previewLists.has(list))) {
      if (!previewWatch) previewWatch = new MutationObserver(scheduleRead);
      previewWatch.disconnect();
      for (const list of lists) previewWatch.observe(list, {
        ...CONTENT, attributes: true, attributeFilter: ['data-display-timestamp']
      });
      previewLists = lists;
    }
    while (previews.size > PREVIEW_LIMIT) previews.delete(previews.keys().next().value);
  }

  const sidebarTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const sidebarDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

  function normalizePreviewTimestamp(value) {
    if (!/^\d{10}(?:\d{3}|\d{6})?$/.test(value || '')) return '';
    return value.padEnd(13, '0').slice(0, 13);
  }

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
      const timestamp = normalizePreviewTimestamp(row.getAttribute('data-display-timestamp'));
      const cached = previews.get(id);
      const message = cached && (!timestamp || Number(cached.timestamp) >= Number(timestamp)) ? cached.message : '';
      const time = previewTime(message ? cached.timestamp : timestamp || cached?.timestamp || '');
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
    if (root) sidebarWatch.observe(root, {
      ...CONTENT, attributes: true, attributeFilter: ['aria-label', 'data-unread-count']
    });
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

  function updateUnread() {
    const count = readUnreadCount();
    lastRead = Date.now();

    refreshChatNavigation();
    aimWatchers();

    let hasUnread = readHasUnread();
    if (hasUnread === null) hasUnread = lastHasUnread === null ? count > 0 : lastHasUnread;

    const unread = conversationToolbar?.profile.querySelector('[data-gchat-profile-unread]');
    if (unread) {
      const label = unread.querySelector('[data-gchat-profile-unread-label]');
      const text = count > 0 ? count + ' unread' : hasUnread ? 'Unread' : '';
      if (text) {
        if (label.textContent !== text) label.textContent = text;
        unread.removeAttribute('data-gchat-unread-fade');
        unread.hidden = false;
      } else if (!unread.hidden && !unread.hasAttribute('data-gchat-unread-fade')) {
        unread.setAttribute('data-gchat-unread-fade', '');
      }
    }

    // The favicon says unread, the window is on screen, yet the sidebar gave
    // no number: the markup has moved again. Say so once, or the dock badge
    // and the title count just quietly stop. Only after thirty seconds of it,
    // so a page still drawing its sidebar does not count.
    if (hasUnread && count === 0 && !document.hidden) {
      if (mismatchSince === 0) {
        mismatchSince = lastRead;
      } else if (mismatchSince !== Infinity && lastRead - mismatchSince >= MISMATCH_MS) {
        logEvent('unread-counter-unavailable');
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
    syncDailyCat();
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
  const MEET_APP_KEY = 'gchat.preferMeetApp';
  let preferMeetApp = false;
  try { preferMeetApp = window.localStorage.getItem(MEET_APP_KEY) === 'true'; } catch {}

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
    // Google sometimes wraps the clicked meeting URL in its /url redirect.
    if (target.origin === 'https://www.google.com' && target.pathname === '/url') {
      try {
        const redirected = new URL(target.searchParams.get('q') || target.searchParams.get('url'));
        if (redirected.origin === 'https://meet.google.com' && !redirected.username && !redirected.password) {
          target = redirected;
        }
      } catch {}
    }
    const meet = target.origin === 'https://meet.google.com';
    const args = { url: target.href };
    if (meet && preferMeetApp) args.preferMeetApp = true;
    invoke('open_external_url', args).then((fellBack) => {
      if (meet && fellBack) reportMeetStatus('Google Meet opened in the default browser.');
    }).catch(() => {
      if (meet) reportMeetStatus('Could not open this Google Meet link.');
    });
  }

  let meetStatusTimer;
  function reportMeetStatus(message) {
    let status = document.querySelector('[data-gchat-meet-status]');
    if (!status) {
      status = document.createElement('div');
      status.setAttribute('data-gchat-meet-status', '');
      status.setAttribute('role', 'status');
      (document.body || document.documentElement).append(status);
    }
    status.textContent = message;
    if (meetStatusTimer) window.clearTimeout(meetStatusTimer);
    meetStatusTimer = window.setTimeout(() => status.remove(), 5000);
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
      handOff(url);
      // Some buttons create a blank popup first and then assign its URL.
      // Keep that two-step handoff working without creating a real webview.
      let href = url ? String(url) : '';
      let closed = false;
      const navigate = (next) => {
        if (closed) return;
        href = String(next);
        handOff(href);
      };
      return {
        get closed() { return closed; },
        close() { closed = true; },
        focus: ignore,
        blur: ignore,
        postMessage: ignore,
        document: null,
        get location() {
          return {
            get href() { return href; },
            set href(next) { navigate(next); },
            assign: navigate,
            replace: navigate
          };
        },
        set location(next) { navigate(next); }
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
        at.dispatchEvent(replay);
        logEvent('clipboard-image-replayed');
        return;
      }
    } catch {
      logEvent('clipboard-read-failed');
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

  let notifySeq = window.crypto?.getRandomValues(new Uint32Array(1))[0] % 0x7fff0000 || 0;
  const liveNotifications = new Map();
  const recentMessageTags = new Set();

  // Chat may play its notification asset before or after creating a desktop
  // alert. Pair those two signals, substituting a generic alert when only the
  // audio signal reaches this WebView (including Google's notification test).
  const ALERT_PAIR_WINDOW_MS = 850;
  const unpairedSounds = [];
  const unpairedAlerts = [];
  function pairChatAlert(isSound) {
    const own = isSound ? unpairedSounds : unpairedAlerts;
    const other = isSound ? unpairedAlerts : unpairedSounds;
    const now = Date.now();
    while (other[0] && now - other[0].at >= ALERT_PAIR_WINDOW_MS) other.shift();
    const pair = other.shift();
    if (pair) {
      pair.matched = true;
      return;
    }
    const entry = { at: now, matched: false };
    own.push(entry);
    window.setTimeout(() => {
      const index = own.indexOf(entry);
      if (index >= 0) own.splice(index, 1);
      if (isSound && !entry.matched) {
        invoke('show_notification', { id: ++notifySeq, title: 'Google Chat', body: 'Chat notification' }).catch(ignore);
      }
    }, ALERT_PAIR_WINDOW_MS);
  }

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

      if (onMac) {
        // Chat uses a message id/sender id tag for incoming-message alerts.
        // Match that format only. A plain tag can represent an entire thread.
        if (typeof this.tag === 'string' && /^[\w=-]{8,}\/[\w=-]{8,}$/.test(this.tag)) {
          if (recentMessageTags.has(this.tag)) return;
          recentMessageTags.add(this.tag);
          if (recentMessageTags.size > MAX_LIVE_NOTIFICATIONS) {
            recentMessageTags.delete(recentMessageTags.values().next().value);
          }
        }
        pairChatAlert(false);
      }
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

  function useMacNotificationAudio() {
    const AudioElement = window.HTMLAudioElement;
    if (!onMac || !AudioElement) return;

    function isChatTone(audio) {
      if (!(audio instanceof AudioElement) || audio.controls || audio.srcObject) return false;
      const source = audio.currentSrc || audio.getAttribute('src') ||
        audio.querySelector?.('source[src]')?.getAttribute('src');
      if (!source) return false;
      try {
        const url = new URL(source, location.href);
        return (url.origin === 'https://ssl.gstatic.com' || url.origin === 'https://www.gstatic.com') &&
          /^\/chat\/sounds\/(?:hub_)?chat_notification_[^/]+\.(?:mp3|ogg|wav)$/i.test(url.pathname);
      } catch {
        return false;
      }
    }

    function handleTone(audio) {
      if (!audio.muted && audio.volume !== 0) pairChatAlert(true);
    }

    // Hook the owner of play so a call through the media prototype cannot
    // bypass the filter. WebKit never starts a notification sound.
    const prototype = (window.HTMLMediaElement || AudioElement).prototype;
    const play = prototype.play;
    prototype.play = function (...args) {
      if (!isChatTone(this)) return play.apply(this, args);
      handleTone(this);
      return Promise.resolve();
    };
    document.addEventListener('play', (event) => {
      const audio = event.target;
      if (!isChatTone(audio)) return;
      audio.pause();
      handleTone(audio);
    }, true);
  }

  function installNotifications() {
    window.Notification = GChatNotification;
    useMacNotificationAudio();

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

  function openNotificationPreview(notification) {
    const normalize = (text) => String(text).replace(/\s+/g, ' ').trim();
    const title = normalize(notification.title);
    const body = normalize(notification.body);
    if (!title || !body) return;
    const matches = new Map();
    for (const row of document.querySelectorAll(SNIPPET_ROW)) {
      const snippet = row.querySelector(SNIPPET);
      const link = row.querySelector('[role="link"], a[href]');
      if (!snippet || !link || normalize(snippet.textContent) !== body) continue;
      const titleMatches = [...link.querySelectorAll('span, div')].some((node) =>
        !node.children.length && !snippet.contains(node) && normalize(node.textContent) === title
      );
      if (titleMatches) matches.set(row.getAttribute('data-group-id'), link);
    }
    if (matches.size === 1) matches.values().next().value.click();
  }

  // Rust reports a click here on macOS and Linux.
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
        else if (onMac) openNotificationPreview(notification);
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
    logEvent('offline-page-shown');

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

  function showStartupScreen() {
    // When the page-load fallback runs on an already interactive document, let
    // Chat display immediately. This only covers the initial WebView paint.
    if (document.readyState !== 'loading' || !document.createElementNS) return;
    if (!document.documentElement) {
      const root = new MutationObserver(() => {
        if (!document.documentElement) return;
        root.disconnect();
        showStartupScreen();
      });
      root.observe(document, { childList:true });
      return;
    }
    const style = document.createElement('style');
    style.textContent = `
      [data-gchat-startup] {
        position:fixed; inset:0; z-index:2147483647;
        display:grid; place-content:center; justify-items:center; gap:13px;
        background:#131b25; color:#e7edf5; pointer-events:none; opacity:1;
        font:500 13px/1.3 system-ui,sans-serif;
      }
      [data-gchat-startup-mark] {
        display:grid; place-items:center; position:relative;
        width:38px; height:32px; border-radius:12px;
        background:#203f37; color:#8decbb; font-weight:750; letter-spacing:2px;
      }
      [data-gchat-startup-mark]::after {
        content:""; position:absolute; inset:auto auto -3px 8px;
        width:8px; height:8px; background:#203f37; transform:skewY(-30deg);
      }
      [data-gchat-startup][data-gchat-startup-ready] { opacity:0; }
      @media(prefers-reduced-motion:no-preference) {
        [data-gchat-startup] { transition:opacity 140ms ease-out; }
        [data-gchat-startup-mark] { animation:gchat-startup-pulse 980ms ease-in-out infinite alternate; }
        @keyframes gchat-startup-pulse { from { opacity:.62; } }
      }
    `;
    const overlay = document.createElement('div');
    overlay.setAttribute('data-gchat-startup', '');
    overlay.setAttribute('role', 'status');
    const mark = document.createElement('span');
    mark.setAttribute('data-gchat-startup-mark', '');
    mark.setAttribute('aria-hidden', 'true');
    mark.textContent = '···';
    overlay.append(mark, document.createTextNode('Opening Chat'));
    (document.head || document.documentElement).append(style);
    document.documentElement.append(overlay);

    let closing = false;
    const observer = new MutationObserver(checkReady);
    const timeout = window.setTimeout(dismiss, 3600);
    function dismiss() {
      if (closing) return;
      closing = true;
      observer.disconnect();
      window.clearTimeout(timeout);
      overlay.setAttribute('data-gchat-startup-ready', '');
      window.setTimeout(() => { overlay.remove(); style.remove(); }, 155);
    }
    function checkReady() {
      if (document.querySelector('[data-gchat-sidebar]') &&
          document.querySelector('[role="main"], [data-gchat-conversation-pane], ' + HOME_LIST)) dismiss();
    }
    observer.observe(document.documentElement, { childList:true, subtree:true, attributes:true,
      attributeFilter:['data-gchat-sidebar', 'data-gchat-conversation-pane'] });
    checkReady();
  }

  /* ------------------------------------------------------------------ boot */

  function whenLoaded(callback) {
    if (document.readyState === 'complete') callback();
    else window.addEventListener('load', callback);
  }

  // Install Chat integrations only where the capability permits them.
  if (isChatPage()) {
    showStartupScreen();
    // Chat itself. All of it.
    installLinkPolicy(everyForeignLink);
    window.addEventListener('gchat-home', goChatHome);
    installShortcuts();
    try { setHomeLayoutPreference(window.localStorage.getItem('gchat.homeLayout')); } catch {}
    installImagePaste();
    installNotifications();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', installChatLayout, { once: true });
    } else {
      installChatLayout();
    }

    whenReady(() => {
      logEvent('chat-ready');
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
