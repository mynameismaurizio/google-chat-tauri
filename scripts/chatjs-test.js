#!/usr/bin/env node
/*
 * Runs chat.js against a stand-in for Google's page.
 *
 *     node scripts/chatjs-test.js
 *
 * `node --check` proves the file parses; this proves it behaves. The script is
 * an IIFE with no exports, so everything under test is reached the way Chat
 * reaches it: through `window.Notification`, through `window.open`, and through
 * the listeners it registers on `document`. The fakes below implement only what
 * chat.js actually touches -- when it starts touching more, this will say so by
 * failing rather than by pretending.
 *
 * What it cannot cover: anything that needs Google's real markup or a real
 * Tauri bridge. The unread scraper is exercised against a hand-built DOM, not
 * Chat's.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SCRIPTS = path.join(__dirname, '..', 'src-tauri', 'src', 'inject');
const SCRIPT = fs.readFileSync(path.join(SCRIPTS, 'chat.js'), 'utf8');

let failures = 0;

function check(name, ok, detail) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  -- ${detail}`}`);
  if (!ok) failures++;
}

function element(tagName) {
  const attributes = new Map();
  const handlers = new Map();
  const children = [];
  return {
    tagName, children,
    style: { setProperty() {} },
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: (name) => attributes.get(name) ?? null,
    hasAttribute: (name) => attributes.has(name),
    removeAttribute: (name) => attributes.delete(name),
    toggleAttribute(name, add) {
      if (add) attributes.set(name, '');
      else attributes.delete(name);
    },
    append: (...nodes) => children.push(...nodes),
    prepend: (...nodes) => children.unshift(...nodes),
    focus() {},
    get firstElementChild() { return children[0]; },
    get lastElementChild() { return children[children.length - 1]; },
    querySelector(selector) {
      for (const child of children) {
        if (child.hasAttribute(selector.slice(1, -1))) return child;
        const match = child.querySelector(selector);
        if (match) return match;
      }
      return null;
    },
    addEventListener: (type, handler) => handlers.set(type, handler),
    click: () => handlers.get('click')?.(),
    fire: (type, event) => handlers.get(type)?.(event)
  };
}

/** A document with the handful of methods chat.js uses, and captured listeners. */
function makeDocument(dom = {}) {
  const listeners = {};
  const elements = new Map();
  const head = dom.head || { children: [{}] };
  head.appendChild = (element) => { elements.set(element.id, element); };

  return {
    createElement: dom.createElement || element,
    createTextNode: (text) => Object.assign(element('#text'), { textContent: text }),
    documentElement: dom.documentElement || {},

    listeners,
    addEventListener(type, handler, capture) {
      (listeners[type] = listeners[type] || []).push({ handler, capture });
    },
    querySelectorAll: dom.querySelectorAll || (() => []),
    querySelector(selector) {
      if (['#gb', '[role="banner"]', 'header'].includes(selector)) return dom.header || null;
      return dom.querySelector ? dom.querySelector(selector) : null;
    },
    getElementById(id) {
      return elements.get(id) || (dom.getElementById ? dom.getElementById(id) : null);
    },
    // `head` and `readyState` are only touched by the error-page fingerprint;
    // a head with something in it is what every real page has.
    readyState: dom.readyState || 'complete',
    head,
    body: dom.body || { children: [{}], querySelectorAll: () => [] }
  };
}

/**
 * Load chat.js into a fresh context and hand back what it exported onto it.
 *
 * `origin` is the interesting knob: chat.js decides how much of itself to
 * install from the origin and pathname. The origin can also mark the
 * webview's own failed-load document ("null").
 */
function load({
  dom = {},
  onInvoke = () => Promise.resolve(),
  events = null,
  href,
  origin,
  navigator = { platform: 'Linux x86_64' }
} = {}) {
  const calls = [];
  const document = makeDocument(dom);

  const windowListeners = {};
  const intervals = [];
  const timeouts = [];

  const window = {
    top: null,
    self: null,
    // `origin` as well as `href`: chat.js compares a link's origin against
    // this one, and a location without it makes every link look external.
    location: {
      href: href || 'https://mail.google.com/chat/u/0/',
      origin: origin || 'https://mail.google.com',
      get pathname() { return new URL(this.href).pathname; },
      get hash() { return new URL(this.href).hash; },
      set hash(value) {
        const url = new URL(this.href);
        url.hash = value;
        this.href = url.href;
      },
      assign: () => {}
    },
    windowListeners,
    dispatchEvent(event) {
      for (const listener of windowListeners[event.type] || []) listener(event);
    },
    addEventListener(type, handler) {
      (windowListeners[type] = windowListeners[type] || []).push(handler);
    },
    setInterval: (fn) => intervals.push(fn),
    clearInterval: () => {},
    // Queued, like rAF below, so a test decides when a scheduled read happens.
    setTimeout: (fn) => timeouts.push(fn),
    open: function nativeOpen() {},
    ServiceWorkerRegistration: function () {},
    __TAURI_INTERNALS__: {
      invoke(command, args) {
        calls.push({ command, args });
        // A throwing `onInvoke` stands in for a command the ACL turned down,
        // which arrives at the page as a rejected promise, not a throw.
        try {
          return Promise.resolve(onInvoke(command, args));
        } catch (err) {
          return Promise.reject(err);
        }
      }
    }
  };
  window.top = window;
  window.self = window;
  window.ServiceWorkerRegistration.prototype = {
    showNotification: () => Promise.resolve(),
    getNotifications: () => Promise.resolve([])
  };
  // The event bridge is optional; chat.js must survive its absence.
  window.__TAURI__ = { event: events };

  // In a browser the global object *is* window, so `X` and `window.X` are the
  // same thing. Model that rather than a separate globals bag, or the fakes
  // diverge from the page in ways the app would never hit.
  const context = vm.createContext(window);
  context.window = window;
  context.document = document;
  context.console = console;
  // A vm context gets the ECMAScript intrinsics and nothing else: `URL` is a
  // web API, and without it `isCrossOrigin` throws into its own catch and calls
  // every link same-origin. Every webview has it.
  context.URL = URL;
  context.atob = atob;
  context.Blob = Blob;
  context.createImageBitmap = dom.createImageBitmap;
  context.HTMLAudioElement = dom.HTMLAudioElement;
  context.history = {
    state: {},
    pushState(_state, _title, path) { window.location.href = new URL(path, window.location.href).href; }
  };
  context.PopStateEvent = class PopStateEvent {
    constructor(type, options) { Object.assign(this, options, { type }); }
  };
  context.getComputedStyle = dom.getComputedStyle || (() => ({ backgroundColor: "transparent" }));
  context.ResizeObserver = class { observe() {} disconnect() {} };
  window.localStorage = dom.localStorage;
  window.innerWidth = 1000;

  // The image paste replay reads the platform, then builds a paste event of
  // its own. These are the four web APIs it touches, cut down to what it uses.
  context.navigator = navigator;
  context.File = class File {
    constructor(parts, name, options) {
      this.parts = parts;
      this.name = name;
      this.type = options.type;
    }
  };
  context.DataTransfer = class DataTransfer {
    constructor() {
      this.files = [];
      this.items = { add: (file) => this.files.push(file) };
    }
    get types() {
      return this.files.length ? ['Files'] : [];
    }
  };
  context.ClipboardEvent = class ClipboardEvent {
    constructor(type, init) {
      Object.assign(this, init, { type, isTrusted: false });
    }
  };

  // Same reasoning for rAF, which chat.js uses to wait out Chat's own search
  // animation. Queued rather than run, so a test can step the frames it wants
  // and assert what happened after each -- running it inline would recurse the
  // whole retry loop before the fake DOM had a chance to change.
  const frames = [];
  context.requestAnimationFrame = (fn) => frames.push(fn);
  const drainFrames = (count = 1) => {
    for (let i = 0; i < count; i++) {
      const next = frames.shift();
      if (!next) return;
      next();
    }
  };

  // The unread watcher, cut down to what a test needs to see: what each
  // observer is aimed at, and a way to tell it something changed.
  const observers = [];
  context.MutationObserver = class MutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      observers.push(this);
    }
    observe(target, options) {
      this.targets.push({ target, options });
    }
    disconnect() {
      this.targets = [];
    }
    fire() {
      this.callback([], this);
    }
  };
  const runTimeouts = () => timeouts.splice(0).forEach((fn) => fn());

  // Real time plus whatever a test has skipped ahead, so code that measures a
  // budget still sees the clock move by itself.
  let skipped = 0;
  context.Date = class extends Date {
    static now() {
      return super.now() + skipped;
    }
  };
  const advance = (ms) => {
    skipped += ms;
  };

  vm.runInContext(SCRIPT, context, { filename: 'chat.js' });
  return {
    window,
    document,
    calls,
    drainFrames,
    observers,
    timeouts,
    runTimeouts,
    advance,
    tick: () => intervals.forEach((fn) => fn())
  };
}

