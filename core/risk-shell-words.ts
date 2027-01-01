/**
 * The commands a shell text runs, one spelling each: quotes and escapes resolved (`"rm" -rf x`, `r\m -rf x`), wrappers taken
 * off (`nice -19`, `env -u A`, `sudo`, `busybox`), git's global options dropped (`git -c k=v push`), and the text that another
 * command will run opened (`sh -c '…'`, `eval`, `find -exec`, `$(…)`, a here-document for `sh`). For core/risk-shell.ts.
 *
 * It reads shells' syntax, it does not evaluate: a command built from a variable (`$X -rf y`), brace expansion or an alias is
 * not seen. One pass over each text, with a budget for nested ones: past it, it throws, and the risk class then asks.
 */

/** Stands for a blank or an operator that was quoted: text, so no pattern may read it as one. */
export const GAP = "\uE000"

export interface ShellRun {
  /** Program and arguments, one space between them. */
  readonly form: string
  /** This command only carries another one that is listed too (`sudo x`, `sh -c x`). */
  readonly outer: boolean
  /** Targets of its output redirections. */
  readonly writes: readonly string[]
  /** `curl` or `wget`. */
  readonly downloads: boolean
  /** An interpreter that takes its program from stdin. */
  readonly readsProgram: boolean
  /** An interpreter whose program is a download: `eval "$(curl x)"`, `bash <(curl x)`. */
  readonly runsDownload: boolean
}

interface Word {
  /** The real text. */
  text: string
  /** The same with GAP for what was quoted. */
  shown: string
  /** Commands of its `$(…)`, backticks and `<(…)`. */
  readonly inner: Command[]
  /** One of them downloads. */
  fetches?: boolean
}

interface Command {
  readonly words: Word[]
  readonly writes: string[]
  /** What replaces stdin; `program`: a here-document or here-string, so the text itself. */
  readonly input: { readonly word: Word; readonly program: boolean }[]
}

interface Budget {
  left: number
}

const MAX_DEPTH = 24
/** A longer text is not read: it throws, so an enforced class asks. */
const MAX_LENGTH = 64 * 1024

const newWord = (): Word => ({ text: "", shown: "", inner: [] })
const masked = (text: string): string => text.replace(/[\s;|&<>()]/g, GAP)

const ANSI: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r" }
/** The body of `$'…'`. */
const ansi = (text: string): string =>
  text.replace(/\\(?:x([0-9a-fA-F]{1,2})|([0-7]{1,3})|(.))/gs, (_all, hex?: string, octal?: string, char?: string) =>
    hex ? String.fromCharCode(Number.parseInt(hex, 16)) : octal ? String.fromCharCode(Number.parseInt(octal, 8)) : (ANSI[char!] ?? char!),
  )

