/**
 * The script of the call page (daemon/call-page.ts) in a page made by hand: what the microphone does when Mute is pressed here and in OpenCode,
 * whatever order the states arrive in. No browser, no audio. Run: bun test/call-page.test.ts
 */
import { runInNewContext } from "node:vm"
import { callPage } from "../daemon/call-page"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}
type Obj = Record<string, any>
const settle = () => new Promise<void>((r) => setTimeout(r, 5))

function element(): Obj {
  const on: Obj = {}
  return {
    style: {},
    classList: { toggle() {} },
    setAttribute() {},
    appendChild() {},
    addEventListener: (name: string, f: () => void) => void (on[name] = f),
    click: () => on.click?.(),
    play: async () => undefined,
    textContent: "",
  }
}

/** A page in a call that listens. */
async function inCall() {
  /** Every value the microphone was given since it was opened. */
  const mic: boolean[] = []
  const track = { readyState: "live", muted: false, stop() {}, set enabled(value: boolean) { mic.push(value) } }
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] }
  const made: Obj[] = []
  const posted: Obj[] = []
  const audio = element()
  const document = {
    currentScript: { nonce: "" },
    body: element(),
    documentElement: element(),
    createElement: () => (made.push(element()), made.at(-1)!),
    querySelector: () => audio,
  }
  let down: ReadableStreamDefaultController<Uint8Array>
  let sent = 0
  const say = async (message: Obj) => {
    down.enqueue(new TextEncoder().encode(`id: ${++sent}\ndata: ${JSON.stringify(message)}\n\n`))
    await settle()
  }
  const timers: Array<ReturnType<typeof setInterval>> = []
  const window: Obj = {
    addEventListener() {},
    close() {},
    RTCPeerConnection: class {
      iceGatheringState = "complete"
      localDescription = { sdp: "v=0" }
      createDataChannel = () => ({ readyState: "open", send() {} })
      addTrack() {}
      createOffer = async () => ({})
      setLocalDescription = async () => undefined
      setRemoteDescription = async () => undefined
      close() {}
    },
  }
  const node = () => ({ connect: () => node(), getFloatTimeDomainData() {}, start() {}, stop() {}, frequency: {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {} } })
  const script = /<script nonce="">([\s\S]*)<\/script>/.exec(callPage("en", ""))![1]!
  runInNewContext(script, {
    window,
    document,
    RTCPeerConnection: window.RTCPeerConnection,
    navigator: { mediaDevices: { getUserMedia: async () => stream, addEventListener() {} } },
    AudioContext: class {
      resume = async () => undefined
      close = async () => undefined
      createMediaStreamSource = node
      createAnalyser = node
      createOscillator = node
      createGain = node
    },
    location: { pathname: "/call/T" },
    crypto,
    TextDecoder,
    Float32Array,
    fetch: async (url: string, init: Obj) => {
      if (url.endsWith("/down")) return { ok: true, status: 200, body: new ReadableStream({ start: (c) => void (down = c) }) }
      if (url.endsWith("/up")) posted.push(...JSON.parse(init.body).parts)
      return { ok: true, status: 200, json: async () => ({ sdp: "v=0 answer" }) }
    },
    setTimeout,
    clearTimeout,
    setInterval: (f: () => void, ms: number) => (timers.push(setInterval(f, ms)), timers.at(-1)),
    clearInterval,
  })
  await settle()
  const state = (muted: boolean, k: number, heard = "") => say({ t: "state", k, s: { phase: "listening", muted, micSilent: false, heard, said: "", elapsedMs: 1000 } })
  await state(false, 0)
  made.find((e) => e.id === "start")!.click()
  await settle()
  await state(false, 0, "hello")
  mic.length = 0
  return {
    mic,
    state,
    mute: made.find((e) => e.id === "mute")!,
    asked: () => posted.filter((p) => "mute" in p),
    end: () => timers.forEach(clearInterval),
  }
}

console.log("mute")
{
  const p = await inCall()
  check("in a call, with its button", p.mute.textContent === "Mute", p.mute.textContent)
  p.mute.click()
  await settle()
  check("pressed here: the microphone closes at once and the call is told", p.mic.join() === "false" && p.asked().length === 1 && p.asked()[0]!.mute === true, [p.mic, p.asked()])
  await p.state(false, 0, "hello there")
  check("a state from before the press does not open it again", p.mic.join() === "false" && p.mute.textContent === "Unmute", [p.mic, p.mute.textContent])
  await p.state(true, 1)
  check("the call took it: still closed", !p.mic.includes(true) && p.mute.textContent === "Unmute", p.mic)
  await p.state(false, 1)
  check("unmuted in OpenCode: it opens", p.mic.at(-1) === true && p.mute.textContent === "Mute", p.mic)
  await p.state(true, 1)
  check("muted in OpenCode: it closes", p.mic.at(-1) === false && p.mute.textContent === "Unmute", p.mic)

  p.mute.click()
  p.mute.click()
  await settle()
  p.mic.length = 0
  await p.state(false, 2)
  check("two quick presses: the state of the first one does not undo the second", p.mic.length === 0 && p.mute.textContent === "Unmute", [p.mic, p.mute.textContent])
  await p.state(true, 3)
  check("and the last one stands", !p.mic.includes(true) && p.mute.textContent === "Unmute", p.mic)
  p.end()
}

console.log(`${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)