/** Fire a listener chat.js registered on `window` rather than on `document`. */
function fireWindow(window, type) {
  for (const handler of window.windowListeners[type] || []) handler({ type });
}

/** Let the promise chain behind an invoke settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** Fire a captured listener as the page would. */
function fire(document, type, event) {
  for (const { handler } of document.listeners[type] || []) handler(event);
}

const anchor = (href, target) => ({ tagName: 'A', href, target, parentElement: null });

console.log('[1/9] boot');
{
  const { window, document, calls } = load({ href: 'https://mail.google.com/chat/u/0/?hl=en#chat/dm/AAAA' });
  const attached = calls.find((c) => c.command === 'page_log');
  check('reports readiness using only a fixed event name',
    !!attached && JSON.stringify(attached.args) === '{"event":"chat-ready"}');
  check('replaces window.Notification', typeof window.Notification === 'function');
  check('keeps the native window.open reachable', typeof window.open.__gchat_native === 'function');
  check('registers click and keydown listeners', !!document.listeners.click && !!document.listeners.keydown);

  // Injected twice on purpose; the second run must do nothing.
  const before = calls.length;
  vm.runInContext(SCRIPT, window, { filename: 'chat.js' });
  check('is idempotent per document', calls.length === before, `${calls.length - before} extra call(s)`);
}

/*
 * chat.js is attached to the webview, so it runs on every page this window
 * lands on -- a country sign-in domain, an employer's identity provider, a
 * marketing page after a sign out. Only Chat gets the whole file. This is the
 * section that says so.
 */
console.log('[2/9] where it runs');
{
  // Somebody's identity provider, mid sign-in.
  const idp = load({
    origin: 'https://login.example.test',
    href: 'https://login.example.test/sso'
  });

  check('leaves the keyboard to an identity provider', !idp.document.listeners.keydown);
  check('leaves window.Notification alone off Chat', idp.window.Notification === undefined);
  check(
    'does not scrape a page that has no unread count',
    !idp.calls.some((c) => c.command === 'set_unread_count')
  );
  check(
    'does not announce itself where the bridge cannot hear it',
    !idp.calls.some((c) => c.command === 'page_log')
  );

  let prevented = 0;
  const clickOn = (context, target) =>
    fire(context.document, 'click', {
      target,
      preventDefault: () => prevented++,
      stopPropagation: () => {}
    });

  // The whole reason anything at all runs here: wry has no window-open handler,
  // so a link asking for a second window opens nothing and looks broken.
  clickOn(idp, anchor('https://login.example.test/help', '_blank'));
  check(
    'still catches a link that asks for a window nobody will open',
    idp.window.location.href === 'https://login.example.test/help',
    'a _blank link went nowhere'
  );
  check('window.open is answered too', typeof idp.window.open.__gchat_native === 'function');

  // And the one that used to be taken and no longer is. An ordinary link is
  // something the page can follow by itself, and taking it stops the page's own
  // click handler -- which on a sign-in form is where the sign-in happens.
  const before = idp.calls.length;
  clickOn(idp, anchor('https://elsewhere.example.test/next'));
  check('leaves an ordinary link to the page it is on', prevented === 1, `prevented ${prevented}`);
  check('and asks Rust nothing about it', idp.calls.length === before);

  // Reported in the wild: signed out onto a Google marketing page, where "Sign
  // in" is the only way back. It has to still be a link that works.
  const marketing = load({
    origin: 'https://workspace.google.com',
    href: 'https://workspace.google.com/intl/en-US/gmail/'
  });
  let stopped = 0;
  fire(marketing.document, 'click', {
    target: anchor('https://accounts.google.com/ServiceLogin'),
    preventDefault: () => stopped++,
    stopPropagation: () => {}
  });
  check('never swallows the way back to the sign-in form', stopped === 0);

  for (const path of ['/mail/u/0/', '/chatty']) {
    const gmail = load({ href: `https://mail.google.com${path}` });
    check(`leaves Chat integration off Gmail ${path}`, !gmail.document.listeners.keydown &&
      gmail.window.Notification === undefined && gmail.calls.length === 0);
  }
  const exactChat = load({ href: 'https://mail.google.com/chat' });
  check('installs the bridge at the exact Gmail Chat path', !!exactChat.document.listeners.keydown);

  // The failed-load document: no origin, and nothing to offer it but the page
  // that replaces it. Section 8 covers that page itself.
  const failed = load({ origin: 'null', href: 'https://mail.google.com/chat/u/0' });
  check('leaves the failed-load document unhandled', !failed.document.listeners.click);
  check('and untouched by the notification shim', failed.window.Notification === undefined);
}

console.log('[2b/9] compact layout');
{
  const status = element('button');
  status.textContent = 'Active';
  status.setAttribute('aria-label', 'Your status: Active');
  status.setAttribute('aria-haspopup', 'menu');
  status.closest = () => null;
  const brand = element('a');
  brand.isConnected = true;
  brand.offsetWidth = 100;
  brand.getBoundingClientRect = () => ({ top: 10, right: 112, width: 100, height: 34 });
  const header = element('header');
  header.querySelectorAll = (selector) => selector.includes('Chat logo') ? [brand] : [status];
  header.prepend = (node) => header.children.unshift(node);
  const originalNewChat = element('button');
  originalNewChat.isConnected = true;
  let opens = 0;
  originalNewChat.addEventListener('click', () => opens++);
  const body = element('body');
  body.querySelectorAll = () => [];
  const identity = element('a');
  const queryHeader = header.querySelector.bind(header);
  header.querySelector = (selector) => selector.includes('Google Account:') ? identity : queryHeader(selector);
  const { document, observers, drainFrames, calls } = load({
    dom: {
      header,
      createElement(tag) {
        const node = element(tag);
        return node;
      },
      querySelector: (selector) => selector.includes('New chat') ? originalNewChat : body.querySelector(selector)
    }
  });
  const style = document.getElementById('gchat-layout');
  check('installs a document-local stylesheet on Chat', style && style.tagName === 'style');
  check('keeps the presence button and its accessible label',
    status.getAttribute('data-gchat-presence') === 'active' && status.getAttribute('aria-label') === 'Your status: Active');
  const dot = status.querySelector('[data-gchat-dot]');
  check('renders one real presence dot that screen readers skip',
    dot?.getAttribute('aria-hidden') === 'true');
  const brandedControl = header.querySelector('[data-gchat-brand]');
  const brandLabel = brandedControl.querySelector('[data-gchat-brand-label]');
  check('uses the generic Chat label and identifies the home action',
    brandLabel.textContent === 'Chat' && brandedControl.getAttribute('aria-label') === 'Google Chat home');
  status.setAttribute('aria-label', 'Your status: Do not disturb');
  const headerObserver = observers.find((observer) => observer.targets.some(({ target }) => target === header));
  headerObserver.fire();
  headerObserver.fire();
  drainFrames();
  const compose = header.querySelector('[data-gchat-new-chat]');
  compose.click();
  check('the header has one icon-only New chat control that opens the native menu',
    opens === 1 && compose.textContent === '+' && compose.getAttribute('aria-label') === 'New chat' &&
    header.children[0].children[1] === compose && originalNewChat.hasAttribute('data-gchat-original-new-chat'));
  check('updates the presence color when the web app changes status',
    status.getAttribute('data-gchat-presence') === 'busy' &&
    status.querySelector('[data-gchat-dot]') === dot);

  const lastNameReport = () => calls.filter(({ command }) => command === 'set_first_name').at(-1)?.args.name;
  identity.setAttribute('aria-label', 'Google Account: Élodie Example (private@example.test)');
  headerObserver.fire();
  drainFrames();
  check('uses only the first name for branding and the native title',
    brandLabel.textContent === 'Élodie’s Chat' && lastNameReport() === 'Élodie');
  identity.setAttribute('aria-label', 'Google Account: Alex Example (alex@example.test)');
  headerObserver.fire();
  drainFrames();
  check('updates branding when the account changes',
    brandLabel.textContent === 'Alex’s Chat' && lastNameReport() === 'Alex');
  identity.setAttribute('aria-label', 'Google Account: private@example.test');
  headerObserver.fire();
  drainFrames();
  check('restores generic branding when the account exposes only an email address',
    brandLabel.textContent === 'Chat' && lastNameReport() === null);

  const pending = load({ dom: { readyState: 'loading' } });
  check('waits for the document to finish parsing', !pending.document.getElementById('gchat-layout'));
  pending.document.readyState = 'interactive';
  fire(pending.document, 'DOMContentLoaded', {});
  check('installs layout when the document is ready', !!pending.document.getElementById('gchat-layout'));

  const gmail = load({ href: 'https://mail.google.com/mail/u/0/', dom: { header } });
  const signIn = load({ origin: 'https://accounts.google.com', href: 'https://accounts.google.com/ServiceLogin' });
  check('keeps the stylesheet off Gmail and sign-in',
    !gmail.document.getElementById('gchat-layout') && !signIn.document.getElementById('gchat-layout'));
}