/** Splits a shell text into simple commands. */
function parse(source: string, budget: Budget, depth: number): Command[] {
  let at = 0
  const take = (pattern: RegExp): string => {
    pattern.lastIndex = at
    const found = pattern.exec(source)?.[0] ?? ""
    at += found.length
    return found
  }

  const documents: { readonly end: string; readonly tabs: boolean; readonly word: Word }[] = []
  const spend = (characters: number): void => {
    budget.left -= characters
    if (budget.left < 0) throw new Error("shell text nested too often")
  }
  /** Where the parenthesis open at `from` closes (just after it), or -1. */
  const closing = (from: number): number => {
    let open = 0
    for (let i = from; i < source.length; i++) {
      const char = source[i]
      if (char === "\\") i++
      else if (char === "'" || char === '"') {
        do i++
        while (i < source.length && source[i] !== char)
      } else if (char === "(") open++
      else if (char === ")" && --open === 0) {
        spend(i - from)
        return i + 1
      }
    }
    spend(source.length - from)
    return -1
  }
  /** Where the `((…))` that starts at `from` ends, or -1 when it is a command in two parentheses. */
  const arithmetic = (from: number): number => {
    if (source[from + 1] !== "(") return -1
    const end = closing(from)
    return end > 0 && closing(from + 1) === end - 1 ? end : -1
  }

  const list = (nested: boolean, level: number): Command[] => {
    if (level > MAX_DEPTH) throw new Error("shell text nested too deep")
    const done: Command[] = []
    let command: Command = { words: [], writes: [], input: [] }
    let word: Word | undefined
    let target: "write" | "input" | "text" | "document" | "ignored" | undefined
    let tabs = false
    /** Parentheses of subshells and `case` statements still open in this list: their `)` does not end it. */
    let open = 0
    let cases = 0
    /** The next word is the program, not an argument. */
    const atProgram = (): boolean => command.words.every((item) => RESERVED.has(item.shown))

    const add = (text: string, quoted = false): void => {
      word ??= newWord()
      word.text += text
      word.shown += quoted ? masked(text) : text
    }
    const endWord = (): void => {
      if (!word) return
      if (!target) {
        if (word.shown === "case" && atProgram()) cases++
        else if (word.shown === "esac" && atProgram()) cases = Math.max(0, cases - 1)
        command.words.push(word)
      } else if (target === "write") command.writes.push(word.text)
      else if (target === "document") {
        const body = newWord()
        documents.push({ end: word.text, tabs, word: body })
        command.input.push({ word: body, program: true })
      } else if (target !== "ignored") command.input.push({ word, program: target === "text" })
      target = undefined
      word = undefined
    }
    const endCommand = (): void => {
      endWord()
      target = undefined
      if (command.words.length + command.writes.length + command.input.length > 0) done.push(command)
      command = { words: [], writes: [], input: [] }
    }
    /**
     * Parentheses that belong to a word: arithmetic, `!(a|b)`. The text from `at` to `end` joins the word; of the commands
     * inside `from`..`to`, all count when `program`, else only its substitutions. `<<` is a shift there, not a here-document.
     */
    const group = (from: number, to: number, end: number, program: boolean): void => {
      const inside = parse(source.slice(from, to).replaceAll("<<", "  "), budget, level + 1)
      add(source.slice(at, end), true)
      for (const item of inside) {
        if (program) word!.inner.push(item)
        else for (const value of item.words) word!.inner.push(...value.inner)
      }
      at = end
    }
    /** An unquoted `(`: part of a word, or the start of a subshell. */
    const parenthesis = (): void => {
      const program = atProgram() || command.words[0]?.shown === "function"
      const sums = word ? -1 : arithmetic(at)
      // A shell without arithmetic commands runs `((a))` as a command in two subshells, so what is inside counts.
      if (sums > 0) return group(at + 2, sums - 2, sums, true)
      if (word?.shown.endsWith("=")) {
        // `list=(a b)`: words, not a command. Only their substitutions run.
        at++
        const own = word
        for (const item of list(true, level + 1)) for (const value of item.words) own.inner.push(...value.inner)
        word = own
        return
      }
      // `!(keep)`, `*.@(a|b)`, `x(.)`. At the start of a command `name(` declares a function, and `!(a)` may be a negated subshell.
      const end = word && (!program || /[!@*+?]$/.test(word.shown)) ? closing(at) : -1
      if (end > 0) return group(at + 1, end - 1, end, program)
      at++
      open++
      endCommand()
    }
    /** `$(`, `<(` or `>(` is next: the commands inside become part of the word. */
    const substitution = (): void => {
      const sums = source[at] === "$" ? arithmetic(at + 1) : -1
      if (sums > 0) return group(at + 3, sums - 2, sums, false)
      const start = at
      at += 2
      word ??= newWord()
      const own = word
      own.inner.push(...list(true, level + 1))
      word = own
      add(source.slice(start, at), true)
    }
    const backticks = (): void => {
      const body = take(/`(?:[^`\\]|\\[\s\S])*`?/y)
      add(body, true)
      word!.inner.push(...parse(body.replace(/^`|`$/g, "").replace(/\\([`$\\])/g, "$1"), budget, level + 1))
    }
    const doubleQuotes = (): void => {
      at++
      add("")
      while (at < source.length) {
        const plain = take(/[^"\\$`]+/y)
        if (plain) add(plain, true)
        const char = source[at]
        if (char === undefined) return
        if (char === '"') {
          at++
          return
        }
        if (char === "`") backticks()
        else if (char === "$" && source[at + 1] === "(") substitution()
        else if (char === "\\" && /["\\$`\n]/.test(source[at + 1] ?? "")) {
          if (source[at + 1] !== "\n") add(source[at + 1]!, true)
          at += 2
        } else {
          add(char, true)
          at++
        }
      }
    }
    /** After a line end: the bodies of the here-documents it announced. */
    const readDocuments = (): void => {
      for (const document of documents.splice(0)) {
        const start = at
        let end = -1
        while (at < source.length && end < 0) {
          const from = at
          const line = take(/[^\n]*\n?/y).replace(/\n$/, "")
          const text = document.tabs ? line.replace(/^\t+/, "") : line
          if (text === document.end) end = from
          else if (nested && text.startsWith(`${document.end})`)) {
            // `$(cat <<EOF … EOF)`: the substitution may close on the line that ends the document.
            end = from
            at = from + line.length - text.length + document.end.length
          }
        }
        document.word.text = source.slice(start, end < 0 ? undefined : end)
        if (end < 0) {
          // It never ends, so it may be no here-document at all: its lines are read as commands too.
          spend(source.length - start)
          at = start
        }
      }
    }

    while (at < source.length) {
      const plain = take(/[^\s'"\\`$<>|&;()#]+/y)
      if (plain) add(plain)
      const char = source[at]
      if (char === undefined) break
      const next = source[at + 1]
      if (char === ")") {
        endCommand()
        at++
        if (open > 0) open--
        else if (nested && cases === 0) return done
        continue
      }
      if (char === "'") {
        const body = take(/'[^']*'?/y)
        add(body.replace(/^'|'$/g, ""), true)
      } else if (char === '"') doubleQuotes()
      else if (char === "`") backticks()
      else if (char === "\\") {
        if (next !== undefined && next !== "\n") add(next, true)
        at += 2
      } else if (char === "$") {
        if (next === "(") substitution()
        else if (next === "'") {
          at++
          const body = take(/'(?:[^'\\]|\\[\s\S])*'?/y)
          add(ansi(body.replace(/^'|'$/g, "")), true)
        } else {
          at++
          if (next !== '"') add(char)
        }
      } else if (char === "\n") {
        at++
        endCommand()
        readDocuments()
      } else if (/\s/.test(char)) {
        at++
        endWord()
      } else if (char === "#") {
        if (word) {
          at++
          add(char)
        } else take(/[^\n]*/y)
      } else if ((char === "<" || char === ">") && next === "(") substitution()
      else if (char === "<" || char === ">" || (char === "&" && next === ">")) {
        // `2>file`: the number is a file descriptor, not an argument.
        const descriptor = word && /^\d+$/.test(word.shown) ? word.text : undefined
        if (descriptor !== undefined) word = undefined
        endWord()
        const operator = take(/&>>?|<<<|<<-?|<>|<&|<|>>|>\||>&|>/y)
        tabs = operator === "<<-"
        if (!operator.startsWith("<")) target = "write"
        else if (descriptor !== undefined && descriptor !== "0") target = "ignored"
        else target = operator === "<<<" ? "text" : operator.startsWith("<<") ? "document" : "input"
      } else if (char === "(") parenthesis()
      else {
        at++
        endCommand()
      }
    }
    endCommand()
    return done
  }
  spend(source.length)
  return list(false, depth)
}

// ---------------------------------------------------------------------------
// From simple commands to what runs
// ---------------------------------------------------------------------------

interface Wrapper {
  /** Short options that take a value. */
  readonly values?: string
  readonly long?: readonly string[]
  /** Arguments of its own before the command. */
  readonly own?: number
  /** With one of these it runs nothing (`command -v rm`). */
  readonly inert?: string
}

/** Programs that run the command in their arguments. */
const WRAPPERS: ReadonlyMap<string, Wrapper> = new Map<string, Wrapper>([
  ["env", { values: "uCSa", long: ["--unset", "--chdir", "--split-string", "--argv0"] }],
  ["sudo", { values: "ughpCTUDRrt", long: ["--user", "--group", "--host", "--prompt", "--chdir", "--chroot", "--role", "--type", "--close-from", "--other-user", "--command-timeout"] }],
  ["doas", { values: "uCa" }],
  ["pkexec", { long: ["--user"] }],
  ["nohup", {}],
  ["setsid", {}],
  ["builtin", {}],
  ["busybox", {}],
  ["toybox", {}],
  ["command", { inert: "vV" }],
  ["exec", { values: "a" }],
  ["time", { values: "fo", long: ["--format", "--output"] }],
  ["nice", { values: "n", long: ["--adjustment"] }],
  ["ionice", { values: "cnpPu", long: ["--class", "--classdata", "--pid", "--pgid", "--uid"] }],
  ["timeout", { values: "ks", long: ["--kill-after", "--signal"], own: 1 }],
  ["stdbuf", { values: "ioe", long: ["--input", "--output", "--error"] }],
  ["xargs", { values: "IndPLsaE", long: ["--max-args", "--max-procs", "--max-chars", "--delimiter", "--arg-file", "--process-slot-var"] }],
])
/** They run another command with other rights: for the rules each one is `sudo`. */
const ESCALATES = new Set(["sudo", "doas", "pkexec"])
/** `su` and `runuser`: a command in `-c`, or (runuser with `-u`) in the arguments. */
const SU_OPTIONS: Wrapper = { values: "cgGsuwT", long: ["--command", "--session-command", "--group", "--supp-group", "--shell", "--user", "--whitelist-environment"] }
const GIT_OPTIONS: Wrapper = { values: "Cc", long: ["--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source"] }

interface Interpreter {
  /** Short options that carry the program. */
  readonly code: string
  /** Short options with a value in the next word when nothing follows them. */
  readonly values: string
  /** Short options whose value is always attached. */
  readonly attached?: string
  readonly longCode?: readonly string[]
  readonly long?: readonly string[]
  /** The option that only prints the version. */
  readonly version?: string
}

const SHELL: Interpreter = { code: "c", values: "oO", longCode: ["--command"], long: ["--rcfile", "--init-file"] }
const PYTHON: Interpreter = { code: "cm", values: "WX", version: "-V" }
const INTERPRETERS: ReadonlyMap<string, Interpreter> = new Map<string, Interpreter>([
  ...["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"].map((name) => [name, SHELL] as const),
  ["node", { code: "ep", values: "rC", longCode: ["--eval", "--print"], long: ["--require", "--import", "--loader", "--conditions"], version: "-v" }],
  ["perl", { code: "eE", values: "", attached: "MmIi", version: "-v" }],
  ["ruby", { code: "e", values: "rI", version: "-v" }],
  ["php", { code: "rf", values: "dc", version: "-v" }],
])
const interpreterOf = (name: string): Interpreter | undefined => (/^python[\d.]*$/.test(name) ? PYTHON : INTERPRETERS.get(name))

const STDIN_FILE = /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/
/** A program is known by its name, wherever it is: `/opt/homebrew/bin/rm`, `./rm`. */
const DIRECTORY = /^.*\/(?=[^/])/
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/
const RESERVED = new Set(["!", "{", "}", "if", "then", "elif", "else", "do", "while", "until"])
const EXEC_ACTION = /^-(?:exec|execdir|ok|okdir)$/

/** Where the options of a wrapper end. `text` is the value of `env -S`; `inert`: it runs nothing. */
function afterOptions(words: readonly Word[], from: number, wrapper: Wrapper): { at: number; text?: string; inert?: boolean } {
  let at = from
  let text: string | undefined
  while (at < words.length) {
    const option = words[at]!.text
    if (!option.startsWith("-")) break
    at++
    if (option === "--") break
    if (option.startsWith("--")) {
      const split = option.startsWith("--split-string=")
      if (split) text = option.slice("--split-string=".length)
      else if (wrapper.long?.includes(option)) {
        if (option === "--split-string") text = words[at]?.text
        at++
      }
      continue
    }
    for (let i = 1; i < option.length; i++) {
      const letter = option[i]!
      if (wrapper.inert?.includes(letter)) return { at, inert: true }
      if (!wrapper.values?.includes(letter)) continue
      const attached = option.slice(i + 1)
      if (letter === "S") text = attached || words[at]?.text
      if (!attached) at++
      break
    }
  }
  return { at, ...(text === undefined ? {} : { text }) }
}

/** The command in the `-c` of `su` or `runuser`, and whether `-u` says that the arguments are one. */
function suCommand(words: readonly Word[], from: number): { text?: string; user: boolean } {
  let user = false
  for (let at = from; at < words.length; at++) {
    const option = words[at]!.text
    if (!option.startsWith("-") || option === "-") continue
    if (option === "--" && user) break
    if (option.startsWith("--")) {
      const [name, ...value] = option.split("=")
      if (name === "--command" || name === "--session-command") return { text: value.length > 0 ? value.join("=") : words[at + 1]?.text, user }
      if (name === "--user") user = true
      if (value.length === 0 && SU_OPTIONS.long!.includes(option)) at++
      continue
    }
    const index = [...option].findIndex((letter, i) => i > 0 && SU_OPTIONS.values!.includes(letter))
    if (index < 0) continue
    const attached = option.slice(index + 1)
    if (option[index] === "c") return { text: attached || words[at + 1]?.text, user }
    if (option[index] === "u") user = true
    if (!attached) at++
  }
  return { user }
}

/** What an interpreter will run: the text of `-c`, a file, or its stdin. */
function programOf(words: readonly Word[], from: number, kind: Interpreter): { code?: Word; file?: Word; stdin: boolean } {
  let coded = false
  let code: Word | undefined
  let forced = false
  for (let at = from; at < words.length; at++) {
    const word = words[at]!
    const option = word.text
    const isOption = option.length > 1 && (option.startsWith("-") || (kind === SHELL && option.startsWith("+")))
    if (!isOption) {
      if (coded && kind === SHELL) return { code: word, stdin: false }
      if (STDIN_FILE.test(option)) return { stdin: !coded }
      return { ...(code ? { code } : {}), file: word, stdin: forced && !coded }
    }
    if (option === "--") continue
    if (option === "--version" || option === "--help" || option === kind.version) return { stdin: false }
    if (option.startsWith("--")) {
      const name = option.split("=", 1)[0]!
      if (kind.longCode?.includes(name)) {
        coded = true
        if (kind === SHELL && name !== option) return { code: { ...word, text: option.slice(name.length + 1) }, stdin: false }
        if (kind !== SHELL) code = name === option ? words[++at] : word
      } else if (kind.long?.includes(option)) at++
      continue
    }
    for (let i = 1; i < option.length; i++) {
      const letter = option[i]!
      if (kind.code.includes(letter)) {
        coded = true
        // A shell's `-c` takes the first argument after the options; the others take what follows the letter.
        if (kind === SHELL) continue
        code = i + 1 < option.length ? word : words[++at]
        break
      }
      if (kind === SHELL && letter === "s") forced = true
      if (kind.attached?.includes(letter)) break
      if (kind.values.includes(letter)) {
        if (i + 1 === option.length || kind === SHELL) at++
        break
      }
    }
  }
  return { ...(code ? { code } : {}), stdin: !coded }
}

function walk(command: Command, budget: Budget, depth: number, into: ShellRun[]): void {
  for (const word of [...command.words, ...command.input.map((input) => input.word)]) {
    if (word.inner.length === 0) continue
    const inside: ShellRun[] = []
    for (const inner of word.inner) walk(inner, budget, depth + 1, inside)
    word.fetches = inside.some((run) => run.downloads)
    for (const run of inside) into.push(run)
  }
  walkWords(command.words, command, budget, depth, into)
}

function walkText(text: string, budget: Budget, depth: number, into: ShellRun[]): void {
  for (const command of parse(text, budget, depth + 1)) walk(command, budget, depth + 1, into)
}

/** `words` is a command line; `command` has its redirections. */
function walkWords(words: readonly Word[], command: Command, budget: Budget, depth: number, into: ShellRun[]): void {
  if (depth > MAX_DEPTH) throw new Error("shell text nested too deep")
  let at = 0
  let raised = false
  const emit = (name: string, from: number, more: Partial<ShellRun> = {}): void => {
    let form = name
    for (let i = from; i < words.length; i++) form += ` ${words[i]!.shown}`
    into.push({ form, outer: false, writes: command.writes, downloads: name === "curl" || name === "wget", readsProgram: false, runsDownload: false, ...more })
  }

  /** `sudo x`, and everything that is the same for the rules. Once is enough: `sudo sudo x` adds nothing. */
  const escalate = (from: number, outer: boolean): void => {
    if (!raised) emit("sudo", from, { outer })
    raised = true
  }

  for (;;) {
    while (at < words.length && (RESERVED.has(words[at]!.shown) || ASSIGNMENT.test(words[at]!.shown))) at++
    if (at >= words.length) {
      if (command.writes.length > 0) emit("", at, { outer: true })
      return
    }
    const name = words[at]!.shown.replace(DIRECTORY, "")
    const start = at + 1
    const wrapper = WRAPPERS.get(name)
    if (wrapper) {
      const after = afterOptions(words, start, wrapper)
      if (after.text !== undefined) return walkWords([...(parse(after.text, budget, depth + 1)[0]?.words ?? []), ...words.slice(after.at)], command, budget, depth + 1, into)
      let next = after.at + (wrapper.own ?? 0)
      while (next < words.length && ASSIGNMENT.test(words[next]!.shown)) next++
      const runs = !after.inert && next < words.length
      if (ESCALATES.has(name)) {
        escalate(start, runs)
        if (!runs) return
      } else if (!runs) {
        // `env`, `env -0`, `env A=1`: alone it prints the environment.
        return name === "env" ? emit("env", words.length) : emit(name, start)
      }
      at = next
      continue
    }

    if (name === "su" || name === "runuser") {
      const inside = suCommand(words, start)
      const next = name === "runuser" && inside.user && inside.text === undefined ? afterOptions(words, start, SU_OPTIONS).at : words.length
      escalate(start, inside.text !== undefined || next < words.length)
      if (inside.text !== undefined) return walkText(inside.text, budget, depth, into)
      if (next >= words.length) return
      at = next
      continue
    }

    if (name === "git") return emit("git", afterOptions(words, start, GIT_OPTIONS).at)

    const rest = words.slice(start)
    const fetched = [...rest, ...command.input.map((input) => input.word)].some((word) => word.fetches)
    if (name === "eval") {
      emit(name, start, { outer: true, runsDownload: fetched })
      return walkText(rest.map((word) => word.text).join(" "), budget, depth, into)
    }
    if (name === "source" || name === ".") return emit(name, start, { runsDownload: fetched, readsProgram: rest.some((word) => STDIN_FILE.test(word.text)) })
    if (name === "find") {
      emit(name, start)
      for (let i = start; i < words.length; i++) {
        if (!EXEC_ACTION.test(words[i]!.text)) continue
        const from = ++i
        while (i < words.length && words[i]!.text !== ";" && words[i]!.text !== "+") i++
        walkWords(words.slice(from, i), { words: [], writes: [], input: [] }, budget, depth + 1, into)
      }
      return
    }

    const kind = interpreterOf(name)
    if (!kind) return emit(name, start)
    const program = programOf(words, start, kind)
    const documents = command.input.filter((input) => input.program)
    emit(name, start, {
      outer: kind === SHELL && program.code !== undefined,
      // With its own redirection, stdin is not the pipe.
      readsProgram: program.stdin && command.input.length === 0,
      runsDownload: kind === SHELL ? fetched : !!(program.code?.fetches || program.file?.fetches || (program.stdin && command.input.some((input) => input.word.fetches))),
    })
    if (kind !== SHELL) return
    if (program.code) walkText(program.code.text, budget, depth, into)
    if (program.stdin) for (const document of documents) walkText(document.word.text, budget, depth, into)
    return
  }
}

/** A call is checked by several classes: the last few commands are kept. */
const recent = new Map<string, readonly ShellRun[]>()

/** The commands a shell text runs, outer ones first. Throws when it is too long or nested beyond reason. */
export function shellRuns(text: string): readonly ShellRun[] {
  if (text.length > MAX_LENGTH) throw new Error("shell text longer than 64 KB")
  const known = recent.get(text)
  if (known) return known
  const runs: ShellRun[] = []
  const budget: Budget = { left: text.length * 8 + 4096 }
  for (const command of parse(text, budget, 0)) walk(command, budget, 0, runs)
  if (recent.size >= 16) recent.clear()
  recent.set(text, runs)
  return runs
}
