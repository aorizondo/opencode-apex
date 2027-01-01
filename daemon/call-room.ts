/**
 * The room (docs/WORKBENCH.md#opencode-web-with-the-call-in-a-bar): a page at `<call path>/room` with the whole of OpenCode Web in a frame of the same
 * address and, above it, a bar with the voice call. The call lives in the page, not in the frame, so it goes on while OpenCode navigates or reloads.
 *
 *   - The frame is in the HTML and not made by the script: if the script fails, OpenCode is there all the same and the call opens its tab.
 *   - OpenCode opens the link of a call with `window.open`. The room puts its own function in front of the frame's and takes only the exact address of
 *     a call here; anything else, and any failure, goes on to the browser's own. Nothing is ever pushed to an open room: the link comes from the press.
 *   - `/?apex-room=1` is OpenCode itself: the mark tells a proxy that sends `/` here to leave it alone (the service worker of OpenCode blanks
 *     Sec-Fetch-Dest, so the frame cannot be told from a tab by it).
 *   - It is the same address as OpenCode, so it must not weaken it: no secret in the page, no storage nor cookies, one script with a nonce. What it
 *     reads of the frame is its address and its title.
 *
 * The script is a String.raw template of this file: no backtick and no `${` inside it.
 */

import { EN, ES } from "../core/text/call-page-text.js"
import { callScript, escape, json, spanish } from "./call-page.js"

/** OpenCode itself, whatever a proxy does with `/`. */
export const PLAIN = "/?apex-room=1"
const SESSION = /^ses_[A-Za-z0-9_-]{1,100}$/

/** The only thing an address may say to the room: which session is open. */
export const sessionOf = (query: string): string => {
  const id = new URLSearchParams(query).get("session") ?? ""
  return SESSION.test(id) ? id : ""
}
/**
 * Where `/` leads when the proxy gives it to the daemon: the room (`home`: it then shows the addresses of `/`), or OpenCode itself when the room is
 * off or the address says more than a session. That one (a sign-in link) is for OpenCode, which gets all of it.
 */
export const entryAddress = (prefix: string, query: string, on: boolean): string => {
  const session = sessionOf(query)
  const only = [...new URLSearchParams(query).keys()].join() === (session ? "session" : "")
  return on && only ? `${prefix}/room?home${session ? `&session=${session}` : ""}` : `${PLAIN}${query ? `&${query}` : ""}`
}
export const plainAddress = (query: string): string => {
  const session = sessionOf(query)
  return `${PLAIN}${session ? `&session=${session}` : ""}`
}

const STYLE = String.raw`
:root{color-scheme:light dark;--sheet:#fff;--ink:#12241f;--soft:#4d635c;--edge:#c6d4cf;--you:#9a5b00;--voice:#0b6b57;--end:#b3261e;--on-strong:#fff}
@media (prefers-color-scheme:dark){:root{--sheet:#1b2d28;--ink:#e6f0ec;--soft:#a3b8b0;--edge:#36504a;--you:#f0b45c;--voice:#63d3b8;--end:#ff8f85;--on-strong:#0d1a17}}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{height:100%;margin:0;overflow:hidden;overscroll-behavior:none}
body{display:flex;flex-direction:column;height:100dvh;background:var(--sheet);color:var(--ink);font:14px/1.35 ui-rounded,"SF Pro Rounded","Segoe UI Variable Text",Seravek,"Noto Sans",sans-serif}
iframe{flex:1;min-height:0;width:100%;border:0}
#bar,#trouble{border-bottom:1px solid var(--edge);padding:6px 12px;touch-action:none}
#trouble,.unused{margin:0;display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px}
a{color:var(--voice);font-weight:600}
.call{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px}
.top{display:flex;align-items:baseline;gap:10px;min-width:0}
.state{margin:0;font-weight:600;overflow-wrap:anywhere}
.time{color:var(--soft);font-variant-numeric:tabular-nums}
.line{display:flex;align-items:center;gap:2px;height:20px;width:96px;color:var(--soft)}
.line i{flex:1;height:100%;border-radius:2px;background:currentColor;transform:scaleY(.06)}
.line.you{color:var(--you)}
.line.voice{color:var(--voice)}
.words{display:none}
.help{margin:0;color:var(--soft);flex:1 1 14rem;min-width:0}
.bad{color:var(--end)}
.notice{order:1;flex:1 1 20rem;display:flex;align-items:center;gap:10px;border-left:4px solid var(--you);padding-left:10px;min-width:0}
.notice.last{border-color:var(--end)}
.notice p{margin:0;font-weight:600}
.notice b{font-size:1.15rem;font-variant-numeric:tabular-nums;color:var(--end);white-space:nowrap}
.keys{order:2;display:flex;gap:8px;margin-left:auto}
button{font:inherit;font-weight:600;min-height:32px;padding:2px 14px;border-radius:16px;border:1px solid var(--edge);background:transparent;color:var(--ink);cursor:pointer;white-space:nowrap}
button:hover{border-color:var(--ink)}
button:focus-visible,a:focus-visible{outline:3px solid var(--voice);outline-offset:2px}
button.go{background:var(--voice);border-color:var(--voice);color:var(--on-strong)}
button.end{background:var(--end);border-color:var(--end);color:var(--on-strong)}
button[aria-pressed=true]{border-color:var(--you);color:var(--you)}
@media (pointer:coarse){button{min-height:44px;border-radius:22px}}
@media (max-width:640px){.line{display:none}.notice{order:3;flex-basis:100%;justify-content:space-between}}
@media (prefers-reduced-motion:no-preference){.line i{transition:transform .1s linear}}
`