console.log('[2c/9] conversation navigation');
{
  const header = element('header');
  header.querySelectorAll = () => [];
  header.prepend = (group) => {
    header.children.unshift(group);
    const append = group.append;
    group.append = (child) => {
      child.parentElement = group;
      append(child);
    };
  };
  const sidebar = element('div');
  sidebar.prepend = (node) => sidebar.children.unshift(node);
  sidebar.insertBefore = (node, next) => {
    sidebar.children.splice(sidebar.children.indexOf(node), 1);
    sidebar.children.splice(sidebar.children.indexOf(next), 0, node);
  };
  sidebar.contains = (node) => sidebar.children.includes(node);
  sidebar.getBoundingClientRect = () => ({ bottom: 800 });
  const oldQuery = sidebar.querySelector.bind(sidebar);
  const stored = new Map([['gchat.sidebarWidth', '260']]);
  const body = element('body');
  const removeDialog = (dialog) => {
    const index = body.children.indexOf(dialog);
    if (index >= 0) body.children.splice(index, 1);
  };
  body.querySelectorAll = () => sidebar.children.filter((node) => node.tagName === 'section');
  const documentElement = element('html');
  const widths = new Map();
  documentElement.style.setProperty = (key, value) => widths.set(key, value);
  const shell = element('c-wiz');
  shell.offsetWidth = 250;
  shell.parentElement = { offsetWidth: 1000 };
  shell.getBoundingClientRect = () => ({ width: 250, height: 600, right: 250, top: 65 });
  sidebar.closest = () => shell;
  let homeClicks = 0;
  let searchFocus = 0;
  const shortcuts = element('section');
  let mentionClicks = 0;
  const nativeShortcuts = {
    home: { click: () => homeClicks++ },
    mentions: { click: () => mentionClicks++ },
    starred: { click() {} },
    drafts: { click() {} }
  };
  shortcuts.querySelector = (selector) => Object.entries(nativeShortcuts)
    .find(([name]) => selector.includes('/app/' + name))?.[1] || null;
  shortcuts.querySelectorAll = () => [];
  sidebar.querySelector = (selector) => selector === '[data-section-type="10"]' ? shortcuts : oldQuery(selector);
  const names = { '1': { textContent: 'Direct messages' }, '2': { textContent: 'Spaces' } };
  const unreadSpaces = element('span');
  unreadSpaces.textContent = '4';
  const unreadChats = element('span');
  unreadChats.textContent = '0';
  const showAll = element('button');
  showAll.textContent = 'Show all';
  showAll.closest = () => null;
  const spacesPanel = element('div');
  spacesPanel.contains = (node) => node === showAll;
  spacesPanel.getBoundingClientRect = () => ({ top: 93, height: 418 });
  const chatSections = ['1', '2'].map((type) => {
    const section = element('section');
    const toggle = element('button');
    toggle.setAttribute('aria-labelledby', `name-${type} unread-${type}`);
    toggle.setAttribute('aria-expanded', 'false');
    toggle.addEventListener('click', () => toggle.setAttribute('aria-expanded', 'true'));
    section.setAttribute('data-section-type', type);
    section.querySelector = (selector) => selector.includes('aria-labelledby') ? toggle : null;
    section.querySelectorAll = () => type === '2' ? [showAll] : [];
    if (type === '2') Object.defineProperty(section, 'firstElementChild', { value: spacesPanel });
    section.parentElement = sidebar;
    sidebar.append(section);
    return { section, toggle };
  });
  const extrasSection = element('section');
  extrasSection.setAttribute('data-section-type', '11');
  const appClicks = [];
  const appLinks = ['Google Drive', 'Ask Gemini'].map((name) => {
    const link = element('a');
    link.setAttribute('aria-label', name);
    link.addEventListener('click', () => appClicks.push(name));
    return link;
  });
  extrasSection.querySelectorAll = () => appLinks;
  sidebar.append(extrasSection);
  const timestamp = String(Date.now());
  const homeList = element('div');
  const homeItem = element('span');
  const homeSnippet = element('span');
  homeItem.setAttribute('data-group-id', 'conversation-1');
  homeItem.setAttribute('data-display-timestamp', timestamp);
  homeSnippet.textContent = 'Fixture preview text';
  homeSnippet.closest = () => homeItem;
  homeItem.closest = () => homeList;
  const renderedSnippets = [homeSnippet];
  const sidebarItem = element('span');
  const sidebarLink = element('div');
  sidebarItem.setAttribute('data-group-id', 'conversation-1');
  sidebarItem.setAttribute('data-display-timestamp', timestamp);
  sidebarItem.querySelector = () => sidebarLink;
  const unrelatedItem = element('span');
  const unrelatedLink = element('div');
  unrelatedItem.setAttribute('data-group-id', 'conversation-2');
  unrelatedItem.setAttribute('data-display-timestamp', timestamp);
  unrelatedItem.querySelector = () => unrelatedLink;
  sidebar.querySelectorAll = () => [sidebarItem, unrelatedItem];
  const { document, calls } = load({
    origin: 'https://chat.google.com',
    href: 'https://chat.google.com/u/0/app/home',
    navigator: { platform: 'MacIntel' },
    dom: {
      header,
      createElement(tag) {
        const node = element(tag);
        if (tag === 'canvas') node.getContext = () => null;
        if (tag === 'dialog') {
          node.showModal = () => node.setAttribute('open', '');
          node.close = () => node.fire('close');
          node.remove = () => removeDialog(node);
        }
        return node;
      },
      body,
      documentElement,
      localStorage: { getItem: (key) => stored.get(key), setItem: (key, value) => stored.set(key, value) },
      getComputedStyle: () => ({ display: 'flex', flexDirection: 'row', backgroundColor: 'transparent', getPropertyValue: () => '' }),
      getElementById: (id) => ({ 'unread-2': unreadSpaces, 'unread-1': unreadChats }[id] || names[id?.slice(5)] || null),
      querySelectorAll: (selector) => selector.includes('JzStRd') ? renderedSnippets : [],
      querySelector(selector) {
        if (selector === '[data-section-type="10"]') return shortcuts;
        if (selector === 'input[name="q"]') return { offsetWidth: 100, focus: () => searchFocus++ };
        return null;
      }
    }
  });
  const toolbar = sidebar.querySelector('[data-gchat-navigation]');
  toolbar.getBoundingClientRect = () => ({ bottom: 141 });
  const resize = body.querySelector('[data-gchat-sidebar-resizer]');
  check('restores the saved sidebar width',
    widths.get('--gchat-sidebar-width') === '260px' && resize.getAttribute('aria-valuenow') === '260');
  resize.setPointerCapture = () => {};
  resize.fire('pointerdown', { button: 0, pointerId: 1, clientX: 250, preventDefault() {} });
  resize.fire('pointermove', { pointerId: 1, clientX: 290 });
  resize.fire('lostpointercapture', { pointerId: 1 });
  check('drags the sidebar and saves its new width',
    widths.get('--gchat-sidebar-width') === '300px' && stored.get('gchat.sidebarWidth') === '300');
  resize.fire('keydown', { key: 'End', preventDefault() {}, stopPropagation() {} });
  check('supports keyboard resizing within its bounds', resize.getAttribute('aria-valuenow') === '420');
  resize.fire('dblclick');
  check('resets the sidebar width on double click', stored.get('gchat.sidebarWidth') === '224');
  const unreadFooter = sidebar.querySelector('[data-gchat-profile-unread]');
  const unreadAction = unreadFooter.querySelector('[data-gchat-mark-read-button]');
  check('puts the unread count and labeled action in the profile footer',
    !unreadFooter.hidden &&
    unreadFooter.querySelector('[data-gchat-profile-unread-label]').textContent === '4 unread' &&
    unreadAction.getAttribute('aria-label') === 'Mark all as read' && unreadAction.title === 'Mark all as read');
  unreadFooter.setAttribute('data-gchat-unread-fade', '');
  unreadFooter.fire('animationend');
  check('hides the unread controls when the fade finishes', unreadFooter.hidden);
  unreadFooter.removeAttribute('data-gchat-unread-fade');
  function settingsDialog() {
    const profile = sidebar.querySelector('[data-gchat-account-button]');
    profile.click();
    sidebar.querySelector('[data-gchat-profile-menu]').lastElementChild.click();
    return body.querySelector('[data-gchat-appearance]');
  }
  function applyThemeFromDialog(name) {
    const dialog = settingsDialog();
    dialog.querySelector('[data-gchat-themes]').children.find((button) => button.value === name).click();
    dialog.lastElementChild.lastElementChild.click();
  }
  applyThemeFromDialog('Cherry');
  check('applies and remembers the chosen sidebar palette', sidebar.getAttribute('data-gchat-theme') === 'cherry' &&
    stored.get('gchat.sidebarTheme') === 'Cherry');
  applyThemeFromDialog('Default');
  check('restores Google’s sidebar colors', !sidebar.hasAttribute('data-gchat-theme'));
  const cancel = settingsDialog();
  cancel.querySelector('[data-gchat-themes]').children.find((button) => button.value === 'Midnight').click();
  cancel.lastElementChild.children[1].click();
  check('cancelling settings keeps the saved palette', stored.get('gchat.sidebarTheme') === 'Default');
  const cats = settingsDialog();
  cats.querySelector('[data-gchat-settings-tabs]').children[1].click();
  const catPane = cats.children[1].lastElementChild.children[1];
  const catToggle = catPane.children[1].lastElementChild;
  check('shows a Home setting for Daily Cat', !catPane.hidden && catToggle.checked);
  catToggle.checked = false;
  cats.lastElementChild.lastElementChild.click();
  check('remembers when Daily Cat is disabled', stored.get('gchat.dailyCat') === 'false');
  function toggleCompact() {
    const dialog = settingsDialog();
    dialog.querySelector('[data-gchat-settings-tabs]').lastElementChild.click();
    const sidebarPane = dialog.querySelector('[data-gchat-settings-pane]').hidden;
    if (!sidebarPane) throw new Error('Sidebar panel did not replace Appearance');
    const panels = dialog.children[1].lastElementChild;
    const compact = panels.lastElementChild.children[1].lastElementChild;
    compact.checked = !compact.checked;
    dialog.lastElementChild.lastElementChild.click();
  }
  const [find, shortcutRow] = toolbar.children;
  const [home, mentions, starred, drafts] = shortcutRow.children;
  mentions.click();
  check('consolidates the available shortcuts without recreating their actions',
    mentionClicks === 1 && !starred.hidden && !drafts.hidden &&
    shortcuts.hasAttribute('data-gchat-native-shortcuts'));
  const spacesHeading = chatSections[1].toggle.querySelector('[data-gchat-section-content]');
  check('aligns the native Spaces count without copying it or changing its accessible label',
    unreadSpaces.textContent === '4' && unreadSpaces.hasAttribute('data-gchat-section-count') &&
    spacesHeading.children.length === 1 && spacesHeading.getAttribute('aria-hidden') === 'true' &&
    chatSections[1].toggle.getAttribute('aria-labelledby') === 'name-2 unread-2');
  check('hides the empty visual badge', unreadChats.getAttribute('data-gchat-section-count') === 'empty');
  check('puts Spaces before Chats in both keyboard and visual order',
    sidebar.children.indexOf(chatSections[1].section) < sidebar.children.indexOf(chatSections[0].section));
  check('shows both native sections expanded with one heading each',
    chatSections[0].section.hasAttribute('data-gchat-chats') &&
    chatSections[1].section.hasAttribute('data-gchat-spaces') &&
    chatSections.every(({ toggle }) => toggle.getAttribute('aria-expanded') === 'true') &&
    names['1'].textContent === 'Chats');
  const row = element('div');
  row.setAttribute('aria-label', 'A long conversation name');
  fire(document, 'pointerover', { target: { closest: () => row } });
  check('shows the full accessible conversation name on hover', row.title === 'A long conversation name');
  home.click();
  find.click();
  check('Home stays on the current view and Find reuses Google’s search', homeClicks === 0 && searchFocus === 1);
  fire(document, 'keydown', { key: 'k', metaKey: true, preventDefault() {}, stopPropagation() {} });
  check('Cmd+K focuses Google’s full search', searchFocus === 2);
  const actions = toolbar.querySelector('[data-gchat-header-actions]');
  const tools = actions.querySelector('[data-gchat-tools]');
  check('keeps the integration buttons immediately after New chat with no duplicate sidebar row',
    actions.children.indexOf(tools) === actions.children.indexOf(actions.querySelector('[data-gchat-new-chat]')) + 1 &&
    !toolbar.children.includes(tools));
  check('shows Drive and Gemini together with accessible icon labels', !tools.hidden &&
    tools.children.map((button) => button.getAttribute('aria-label')).join(',') === 'Google Drive,Gemini' &&
    extrasSection.hasAttribute('data-gchat-tool-section'));
  tools.children.forEach((button) => button.click());
  check('both app shortcuts activate their native controls', appClicks.join(',') === 'Google Drive,Ask Gemini');
  appLinks[0].setAttribute('aria-label', 'Google Drive, 3 unread messages');
  appLinks[1].setAttribute('data-unread-count', '12');
  toggleCompact();
  toggleCompact();
  check('shows a numeric unread badge for each native integration count',
    tools.children[0].firstElementChild.textContent === '3' &&
    tools.children[1].firstElementChild.textContent === '12' &&
    tools.children[0].getAttribute('aria-label') === 'Google Drive, 3 unread');
  appLinks[0].setAttribute('aria-label', 'Google Drive');
  appLinks[1].setAttribute('data-unread-count', '0');
  toggleCompact();
  toggleCompact();
  check('clears integration badges when their native counts clear',
    tools.children.every((button) => button.firstElementChild.hidden));
  const preview = sidebarLink.querySelector('[data-gchat-preview]');
  const unrelatedPreview = unrelatedLink.querySelector('[data-gchat-preview]');
  check('matches rendered previews by conversation ID and shows timestamps',
    preview?.children[0].textContent === 'Fixture preview text' &&
    unrelatedPreview?.children[0].textContent === '' &&
    Boolean(unrelatedPreview?.children[1].textContent));
  check('uses the shorter timestamp-only style when there is no snippet',
    sidebarItem.hasAttribute('data-gchat-row-preview') &&
    unrelatedItem.hasAttribute('data-gchat-row-time') && !unrelatedItem.hasAttribute('data-gchat-row-preview'));
  const secondList = element('div');
  secondList.closest = () => null;
  const secondSnippet = element('span');
  secondSnippet.textContent = 'Preview from a different list';
  secondSnippet.closest = () => unrelatedItem;
  unrelatedItem.closest = () => secondList;
  renderedSnippets.push(secondSnippet);
  toggleCompact();
  toggleCompact();
  check('shows a second list’s preview after leaving compact mode',
    unrelatedPreview.children[0].textContent === secondSnippet.textContent &&
    unrelatedItem.hasAttribute('data-gchat-row-preview'));
  const newestTimestamp = String(Number(timestamp) + 10_000);
  homeItem.setAttribute('data-display-timestamp', newestTimestamp + '000');
  sidebarItem.setAttribute('data-display-timestamp', newestTimestamp);
  homeSnippet.textContent = 'Newest outgoing preview';
  toggleCompact();
  toggleCompact();
  check('matches a newer outgoing message across timestamp units',
    preview.children[0].textContent === homeSnippet.textContent);
  homeItem.setAttribute('data-display-timestamp', timestamp);
  homeSnippet.textContent = 'Older incoming preview';
  toggleCompact();
  toggleCompact();
  check('prevents older rendered messages from replacing the newest preview',
    preview.children[0].textContent === 'Newest outgoing preview');
  sidebarItem.setAttribute('data-display-timestamp', String(Number(newestTimestamp) + 1));
  showAll.textContent = 'Show fewer';
  toggleCompact();
  check('offers compact rows without hiding either list',
    sidebar.hasAttribute('data-gchat-compact') && stored.get('gchat.sidebarCompact') === 'true');
  check('gives the expanded native Spaces list its own scroll region',
    chatSections[1].section.hasAttribute('data-gchat-list-full') &&
    !chatSections[0].section.hasAttribute('data-gchat-list-full'));
  check('positions the full Spaces list below the sticky navigation',
    spacesPanel.getAttribute('data-gchat-list-panel') === '48');
  check('removes stale previews and keeps their contents out of IPC',
    preview?.children[0].textContent === '' && !JSON.stringify(calls).includes('Fixture preview text'));
  showAll.textContent = 'Show all';
  toggleCompact();
  check('collapsing Show all clears its full-list offset and scroll region',
    !spacesPanel.hasAttribute('data-gchat-list-panel') &&
    !chatSections[1].section.hasAttribute('data-gchat-list-full'));
  for (const name of ['System', 'Light', 'Dark', 'Midnight']) {
    applyThemeFromDialog(name);
    check(name + ' appearance applies to both navigation and supported shell surfaces',
      sidebar.getAttribute('data-gchat-theme') === name.toLowerCase() &&
      documentElement.getAttribute('data-gchat-shell') === name.toLowerCase());
  }
  const oldProfile = sidebar.querySelector('[data-gchat-profile-footer]');
  for (const [control, parent] of [[toolbar, sidebar], [oldProfile, sidebar], [tools, actions]]) {
    control.remove = () => {
      const index = parent.children.indexOf(control);
      if (index >= 0) parent.children.splice(index, 1);
    };
  }
  const restart = settingsDialog();
  toolbar.remove();
  restart.lastElementChild.lastElementChild.click();
  check('rebuilding navigation replaces the old tool group and profile footer',
    !actions.children.includes(tools) && !sidebar.children.includes(oldProfile) &&
    actions.children.filter((child) => child.hasAttribute('data-gchat-tools')).length === 1 &&
    sidebar.children.filter((child) => child.hasAttribute('data-gchat-profile-footer')).length === 1);


}

