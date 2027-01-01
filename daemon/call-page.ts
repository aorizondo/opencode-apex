/**
 * The page of a voice call in the browser: one HTML document with its style and its script inside, and nothing from anywhere else. It is the
 * microphone, the speaker and the WebRTC connection of the call; the daemon (daemon/call-web.ts) keeps the state and decides everything.
 *
 *   - It talks to whoever holds the call only through `host` (connect, offer, send, leave). Here that is HTTP and SSE to the daemon; a page inside
 *     OpenCode Desktop would put embed messages behind the same four functions.
 *   - Start opens the same page once more, in a small window, and the call is made there; when it connects, the first page closes, and the
 *     browser shows the tab it came from: OpenCode. That is the only way back there is: OpenCode opens this page with `noopener`, so it has no
 *     opener to focus, and a page cannot pick another tab. Without that window (blocked, or a phone) the call stays in the page.
 *   - It may be served under the same origin as OpenCode's web UI (a reverse proxy), so it never touches storage or cookies.
 *   - Every text of the call is drawn with textContent.
 *   - The same script makes the call in the bar of the room page (daemon/call-room.ts): it is a function that takes the room, or null here.
 *
 * The script is a String.raw template of this file: no backtick and no `${` inside it.
 */

import { EN, ES } from "../core/text/call-page-text.js"

const STYLE = String.raw`
:root{color-scheme:light dark;--ground:#eef3f1;--sheet:#fff;--ink:#12241f;--soft:#4d635c;--edge:#c6d4cf;--you:#9a5b00;--voice:#0b6b57;--end:#b3261e;--on-strong:#fff}
@media (prefers-color-scheme:dark){:root{--ground:#13211d;--sheet:#1b2d28;--ink:#e6f0ec;--soft:#a3b8b0;--edge:#36504a;--you:#f0b45c;--voice:#63d3b8;--end:#ff8f85;--on-strong:#0d1a17}}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{background:var(--ground);color:var(--ink);font:16px/1.5 ui-rounded,"SF Pro Rounded","Segoe UI Variable Text",Seravek,"Noto Sans",sans-serif}
[hidden]{display:none!important}
.page{min-height:100%;display:grid;place-items:center;padding:24px}
.call{width:min(100%,30rem);background:var(--sheet);border:1px solid var(--edge);border-radius:20px;padding:24px;display:flex;flex-direction:column;gap:16px}
.float .page{padding:0;place-items:stretch}
.float .call{width:100%;height:100%;border:0;border-radius:0;padding:14px;gap:10px}
.top{display:flex;align-items:baseline;gap:12px}
.state{margin:0;font-size:1.5rem;line-height:1.25;font-weight:600;flex:1;overflow-wrap:anywhere}
.float .state{font-size:1.05rem}
.time{color:var(--soft);font-variant-numeric:tabular-nums}
.line{display:flex;align-items:center;gap:3px;height:48px;color:var(--soft)}
.float .line{height:28px}
.line i{flex:1;height:100%;min-width:2px;border-radius:2px;background:currentColor;transform:scaleY(.06)}
.line.you{color:var(--you)}
.line.voice{color:var(--voice)}
.words{display:flex;flex-direction:column;gap:10px;min-height:0;max-height:16rem;overflow:auto;margin:0}
.float .words{flex:1;max-height:none;gap:6px;font-size:.9rem}
.words dt{font-size:.85rem;font-weight:600}
.words .you{color:var(--you)}
.words .voice{color:var(--voice)}
.words dd{margin:0;overflow-wrap:anywhere}
.help{margin:0;color:var(--soft)}
.float .help{display:none}
.own .help,.float .help.why{display:block}
.bad{color:var(--end)}
.notice{border:2px solid var(--you);border-radius:14px;padding:12px 14px;display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.notice.last{border-color:var(--end)}
.notice p{margin:0;flex:1 1 11rem;font-weight:600}
.notice b{font-size:1.5rem;font-variant-numeric:tabular-nums;color:var(--end)}
.float .notice{padding:8px 10px;gap:8px}
.float .notice p{font-size:.9rem;line-height:1.35}
.float .notice button{flex:0 0 auto}
.float .asking .words{display:none}
.own .asking .words{display:flex}
.keys{display:flex;flex-wrap:wrap;gap:10px}
button{font:inherit;font-weight:600;min-height:44px;padding:8px 18px;border-radius:22px;border:1px solid var(--edge);background:transparent;color:var(--ink);cursor:pointer}
.float button{min-height:36px;padding:4px 14px;flex:1}
button:hover{border-color:var(--ink)}
button:focus-visible{outline:3px solid var(--voice);outline-offset:2px}
button.go{background:var(--voice);border-color:var(--voice);color:var(--on-strong)}
button.end{background:var(--end);border-color:var(--end);color:var(--on-strong)}
button[aria-pressed=true]{border-color:var(--you);color:var(--you)}
@media (prefers-reduced-motion:no-preference){.line i{transition:transform .1s linear}}
`

