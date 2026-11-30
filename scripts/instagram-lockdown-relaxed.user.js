// ==UserScript==
// @name         Instagram Lockdown - Relaxed (stories, no Reels)
// @description  DMs + Home (stories) + Stories + Profiles. No Explore, no Reels feed. Reels friends send you can be opened one at a time.
// @version      3.0.0
// @match        *://*.instagram.com/*
// @run-at       document-start
// @inject-into  content
// @noframes
// ==/UserScript==

// Install only ONE "Instagram Lockdown" script at a time (strict OR relaxed).

(() => {
  'use strict';

  /* ========================= CONFIG ========================= */
  const CONFIG = {
    DEBUG: true,                  // green dot (top-left) + console logs. Set to false once it works.
    ALLOW_HOME: true,             // home page "/" (story tray + feed). Reels/suggested/sponsored posts stay hidden.
    ALLOW_STORIES: true,          // /stories/*
    ALLOW_PROFILES: true,         // /username/ and single posts /p/<id>/ (reels tab and reel posts stay blocked)
    ALLOW_FOLLOWING_FEED: false,  // /?variant=following (only matters when ALLOW_HOME is false)
    ALLOW_DM_REELS: true,         // true: open ONE reel at a time that a friend sent you. false: reels blocked everywhere, DMs included.
    BLOCK_DM_VIDEOS: false,       // only when ALLOW_DM_REELS is false: hide + pause every <video> inside DMs (catches inline reels).
    BLOCK_DM_SHARED_POSTS: false, // only when ALLOW_DM_REELS is false: hide shared posts (/p/...) in DMs; a shared post can be a reel.
    HIDE_SUGGESTED: true,         // hide "Suggested for you", Sponsored and reel posts inside feeds.
  };
  /* ========================================================== */

  /* ---- Guards: top frame only, real Instagram hosts only, run once ---- */
  try { if (window.top !== window.self) return; } catch (e) { return; }
  if (!/^(www\.|m\.)?instagram\.com$/.test(window.location.hostname)) return; // skip l./help./about.
  if (window.__IGL_ACTIVE__) return;
  window.__IGL_ACTIVE__ = true;

  /* ------------------------------ Constants ------------------------------ */
  const INBOX_URL = 'https://www.instagram.com/direct/inbox/';
  const POLL_MS = 250;            // route check interval (fallback for swallowed SPA events)
  const LOOP_MAX = 6;             // loop breaker: max redirects ...
  const LOOP_WINDOW_MS = 10000;   // ... within this window
  const KEY_LOOP = 'igl_loop';
  const KEY_NOTE = 'igl_note';
  const KEY_REEL = 'igl_reel';

  // Paths that must stay reachable or you get locked out (login, security checks, consent).
  const SYSTEM_PREFIXES = [
    '/accounts', '/challenge', '/consent', '/privacy', '/legal', '/oauth', '/emails', '/session',
  ];

  // First path segments that are NOT usernames.
  const RESERVED = new Set([
    'reels', 'reel', 'explore', 'p', 'tv', 'direct', 'stories', 'accounts', 'about', 'legal',
    'challenge', 'consent', 'privacy', 'terms', 'help', 'press', 'blog', 'ads', 'web', 'api',
    'graphql', 'ajax', 'emails', 'session', 'oauth', 'developer', 'directory', 'locations',
    'topics', 'ar', 'lite', 'download', 'nametag', 'threads', 'notifications', 'archive',
  ]);

  // Stable attribute selectors only (Instagram's class names are obfuscated and change).
  const NAV = [                                   // hidden everywhere (bottom nav / header links)
    'a[href="/explore"]',
    'a[href="/explore/"]',
    'a[href^="/explore/search"]',
    'a[href="/reels"]',
    'a[href^="/reels/"]',
  ];
  if (!CONFIG.ALLOW_HOME) NAV.unshift('a[href="/"]');   // keep the Home tab when the home page is allowed
  const MEDIA = [                                 // hidden everywhere except inside DMs
    'a[href^="/explore/"]',
    'a[href*="/reels/"]',
    'a[href*="/reel/"]',
  ];
  // Reel links inside DMs: relative, absolute, and Instagram's link shim (l.instagram.com/?u=...%2Freel%2F...)
  const DM_REEL = [
    'a[href^="/reel/"]', 'a[href="/reels"]', 'a[href^="/reels/"]',
    'a[href*="instagram.com/reel/"]', 'a[href*="instagram.com/reels/"]',
    'a[href*="instagram.com%2Freel"]', 'a[href*="instagram.com%2Freels"]',
  ];
  // Shared posts inside DMs (a shared post can be a reel in disguise)
  const DM_POST = [
    'a[href^="/p/"]', 'a[href^="/tv/"]',
    'a[href*="instagram.com/p/"]', 'a[href*="instagram.com/tv/"]', 'a[href*="instagram.com%2Fp%2F"]',
  ];
  const NAV_SEL = NAV.join(',');
  const MEDIA_SEL = MEDIA.join(',');
  const DM_REEL_SEL = DM_REEL.join(',');
  const DM_POST_SEL = DM_POST.join(',');

  const CSS_PARTS = [
    NAV_SEL + '{display:none!important}',
    MEDIA.map((s) => 'html:not([data-igl-dm]) ' + s).join(',') + '{display:none!important}',
  ];
  if (!CONFIG.ALLOW_DM_REELS) {
    CSS_PARTS.push(
      DM_REEL.concat(CONFIG.BLOCK_DM_SHARED_POSTS ? DM_POST : [])
        .map((s) => 'html[data-igl-dm] ' + s).join(',') + '{display:none!important}');
    if (CONFIG.BLOCK_DM_VIDEOS) CSS_PARTS.push('html[data-igl-dm] video{display:none!important}');
  }
  const CSS = CSS_PARTS.join('');

  const SUGGESTED_TEXT = ['Suggested for you', 'Suggested posts', 'Suggested Reels', 'Sponsored'];

  /* -------------------------------- State -------------------------------- */
  let cleanupTimer = 0;
  let flashTimer = 0;
  let dbgEl = null;
  let pendingNote = '';
  let lastRedirectAt = 0;
  let tick = 0;
  let memReel = '';               // in-memory copy of the unlocked reel id (if sessionStorage fails)
  let lastSeenPath = '';
  let prevWasDM = false;          // did the current page come from a DM page?

  /* ------------------------------- Helpers ------------------------------- */
  function log() {
    if (!CONFIG.DEBUG) return;
    try { console.log.apply(console, ['[IG-LOCK]'].concat(Array.prototype.slice.call(arguments))); } catch (e) { /* ignore */ }
  }

  // Run fn; if it throws, log and carry on so one failure never kills the script.
  function attempt(label, fn) {
    try { return fn(); } catch (e) { log('error in ' + label + ':', e && e.message); }
    return undefined;
  }

  function setImportant(el, prop, value) {
    el.style.setProperty(prop, value, 'important');
  }

  /* ----------------------------- Route logic ----------------------------- */
  // '/direct' matches '/direct' and '/direct/...' but not '/directory'.
  function startsWithSegment(path, seg) {
    return path === seg || path.indexOf(seg + '/') === 0;
  }

  // Pure URL rule: is this path allowed in the current mode?
  function isAllowed(pathname, search) {
    let p = String(pathname || '/').toLowerCase();
    if (p.charAt(0) !== '/') p = '/' + p;

    if (startsWithSegment(p, '/direct')) return true;            // DMs (always, also the redirect target)
    for (let i = 0; i < SYSTEM_PREFIXES.length; i++) {
      if (startsWithSegment(p, SYSTEM_PREFIXES[i])) return true; // login & co (prevents redirect loops)
    }
    if (CONFIG.ALLOW_HOME && p === '/') return true;
    if (CONFIG.ALLOW_STORIES && startsWithSegment(p, '/stories')) return true;
    if (CONFIG.ALLOW_FOLLOWING_FEED && p === '/' &&
        /(^|[?&])variant=following(&|$)/.test(String(search || ''))) return true;
    if (CONFIG.ALLOW_PROFILES) {
      if (/^\/p\/[^/]+(\/|$)/.test(p)) return true;              // single post
      const m = /^\/([a-z0-9._]+)\/?$/.exec(p);                  // /username/
      if (m && !RESERVED.has(m[1])) return true;
    }
    return false;
  }

  function isDM() {
    return startsWithSegment(String(window.location.pathname).toLowerCase(), '/direct');
  }

  /* ---- Single reels opened from a DM (only when ALLOW_DM_REELS is true) ----
     A reel page /reel/<id>/ is allowed only if (a) you tapped it inside a DM, or
     (b) you arrived from a DM page. Swiping on to the NEXT reel changes the id,
     which is not unlocked, so you are sent back to the inbox. */
  function reelId(pathname) {
    const m = /^\/reel\/([^/]+)/i.exec(String(pathname || ''));
    return m ? m[1] : '';
  }

  function getUnlockedReel() {
    try { return sessionStorage.getItem(KEY_REEL) || memReel; } catch (e) { return memReel; }
  }

  function unlockReel(id) {
    memReel = id;
    try { sessionStorage.setItem(KEY_REEL, id); } catch (e) { /* ignore */ }
  }

  function trackPath(cur) {
    if (cur === lastSeenPath) return;
    prevWasDM = startsWithSegment(String(lastSeenPath).toLowerCase(), '/direct');
    lastSeenPath = cur;
  }

  function reelAllowedNow(pathname) {
    if (!CONFIG.ALLOW_DM_REELS) return false;
    const id = reelId(pathname);
    if (!id) return false;
    if (id === getUnlockedReel()) return true;
    if (prevWasDM) { unlockReel(id); return true; }
    return false;
  }

  // On a full page load, remember where we came from (a DM page or not).
  function loadReferrer() {
    if (!document.referrer) return;
    const r = new URL(document.referrer);
    if (r.origin === window.location.origin) lastSeenPath = r.pathname;
  }

  // Does this href point at a reel? (relative, absolute, /user/reels/, or l.instagram.com shim)
  function isReelHref(raw) {
    try {
      const u = new URL(raw, window.location.href);
      if (/(^|\.)instagram\.com$/.test(u.hostname) && /^\/(?:[^/]+\/)?reels?(?:\/|$)/i.test(u.pathname)) return true;
      if (u.hostname === 'l.instagram.com') {
        return /instagram\.com\/(?:[^/]+\/)?reels?(?:\/|$)/i.test(u.searchParams.get('u') || '');
      }
    } catch (e) { /* not a valid URL */ }
    return false;
  }

  // Loop breaker: if we redirected too often in a short time, stop (something else is bouncing us back).
  function loopGuardTripped() {
    try {
      const now = Date.now();
      let hits = JSON.parse(sessionStorage.getItem(KEY_LOOP) || '[]');
      if (!Array.isArray(hits)) hits = [];
      hits = hits.filter((t) => typeof t === 'number' && now - t < LOOP_WINDOW_MS);
      if (hits.length >= LOOP_MAX) {
        sessionStorage.setItem(KEY_LOOP, JSON.stringify(hits));
        return true;
      }
      hits.push(now);
      sessionStorage.setItem(KEY_LOOP, JSON.stringify(hits));
    } catch (e) { /* storage unavailable: skip the guard */ }
    return false;
  }

  function redirectToInbox(from) {
    const now = Date.now();
    if (now - lastRedirectAt < 1500) return;        // a redirect is already in flight
    if (loopGuardTripped()) { flash('loop guard: paused'); return; }
    lastRedirectAt = now;
    if (CONFIG.DEBUG) {
      try { sessionStorage.setItem(KEY_NOTE, from); } catch (e) { /* ignore */ }
    }
    log('blocked', from, '-> inbox');
    window.location.replace(INBOX_URL);
  }

  // Returns true if the current URL is allowed; otherwise starts a redirect and returns false.
  function enforceRoute() {
    const loc = window.location;
    trackPath(loc.pathname);
    if (isAllowed(loc.pathname, loc.search) || reelAllowedNow(loc.pathname)) return true;
    redirectToInbox(loc.pathname + loc.search);
    return false;
  }

  function onRouteChange() {
    attempt('route-change', () => { enforceRoute(); markRoute(); schedule(); });
  }

  /* ------------------------------ DOM cleanup ------------------------------ */
  function injectStyle() {
    if (document.getElementById('igl-style')) return;
    const host = document.head || document.documentElement;
    if (!host) return;                               // DOM not ready yet: retried on the next cleanup
    const st = document.createElement('style');
    st.id = 'igl-style';
    st.textContent = CSS;
    host.appendChild(st);
  }

  function markRoute() {
    const root = document.documentElement;
    if (!root) return;
    if (isDM()) {
      if (!root.hasAttribute('data-igl-dm')) root.setAttribute('data-igl-dm', '');
    } else if (root.hasAttribute('data-igl-dm')) {
      root.removeAttribute('data-igl-dm');
    }
  }

  // Inline hiding via CSSOM: works even if the page's CSP blocks injected <style> elements.
  // Returns true only if it actually changed something (so callers can tell "newly hidden").
  function hide(el) {
    const s = el && el.style;
    if (!s) return false;
    if (s.getPropertyValue('display') !== 'none' || s.getPropertyPriority('display') !== 'important') {
      s.setProperty('display', 'none', 'important');
      return true;
    }
    return false;
  }

  // Hide the element and any chain of single-child wrappers around it (the nav "slot"
  // or the message "card"), but never a container that holds other items.
  function hideWithWrapper(a) {
    let changed = hide(a);
    let el = a;
    for (let i = 0; i < 4; i++) {
      const parent = el.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) break;
      if (parent.children.length !== 1) break;
      el = parent;
    }
    if (el !== a) changed = hide(el) || changed;
    return changed;
  }

  // Also hide the whole chat row the element sits in (only if it is clearly one message, not the list).
  function hideRow(el) {
    if (typeof el.closest !== 'function') return false;
    const row = el.closest('[role="row"]');
    if (!row || row === document.body) return false;
    const h = row.getBoundingClientRect().height;
    if (!(h > 0 && h < window.innerHeight * 0.85)) return false;
    return hide(row);
  }

  function hideCard(el) {
    let changed = hideWithWrapper(el);
    changed = hideRow(el) || changed;
    return changed;
  }

  function hideAll(selector) {
    const list = document.querySelectorAll(selector);
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      attempt('hide link', () => hideWithWrapper(a));
    }
  }

  function hideCards(selector) {
    let changed = false;
    const list = document.querySelectorAll(selector);
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      attempt('hide card', () => { if (hideCard(a)) changed = true; });
    }
    return changed;
  }

  function killVideo(v) {
    let changed = false;
    try { if (!v.paused) { v.pause(); changed = true; } } catch (e) { /* ignore */ }
    try { if (!v.muted) v.muted = true; } catch (e) { /* ignore */ }
    return hideCard(v) || changed;
  }

  // Strict mode: no reel may be seen inside DMs, not even ones friends send you.
  function blockDmMedia() {
    if (CONFIG.ALLOW_DM_REELS) return;
    let changed = hideCards(DM_REEL_SEL);
    if (CONFIG.BLOCK_DM_SHARED_POSTS) changed = hideCards(DM_POST_SEL) || changed;
    if (CONFIG.BLOCK_DM_VIDEOS) {
      const vids = document.querySelectorAll('video');
      for (let i = 0; i < vids.length; i++) {
        const v = vids[i];
        attempt('video', () => { if (killVideo(v)) changed = true; });
      }
    }
    if (changed) flash('reel hidden');
  }

  // Catches videos that start playing before the cleanup has seen them (autoplay).
  function onMediaPlay(e) {
    attempt('media', () => {
      if (CONFIG.ALLOW_DM_REELS || !CONFIG.BLOCK_DM_VIDEOS || !isDM()) return;
      const v = e.target;
      if (v && v.tagName === 'VIDEO') { killVideo(v); flash('video blocked'); }
    });
  }

  function hideSuggestedArticles() {
    const arts = document.querySelectorAll('article');
    for (let i = 0; i < arts.length; i++) {
      const art = arts[i];
      attempt('article', () => {
        if (art.style.getPropertyValue('display') === 'none') return;
        const head = (art.textContent || '').slice(0, 300);
        let bad = SUGGESTED_TEXT.some((s) => head.indexOf(s) !== -1);
        if (!bad) bad = !!art.querySelector('a[href*="/reel/"], a[href*="/reels/"]');
        if (bad) hide(art);
      });
    }
  }

  function cleanup() {
    attempt('style', injectStyle);
    attempt('mark', markRoute);
    attempt('nav', () => hideAll(NAV_SEL));
    if (isDM()) attempt('dm media', blockDmMedia);
    else attempt('media', () => hideAll(MEDIA_SEL));
    if (CONFIG.HIDE_SUGGESTED) attempt('articles', hideSuggestedArticles);
    attempt('debug', showDebug);
  }

  // Debounced: the MutationObserver can fire hundreds of times while the page loads.
  function schedule() {
    if (cleanupTimer) return;
    cleanupTimer = setTimeout(() => { cleanupTimer = 0; cleanup(); }, 60);
  }

  /* ---------------------------- Debug indicator ---------------------------- */
  function debugEl() {
    if (dbgEl && dbgEl.isConnected) return dbgEl;
    const host = document.body;                      // wait for <body>; null at document-start
    if (!host) return null;
    const el = document.createElement('div');
    el.id = 'igl-debug';
    el.setAttribute('aria-hidden', 'true');
    [
      ['position', 'fixed'], ['top', '4px'], ['left', '4px'],
      ['z-index', '2147483647'], ['pointer-events', 'none'],
      ['box-sizing', 'border-box'], ['min-width', '10px'], ['min-height', '10px'],
      ['border-radius', '999px'], ['background', '#22c55e'], ['color', '#fff'],
      ['font', '600 10px/12px -apple-system, system-ui, sans-serif'],
      ['white-space', 'nowrap'], ['padding', '0'],
      ['box-shadow', '0 0 0 2px rgba(255,255,255,0.9)'],
    ].forEach((kv) => setImportant(el, kv[0], kv[1]));
    host.appendChild(el);
    dbgEl = el;
    return el;
  }

  function flash(msg) {
    log(msg);
    if (!CONFIG.DEBUG) return;
    const el = debugEl();
    if (!el) return;
    el.textContent = msg;
    setImportant(el, 'padding', '1px 6px');
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      el.textContent = '';
      setImportant(el, 'padding', '0');
    }, 4000);
  }

  function showDebug() {
    if (!CONFIG.DEBUG) return;
    if (!debugEl()) return;
    if (pendingNote) { const n = pendingNote; pendingNote = ''; flash(n); }
  }

  function loadNote() {
    if (!CONFIG.DEBUG) return;
    try {
      const n = sessionStorage.getItem(KEY_NOTE);
      if (n) { pendingNote = 'redirected from ' + n; sessionStorage.removeItem(KEY_NOTE); }
    } catch (e) { /* storage unavailable */ }
  }

  /* ------------------------- Click guard (zero flash) ------------------------- */
  // Capture phase on window: runs before Instagram's own handlers, so a blocked tap never navigates.
  function swallow(e, label) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    flash('blocked ' + label);
  }

  function onClick(e) {
    attempt('click', () => {
      const t = e.target;
      if (!t || typeof t.closest !== 'function') return;
      const a = t.closest('a[href]');
      if (!a) return;
      const raw = a.getAttribute('href');
      if (!raw) return;
      const u = new URL(raw, window.location.href);
      const sameOrigin = u.origin === window.location.origin;

      if (!CONFIG.ALLOW_DM_REELS) {
        if (isReelHref(raw)) { swallow(e, u.pathname); return; }  // any reel link, incl. link-shim links
      } else if (sameOrigin && isDM()) {
        const id = reelId(u.pathname);
        if (id) { unlockReel(id); return; }                       // a reel a friend sent you: let it open
      }

      if (!sameOrigin) return;                                    // external / other subdomain: leave alone
      if (isAllowed(u.pathname, u.search)) return;
      swallow(e, u.pathname);
    });
  }

  /* ---------------------------------- Init ---------------------------------- */
  function installHistoryHooks() {
    ['pushState', 'replaceState'].forEach((name) => {
      attempt('hook ' + name, () => {
        const orig = window.history[name];
        if (typeof orig !== 'function') return;
        window.history[name] = function () {
          const result = orig.apply(this, arguments);
          onRouteChange();
          return result;
        };
      });
    });
  }

  function installListeners() {
    attempt('listeners', () => {
      ['popstate', 'hashchange', 'pageshow', 'focus'].forEach((type) => {
        window.addEventListener(type, onRouteChange);
      });
      document.addEventListener('visibilitychange', onRouteChange);
      document.addEventListener('DOMContentLoaded', schedule);
      window.addEventListener('load', schedule);
      window.addEventListener('click', onClick, true);
      window.addEventListener('play', onMediaPlay, true);      // media events do not bubble; capture sees them
      window.addEventListener('playing', onMediaPlay, true);
    });
    attempt('navigation api', () => {                // newer Safari only; harmless if missing
      if (window.navigation && typeof window.navigation.addEventListener === 'function') {
        window.navigation.addEventListener('currententrychange', onRouteChange);
      }
    });
  }

  function installPoll() {
    setInterval(() => {
      attempt('poll', () => {
        tick++;
        enforceRoute();
        if (tick % 4 === 0) schedule();              // also re-hide anything React re-rendered
      });
    }, POLL_MS);
  }

  function installObserver() {
    attempt('observer', () => {
      // Observing `document` itself works even before <html> exists.
      new MutationObserver(schedule).observe(document, { childList: true, subtree: true });
    });
  }

  function init() {
    attempt('referrer', loadReferrer);
    attempt('note', loadNote);                       // must run before enforceRoute (which may write a new note)
    attempt('mark', markRoute);
    attempt('first route check', enforceRoute);      // needs no DOM, so it works at document-start
    installHistoryHooks();
    installListeners();
    installPoll();
    installObserver();
    schedule();
    log('active on', window.location.pathname);
  }

  init();
})();