{
  const { window, calls } = load({
    origin: 'https://chat.google.com',
    href: 'https://chat.google.com/u/3/app/room/fixture',
  });
  let routeUpdates = 0;
  window.addEventListener('popstate', () => routeUpdates++);
  fireWindow(window, 'gchat-home');
  fireWindow(window, 'gchat-home');
  check('goes Home in the same standalone document and keeps the selected account',
    window.location.href === 'https://chat.google.com/u/3/app/home' && routeUpdates === 1 &&
    !calls.some((call) => call.command === 'menu_action'));

  const gmailChat = load({ href: 'https://mail.google.com/chat/u/3/#chat/room/fixture' });
  fireWindow(gmailChat.window, 'gchat-home');
  check('uses the existing document fragment on Chat in Gmail',
    gmailChat.window.location.href === 'https://mail.google.com/chat/u/3/#chat/home');
}

console.log('[3/9] notifications');
{
  let onActivation;
  const { window, calls } = load({
    events: {
      listen(event, callback) {
        if (event === 'notification-activated') onActivation = callback;
        return Promise.resolve();
      }
    }
  });
  const firstNotificationCall = calls.length;
  const chatLink = 'https://chat.google.com/room/private-room?private-query=1';
  const shown = new window.Notification('Ankur', {
    body: 'hello',
    tag: 'dm/42',
    data: { privateKey: { url: chatLink } }
  });

  const sent = calls.find((c) => c.command === 'show_notification');
  check('forwards to Rust', !!sent && sent.args.title === 'Ankur' && sent.args.body === 'hello');
  check('assigns an id the click can be matched to', !!sent && sent.args.id === shown._id);
  check('reports permission as granted', window.Notification.permission === 'granted');
  check('resolves requestPermission', typeof window.Notification.requestPermission === 'function');

  let ran = 0;
  shown.onclick = () => ran++;
  shown.addEventListener('click', () => ran++);
  const handlers = shown._dispatch('click');
  check('runs both handler styles', ran === 2, `${ran} ran`);
  check('counts what it ran', handlers === 2, `reported ${handlers}`);

  const noHandlers = new window.Notification('Quiet', {});
  check('reports zero when nothing handles a click', noHandlers._dispatch('click') === 0);

  // A throwing handler must not stop the others.
  const messy = new window.Notification('Messy', {});
  let after = 0;
  const noisy = console.error;
  console.error = () => {}; // the throw below is on purpose
  messy.onclick = () => {
    throw new Error('boom');
  };
  messy.addEventListener('click', () => after++);
  messy._dispatch('click');
  console.error = noisy;
  check('survives a handler that throws', after === 1);

  const viaWorker = window.ServiceWorkerRegistration.prototype.showNotification('SW', { body: 'b' });
  // Not `instanceof Promise`: the script runs in its own realm, so its Promise
  // is not this one. Thenable is what Chat actually depends on.
  check('routes the service worker path too', !!viaWorker && typeof viaWorker.then === 'function');
  const swCall = calls.filter((c) => c.command === 'show_notification').pop();
  check('hands service worker notifications to Rust', swCall.args.title === 'SW');

  let navigated;
  window.location.assign = (url) => { navigated = url; };
  const linked = new window.Notification('Linked', { data: { url: chatLink } });
  onActivation({ payload: shown._id });
  onActivation({ payload: linked._id });
  onActivation({ payload: 9999 });
  check('dispatches the matching notification click', ran === 4);
  check('keeps the click fallback for notifications with a Chat link', navigated === chatLink);
  check('notification creation and activation send no page log data',
    calls.slice(firstNotificationCall).every((c) => c.command !== 'page_log'));
}