/**
 * The call, as a function of the page that makes it. `ROOM` is null in the page of a link; in the bar of the room page (daemon/call-room.ts) it says
 * where the link is and where to draw, and hears how the call goes. There the call starts by itself, and there is no small nor floating window.
 */
const CALL = String.raw`function (ROOM) {
  'use strict';
  var T = __TEXTS__;
  var LANG = __LANG__;
  var NONCE = ROOM ? '' : document.currentScript.nonce;
  var CHANNEL = 4;
  var BARS = 32;

  var WINDOW = 'apex-call-';
  var given = ROOM ? undefined : (/^apex-call-([0-9a-f]{48})$/.exec(window.name || '') || [])[1];
  if (given) { window.name = ''; document.documentElement.className = 'float own'; }

  // ---- The link to whoever holds the call -------------------------------------------------------------------------

  /** HTTP and SSE to the daemon, under the address of this page. A page has one random name for its whole life: the call admits only one. */
  function httpHost() {
    var base = ROOM ? ROOM.base : location.pathname.replace(/\/+$/, '');
    // The small window goes on with the name of the page that opened it.
    var name = given || Array.from(crypto.getRandomValues(new Uint8Array(24)), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    var last = 0, batch = 0, queue = [], busy = false, over = false, link = 0, waits = false, most = 32;

    function post(path, body, keep, signal) {
      return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-apex-page': name }, body: JSON.stringify(body), keepalive: keep === true, credentials: 'omit', cache: 'no-store', signal: signal });
    }
    /** Sent until the daemon says it has it: a call waits for some of these for ever. A batch goes with its number, so the daemon takes it once. */
    function pump() {
      if (busy || over || queue.length === 0) return;
      busy = true;
      var parts = queue.splice(0, most), pause = 300;
      var body = { n: ++batch, parts: parts };
      (function again() {
        // A request nobody answers must not hold the rest back.
        post('/up', body, false, window.AbortSignal && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined).then(function (res) {
          // Refused for what it says, or for its size: the parts go one by one, and only the bad one is given up.
          if (res.status === 400 || res.status === 413 || res.status === 415) {
            if (parts.length > 1) { queue = parts.concat(queue); most = 1; }
          } else if (!res.ok) throw new Error('later');
          busy = false;
          pump();
        }).catch(function () {
          busy = !over;
          if (!over) setTimeout(again, pause);
          pause = Math.min(2000, pause * 1.5);
        });
      })();
    }
    return {
      name: name,
      /**
       * onMessage gets each message; onGone when the call does not know this page (any more). side: 'join' for the small window, 'back' for the
       * page that takes the line again; the daemon lets only the first of the two (then onLink is called, or onGone).
       */
      connect: function (onMessage, onGone, side, onLink) {
        var failures = 0, mine = ++link, headers = { 'x-apex-page': name };
        if (side) headers['x-apex-window'] = side;
        over = waits = false;
        (function open() {
          if (over || mine !== link) return;
          headers['x-apex-last'] = String(last);
          fetch(base + '/down', { headers: headers, credentials: 'omit', cache: 'no-store' }).then(function (res) {
            if (res.status === 404 || res.status === 409) { over = true; return onGone(); }
            if (!res.ok || !res.body) throw new Error('later');
            failures = 0;
            if (onLink) { onLink(); onLink = null; }
            var reader = res.body.getReader(), decoder = new TextDecoder(), rest = '';
            return (function read() {
              return reader.read().then(function (part) {
                if (part.done) throw new Error('later');
                rest += decoder.decode(part.value, { stream: true });
                var blocks = rest.split('\n\n');
                rest = blocks.pop();
                blocks.forEach(function (block) {
                  var id = /^id: (\d+)$/m.exec(block), data = /^data: (.*)$/m.exec(block);
                  if (!id || !data || Number(id[1]) <= last) return;
                  last = Number(id[1]);
                  onMessage(JSON.parse(data[1]));
                });
                return read();
              });
            })();
          }).catch(function () {
            if (over || waits || mine !== link) return;
            if (++failures > 12) { over = true; return onGone(); }
            setTimeout(open, 300);
          });
        })();
      },
      offer: function (sdp) {
        return post('/offer', { sdp: sdp }).then(function (res) { return res.json(); });
      },
      send: function (part) {
        // Only the last word on how things are.
        if (part.ping) queue = queue.filter(function (one) { return !one.ping; });
        queue.push(part);
        setTimeout(pump, 0);
      },
      /** The page is going away: sent even while it closes. */
      leave: function () { if (!over) { over = true; post('/up', { n: ++batch, parts: queue.splice(0, 31).concat([{ bye: true }]) }, true).catch(function () {}); } },
      /** The small window takes over: what comes is still read, and a link that ends (the window has it) is not opened again. */
      wait: function () { waits = true; },
      stop: function () { over = true; }
    };
  }

  // ---- What the person sees: the same controls in the page and in the floating window -------------------------------

  var state = { view: 'opening', phase: 'connecting', muted: false, quiet: false, heard: '', said: '', error: '', since: 0, sound: false, link: true, idle: null, hangsAt: 0, moved: '', stay: '' };
  var levels = [], who = '';
  var views = [];

  function make(doc, tag, cls, parent, text) {
    var el = doc.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    parent.appendChild(el);
    return el;
  }
  function button(doc, cls, parent, text, press) {
    var el = make(doc, 'button', cls, parent, text);
    el.type = 'button';
    el.addEventListener('click', press);
    return el;
  }
  function createView(doc, floating) {
    var page = ROOM ? make(doc, 'div', 'page', ROOM.mount) : make(doc, 'main', 'page', doc.body);
    var card = make(doc, 'section', 'call', page);
    card.setAttribute('aria-label', T.title);
    var top = make(doc, 'div', 'top', card);
    var title = make(doc, floating || ROOM ? 'p' : 'h1', 'state', top);
    title.setAttribute('role', 'status');
    var time = make(doc, 'span', 'time', top);
    var notice = make(doc, 'div', 'notice', card);
    var ask = make(doc, 'p', '', notice);
    ask.setAttribute('role', 'alert');
    var left = make(doc, 'b', '', notice);
    left.setAttribute('aria-hidden', 'true');
    var keep = button(doc, 'go', notice, T.keep, keepCall);
    keep.id = 'keep';
    notice.id = 'notice';
    var line = make(doc, 'div', 'line', card);
    line.setAttribute('role', 'meter');
    line.setAttribute('aria-label', T.level);
    line.setAttribute('aria-valuemin', '0');
    line.setAttribute('aria-valuemax', '100');
    var bars = [];
    for (var i = 0; i < BARS; i++) bars.push(make(doc, 'i', '', line));
    var words = make(doc, 'dl', 'words', card);
    words.tabIndex = 0;
    words.setAttribute('aria-label', T.title);
    var youBox = make(doc, 'div', '', words), voiceBox = make(doc, 'div', '', words);
    make(doc, 'dt', 'you', youBox, T.you);
    var heard = make(doc, 'dd', '', youBox);
    make(doc, 'dt', 'voice', voiceBox, T.voice);
    var said = make(doc, 'dd', '', voiceBox);
    var help = make(doc, 'p', 'help', card);
    var keys = make(doc, 'div', 'keys', card);
    var go = floating || ROOM ? null : button(doc, 'go', keys, T.start, startCall);
    var sound = button(doc, 'go', keys, T.sound, turnOnSound);
    var mute = button(doc, '', keys, T.mute, toggleMute);
    var end = button(doc, 'end', keys, T.hangUp, hangUp);
    var shut = ROOM ? button(doc, '', keys, T.dismiss, ROOM.clear) : null;
    var pip = floating || ROOM ? null : button(doc, '', keys, given ? T.keepTop : T.floating, openFloating);
    if (go) go.id = 'start';
    mute.id = 'mute';
    end.id = 'end';
    title.id = 'state';
    if (shut) shut.id = 'dismiss';
    return {
      draw: function () {
        var live = state.view === 'live', over = state.view === 'ended' || state.view === 'invalid';
        var name = state.view === 'live' ? (!state.link ? T.reconnecting : state.phase === 'connecting' ? T.connecting : state.muted ? T.muted : state.quiet ? T.micQuiet : T[state.phase] || T.connecting)
          : state.view === 'moved' ? T.moved : state.view === 'ready' ? T.title : state.view === 'asking' ? T.asking : state.view === 'joining' ? T.connecting : state.view === 'invalid' ? T.invalid : state.view === 'ended' ? T.ended : T.opening;
        if (title.textContent !== name) title.textContent = name;
        title.classList.toggle('bad', state.view === 'ended' && state.error !== '');
        var text = state.view === 'ready' ? state.stay + T.startHelp + ' ' + (canMove() ? T.opensWindow : T.stay + (canFloat() ? ' ' + T.floats : '')) : state.view === 'moved' ? state.moved : live ? (ROOM ? '' : given ? T.windowHelp : T.back) : state.view === 'invalid' ? T.invalidHelp : state.view === 'ended' ? (state.error !== '' ? state.error + ' ' + T.again : ROOM ? '' : T.close) : '';
        if (help.textContent !== text) help.textContent = text;
        help.hidden = text === '';
        help.classList.toggle('why', over && state.error !== '');
        notice.hidden = !live || !state.idle;
        card.className = notice.hidden ? 'call' : 'call asking';
        if (live && state.idle) {
          var question = (state.idle.work ? (state.idle.last ? T.idleLastWork : T.idleWork) : state.idle.last ? T.idleLast : T.idle) + (state.muted ? ' ' + T.idleMuted : '');
          if (ask.textContent !== question) ask.textContent = question;
          notice.className = state.idle.last ? 'notice last' : 'notice';
          left.hidden = !state.idle.last;
        }
        line.hidden = !live;
        time.hidden = !live || state.since === 0;
        youBox.hidden = state.heard === '';
        voiceBox.hidden = state.said === '';
        words.hidden = over && state.error !== '' || state.heard === '' && state.said === '';
        if (heard.textContent !== state.heard || said.textContent !== state.said) {
          heard.textContent = state.heard;
          said.textContent = state.said;
          words.scrollTop = words.scrollHeight;
        }
        if (go) go.hidden = state.view !== 'ready';
        sound.hidden = !live || !state.sound;
        mute.hidden = !live;
        mute.textContent = state.muted ? T.unmute : T.mute;
        mute.setAttribute('aria-pressed', String(state.muted));
        end.hidden = !(live || state.view === 'joining' || state.view === 'asking');
        if (shut) shut.hidden = !over;
        if (pip) pip.hidden = !live || !canFloat() || floatingWindow !== null;
      },
      level: function () {
        time.textContent = clock();
        if (state.idle && state.idle.last) left.textContent = Math.max(0, Math.ceil((state.hangsAt - Date.now()) / 1000)) + ' s';
        line.className = 'line ' + who;
        line.setAttribute('aria-valuenow', String(Math.round((levels[levels.length - 1] || 0) * 100)));
        for (var i = 0; i < BARS; i++) bars[i].style.transform = 'scaleY(' + Math.max(0.06, levels[levels.length - BARS + i] || 0).toFixed(2) + ')';
      }
    };
  }
  function clock() {
    var total = state.since === 0 ? 0 : Math.max(0, Math.floor((Date.now() - state.since) / 1000));
    var s = total % 60, m = Math.floor(total / 60);
    return m + ':' + String(s).padStart(2, '0');
  }
  function draw() {
    views.forEach(function (view) { view.draw(); });
    // The name of the tab says it too, when something else is in front.
    var warning = state.view === 'live' && state.idle ? '(!) ' + T.idleTitle : '';
    if (ROOM) ROOM.title(warning);
    else document.title = warning || T.title;
  }
  function set(next) { Object.assign(state, next); draw(); }

  // ---- The floating window ------------------------------------------------------------------------------------------

  var floatingWindow = null;
  function canFloat() { return !ROOM && 'documentPictureInPicture' in window; }
  function openFloating() {
    if (!canFloat() || floatingWindow !== null) return Promise.resolve();
    return window.documentPictureInPicture.requestWindow({ width: 340, height: 260 }).then(function (win) {
      if (state.view === 'ended' || state.view === 'invalid') return win.close();
      floatingWindow = win;
      var doc = win.document;
      doc.documentElement.lang = LANG;
      doc.documentElement.className = 'float';
      doc.title = T.title;
      var style = doc.createElement('style');
      style.nonce = NONCE;
      style.textContent = document.querySelector('style').textContent;
      doc.head.appendChild(style);
      var view = createView(doc, true);
      views.push(view);
      // Closed by the person: the call goes on, with the same controls in the page.
      win.addEventListener('pagehide', function () {
        floatingWindow = null;
        views = views.filter(function (v) { return v !== view; });
        draw();
      });
      draw();
    }).catch(function () {
      // Not allowed now: the page has every control.
    });
  }
  function closeFloating() { if (floatingWindow) floatingWindow.close(); }
  // Browsers that support it open the window by themselves when the person goes to another tab during the call.
  if (!ROOM) try { navigator.mediaSession.setActionHandler('enterpictureinpicture', function () { if (state.view === 'live') openFloating(); }); } catch (e) { /* not in this browser */ }

  // ---- The small window of the call, so that this page can close and leave OpenCode in front -------------------------

  function media(query) { return window.matchMedia('(' + query + ')').matches; }
  /** Not on a phone: there a window is one more tab, in front of OpenCode. A phone is touched first, even when it also has a pen. */
  function canMove() { return !ROOM && !given && state.stay === '' && typeof window.open === 'function' && !!window.matchMedia && !media('pointer: coarse') && (media('any-pointer: fine') || !media('any-pointer: coarse')); }
  /** What this page does with the end of a call it handed to its window. Null: the call is this page's. */
  var away = null;
  /** Looks at the window every half second: this many looks without a word and it did not come (8 s), or it crashed after it came (10 s). */
  var NEVER_CAME = 16, WENT_SILENT = 20;
  /** False when the browser did not open it: the call is made in this page. */
  function moveToWindow() {
    var win = null, at = window.screen || {};
    try { win = window.open(location.pathname + '?window', WINDOW + host.name, 'popup,width=380,height=460,left=' + Math.max(0, (at.availLeft || 0) + (at.availWidth || 0) - 400) + ',top=' + ((at.availTop || 0) + 20)); } catch (e) { /* not opened */ }
    if (!win) return false;
    // From here on the call is that window's, and this page does not end it by leaving. Until the window comes, the line is still held for it.
    finished = true;
    host.wait();
    set({ view: 'moved', moved: T.movedHelp });
    var looks = 0, came = false, live = false, asking = false, silent = false, watch = 0;
    watchWindow();
    function watchWindow() {
      away = over;
      watch = setInterval(function () {
        if (asking) return;
        looks++;
        if (win.closed) {
          // Closed without a word (a blocker of windows does that): the call is offered here. One that had come said goodbye by itself.
          if (!came) return takeBack(T.windowGone);
          away(live ? '' : T.windowClosed);
        } else if (!came && looks >= NEVER_CAME) takeBack(T.windowFailed);
        else if (came && !live && looks >= WENT_SILENT) {
          // It may only be slow (a computer that slept): what it says later still counts.
          away(T.cut);
          silent = true;
        }
      }, 500);
    }
    function over(error) {
      clearInterval(watch);
      away = null;
      set({ view: 'ended', error: error });
    }
    /** An error page, or nothing: the call is offered here, if the window does not come at this very moment. */
    function takeBack(why) {
      asking = true;
      host.connect(onMessage, function () {
        if (!finished) return gone();
        asking = false;
        came = true;
        looks = 0;
      }, 'back', function () {
        // It ended while this page was asking.
        if (!away) return host.stop();
        clearInterval(watch);
        away = null;
        finished = false;
        try { win.close(); } catch (e) { /* not ours any more */ }
        set({ view: 'ready', stay: why + ' ' });
      });
    }
    window.addEventListener('message', function (event) {
      if (event.source !== win || event.origin !== location.origin) return;
      if (silent && (event.data === 'here' || event.data === 'live')) {
        silent = false;
        set({ view: 'moved', moved: T.movedHelp, error: '' });
        watchWindow();
      }
      if (!away) return;
      came = true;
      looks = 0;
      if (event.data === 'live') {
        live = true;
        set({ moved: T.movedBack });
        window.close();
      } else if (event.data && typeof event.data.over === 'string') away(event.data.over);
    });
    return true;
  }

  // ---- The call -----------------------------------------------------------------------------------------------------

  var host = httpHost();
  /** What this call hears of the page. The room makes one call after another: each one leaves nothing behind. */
  var ears = [];
  function hear(target, name, f) { target.addEventListener(name, f); ears.push([target, name, f]); }
  function unhear() { ears.splice(0).forEach(function (ear) { ear[0].removeEventListener(ear[1], ear[2]); }); }
  var pc = null, channel = null, mic = null, context = null, micMeter = null, voiceMeter = null, player = null;
  var waiting = [], timer = 0, spoke = false, quietAt = 0, micLive = null, pinged = 0, renewing = false, toned = false, told = false, started = '', begun = false, sounding = 0, warned = 0, finished = false, mutes = 0;

  function startCall() {
    if (state.view !== 'ready') return;
    if (canMove() && moveToWindow()) return;
    if (!window.RTCPeerConnection || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { host.send({ fail: 'mic' }); return finish(T.noSupport); }
    // All of it hangs from this one press: the sound, the floating window, the microphone.
    context = new AudioContext();
    context.resume().catch(function () {});
    set({ view: 'asking' });
    // The small window was not pressed yet, and the browser wants a press for this: it has a button for it.
    if (!given) openFloating();
    getMic().then(function (stream) {
      if (finished) return stopTracks(stream);
      mic = stream;
      // A page nobody pressed may sound once it has the microphone.
      context.resume().catch(function () {});
      set({ view: 'joining' });
      return join();
    }).catch(function (error) {
      if (finished) return;
      var name = error && error.name;
      var why = name === 'NotAllowedError' || name === 'SecurityError' ? 'mic-denied' : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'no-mic' : mic === null ? 'mic' : 'rtc';
      host.send({ fail: why });
      finish(why === 'mic-denied' ? T.micDenied : why === 'no-mic' ? T.noMic : why === 'mic' ? T.micBusy : T.failed);
    });
  }
  function getMic() { return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } }); }
  function stopTracks(stream) { stream.getTracks().forEach(function (t) { t.stop(); }); }

  function join() {
    pc = new RTCPeerConnection();
    channel = pc.createDataChannel('oai-events', { negotiated: true, id: CHANNEL, ordered: true });
    channel.onmessage = function (event) {
      if (typeof event.data !== 'string') return;
      // The voice server says this once, and without it there is no call: it is said again until the call has begun.
      if (started === '' && /"type"\s*:\s*"session\.started"/.test(event.data)) started = event.data;
      host.send({ event: event.data });
    };
    channel.onopen = function () { waiting.splice(0).forEach(function (text) { channel.send(text); }); };
    channel.onclose = lost;
    pc.onconnectionstatechange = function () {
      var now = pc.connectionState;
      set({ link: now !== 'disconnected' && now !== 'failed' });
      if (now === 'failed') lost();
    };
    pc.ontrack = function (event) {
      var stream = event.streams[0] || new MediaStream([event.track]);
      player = document.querySelector('audio');
      player.srcObject = stream;
      turnOnSound();
      voiceMeter = meter(stream);
    };
    pc.addTrack(mic.getAudioTracks()[0], mic);
    watchMic();
    timer = setInterval(beat, 100);
    return pc.createOffer().then(function (offer) { return pc.setLocalDescription(offer); }).then(gathered).then(function () {
      return host.offer(pc.localDescription.sdp);
    }).then(function (reply) {
      if (finished) return;
      if (!reply || typeof reply.sdp !== 'string') return finish(reason(reply || {}));
      return pc.setRemoteDescription({ type: 'answer', sdp: reply.sdp }).then(function () { if (!finished) { set({ view: 'live' }); tellOpener(); } });
    });
  }
  /** The offer goes whole: what the browser has found after a moment is enough. */
  function gathered() {
    return new Promise(function (done) {
      if (pc.iceGatheringState === 'complete') return done();
      pc.addEventListener('icegatheringstatechange', function () { if (pc.iceGatheringState === 'complete') done(); });
      setTimeout(done, 1500);
    });
  }
  function lost() { if (!finished) host.send({ lost: true }); }

  function turnOnSound() {
    if (!player) return;
    if (context) context.resume().catch(function () {});
    player.play().then(function () { set({ sound: false }); }, function () { set({ sound: true }); });
  }

  // The microphone. Another one is taken when the devices change or this one ends.
  function watchMic() {
    var track = mic.getAudioTracks()[0];
    micOpen();
    track.onended = renewMic;
    micMeter = meter(mic);
  }
  /** Closed while a tone of ours sounds: it must not come back as something the person said. */
  function micOpen() { if (mic) mic.getAudioTracks()[0].enabled = !state.muted && !sounding; }
  function renewMic() {
    if (finished || !pc || renewing) return;
    renewing = true;
    getMic().then(function (next) {
      if (finished) return stopTracks(next);
      var old = mic;
      mic = next;
      watchMic();
      old.getAudioTracks()[0].onended = null;
      stopTracks(old);
      return pc.getSenders()[0].replaceTrack(next.getAudioTracks()[0]);
    }).catch(function () { /* the old one is shown as silent */ }).then(function () { renewing = false; });
  }
  var changing = 0;
  if (navigator.mediaDevices) hear(navigator.mediaDevices, 'devicechange', function () { clearTimeout(changing); changing = setTimeout(renewMic, 500); });

  function meter(stream) {
    if (!context) return null;
    var source = context.createMediaStreamSource(stream), node = context.createAnalyser(), data = new Float32Array(1024);
    node.fftSize = 1024;
    source.connect(node);
    return function () {
      node.getFloatTimeDomainData(data);
      var sum = 0;
      for (var i = 0; i < data.length; i++) sum += data[i] * data[i];
      return Math.sqrt(sum / data.length);
    };
  }
  /** Ten times a second: the levels, the end of what the voice says (the server does not tell), and whether the microphone gives sound. */
  function beat() {
    var now = Date.now(), track = mic.getAudioTracks()[0];
    var mine = micMeter && !state.muted ? micMeter() : 0, theirs = voiceMeter ? voiceMeter() : 0;
    if (theirs > 0.004) { spoke = true; quietAt = now; }
    else if (spoke && now - quietAt >= 800) { spoke = false; host.send({ silent: true }); }
    who = theirs > 0.004 && theirs >= mine ? 'voice' : mine > 0.01 ? 'you' : '';
    levels.push(Math.min(1, Math.sqrt(Math.max(mine, theirs)) * 1.8));
    if (levels.length > BARS) levels.shift();
    var live = track.readyState === 'live' && !track.muted;
    if (live !== micLive) { micLive = live; host.send({ mic: live }); }
    if (now - pinged > (begun ? 5000 : 1000)) { pinged = now; ping(live); }
    views.forEach(function (view) { view.level(); });
  }
  /** How things are, all of it every time: what was lost on the way is in the next one. The daemon takes it any number of times. */
  function ping(live) {
    var all = { ping: true, mic: live };
    if (ROOM) all.bar = ROOM.window();
    if (!begun) {
      all.link = pc.connectionState + (channel.readyState === 'open' ? '' : ', channel ' + channel.readyState);
      if (started !== '') all.started = started;
    }
    host.send(all);
  }
  /** Notes one after the other, each long seconds. */
  function play(notes, long, loud) {
    notes.forEach(function (hz, i) {
      if (!hz) return;
      var from = context.currentTime + 0.05 + i * long, note = context.createOscillator(), gain = context.createGain();
      note.frequency.value = hz;
      gain.gain.setValueAtTime(0, from);
      gain.gain.linearRampToValueAtTime(loud, from + long / 2);
      gain.gain.linearRampToValueAtTime(0, from + long);
      note.connect(gain).connect(context.destination);
      note.start(from);
      note.stop(from + long + 0.01);
    });
  }
  /** Two soft rising notes: it listens now. */
  function tone() {
    if (toned || !context) return;
    toned = true;
    play([660, 880], 0.09, 0.15);
  }
  /** Nobody talks: two soft falling notes the first time; three short high ones, twice, when the countdown begins. */
  function warn(last) {
    if (!context) return;
    var notes = last ? [988, 0, 988, 0, 988, 0, 0, 988, 0, 988, 0, 988] : [587, 440], long = last ? 0.08 : 0.22;
    context.resume().catch(function () {});
    play(notes, long, last ? 0.25 : 0.12);
    clearTimeout(sounding);
    // A moment more than the notes, for the echo and the delay of the speaker: a Bluetooth one can take half a second. At most one second of it.
    var late = Math.min(1000, Math.max(0, (context.outputLatency || 0) * 1000));
    sounding = setTimeout(function () { sounding = 0; micOpen(); }, notes.length * long * 1000 + 350 + late);
    micOpen();
  }
  function keepCall() {
    host.send({ keep: true });
    set({ idle: null });
    warned = 0;
  }

  function toggleMute() {
    var muted = !state.muted;
    set({ muted: muted });
    micOpen();
    host.send({ mute: muted, k: ++mutes });
  }
  function hangUp() {
    if (finished) return;
    host.send({ hangup: true });
    // The daemon says when it is over; if it does not answer, the page ends by itself.
    setTimeout(function () { finish(''); }, 1500);
  }
  function reason(end) {
    var known = { busy: T.busy, closed: T.cut, silence: T.silence, 'long-work': T.longWork, 'page-timeout': T.late, 'mic-denied': T.micDenied, 'no-mic': T.noMic, 'mic-busy': T.micBusy, connect: T.connect, 'no-link': T.noLink, 'no-start': T.noStart, 'page-closed': T.cut, abandoned: T.cut, rtc: T.failed };
    var code = end.code || end.errorCode, text = end.error;
    return known[code] || (typeof text === 'string' && text !== '' ? text : code ? T.failed : '');
  }
  function finish(error) {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    set({ view: 'ended', error: error });
    if (ROOM) ROOM.over(error);
    tell({ over: error });
    if (mic) stopTracks(mic);
    // What is on its way out (session.close, the reason of a failure) has a moment to leave.
    setTimeout(function () {
      if (pc) pc.close();
      if (context) context.close().catch(function () {});
      host.stop();
      unhear();
      // With a reason to read, it stays until the person closes it.
      if (error === '') closeFloating();
      // Only a window that was opened by a page can close itself; otherwise it says that it is over.
      if (error === '' && !ROOM) window.close();
    }, 700);
  }

  function onMessage(message) {
    // Handed to the small window: here only the end matters (hung up in OpenCode, or nobody started it in time).
    if (away) { if (message.t === 'end') away(reason(message.s || {})); return; }
    if (message.t === 'send') {
      if (channel && channel.readyState === 'open') channel.send(message.m);
      else waiting.push(message.m);
      return;
    }
    if (message.t !== 'state' && message.t !== 'end') return;
    var s = message.s || {};
    if (message.t === 'end') return finish(reason(s));
    if (s.phase !== 'connecting' && s.phase !== undefined) begun = true;
    if (s.phase === 'listening') tone();
    // A state from before the call took the last press here still has the old value: it must not open the microphone again.
    var muted = message.k === mutes ? s.muted === true : state.muted;
    var changed = muted !== state.muted, opening = state.view === 'opening';
    // A warning sounds once: the next state may be the same one.
    var step = s.idle ? (s.idle.last ? 2 : 1) : 0;
    if (step > warned) warn(step === 2);
    warned = step;
    set({ idle: s.idle || null, hangsAt: s.idle ? Date.now() + s.idle.leftMs : 0, phase: s.phase, muted: muted, quiet: s.micSilent === true, heard: s.heard || '', said: s.said || '', since: s.elapsedMs > 0 ? Date.now() - s.elapsedMs : state.since, view: opening ? 'ready' : state.view });
    if (changed) micOpen();
    if (given && opening) {
      // Until the call is on, the page that opened this window hears that it is here: one that crashes cannot say so.
      tell('here');
      var here = setInterval(function () { if (told || finished) clearInterval(here); else tell('here'); }, 2000);
    }
    if (ROOM && opening) { ROOM.opened(); host.send({ bar: ROOM.window() }); }
    if ((given || ROOM) && opening) startCall();
    tellOpener();
  }
  /** The call is on, with its microphone: the page that opened this window can close. */
  function tellOpener() {
    if (!given || told || state.view !== 'live' || state.phase === 'connecting') return;
    told = true;
    tell('live');
  }
  function tell(word) { if (given && window.opener) window.opener.postMessage(word, location.origin); }
  /** The call does not know this page (any more). */
  function gone() {
    if (finished) return;
    if (pc || ROOM && state.view !== 'opening') return finish(T.cut);
    finished = true;
    if (ROOM) { unhear(); return ROOM.refused(); }
    set({ view: 'invalid' });
    closeFloating();
  }

  views.push(createView(document, false));
  draw();
  host.connect(onMessage, gone, given ? 'join' : '');
  hear(window, 'pagehide', function () { if (!finished) host.leave(); });
  return {
    /** The room gives up on a link this page did not get: it may still be opened in a tab. */
    drop: function () { finished = true; host.stop(); unhear(); },
    /** Another window of OpenCode is in the room's frame: said at once. */
    seen: function () { if (!finished) host.send({ bar: ROOM.window() }); }
  };
}`

