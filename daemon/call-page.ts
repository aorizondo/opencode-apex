/**
 * The page of a voice call in the browser: one HTML document with its style and its script inside, and nothing from anywhere else. It is the
 * microphone, the speaker and the WebRTC connection of the call; the daemon (daemon/call-web.ts) keeps the state and decides everything.
 *
 *   - It talks to whoever holds the call only through `host` (connect, offer, send, leave). Here that is HTTP and SSE to the daemon; a page inside
 *     OpenCode Desktop would put embed messages behind the same four functions.
 *   - It may be served under the same origin as OpenCode's web UI (a reverse proxy), so it never touches storage or cookies.
 *   - Every text of the call is drawn with textContent.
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
.bad{color:var(--end)}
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

const SCRIPT = String.raw`
(function () {
  'use strict';
  var T = __TEXTS__;
  var LANG = __LANG__;
  var NONCE = document.currentScript.nonce;
  var CHANNEL = 4;
  var BARS = 32;

  // ---- The link to whoever holds the call -------------------------------------------------------------------------

  /** HTTP and SSE to the daemon, under the address of this page. A page has one random name for its whole life: the call admits only one. */
  function httpHost() {
    var base = location.pathname.replace(/\/+$/, '');
    var name = Array.from(crypto.getRandomValues(new Uint8Array(24)), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    var last = 0, batch = 0, queue = [], busy = false, over = false;

    function post(path, body, keep) {
      return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-apex-page': name }, body: JSON.stringify(body), keepalive: keep === true, credentials: 'omit', cache: 'no-store' });
    }
    function pump() {
      if (busy || over || queue.length === 0) return;
      busy = true;
      var parts = queue.splice(0, 32);
      var body = { n: ++batch, parts: parts };
      (function again(left) {
        post('/up', body).then(function (res) {
          if (res.status === 429 || res.status >= 500) throw new Error('later');
          busy = false;
          pump();
        }).catch(function () {
          // The same number: the daemon takes a batch once.
          if (left > 0 && !over) return setTimeout(again, 400, left - 1);
          busy = false;
        });
      })(8);
    }
    return {
      /** onMessage gets each message; onGone when the call does not know this page (any more). */
      connect: function (onMessage, onGone) {
        var failures = 0;
        (function open() {
          if (over) return;
          fetch(base + '/down', { headers: { 'x-apex-page': name, 'x-apex-last': String(last) }, credentials: 'omit', cache: 'no-store' }).then(function (res) {
            if (res.status === 404 || res.status === 409) { over = true; return onGone(); }
            if (!res.ok || !res.body) throw new Error('later');
            failures = 0;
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
            if (over) return;
            if (++failures > 12) { over = true; return onGone(); }
            setTimeout(open, 300);
          });
        })();
      },
      offer: function (sdp) {
        return post('/offer', { sdp: sdp }).then(function (res) { return res.json(); });
      },
      send: function (part) { queue.push(part); setTimeout(pump, 0); },
      /** The page is going away: sent even while it closes. */
      leave: function () { if (!over) { over = true; post('/up', { n: ++batch, parts: queue.splice(0, 31).concat([{ bye: true }]) }, true).catch(function () {}); } },
      stop: function () { over = true; }
    };
  }

  // ---- What the person sees: the same controls in the page and in the floating window -------------------------------

  var state = { view: 'opening', phase: 'connecting', muted: false, quiet: false, heard: '', said: '', error: '', since: 0, sound: false, link: true };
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
    var page = make(doc, 'main', 'page', doc.body);
    var card = make(doc, 'section', 'call', page);
    card.setAttribute('aria-label', T.title);
    var top = make(doc, 'div', 'top', card);
    var title = make(doc, floating ? 'p' : 'h1', 'state', top);
    title.setAttribute('role', 'status');
    var time = make(doc, 'span', 'time', top);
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
    var go = floating ? null : button(doc, 'go', keys, T.start, startCall);
    var sound = button(doc, 'go', keys, T.sound, turnOnSound);
    var mute = button(doc, '', keys, T.mute, toggleMute);
    var end = button(doc, 'end', keys, T.hangUp, hangUp);
    var pip = floating ? null : button(doc, '', keys, T.floating, openFloating);
    if (go) go.id = 'start';
    mute.id = 'mute';
    end.id = 'end';
    title.id = 'state';
    return {
      draw: function () {
        var live = state.view === 'live', over = state.view === 'ended' || state.view === 'invalid';
        var name = state.view === 'live' ? (!state.link ? T.reconnecting : state.phase === 'connecting' ? T.connecting : state.muted ? T.muted : state.quiet ? T.micQuiet : T[state.phase] || T.connecting)
          : state.view === 'ready' ? T.title : state.view === 'asking' ? T.asking : state.view === 'joining' ? T.connecting : state.view === 'invalid' ? T.invalid : state.view === 'ended' ? T.ended : T.opening;
        if (title.textContent !== name) title.textContent = name;
        title.classList.toggle('bad', state.view === 'ended' && state.error !== '');
        var text = state.view === 'ready' ? T.startHelp + (canFloat() ? ' ' + T.floats : '') : state.view === 'invalid' ? T.invalidHelp : state.view === 'ended' ? (state.error !== '' ? state.error + ' ' + T.again : T.close) : '';
        if (help.textContent !== text) help.textContent = text;
        help.hidden = text === '';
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
        if (pip) pip.hidden = !live || !canFloat() || floatingWindow !== null;
      },
      level: function () {
        time.textContent = clock();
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
  function draw() { views.forEach(function (view) { view.draw(); }); }
  function set(next) { Object.assign(state, next); draw(); }

  // ---- The floating window ------------------------------------------------------------------------------------------

  var floatingWindow = null;
  function canFloat() { return 'documentPictureInPicture' in window; }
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
  try { navigator.mediaSession.setActionHandler('enterpictureinpicture', function () { if (state.view === 'live') openFloating(); }); } catch (e) { /* not in this browser */ }

  // ---- The call -----------------------------------------------------------------------------------------------------

  var host = httpHost();
  var pc = null, channel = null, mic = null, context = null, micMeter = null, voiceMeter = null, player = null;
  var waiting = [], timer = 0, spoke = false, quietAt = 0, micLive = null, pinged = 0, renewing = false, toned = false, finished = false, mutes = 0;

  function startCall() {
    if (state.view !== 'ready') return;
    if (!window.RTCPeerConnection || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { host.send({ fail: 'mic' }); return finish(T.noSupport); }
    // All of it hangs from this one press: the sound, the floating window, the microphone.
    context = new AudioContext();
    context.resume().catch(function () {});
    set({ view: 'asking' });
    openFloating();
    getMic().then(function (stream) {
      if (finished) return stopTracks(stream);
      mic = stream;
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
    channel.onmessage = function (event) { if (typeof event.data === 'string') host.send({ event: event.data }); };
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
      return pc.setRemoteDescription({ type: 'answer', sdp: reply.sdp }).then(function () { if (!finished) set({ view: 'live' }); });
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
    track.enabled = !state.muted;
    track.onended = renewMic;
    micMeter = meter(mic);
  }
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
  if (navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', function () { clearTimeout(changing); changing = setTimeout(renewMic, 500); });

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
    if (now - pinged > 5000) { pinged = now; host.send({ ping: true }); }
    views.forEach(function (view) { view.level(); });
  }
  /** Two soft rising notes: it listens now. */
  function tone() {
    if (toned || !context) return;
    toned = true;
    [660, 880].forEach(function (hz, i) {
      var from = context.currentTime + 0.05 + i * 0.09, note = context.createOscillator(), gain = context.createGain();
      note.frequency.value = hz;
      gain.gain.setValueAtTime(0, from);
      gain.gain.linearRampToValueAtTime(0.15, from + 0.045);
      gain.gain.linearRampToValueAtTime(0, from + 0.09);
      note.connect(gain).connect(context.destination);
      note.start(from);
      note.stop(from + 0.1);
    });
  }

  function toggleMute() {
    var muted = !state.muted;
    if (mic) mic.getAudioTracks()[0].enabled = !muted;
    set({ muted: muted });
    host.send({ mute: muted, k: ++mutes });
  }
  function hangUp() {
    if (finished) return;
    host.send({ hangup: true });
    // The daemon says when it is over; if it does not answer, the page ends by itself.
    setTimeout(function () { finish(''); }, 1500);
  }
  function reason(end) {
    var known = { busy: T.busy, closed: T.cut, silence: T.silence, 'long-work': T.longWork, 'page-timeout': T.late, 'mic-denied': T.micDenied, 'no-mic': T.noMic, 'mic-busy': T.micBusy, connect: T.connect, 'page-closed': T.cut, abandoned: T.cut, rtc: T.failed };
    var code = end.code || end.errorCode, text = end.error;
    return known[code] || (typeof text === 'string' && text !== '' ? text : code ? T.failed : '');
  }
  function finish(error) {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    set({ view: 'ended', error: error });
    if (mic) stopTracks(mic);
    // What is on its way out (session.close, the reason of a failure) has a moment to leave.
    setTimeout(function () {
      if (pc) pc.close();
      if (context) context.close().catch(function () {});
      host.stop();
      closeFloating();
      // Only a window that was opened by a page can close itself; otherwise it says that it is over.
      if (error === '') window.close();
    }, 700);
  }

  function onMessage(message) {
    if (message.t === 'send') {
      if (channel && channel.readyState === 'open') channel.send(message.m);
      else waiting.push(message.m);
      return;
    }
    if (message.t !== 'state' && message.t !== 'end') return;
    var s = message.s || {};
    if (message.t === 'end') return finish(reason(s));
    if (s.phase === 'listening') tone();
    // A state from before the call took the last press here still has the old value: it must not open the microphone again.
    var muted = message.k === mutes ? s.muted === true : state.muted;
    if (mic && muted !== state.muted) mic.getAudioTracks()[0].enabled = !muted;
    set({ phase: s.phase, muted: muted, quiet: s.micSilent === true, heard: s.heard || '', said: s.said || '', since: s.elapsedMs > 0 ? Date.now() - s.elapsedMs : state.since, view: state.view === 'opening' ? 'ready' : state.view });
  }

  views.push(createView(document, false));
  draw();
  host.connect(onMessage, function () {
    if (finished) return;
    if (pc) return finish(T.cut);
    finished = true;
    set({ view: 'invalid' });
    closeFloating();
  });
  window.addEventListener('pagehide', function () { if (!finished) host.leave(); });
})();
`

const spanish = (lang: string): boolean => /^es\b/i.test(lang)
/** Safe inside a script element: no `<` closes it. */
const json = (value: unknown): string => JSON.stringify(value).replace(/</g, "\\u003c")
const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)

const shell = (lang: string, title: string, nonce: string, body: string): string =>
  `<!doctype html>\n<html lang="${lang}">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<meta name="referrer" content="no-referrer">\n<meta name="robots" content="noindex">\n<title>${escape(title)}</title>\n<style nonce="${nonce}">${STYLE}</style>\n</head>\n<body>\n${body}\n</body>\n</html>\n`

/** The page of one call. It carries no token (it is in the page's own address), no session and nothing of the server. */
export function callPage(lang: string, nonce: string): string {
  const texts = spanish(lang) ? ES : EN
  const code = SCRIPT.replace("__TEXTS__", () => json(texts)).replace("__LANG__", () => json(spanish(lang) ? "es" : "en"))
  return shell(spanish(lang) ? "es" : "en", texts.title, nonce, `<audio autoplay></audio>\n<script nonce="${nonce}">${code}</script>`)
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