{
  class Audio {
    constructor(src, { controls = false, duration = 1, connected = false } = {}) {
      Object.assign(this, { src, controls, duration, isConnected: connected });
    }
    getAttribute() { return this.src ?? null; }
    hasAttribute() { return this.src !== undefined; }
    setAttribute(_name, value) { this.src = value; }
    removeAttribute() { delete this.src; }
    addEventListener(_type, listener) { this.onEnded = listener; }
    play() { this.ended = false; this.played = this.src; }
    finish() { this.ended = true; this.onEnded?.(); }
    load() { this.loads = (this.loads || 0) + 1; }
  }

  const { calls, runTimeouts, window } = load({
    navigator: { platform: 'MacIntel' },
    dom: { HTMLAudioElement: Audio }
  });
  const alerts = () => calls.filter(({ command }) => command === 'show_notification');
  const tone = 'https://ssl.gstatic.com/chat/sounds/hub_chat_notification_welcome-test.mp3';
  const chatTone = new Audio(tone, { connected: true });
  chatTone.play();
  runTimeouts();
  check('turns an audio-only Google alert into a native notification without WebKit playback',
    !chatTone.played && alerts().length === 1 && alerts()[0].args.title === 'Google Chat');
  chatTone.muted = true;
  chatTone.play();
  runTimeouts();
  check('keeps muted alert previews silent', !chatTone.played && alerts().length === 1);

  chatTone.muted = false;
  const first = { tag: 'message_id_one/sender_id_one', body: 'Same text' };
  const second = { tag: 'message_id_two/sender_id_one', body: 'Same text' };
  chatTone.play();
  new window.Notification('First', first);
  new window.Notification('First', first);
  new window.Notification('First', second);
  chatTone.play();
  runTimeouts();
  check('pairs audio on either side of the matching desktop notification',
    alerts().length === 3 && alerts().slice(1).every(({ args }) => args.title === 'First'));
  check('deduplicates message tags while keeping distinct messages with identical text',
    alerts()[1].args.id !== alerts()[2].args.id);
  const voice = new Audio('blob:https://chat.google.com/voice', { controls: true });
  const callTone = new Audio('https://ssl.gstatic.com/chat/sounds/incoming_call.mp3');
  for (const clip of [voice, callTone]) clip.play();
  check('keeps other in-page audio on WebKit', voice.played === voice.src && callTone.played === callTone.src);
}

console.log('[4/9] links');
{
  const { window, calls } = load();
  window.open('https://example.test/page');
  const opened = calls.find((c) => c.command === 'open_external_url');
  check('hands window.open to Rust', !!opened && opened.args.url === 'https://example.test/page');

  window.open('https://www.google.com/url?q=https%3A%2F%2Fmeet.google.com%2Fabc-defg-hij');
  check('unwraps a Google redirect to the original Meet URL', calls.some(({ command, args }) =>
    command === 'open_external_url' && args.url === 'https://meet.google.com/abc-defg-hij'));
  const popup = window.open();
  popup.location.replace('https://meet.google.com/abc-defg-hij');
  check('hands off a Meet URL assigned after a blank popup opens',
    calls.at(-1)?.args?.url === 'https://meet.google.com/abc-defg-hij');
  const stub = window.open('https://example.test/other');
  check('returns something usable to Google', !!stub && typeof stub.close === 'function' && stub.closed === false);
}

