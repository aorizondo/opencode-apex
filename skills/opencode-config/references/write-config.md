# Writing an OpenCode config file

Read `SKILL.md` first: why a save is a reload, and rule zero (show the diff, wait for a yes). Do these steps in one go, after the yes, and make them the last action of your turn.

## 0. Before

- Ask the person: "Is any session working now, in any window?" Wait for the answer. If yes, wait for them or choose another moment.
- Say what the save will do: reload the config, agents, commands, skills, MCP servers and plugins of every loaded project.
- Know the real path of the file. A symlinked dotfile must stay a symlink: write beside the real file.

## 1. Back up (outside the config folders)

```sh
f=$(readlink -f ~/.config/opencode/opencode.json)            # or the file you are changing
b="${XDG_STATE_HOME:-$HOME/.local/state}/opencode-config-backups"; mkdir -p "$b"
cp -p "$f" "$b/$(date +%Y%m%dT%H%M%S)-$(basename "$f")"
```

Tell the person where the backup is. A file that does not exist yet has no backup: say so.

## 2. Write the final content to a temp file next to it

Use the Write tool, once, with the complete final text of the file (not a patch), to `"$f.new-<random>"`. The name is not `opencode.json` or `opencode.jsonc`, so the watcher ignores it. Keep the original's mode: `cp -p "$f" "$tmp"` first, then overwrite its content.

## 3. Check the syntax

Save as `check-jsonc.mjs` somewhere outside the config folders, run `node check-jsonc.mjs "$tmp"` (bun works too). It strips comments and trailing commas the way OpenCode does and fails with the position of the first error. If it fails, delete the temp file and fix the text: the live file was never touched.

```js
import { readFileSync } from "node:fs"
const text = readFileSync(process.argv[2], "utf8")
let out = "", i = 0
while (i < text.length) {
  const c = text[i], n = text[i + 1]
  if (c === '"') { let j = i + 1; while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1; out += text.slice(i, j + 1); i = j + 1 }
  else if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++ }
  else if (c === "/" && n === "*") { const j = text.indexOf("*/", i + 2); if (j < 0) { console.error("unterminated /* comment"); process.exit(1) } i = j + 2 }
  else { out += c; i++ }
}
try { JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) } catch (error) { console.error(`${process.argv[2]}: ${error.message}`); process.exit(1) }
console.log("ok")
```

It checks syntax, not meaning: OpenCode validates the shape when it loads. `{env:…}` and `{file:…}` are not expanded by the checker.

## 4. Swap it in, atomically

```sh
mv "$tmp" "$f"          # same folder, so a rename: the watcher sees one complete file
```

One reload follows, about 100 ms later.

## 5. After

- Read the log for the reload: `grep -a "normalization diagnostic" ~/.local/share/opencode/log/opencode.log | tail`. Lines with `kind: invalid` or `removed` mean OpenCode dropped a section.
- Check the thing you changed (`apex_stats` for apex options, the model list for a provider, the tool list for MCP).
- To undo: the backup, by the same steps 2 to 4 (show the diff between now and the backup, get the yes).