/** The call's script with its texts in place, as an expression: a function of the room (null: the page of a link). */
export function callScript(lang: string): string {
  return CALL.replace("__TEXTS__", () => json(spanish(lang) ? ES : EN)).replace("__LANG__", () => json(spanish(lang) ? "es" : "en"))
}

export const spanish = (lang: string): boolean => /^es\b/i.test(lang)
/** Safe inside a script element: no `<` closes it. */
export const json = (value: unknown): string => JSON.stringify(value).replace(/</g, "\\u003c")
export const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)

const shell = (lang: string, title: string, nonce: string, body: string): string =>
  `<!doctype html>\n<html lang="${lang}">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<meta name="referrer" content="no-referrer">\n<meta name="robots" content="noindex">\n<title>${escape(title)}</title>\n<style nonce="${nonce}">${STYLE}</style>\n</head>\n<body>\n${body}\n</body>\n</html>\n`

/** The page of one call. It carries no token (it is in the page's own address), no session and nothing of the server. */
export function callPage(lang: string, nonce: string): string {
  const texts = spanish(lang) ? ES : EN
  return shell(spanish(lang) ? "es" : "en", texts.title, nonce, `<audio autoplay></audio>\n<script nonce="${nonce}">(${callScript(lang)})(null);</script>`)
}

/** What a link that is over, or never was, shows: the same for both. */
export function invalidPage(lang: string, nonce: string): string {
  const texts = spanish(lang) ? ES : EN
  return shell(spanish(lang) ? "es" : "en", texts.title, nonce, `<main class="page"><section class="call"><h1 class="state">${escape(texts.invalid)}</h1><p class="help">${escape(texts.invalidHelp)}</p></section></main>`)
}

/** The headers of both pages. */
export function pageHeaders(nonce: string): Record<string, string> {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "microphone=(self), camera=(), geolocation=()",
    "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; media-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  }
}