console.log('[5/9] click interception');
{
  const { document, calls } = load();
  let prevented = 0;
  const clickOn = (target) =>
    fire(document, 'click', {
      target,
      preventDefault: () => prevented++,
      stopPropagation: () => {}
    });

  clickOn(anchor('https://example.test/away?token=secret#place'));
  const handedOff = calls.find((c) => c.command === 'open_external_url');
  check('sends a cross-origin link to Rust', !!handedOff);
  check('swallows the click that it took', prevented === 1, `prevented ${prevented}`);

  // Redaction is for the log only: Rust still gets the link someone clicked,
  // or the hand-off would open the wrong page.
  check(
    'hands Rust the whole link',
    !!handedOff && handedOff.args.url === 'https://example.test/away?token=secret#place'
  );
  check('keeps link destinations out of page diagnostics',
    calls.filter((c) => c.command === 'page_log').every((c) => c.args.event === 'chat-ready'));

  const before = calls.filter((c) => c.command === 'open_external_url').length;
  clickOn(anchor('https://mail.google.com/chat/u/0/#chat/home'));
  const after = calls.filter((c) => c.command === 'open_external_url').length;
  check('leaves same-origin routing alone', after === before, 'intercepted an in-app link');

  clickOn(anchor('https://mail.google.com/chat/u/0/thing', '_blank'));
  check(
    'still takes a same-origin link marked _blank',
    calls.filter((c) => c.command === 'open_external_url').length === after + 1
  );

  clickOn({ tagName: 'DIV', parentElement: null });
  check('ignores a click on something that is not a link', prevented === 2, `prevented ${prevented}`);
}

console.log('[6/9] keyboard shortcuts');
{
  const focused = [];
  const searchBox = {
    focus: () => focused.push('search'),
    offsetWidth: 100,
    offsetHeight: 20,
    getClientRects: () => [{}]
  };
  const { document, calls } = load({
    dom: { querySelector: (sel) => (sel === 'input[name="q"]' ? searchBox : null) }
  });

  const press = (key, mods = {}) =>
    fire(document, 'keydown', {
      key,
      ctrlKey: !!mods.ctrl,
      metaKey: !!mods.meta,
      altKey: !!mods.alt,
      shiftKey: !!mods.shift,
      preventDefault: () => {},
      stopPropagation: () => {}
    });

  const actions = () => calls.filter((c) => c.command === 'menu_action').map((c) => c.args.action);

  press('f', { ctrl: true });
  check('Ctrl+F focuses the search box locally', focused.length === 1 && !actions().includes('search'));

  press('=', { ctrl: true });
  press('-', { ctrl: true });
  press('0', { ctrl: true });
  press('w', { ctrl: true });
  press('ArrowLeft', { alt: true });
  press('ArrowRight', { alt: true });
  // Alt+Home is on the History menu item, and menu accelerators do not reach
  // the app while focus is in the webview, so this is the only thing answering.
  press('Home', { alt: true });
  check(
    'forwards the rest to Rust',
    JSON.stringify(actions()) ===
      JSON.stringify([
        'zoom-in',
        'zoom-out',
        'zoom-reset',
        'close-to-tray',
        'back',
        'forward',
        'home'
      ]),
    actions().join(',')
  );

  const before = actions().length;
  press('a', { ctrl: true });
  press('ArrowLeft');
  check('leaves everything else to the page', actions().length === before);

  press('+', { ctrl: true, shift: true });
  check('accepts Ctrl+Shift+= as zoom in', actions().length === before + 1);

  const before2 = actions().length;
  press('[', { meta: true });
  press(']', { meta: true });
  press('H', { meta: true, shift: true });
  check('keeps the macOS history keys off Linux and Windows', actions().length === before2);
}

/*
 * Option+Left/Right is how macOS moves the caret by a word. The listener runs
 * in the capture phase, so claiming those keys took word movement away from
 * the composer -- the reported bug. macOS gets Safari's Cmd+[ / Cmd+] instead.
 */
{
  const { document, calls } = load({ navigator: { platform: 'MacIntel' } });
  let prevented = 0;
  const press = (key, mods = {}) =>
    fire(document, 'keydown', {
      key,
      ctrlKey: !!mods.ctrl,
      metaKey: !!mods.meta,
      altKey: !!mods.alt,
      shiftKey: !!mods.shift,
      preventDefault: () => prevented++,
      stopPropagation: () => {}
    });
  const actions = () => calls.filter((c) => c.command === 'menu_action').map((c) => c.args.action);

  press('ArrowLeft', { alt: true });
  press('ArrowRight', { alt: true });
  press('ArrowLeft', { alt: true, shift: true });
  press('Home', { alt: true });
  check(
    'leaves Option+arrows to the text field on macOS',
    actions().length === 0 && prevented === 0,
    `${actions().join(',')} prevented ${prevented}`
  );

  press('[', { meta: true });
  press(']', { meta: true });
  // Shift makes the key arrive upper-case.
  press('H', { meta: true, shift: true });
  check(
    'uses Cmd+[ / Cmd+] / Cmd+Shift+H for history on macOS',
    JSON.stringify(actions()) === JSON.stringify(['back', 'forward', 'home']),
    actions().join(',')
  );

  const before = actions().length;
  press('[', { ctrl: true });
  press('[', { meta: true, alt: true });
  press('h', { meta: true });
  check('ignores near misses of the macOS history keys', actions().length === before, actions().join(','));

  press('=', { meta: true });
  press('w', { meta: true });
  check('still zooms and hides with Cmd on macOS', actions().slice(before).join(',') === 'zoom-in,close-to-tray');
}

/*
 * Chat's search is a button until you press it, and the input behind it is in
 * the DOM the whole time with no box drawn around it -- which is the state
 * Ctrl+F is pressed in, and the one the lookup used to miss. Measured on the
 * signed-in page: one `input[name="q"]`, `isVisible` false, wrapped in a
 * `[role="search"]` landmark holding a hidden "Close search" and the visible
 * button that opens the box.
 */
console.log('[6b/9] Ctrl+F with the search box collapsed');
{
  const clicked = [];
  const focused = [];
  const hidden = { offsetWidth: 0, offsetHeight: 0, getClientRects: () => [] };
  const shown = { offsetWidth: 100, offsetHeight: 20, getClientRects: () => [{}] };

  // Starts collapsed. The click only *asks* for the box; it is not drawn until
  // the next frame, which is the whole reason chat.js cannot focus inline --
  // model that, or the test passes on a fake that is easier than the page.
  let expanded = false;
  let pending = false;
  const paint = () => {
    expanded = pending;
  };
  const input = {
    focus: () => focused.push('search'),
    get offsetWidth() {
      return expanded ? shown.offsetWidth : hidden.offsetWidth;
    },
    get offsetHeight() {
      return expanded ? shown.offsetHeight : hidden.offsetHeight;
    },
    getClientRects: () => (expanded ? [{}] : [])
  };

  const closeButton = Object.assign({ click: () => clicked.push('close') }, hidden);
  const openButton = Object.assign(
    {
      click: () => {
        clicked.push('open');
        pending = true;
      }
    },
    shown
  );

  const region = {
    querySelectorAll: (sel) => (sel === 'button' ? [closeButton, openButton] : []),
    querySelector: () => input
  };

  const { document, calls, drainFrames } = load({
    dom: {
      querySelector: (sel) => {
        if (sel === 'input[name="q"]') return input;
        if (sel === '[role="search"]') return region;
        return null;
      }
    }
  });

  let prevented = 0;
  fire(document, 'keydown', {
    key: 'f',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    preventDefault: () => prevented++,
    stopPropagation: () => {}
  });

  check('clicks the visible button, not the hidden Close search', clicked.join(',') === 'open');
  check('swallows the key, so no find-on-page bar opens', prevented === 1);
  check('does not focus before the box is drawn', focused.length === 0);

  paint();
  drainFrames(1);
  check('focuses the input on the next frame', focused.length === 1);

  drainFrames(5);
  check('stops asking once it has focused', focused.length === 1);

  check(
    'never asks Rust to handle search',
    !calls.some((c) => c.command === 'menu_action' && c.args.action === 'search')
  );
}