const SCRIPT = String.raw`
(function () {
  'use strict';
  var T = __TEXTS__;
  var PREFIX = __PREFIX__;
  /** Entered by the address of OpenCode: the room shows that address, so a reload and a copied link are the usual ones. */
  var HOME = __HOME__;
  var startCall = __CALL__;
  /** Looks, one every half second, without OpenCode in the frame before the link to it is shown. */
  var BAD = 20;
  /** The call in the bar: its link, and whether it runs. */
  var call = null;
  var frame = document.getElementById('app'), bar = document.getElementById('bar'), trouble = document.getElementById('trouble');

  // ---- OpenCode in the frame ----------------------------------------------------------------------------------------

  /** Its window, or null: still empty, or a page of another address (an error, a login of somebody else), which cannot be read. */
  function app() {
    try {
      var w = frame.contentWindow;
      return w && w.location.origin === location.origin && w.document ? w : null;
    } catch (e) { return null; }
  }
  /** OpenCode and not something that answers in its place (the 502 of a proxy, a 404): every page of it has this mark. */
  function isOpenCode(w) { var mark = w.document.getElementById('page'); return !!mark && mark.tagName === 'SCRIPT'; }
  /** A login in front of OpenCode: the person is where they should be. */
  function asksLogin(w) { return !!w.document.querySelector('input[type=password]'); }
  var warning = '', bad = 0;
  function follow(w) {
    var from = new URLSearchParams(w.location.search), id = from.get('session') || '', to = new URLSearchParams();
    if (/^ses_[A-Za-z0-9_-]{1,100}$/.test(id)) to.set('session', id);
    var want = (HOME ? '/' : PREFIX + '/room') + (String(to) ? '?' + to : '');
    if (location.pathname + location.search + location.hash !== want) history.replaceState(history.state, '', want);
    var title = (warning ? warning + ' · ' : '') + (w.document.title || 'OpenCode');
    if (document.title !== title) document.title = title;
  }
  function look() {
    var w = app(), ours = !!w && isOpenCode(w);
    // A page on its way is not an error page: ten seconds without OpenCode are.
    bad = ours || w && asksLogin(w) ? 0 : bad + 1;
    if (w) hook(w);
    if (ours) try { follow(w); } catch (e) { /* the next look */ }
    trouble.hidden = bad < BAD;
    if (call && call.live && call.made && windowId() !== call.told) { call.told = windowId(); call.made.seen(); }
  }
  /**
   * The window of OpenCode in the frame, or '' until it is seen: apex's plugin puts its name in the id of its call drawer (gui/call.ts). The daemon
   * tells it back to the plugin, and that window alone leaves the buttons of the call to this bar. Kept while the document is the same: the
   * drawer goes when there is nothing to read in it.
   */
  var seen = { page: null, id: '' };
  function windowId() {
    var w = app(), page = w ? w.document : null;
    if (page !== seen.page) seen = { page: page, id: '' };
    var drawer = page && page.querySelector('[id^="apex-call-drawer-"]');
    if (drawer) seen.id = drawer.id.slice('apex-call-drawer-'.length);
    return seen.id;
  }
  frame.addEventListener('load', function () {
    var w = app();
    // An error of the browser is said at once; a page that is not OpenCode may be a login still drawing itself.
    if (!w) bad = BAD; else if (!isOpenCode(w)) bad = Math.max(bad, BAD - 4);
    look();
    // The keyboard is OpenCode's from the start, as in a tab of its own.
    if (w && (document.activeElement === document.body || document.activeElement === null)) w.focus();
  });
  // What follows the # (a pairing code) is not sent to a server: handed over as it came, and not kept in this address.
  if (location.hash.length > 1) frame.contentWindow.location.replace(frame.getAttribute('src') + location.hash);
  setInterval(look, 500);
  look();

  // ---- The link of a call ---------------------------------------------------------------------------------------------

  /** The path of a link of a call at this very address, or ''. */
  function linkOf(url) {
    var to = new URL(String(url), location.origin);
    var ours = to.origin === location.origin && to.username === '' && to.password === '' && to.search === '' && to.hash === '' && to.pathname.indexOf(PREFIX + '/') === 0;
    return ours && /^[A-Za-z0-9_-]{43}$/.test(to.pathname.slice(PREFIX.length + 1)) ? to.pathname : '';
  }
  /** Every document of the frame has a window.open of its own. */
  function hook(w) {
    if (w.open && w.open.apexRoom) return;
    var open = w.open;
    var mine = function (url) {
      var path = '';
      try { path = linkOf(url); } catch (e) { /* not an address */ }
      if (path !== '' && take(path)) return w;
      return open.apply(w, arguments);
    };
    mine.apexRoom = true;
    w.open = mine;
  }

  // ---- The call in the bar --------------------------------------------------------------------------------------------

  function clear() { bar.textContent = ''; bar.hidden = true; warning = ''; call = null; }
  /** False: not here, so the link opens as it would without the room. */
  function take(path) {
    if (call && call.live) return call.path === path;
    if (!window.RTCPeerConnection || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.AudioContext) return false;
    clear();
    var mine = call = { path: path, live: true }, made = null, late = 0;
    function unused() {
      clearTimeout(late);
      if (call !== mine) return;
      if (made) made.drop();
      clear();
      // The press may be too old for a window by now: the link is here too.
      offerTab(path);
      try { window.open(path, '_blank', 'noopener'); } catch (e) { /* the link is there */ }
    }
    try {
      bar.hidden = false;
      late = setTimeout(unused, 8000);
      made = startCall({
        base: path,
        mount: bar,
        window: function () { return mine.told = windowId(); },
        opened: function () { clearTimeout(late); },
        refused: unused,
        title: function (text) { if (call === mine) warning = text; },
        clear: function () { if (call === mine) clear(); },
        over: function (error) {
          clearTimeout(late);
          mine.live = false;
          // With a reason to read, it stays until the person closes it or calls again.
          if (error === '') setTimeout(function () { if (call === mine) clear(); }, 2500);
        }
      });
      mine.made = made;
      return true;
    } catch (e) {
      clearTimeout(late);
      clear();
      return false;
    }
  }
  function offerTab(path) {
    var line = document.createElement('p'), link = document.createElement('a'), shut = document.createElement('button');
    line.className = 'unused';
    line.textContent = T.notHere;
    link.href = path;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = T.openPage;
    link.id = 'tab';
    shut.type = 'button';
    shut.textContent = T.dismiss;
    link.addEventListener('click', function () { setTimeout(clear, 0); });
    shut.addEventListener('click', clear);
    line.appendChild(link);
    line.appendChild(shut);
    bar.appendChild(line);
    bar.hidden = false;
  }

  // A press in the bar leaves the keyboard where it was: in OpenCode, with its shortcuts.
  bar.addEventListener('mousedown', function (event) { event.preventDefault(); });
  // Reloading or leaving this page would cut the call. What the frame does never comes here.
  window.addEventListener('beforeunload', function (event) { if (call && call.live) { event.preventDefault(); event.returnValue = true; } });

  // ---- What OpenCode would have if it were the page ---------------------------------------------------------------------

  // The keyboard of a phone: on iOS it covers the page instead of making it smaller, and the frame cannot know.
  var view = window.visualViewport;
  if (view) view.addEventListener('resize', function () {
    if (view.scale > 1.01) return;
    document.body.style.height = view.height < window.innerHeight - 1 ? view.height + 'px' : '';
    window.scrollTo(0, 0);
  });
  // A notification of OpenCode that was pressed goes to one of its pages, and the browser may pick this one.
  var worker = navigator.serviceWorker;
  if (worker) worker.addEventListener('message', function (event) {
    if (event.origin !== location.origin || event.source !== worker.controller || !event.data || event.data.type !== 'NOTIFICATION_CLICK') return;
    var w = app();
    if (w) w.navigator.serviceWorker.dispatchEvent(new w.MessageEvent('message', { data: event.data }));
  });
})();
`

