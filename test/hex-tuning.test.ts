/**
 * Hex tuner end to end with fakes: a fake `hex` command (test/hex-fake.ts), a fake second transcriber and a fake agent.
 * Invented Spanish and English sentences. Run: bun test/hex-tuning.test.ts
 */
import { existsSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs"
import { join } from "node:path"
import { createHex } from "../core/hex-source.js"
import { claim, readRestore, readState, restoreFile, changeState } from "../core/hex-store.js"
import { recover, withVocabulary } from "../core/hex-trial.js"
import { readProposals } from "../core/proposals.js"
import { hexAdapter } from "../core/hex-adapter.js"
import { registerProposalAdapter, applyProposal } from "../core/proposal-apply.js"
import { fakeRun, readFake, writeFake } from "./hex-fake.js"
import { proposing, world } from "./hex-world.js"

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const KNOWN: [string, string][] = [["solverius", "Solverius"], ["bifrost", "Bifrost"]]
const roots: string[] = []
const mk = (o: Parameters<typeof world>[0] = {}) => {
  const w = world({ known: KNOWN, ...o })
  roots.push(w.root)
  return w
}
/** Five recordings where Hex writes "solverious" for Solverius, and three that do not mention it. */
const fill = (w: ReturnType<typeof mk>, failures = 5, stubborn: string[] = []) => {
  const says = ["abre el panel de Solverius ahora", "entra en Solverius y revisa el despliegue", "check the Solverius dashboard before lunch", "mañana hablamos de Solverius con calma", "the Solverius billing page is slow today"]
  for (const say of says.slice(0, failures)) w.addClip({ say, hear: { Solverius: "solverious" }, stubborn })
  for (const say of ["revisa el correo de la tarde", "please update the readme before friday", "el tren sale a las siete"]) w.addClip({ say })
}
const vocabText = (w: ReturnType<typeof mk>) => JSON.stringify(w.fake().vocab)

try {
  console.log("\n## Nothing chosen, nothing happens")
  {
    const w = mk({ ask: proposing("Solverius", ["solverious"]) })
    fill(w)
    w.config.transcriber = ""
    const text = await w.controller.run("command")
    check("no transcription model: says so and does nothing", /no transcription model/.test(text) && w.secondCalls.length === 0 && w.asked.length === 0)
    check("its status says nothing leaves the machine", /no audio leaves/.test(await w.controller.status()))
    check("no state written", !existsSync(join(w.dir, "state.json")))
  }

  console.log("\n## Supervised: a proposal waits, nothing changes until the person approves")
  {
    const w = mk({ ask: proposing("Solverius", ["solverious"]) })
    fill(w)
    const before = vocabText(w)
    const text = await w.controller.run("command")
    const list = readProposals(w.proposals).filter((p) => p.kind === "hex")
    check("one pending proposal", list.length === 1 && list[0]!.status === "pending", text)
    check("Hex's vocabulary is exactly as it was (the trial put it back)", vocabText(w) === before)
    check("the crash snapshot is gone", !existsSync(restoreFile(w.dir)))
    check("the trial changed Hex only through add and remove", w.fake().calls.length > 0 && w.fake().calls.every((c) => /^(add|remove) /.test(c)))
    check("evidence has counts and words, no sentence", /“solverious” for Solverius in 5 recordings/.test(list[0]!.evidence) && !/panel|despliegue|dashboard/.test(list[0]!.evidence + list[0]!.diff))
    check("the second transcriber saw each clip once", w.secondCalls.length === 8)
    const again = await w.controller.run("command")
    check("a second pass asks the transcriber for nothing new", w.secondCalls.length === 8, again)
    check("and does not propose it twice", readProposals(w.proposals).filter((p) => p.kind === "hex").length === 1)
    check("the agent saw word pairs, not sentences", w.asked.length >= 1 && /solverious/.test(w.asked[0]!) && !/panel|despliegue|dashboard|correo/.test(w.asked[0]!))
    // Approve
    registerProposalAdapter("hex", hexAdapter(() => ({ dir: w.dir, hex: w.hex, now: w.clock })))
    const out = await w.controller.approve("1")
    check("approve applies it", /applied/.test(out), out)
    const entry = w.fake().vocab.find((e) => e.term === "Solverius")
    check("Hex now has the term with the spelling", entry?.sounds_like?.includes("solverious") === true)
    check("the learned list and a backup are kept", readState(w.dir).learned.length === 1 && readState(w.dir).backups.length === 1)
    // Undo
    const undone = await w.controller.undo()
    check("undo puts the list back exactly", /undone/.test(undone) && vocabText(w) === before, undone)
    check("and it is not learned again", readState(w.dir).rejected.length === 1)
    await w.controller.run("command")
    check("no new proposal after undo", readProposals(w.proposals).filter((p) => p.kind === "hex" && p.status === "pending").length === 0)
    registerProposalAdapter("hex", undefined)
  }

  console.log("\n## Unsupervised: applies what passes, undoes it if the figures drop")
  {
    const w = mk({ mode: "unsupervised", ask: proposing("Solverius", ["solverious"]) })
    fill(w)
    await w.controller.run("command")
    const proposal = readProposals(w.proposals).find((p) => p.kind === "hex")
    check("applied at once, recorded as applied", proposal?.status === "applied" && proposal.mode === "unattended")
    check("Hex has the term", w.fake().vocab.some((e) => e.term === "Solverius"))
    // The figures drop afterwards: many new recordings with more wrong words than before.
    const state = readState(w.dir)
    const learnedAt = state.learned[0]!.at
    changeState(w.dir, (s) => {
      for (let i = 0; i < 10; i++) {
        s.clips[`old${i}`] = { id: `old${i}`, at: learnedAt - 3_600_000 - i, audioMs: 4000, status: "done", hex: "a b c d e f g h i j", ref: "a b c d e f g h i j", words: 10, wrong: 0 }
        s.clips[`new${i}`] = { id: `new${i}`, at: learnedAt + 3_600_000 + i, audioMs: 4000, status: "done", hex: "a b c d e f g h i j", ref: "a b c d e f g h i j", words: 10, wrong: 4 }
      }
    })
    w.advance(2 * 3_600_000)
    const text = await w.controller.run("command")
    check("undone because the figures dropped", /undone because the figures dropped/.test(text) && !w.fake().vocab.some((e) => e.term === "Solverius"), text)
    check("marked undone and never again", readState(w.dir).learned[0]!.undoneAt !== undefined && readState(w.dir).rejected.length === 1)
  }

  console.log("\n## Minimum failures and known terms")
  {
    const w = mk({ ask: proposing("Solverius", ["solverious"]) })
    fill(w, 2)
    await w.controller.run("command")
    check("2 failures: not enough (default 3)", readProposals(w.proposals).length === 0 && w.asked.length === 0)
    const configurable = mk({ ask: proposing("Solverius", ["solverious"]), minFailures: 2 })
    fill(configurable, 2)
    await configurable.controller.run("command")
    check("minFailures is configurable", readProposals(configurable.proposals).length === 1)
    const u = world({ known: [], ask: proposing("Solverius", ["solverious"]) })
    roots.push(u.root)
    fill(u as any)
    await u.controller.run("command")
    check("a term nobody knows is never learned", readProposals(u.proposals).length === 0)
  }

  console.log("\n## What the agent says is checked again")
  {
    const w = mk({ ask: proposing("Gadget", ["gadgit"]) })
    fill(w)
    const text = await w.controller.run("command")
    check("a pair that is not in the figures is refused", readProposals(w.proposals).length === 0 && /not in the figures/.test(text), text)
    const bad = mk({ ask: async () => "I think you should add Solverius" })
    fill(bad)
    const t2 = await bad.controller.run("command")
    check("an unreadable answer waits for the next pass", /did not answer/.test(t2) && readProposals(bad.proposals).length === 0)
    const neg = world({ known: [["bifrost", "Bifrost"], ["no", "No"]], ask: proposing("No", ["nou"]) })
    roots.push(neg.root)
    for (const say of ["dile que no puede ahora", "pues no lo veo claro", "no me llames mañana"]) neg.addClip({ say, hear: { no: "nou" } })
    await neg.controller.run("command")
    check("a negation or a common word is never learned", readProposals(neg.proposals).length === 0)
  }

  console.log("\n## A change that makes another recording worse is dropped")
  {
    // Hex writes "center" for the name Synter in three recordings, but "center" is also said for real in another one.
    const w = world({ known: [["synter", "Synter"]], ask: proposing("Synter", ["center"]) })
    roots.push(w.root)
    for (const say of ["abre Synter en el navegador", "restart Synter after the deploy", "mañana configuro Synter otra vez"]) w.addClip({ say, hear: { Synter: "center" } })
    w.addClip({ say: "the center of the city is closed today" })
    const text = await w.controller.run("command")
    check("nothing proposed", readProposals(w.proposals).length === 0, text)
    check("the real use of the word is the reason", /really said elsewhere|would break|got worse/.test(text), text)
    check("Hex's list is untouched", w.fake().vocab.length === 0)
  }

  console.log("\n## Broken references are dropped")
  {
    const w = mk({ ask: proposing("Solverius", ["solverious"]) })
    fill(w)
    // The second transcriber cuts words at the accent, loops, and invents sentences.
    w.setSecond(1, { kind: "text", text: "abre el pan de Solverius ahora y tambi qu pas con la configuraci de hoy" })
    w.setSecond(2, { kind: "text", text: "entra entra entra entra entra en Solverius" })
    w.setSecond(3, { kind: "text", text: "check the Solverius dashboard before lunch and then we will talk about the quarterly plan of the whole department in great detail tomorrow" })
    await w.controller.run("command")
    const clips = Object.values(readState(w.dir).clips)
    check("cut, looping and invented references are marked broken", clips.filter((c) => c.status === "broken").length >= 2, JSON.stringify(clips.map((c) => c.note)))
    const pairs = readProposals(w.proposals)
    check("with three clips left, 2 failures are not enough", pairs.length === 0)
  }

  console.log("\n## Quota: only that model rests, then it goes on")
  {
    const w = mk({ ask: proposing("Solverius", ["solverious"]) })
    fill(w)
    w.setSecond(4, { kind: "limit", retryAfterMs: 5 * 60_000 })
    const first = await w.controller.run("command")
    const state = readState(w.dir)
    const queued = Object.values(state.clips).filter((c) => c.status === "queued").length
    check("stops at the limit and keeps the rest queued", queued >= 1 && /limit/.test(first), first)
    check("the pause is for that model only", Object.keys(state.pauses).join() === "groq/whisper-large-v3" && state.pauses["groq/whisper-large-v3"]! - w.clock() === 5 * 60_000)
    const calls = w.secondCalls.length
    await w.controller.run("command")
    check("nothing is sent while it rests", w.secondCalls.length === calls)
    w.config.transcriber = "other/model"
    await w.controller.run("command")
    check("another model is not paused", w.secondCalls.length > calls)
    w.config.transcriber = "groq/whisper-large-v3"
    w.advance(5 * 60_000 + 1)
    w.setSecond(4, { kind: "text", text: "mañana hablamos de Solverius con calma" })
    await w.controller.run("command")
    check("later it goes on and nothing is lost", Object.values(readState(w.dir).clips).every((c) => c.status !== "queued"))
  }

  console.log("\n## Budgets, battery, one at a time")
  {
    const w = mk({ ask: proposing("Solverius", ["solverious"]), perHour: 1 })
    fill(w)
    const text = await w.controller.run("command")
    check("the hour budget (10 s minimum per request) stops it", w.secondCalls.length === 6 && /hour budget/.test(text), `${w.secondCalls.length} ${text}`)
    const day = mk({ perDay: 1 })
    fill(day)
    check("the day budget stops it", /day budget/.test(await day.controller.run("command")) && day.secondCalls.length === 6)
    const b = mk({ battery: true })
    fill(b)
    check("on battery: waits", /battery/.test(await b.controller.run("command")) && b.secondCalls.length === 0)
    const allowed = mk({ battery: true, onBattery: true })
    fill(allowed)
    await allowed.controller.run("command")
    check("onBattery true: works", allowed.secondCalls.length === 8)
    const lock = mk()
    check("one instance across processes: a held lock refuses a second pass", claim(lock.dir, lock.clock()) && /another pass/.test(await lock.controller.run("command")))
  }

  console.log("\n## Crash in the middle of a trial: the vocabulary comes back exact")
  {
    const own = [{ term: "Alfa", sounds_like: ["alpha"] }, { term: "Bravo" }, { term: "Charlie", sounds_like: ["charli", "chali"] }]
    const w = mk({ vocab: own })
    const before = vocabText(w)
    // 1. The work throws in the middle: the finally puts it back.
    let threw = false
    try {
      await withVocabulary(w.dir, w.hex, w.clock, async () => true, [{ term: "Alfa", soundsLike: ["alpha", "alfa"] }, { term: "Zulu", soundsLike: [] }], async () => {
        check("(during) the list is the trial's", w.fake().vocab.some((e) => e.term === "Zulu"))
        check("(during) the snapshot is on disk with mode 0600", readRestore(w.dir) !== undefined && (statSync(restoreFile(w.dir)).mode & 0o777) === 0o600)
        throw new Error("boom")
      })
    } catch {
      threw = true
    }
    check("an error in the trial restores the exact list and clears the snapshot", threw && vocabText(w) === before && !existsSync(restoreFile(w.dir)))
    // 2. The process dies after changing the list: only the snapshot on disk is left. The next pass restores it.
    const hex = createHex({ dir: w.hexDir, run: fakeRun(w.stateFile) })
    const { writeRestore } = await import("../core/hex-store.js")
    writeRestore(w.dir, { at: w.clock(), vocabulary: await hex.vocabulary() })
    await hex.setVocabulary([{ term: "Alfa", soundsLike: ["alpha", "alfa"] }, { term: "Zulu", soundsLike: [] }])
    check("(died) the list is wrong now", vocabText(w) !== before)
    await w.controller.run("command")
    check("the next pass puts it back exactly", vocabText(w) === before && !existsSync(restoreFile(w.dir)), vocabText(w))
    // 3. The CLI itself fails midway through a restore: the snapshot stays for the next try.
    writeRestore(w.dir, { at: w.clock(), vocabulary: JSON.parse(before).map((e: any) => ({ term: e.term, soundsLike: e.sounds_like ?? [] })) })
    await hex.setVocabulary([{ term: "Zulu", soundsLike: [] }])
    const f = readFake(w.stateFile)
    writeFake(w.stateFile, { ...f, dieAfter: 1 })
    let kept = false
    try {
      await recover(w.dir, hex)
    } catch {
      kept = true
    }
    check("a failed restore keeps the snapshot", kept && existsSync(restoreFile(w.dir)))
    writeFake(w.stateFile, { ...readFake(w.stateFile), dieAfter: undefined })
    check("and the next try finishes it", (await recover(w.dir, hex)) && vocabText(w) === before)
    // 4. Hex busy: no trial at all.
    writeFake(w.stateFile, { ...readFake(w.stateFile), capture: "recording" })
    const busy = await withVocabulary(w.dir, w.hex, w.clock, async () => (await w.hex.status()).idle, [{ term: "Zulu", soundsLike: [] }], async () => "ran")
    check("a trial never starts while Hex is busy", busy === "busy" && vocabText(w) === before)
  }

  console.log("\n## Hex's list is full (128 terms)")
  {
    const full = Array.from({ length: 128 }, (_, i) => ({ term: `Term${String(i).padStart(3, "0")}` }))
    const mine = (w: ReturnType<typeof mk>) => w.fake().vocab.map((e) => e.term)
    const w = mk({ vocab: full, ask: proposing("Solverius", ["solverious"]) })
    fill(w)
    const before = vocabText(w)
    await w.controller.run("command")
    const p = readProposals(w.proposals).find((x) => x.kind === "hex")
    check("a proposal, and it names the term of yours it replaces", p?.status === "pending" && /replaces your term/.test(p.evidence) && p.payload.theirs === true, p?.evidence)
    check("nothing was replaced before approval", vocabText(w) === before)
    registerProposalAdapter("hex", hexAdapter(() => ({ dir: w.dir, hex: w.hex, now: w.clock })))
    await w.controller.approve("1")
    const after = mine(w)
    check("approved: still 128, the new term is among the first 128", after.length === 128 && after.indexOf("Solverius") >= 0 && after.indexOf("Solverius") < 128, String(after.length))
    check("the other terms keep their order", after.filter((t) => t !== "Solverius").join() === mine({ fake: () => ({ vocab: full }) } as any).filter((t) => after.includes(t)).join())
    await w.controller.undo()
    check("undo brings the replaced term back where it was", vocabText(w) === before)
    registerProposalAdapter("hex", undefined)
    // Unsupervised never takes a term of the person's.
    const u = mk({ vocab: full, mode: "unsupervised", ask: proposing("Solverius", ["solverious"]) })
    fill(u)
    await u.controller.run("command")
    const pu = readProposals(u.proposals).find((x) => x.kind === "hex")
    check("unsupervised: the person's term needs their yes (a proposal, not applied)", pu?.status === "pending" && !u.fake().vocab.some((e) => e.term === "Solverius"))
    // A term apex added itself may make room without asking.
    const own = mk({ vocab: full.slice(0, 127).concat([{ term: "Apexterm" }]), mode: "unsupervised", ask: proposing("Solverius", ["solverious"]) })
    fill(own)
    changeState(own.dir, (s) => void s.owned.push("apexterm"))
    await own.controller.run("command")
    const po = readProposals(own.proposals).find((x) => x.kind === "hex")
    check("unsupervised: the term apex added is replaced by itself", po?.status === "applied" && !own.fake().vocab.some((e) => e.term === "Apexterm") && own.fake().vocab.some((e) => e.term === "Solverius"), po?.evidence)
  }

  console.log("\n## A known term only gains a spelling (no slot used)")
  {
    const w = mk({ vocab: [{ term: "Solverius" }, { term: "Zeta" }], ask: proposing("Solverius", ["solverious"]) })
    fill(w, 5, ["Solverius"])
    await w.controller.run("command")
    registerProposalAdapter("hex", hexAdapter(() => ({ dir: w.dir, hex: w.hex, now: w.clock })))
    await w.controller.approve("1")
    check("same two terms, one new spelling", w.fake().vocab.length === 2 && w.fake().vocab[0]!.sounds_like?.join() === "solverious")
    await w.controller.undo()
    check("undo takes the spelling out again", w.fake().vocab[0]!.sounds_like === undefined || w.fake().vocab[0]!.sounds_like!.length === 0)
    registerProposalAdapter("hex", undefined)
  }

  console.log("\n## Privacy and files")
  {
    const w = mk({ ask: proposing("Solverius", ["solverious"]) })
    fill(w)
    await w.controller.run("command")
    const mode = (f: string) => statSync(f).mode & 0o777
    check("state file is 0600 and the folder 0700", mode(join(w.dir, "state.json")) === 0o600 && mode(w.dir) === 0o700)
    // Texts older than 30 days are deleted, their numbers stay.
    changeState(w.dir, (s) => {
      for (const c of Object.values(s.clips)) (c as any).at = w.clock() - 40 * 86_400_000
    })
    await w.controller.run("command")
    const clips = Object.values(readState(w.dir).clips)
    check("texts older than 30 days are gone", clips.every((c) => c.hex === undefined && c.ref === undefined))
    check("the daily figures stay", Object.keys(readState(w.dir).days).length > 0)
    const sources = ["hex-pass", "hex-control", "hex-adapter", "hex-store", "hex-trial", "hex-second", "hex-agent"].map((n) => readFileSync(join(import.meta.dir, "..", "core", `${n}.ts`), "utf8")).join("\n") + readFileSync(join(import.meta.dir, "..", "hex-tuning.ts"), "utf8")
    check("no log call carries text", !/(console\.\w+|pluginLog)\([^)]*(\.ref\b|\.text\b|clip\.hex|c\.hex|heard)/.test(sources))
  }

  console.log("\n## The real command path (a script as `hex`)")
  {
    const w = mk({ vocab: [{ term: "Alfa", sounds_like: ["alpha"] }, { term: "Bravo" }] })
    const bin = join(w.root, "hex")
    writeFileSync(bin, `#!/bin/sh\nFAKE_HEX_STATE=${w.stateFile} exec bun ${join(import.meta.dir, "hex-fake.ts")} "$@"\n`)
    chmodSync(bin, 0o755)
    const real = createHex({ dir: w.hexDir, bin })
    check("installed", await real.installed())
    check("not installed when the command is missing", !(await createHex({ dir: w.hexDir, bin: join(w.root, "nope") }).installed()))
    check("status idle", (await real.status()).idle)
    await real.setVocabulary([{ term: "Alfa", soundsLike: ["alpha", "alfa 2"] }, { term: "Bravo", soundsLike: [] }, { term: "Delta Force", soundsLike: ["delta fours"] }])
    check("add with spellings and a term with a space go through the real arguments", JSON.stringify(readFake(w.stateFile).vocab) === JSON.stringify([{ term: "Alfa", sounds_like: ["alpha", "alfa 2"] }, { term: "Bravo" }, { term: "Delta Force", sounds_like: ["delta fours"] }]), JSON.stringify(readFake(w.stateFile).vocab))
    w.addClip({ say: "abre Alfa y Bravo" })
    check("transcribe", (await real.transcribe(w.wavOf(1))) === "abre Alfa y Bravo")
  }
} finally {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