/* And when there is no search region at all -- the sign-in page, or a Google
 * marketing page -- the key has to be left alone rather than swallowed. */
console.log('[6c/9] Ctrl+F where there is no search box');
{
  const { document } = load({ dom: { querySelector: () => null } });

  let prevented = 0;
  fire(document, 'keydown', {
    key: 'f',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    preventDefault: () => prevented++,
    stopPropagation: () => {}
  });

  check('leaves the key to the webview', prevented === 0);
}

/*
 * The unread count, against the sidebar as read from the signed-in page: a
 * `data-section-type` block per section, whose header toggle is labelled by
 * the section name and then the count. This proves the lookup and the
 * arithmetic, not that Google still ships the markup -- only the signed-in app
 * can say that.
 */
console.log('[6d/9] unread count from the sidebar');
{
  const byId = {};
  const container = { contains: (node) => sidebar.includes(node) || Object.values(byId).includes(node) };
  const section = (type, id, n) => {
    if (n !== null) byId[id] = { textContent: String(n) };
    const toggle = { getAttribute: () => `label-${id} ${id}` };
    return {
      type,
      parentElement: container,
      querySelector: (sel) => (/aria-labelledby/.test(sel) ? toggle : null)
    };
  };
  // Shortcuts repeats the other two, so it must not be added in.
  let sidebar = [section('10', 'c1', 4), section('1', 'c27', 2), section('2', 'c35', '99+'), section('1', 'c40', null)];
  const favicon = { href: 'https://www.gstatic.com/chat/favicon_dot_64px.png' };
  const dom = {
    querySelector: (sel) => (/icon/.test(sel) ? favicon : null),
    getElementById: (id) => byId[id] || null,
    body: {
      children: [{}],
      querySelectorAll: (sel) => sidebar.filter((s) => sel.includes(`[data-section-type="${s.type}"]`))
    }
  };

  const { calls, tick, advance } = load({ dom });
  const sent = calls.filter((c) => c.command === 'set_unread_count').pop();
  check('adds up Direct messages and Spaces, not Shortcuts', !!sent && sent.args.count === 101,
    sent && `count=${sent.args.count}`);

  // The markup moves on: nothing matches, while the favicon still says unread.
  // Only the slow rescan runs now, and it has to be enough to notice.
  sidebar = [];
  for (let i = 0; i < 4; i++) {
    advance(15000);
    tick();
  }
  const warned = calls.filter((c) => c.command === 'page_log' && c.args.event === 'unread-counter-unavailable');
  check('says once when the sidebar stops yielding a count', warned.length === 1, `${warned.length} warning(s)`);
}

/*
 * When the count is read: on a change the watchers report, not on a clock.
 * What matters as much is where they are aimed -- never at the whole page with
 * text changes switched on, or every keystroke in the compose box is ours too.
 */
console.log('[6e/9] unread count, read on change');
{
  const byId = { n1: { textContent: '2' }, n2: { textContent: '0' } };
  const container = { contains: (node) => sidebar.includes(node) || Object.values(byId).includes(node) };
  const section = (type, id) => ({
    type,
    parentElement: container,
    querySelector: () => ({ getAttribute: () => `label ${id}` })
  });
  let sidebar = [section('1', 'n1'), section('2', 'n2')];
  const favicon = { href: 'https://www.gstatic.com/chat/favicon_dot_64px.png' };
  const head = { children: [{}] };
  const body = {
    children: [{}],
    querySelectorAll: (sel) => sidebar.filter((s) => sel.includes(`[data-section-type="${s.type}"]`))
  };
  const dom = {
    head,
    body,
    querySelector: (sel) => (/icon/.test(sel) ? favicon : null),
    getElementById: (id) => byId[id] || null
  };

  const { calls, observers, timeouts, runTimeouts, tick, advance, document, window } = load({ dom });
  const counts = () => calls.filter((c) => c.command === 'set_unread_count').map((c) => c.args);
  const aimedAt = (target) => observers.find((o) => o.targets.some((t) => t.target === target));
  const watchesPageText = () =>
    observers.some((o) => o.targets.some((t) => t.target === body && t.options.characterData));

  const headWatch = aimedAt(head);
  const sidebarWatch = aimedAt(container);
  check('watches the favicon through <head>', !!headWatch &&
    headWatch.targets[0].options.attributeFilter.includes('href'));
  check('watches the sidebar, not the page', !!sidebarWatch && !aimedAt(body) && !watchesPageText());

  // A message arrives: Chat rewrites the badge, in a burst of mutations.
  byId.n1.textContent = '3';
  for (let i = 0; i < 10; i++) sidebarWatch.fire();
  check('reads once for a burst of changes', timeouts.length === 1, `${timeouts.length} reads queued`);
  advance(1000);
  runTimeouts();
  check('reports the new count', counts().pop().count === 3, JSON.stringify(counts().pop()));

  // Read in another tab: Google swaps the favicon.
  favicon.href = 'https://www.gstatic.com/chat/favicon_no_dot_64px.png';
  byId.n1.textContent = '0';
  headWatch.fire();
  advance(1000);
  runTimeouts();
  check('follows the favicon', counts().pop().hasUnread === false, JSON.stringify(counts().pop()));

  // Hidden to the tray: Chat takes the sidebar away.
  sidebar = [];
  favicon.href = 'https://www.gstatic.com/chat/favicon_dot_64px.png';
  advance(15000);
  tick();
  check('the tray dot still follows the favicon while hidden', counts().pop().hasUnread === true);
  const searching = aimedAt(body);
  check('waits for a sidebar by watching the page for nodes, not text',
    !!searching && !watchesPageText() && !aimedAt(container));

  // Shown again: the sidebar is drawn anew and the page watcher sees it go in.
  sidebar = [section('1', 'n1'), section('2', 'n2')];
  byId.n2.textContent = '5';
  searching.fire();
  advance(1000);
  runTimeouts();
  check('picks the count back up when the sidebar returns', counts().pop().count === 5,
    JSON.stringify(counts().pop()));
  check('and narrows back onto it', !!aimedAt(container) && !aimedAt(body));

  // Coming back from the tray is a read of its own, whoever else noticed.
  fire(document, 'visibilitychange', {});
  fireWindow(window, 'focus');
  check('reads again when the window comes back', timeouts.length === 1, `${timeouts.length} reads queued`);
  runTimeouts();

  const idp = load({ origin: 'https://login.example.test', href: 'https://login.example.test/sso' });
  check('watches nothing on a page that is not Chat', idp.observers.length === 0);
}

/*
 * The last two need a turn of the microtask queue, so they live in an async
 * main and the report moves in with them.
 */