/** The room. `home`: entered by the address of OpenCode. It carries nothing of a call nor of the server: it is the same page for everybody. */
export function roomPage(lang: string, nonce: string, at: { readonly prefix: string; readonly query: string; readonly home: boolean }): string {
  const texts = spanish(lang) ? ES : EN
  const plain = escape(plainAddress(at.query))
  const words = { notHere: texts.notHere, openPage: texts.openPage, dismiss: texts.dismiss }
  const code = SCRIPT.replace("__TEXTS__", () => json(words))
    .replace("__PREFIX__", () => json(at.prefix))
    .replace("__HOME__", () => String(at.home))
    .replace("__CALL__", () => callScript(lang))
  return `<!doctype html>
<html lang="${spanish(lang) ? "es" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<meta name="mobile-web-app-capable" content="yes">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#1b2d28">
<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">
<link rel="icon" type="image/png" href="/icons/favicon-96.png">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<title>OpenCode</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<header id="bar" aria-label="${escape(texts.title)}" hidden></header>
<p id="trouble" role="alert" hidden>${escape(texts.noFrame)} <a id="plain" href="${plain}">${escape(texts.plain)}</a></p>
<audio autoplay></audio>
<iframe id="app" title="OpenCode" src="${plain}" allow="camera; microphone; autoplay; fullscreen; clipboard-read; clipboard-write"></iframe>
<script nonce="${nonce}">${code}</script>
</body>
</html>
`
}

/** As strict as the headers of the call page, plus the frame, and the icon and the manifest of OpenCode. The camera is for the frame (the login's QR): this page never asks for it. */
export function roomHeaders(nonce: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "microphone=(self), camera=(self), geolocation=()",
    "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; media-src 'self' blob:; img-src 'self'; manifest-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  }
}