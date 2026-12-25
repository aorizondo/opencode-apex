# Hex tuning

An optional module that helps [Hex](https://github.com/anomalyco/hex), the local dictation app, understand you better over time. It is off by default, and it does nothing (and says nothing) if Hex is not installed.

## The idea

Hex gets some of your words wrong, always the same way: a project name, a tool, an English term in a Spanish sentence. Hex has a vocabulary for that, but writing it by hand is tedious. This module does it for you, carefully:

1. Hex keeps your last dictations with their audio (turn on **Keep recordings** in Hex).
2. apex sends each short recording, once, to a second transcription model **you choose**, and compares both texts.
3. Where Hex wrote something else for a name apex already knows, it counts one failure.
4. When the same mistake happened in at least 3 different recordings, a small hidden agent, `apex-hex`, looks at the figures and proposes a vocabulary entry.
5. Code, not the agent, checks the proposal, tries it on your own saved recordings and, only if it fixes something and makes no other recording worse, applies it (or asks you first).

## Privacy: what leaves your computer

Your dictations are private. **They leave this machine only for the transcription model you chose in `hexTuning.transcriber`** (a model that OpenCode lists; OpenCode holds its key, apex holds none). With no model chosen the module does nothing at all, and nothing is sent anywhere.

- The agent `apex-hex` never sees a sentence or any audio. It sees word pairs ("Hex wrote *solverious* for *Solverius*, 4 recordings") and counts. Its model is `hexTuning.model` (default `tier:fast`), so those words go to that model.
- apex's notes live in its state folder (`<state>/apex/hex-tuning/`), files readable only by you (0600). Texts older than 30 days are deleted; only numbers stay.
- Nothing from a dictation is written to a log.
- Hex's own files are only read. The vocabulary changes only through the `hex vocabulary add` and `remove` commands.

## What it learns, and what it never learns

It learns a term only if it failed in at least `hexTuning.minFailures` (default 3) **different** recordings, and the term is **known**: the name of one of your project folders, the repository name in a git remote, the name of a dependency, or a term already in Hex's list. A term nobody knows is never learned.

It never learns negations ("no", "nunca", "not") or ordinary words, and never a spelling you really say elsewhere (if "center" is a word you use, "center → Synter" is refused).

The second model is **not a judge**. It cuts words at accented letters, loops, invents sentences and fails on the same names Hex does. So apex drops a second transcription that looks broken, sends no prompt, uses short clips (1.2 to 30 seconds), and never takes two systems agreeing as proof.

## Trying a change safely

Hex cannot take a trial vocabulary: its vocabulary is one list for the whole app. So:

1. A cheap check first: apex applies the spelling to the texts it already has. If that breaks any recording, it stops there and Hex is not touched.
2. The real trial runs only when Hex is idle (nobody dictating, no meeting). apex writes the exact list to disk, changes it, has Hex transcribe up to 40 of your saved recordings again, and puts the list back exactly. If apex crashes in the middle, the next pass restores it from the file.
3. The change counts only if some recording got better and none got worse.

A copy of the whole vocabulary is kept before every change. Every change can be undone (`/apex-hex undo`, or Roll back in Proposals) and an undone change is never learned again.

### Hex uses only 128 terms

Hex applies the first 128 terms of its list. If yours is full, a new term replaces the least useful term of those 128 (the one least used in your dictations). **A term you added yourself is never replaced without your yes:** the proposal says which one, and approving it is the yes. In `unsupervised` mode apex only replaces terms it added itself; anything else stays a proposal.

## Modes

- `supervised` (default): each proposal waits for you. See it in the workbench **Proposals** tab (kind "Hex vocabulary") or with `/apex-hex proposals`, `/apex-hex approve 1`, `/apex-hex reject 1`. The workbench autonomy setting must allow approving (`supervised`, the default).
- `unsupervised`: applies what passes every check. For 14 days it compares the share of wrong words before and after each change and undoes it by itself if it got clearly worse.

## `/apex-hex`

| Command | What it does |
| --- | --- |
| `status` | words compared, estimated error rate by week, most repeated failures, what was learned and what it improved, queue and quota |
| `run` | runs a pass now (also starts it again after `stop`) |
| `proposals` | lists the proposals waiting |
| `approve <n>` / `reject <n>` | decides one |
| `undo` | undoes the last change |
| `stop` | stops the work until `run` |

## Work in the background

A pass runs 90 seconds after OpenCode starts and every 30 minutes. A recording is sent once. The queue is on disk; one pass runs at a time across all OpenCode processes. Limits: `maxAudioMinutesPerHour` (default 20) and `maxAudioMinutesPerDay` (default 120), counting at least 10 seconds per request. On a 429 or a quota error only that model rests until the time the provider gave, and the rest of the queue goes on later. Nothing runs on battery unless `onBattery` is on (apex can tell on Linux only).

## Turning it on

In the global config (these keys are never read from a project):

```jsonc
"modules": { "hexTuning": true },
"hexTuning": {
  "mode": "supervised",                      // or "unsupervised"
  "transcriber": "groq/whisper-large-v3",    // a transcription model OpenCode lists; empty: does nothing
  "model": "tier:fast",                      // the apex-hex agent
  "minFailures": 3,
  "maxAudioMinutesPerHour": 20,
  "maxAudioMinutesPerDay": 120,
  "onBattery": false,
  "extraSamples": ""                         // optional folder with *.jsonl + WAV (voice-call recordings)
}
```

Then reload apex (`opencode reload`). The keys are also in the Desktop settings page, group **Voice and calls**.

## Where Hex keeps its files

Linux `~/.local/share/hex` (or `$XDG_DATA_HOME/hex`), macOS `~/Library/Application Support/hex`, Windows `%APPDATA%\hex`, or `$HEX_APPLICATION_SUPPORT_DIR`. History is `history.json` and the audio `history-audio/<id>.wav`.

## Limits

- A new Hex speech model can change what is right: when apex sees the model changed it forgets what it had dropped, but it does not re-check what it learned.
- It learns spellings of known terms only; it cannot invent a name nobody has told it.