async function rest() {
  console.log('[7/9] hand-off fallback');
  {
    const { window, document, calls } = load({
      origin: 'https://workspace.google.com',
      href: 'https://workspace.google.com/intl/en-US/gmail/'
    });
    fire(document, 'click', {
      target: anchor('https://accounts.google.com/ServiceLogin', '_blank'),
      preventDefault: () => {},
      stopPropagation: () => {}
    });
    await settle();
    check('keeps the sign-in popup off the bridge', calls.length === 0);
    check(
      'navigates this window for a sign-in popup',
      window.location.href === 'https://accounts.google.com/ServiceLogin',
      window.location.href
    );
  }
  {
    // And the opposite: where the policy does apply, Rust owns the outcome and
    // the window must stay where it is.
    const { window, document } = load();
    fire(document, 'click', {
      target: anchor('https://docs.google.com/document/d/abc/edit'),
      preventDefault: () => {},
      stopPropagation: () => {}
    });
    await settle();
    check(
      'leaves the window alone when Rust took the link',
      window.location.href === 'https://mail.google.com/chat/u/0/',
      window.location.href
    );
  }

  {
    const { window, calls } = load({
      onInvoke(command) {
        if (command === 'open_external_url') throw new Error('Rejected');
      }
    });
    const error = console.error;
    try {
      console.error = () => {};
      window.open('https://example.test/');
      await settle();
    } finally {
      console.error = error;
    }
    check('keeps Chat open when the native link request fails',
      window.location.href === 'https://mail.google.com/chat/u/0/');
    window.open('file:///example.txt');
    check('keeps non-web URLs off the link bridge',
      calls.filter((c) => c.command === 'open_external_url').length === 1);
  }

  console.log('[8/9] webview error page');
  {
    // What WebKitGTK builds for a failed load: an empty head, and a body with
    // one line of text and no elements. Unstyled, so black on the window's
    // dark background.
    const body = {
      children: [],
      textContent: 'Could not connect to server',
      innerHTML: '',
      querySelectorAll: () => []
    };
    const button = { listeners: [], addEventListener: (t, h) => button.listeners.push(h) };
    // The URL that actually fails at startup, without the trailing slash:
    // Google's 302 to the canonical form never happened.
    const FAILED = 'https://mail.google.com/chat/u/0';
    const { window, calls } = load({
      href: FAILED,
      // Measured: the document keeps the URL that failed and loses the origin.
      origin: 'null',
      dom: {
        head: { children: [] },
        body,
        readyState: 'loading',
        querySelector: (sel) => (sel === 'button.retry' ? button : null)
      }
    });

    check('waits for the document', body.innerHTML === '', 'rewrote a page still parsing');

    fireWindow(window, 'load');
    check('rewrites the unreadable page', body.innerHTML.includes('out of reach'));
    check('keeps the reason the webview gave', body.innerHTML.includes('Could not connect to server'));
    check('paints over the window background colour', body.innerHTML.includes('#202124'));
    check('offers a retry button', body.innerHTML.includes('<button class="retry"'));
    check(
      'says so in the app log',
      calls.some((c) => c.command === 'page_log' && c.args.event === 'offline-page-shown')
    );

    // The retry must aim somewhere other than the URL that failed: WebKit's
    // stand-in document will not navigate to the one it stands in for, and the
    // bridge is closed to it because the origin is opaque.
    for (const handler of button.listeners) handler({ type: 'click' });
    check(
      'retries at a URL other than the one that failed',
      window.location.href !== FAILED,
      window.location.href
    );
    check(
      'and it is still Chat',
      window.location.href === 'https://mail.google.com/chat/u/0/',
      window.location.href
    );

    window.location.href = FAILED;
    fireWindow(window, 'online');
    check('retries when the network comes back', window.location.href !== FAILED);
  }
  {
    // The message is the webview's, not ours, and it carries the URL that
    // failed -- so it goes in escaped.
    const body = {
      children: [],
      textContent: '<img src=x onerror=alert(1)>',
      innerHTML: '',
      querySelectorAll: () => []
    };
    load({ origin: 'null', dom: { head: { children: [] }, body, readyState: 'complete' } });
    check(
      'escapes the message it was handed',
      !body.innerHTML.includes('<img') && body.innerHTML.includes('&lt;img'),
      body.innerHTML.slice(0, 80)
    );
  }
  {
    // If the canonical form is somehow the one that failed, the retry has to
    // move anyway -- aiming at the same string again is the one thing that
    // provably does nothing.
    const CANONICAL = 'https://mail.google.com/chat/u/0/';
    const body = {
      children: [],
      textContent: 'Could not connect to server',
      innerHTML: '',
      querySelectorAll: () => []
    };
    const button = { listeners: [], addEventListener: (t, h) => button.listeners.push(h) };
    const { window } = load({
      href: CANONICAL,
      origin: 'null',
      dom: {
        head: { children: [] },
        body,
        readyState: 'complete',
        querySelector: (sel) => (sel === 'button.retry' ? button : null)
      }
    });
    for (const handler of button.listeners) handler({ type: 'click' });
    check('never retries at the URL it is already on', window.location.href !== CANONICAL,
      window.location.href);
  }
  {
    // The fingerprint is narrow on purpose: WKWebView leaves the document empty
    // instead of writing a message into it, and a page still parsing looks the
    // same as one that never arrived. Both reach here with no origin, so it is
    // the fingerprint and not the scope that has to turn them away.
    const body = {
      children: [{}],
      textContent: 'Chat',
      innerHTML: '<div>real</div>',
      querySelectorAll: () => []
    };
    load({ origin: 'null', dom: { body, readyState: 'complete' } });
    check('leaves a real page alone', body.innerHTML === '<div>real</div>', body.innerHTML);

    const parsing = { children: [], textContent: '', innerHTML: '', querySelectorAll: () => [] };
    const stillParsing = { head: { children: [] }, body: parsing, readyState: 'complete' };
    load({ origin: 'null', dom: stillParsing });
    check('leaves an empty document alone', parsing.innerHTML === '', parsing.innerHTML);
  }

  /*
   * WebKitGTK hands Chat an empty paste event for an image; the replay reads
   * the clipboard the async way and pastes again. What matters is that it
   * fires only for that case, and only once.
   */
  console.log('[9/9] image paste');
  {
    const png = { size: 623 };
    const clipboardWith = (items) => ({ read: () => Promise.resolve(items) });
    const imageItem = { types: ['image/png'], getType: () => Promise.resolve(png) };

    const target = () => {
      const t = { isConnected: true, received: [] };
      t.dispatchEvent = (event) => {
        t.received.push(event);
        return false; // Chat calls preventDefault on it
      };
      return t;
    };
    const paste = (types, extra) => ({ isTrusted: true, clipboardData: { types }, ...extra });

    {
      const box = target();
      const { document, calls } = load({
        navigator: { platform: 'Linux x86_64', clipboard: clipboardWith([imageItem]) }
      });
      fire(document, 'paste', paste([], { target: box }));
      await settle();
      const replay = box.received[0];
      check('replays an empty paste with the image in it', box.received.length === 1,
        `${box.received.length} replays`);
      check(
        'hands Chat a png file, as a browser would',
        !!replay && replay.type === 'paste' && replay.clipboardData.types[0] === 'Files' &&
          replay.clipboardData.files[0].type === 'image/png' &&
          replay.clipboardData.files[0].name === 'image.png'
      );
      check('marks the replay cancelable, so Chat can claim it', !!replay && replay.cancelable === true);

      // The replay reaches the capture listener again in a real page. It is
      // untrusted and not empty, and either is enough to leave it alone.
      fire(document, 'paste', { ...replay, target: box });
      await settle();
      check('does not replay its own replay', box.received.length === 1);

      check('reports image paste without clipboard details',
        calls.some((c) => c.command === 'page_log' &&
          JSON.stringify(c.args) === '{"event":"clipboard-image-replayed"}'));
    }
    {
      let reads = 0;
      const clipboard = { read: () => (reads++, Promise.resolve([imageItem])) };
      const { document } = load({ navigator: { platform: 'Linux x86_64', clipboard } });
      fire(document, 'paste', paste(['text/plain'], { target: target() }));
      fire(document, 'paste', paste([], { target: target(), isTrusted: false }));
      await settle();
      check('leaves a paste that already has something in it alone', reads === 0, `${reads} reads`);
    }
    {
      const box = target();
      const moved = target();
      const { document } = load({
        navigator: { platform: 'Linux x86_64', clipboard: clipboardWith([imageItem]) }
      });
      document.activeElement = moved;
      box.isConnected = false;
      fire(document, 'paste', paste([], { target: box }));
      await settle();
      check('follows the caret if Chat re-rendered the box meanwhile',
        box.received.length === 0 && moved.received.length === 1);
    }
    {
      const box = target();
      const { document, calls } = load({
        navigator: {
          platform: 'Linux x86_64',
          clipboard: clipboardWith([{ types: ['text/plain'], getType: () => Promise.resolve({}) }])
        }
      });
      fire(document, 'paste', paste([], { target: box }));
      await settle();
      check('does nothing when there is no image to be had', box.received.length === 0 &&
        !calls.some((c) => c.command === 'page_log' && c.args.event === 'clipboard-image-replayed'));
    }
    {
      const refusal = Object.assign(new Error('the clipboard holds a secret'), { name: 'NotAllowedError' });
      const { document, calls } = load({
        navigator: { platform: 'Linux x86_64', clipboard: { read: () => Promise.reject(refusal) } }
      });
      fire(document, 'paste', paste([], { target: target() }));
      await settle();
      check('reports a refused read without the underlying error text',
        calls.some((c) => c.command === 'page_log' &&
          JSON.stringify(c.args) === '{"event":"clipboard-read-failed"}'));
    }
    {
      const clipboard = clipboardWith([imageItem]);
      const mac = load({ navigator: { platform: 'MacIntel', clipboard } });
      check('stays off macOS, where the read raises a callout', !mac.document.listeners.paste);
      const idp = load({
        origin: 'https://login.example.test',
        href: 'https://login.example.test/sso',
        navigator: { platform: 'Linux x86_64', clipboard }
      });
      check('stays off pages that are not Chat', !idp.document.listeners.paste);
    }
  }

  console.log(failures ? `\n${failures} FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

rest();
