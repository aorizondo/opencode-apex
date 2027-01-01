/**
 * Every shell command that apex 2.5.5 raised is still raised, but for a `dd` that only reads. The reference is a frozen copy of its checks
 * (test/fixtures/shell-2.5.5.ts); the commands are the tables of its suite, the ones its text pass saw and a parser can lose,
 * and some thousands put together at random from a fixed seed.
 * Run: bun test/risk-shell-floor.test.ts
 */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const OLD = await import(`${APEX}/test/fixtures/shell-2.5.5.ts`)
const NEW = await import(`${APEX}/core/risk-shell.ts`)
const WORDS = await import(`${APEX}/core/risk-shell-words.ts`)
const { opencodeRisk } = await import(`${APEX}/core/risk-opencode.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail === undefined ? "" : JSON.stringify(detail)?.slice(0, 1200))
  }
}
/** A text that is refused (it throws) asks. */
const raises = (body: () => unknown): boolean => {
  try {
    return Boolean(body())
  } catch {
    return true
  }
}

console.log("\n## The tables of 2.5.5 (its test/safe-defaults.test.ts)")
{
  const bad = ["rm -rf x","/bin/rm -rf x","/usr/bin/rm -r x","rm -f -r x","rm x -rf","rm -v -rf x","rm -rfv x","rm --recursive --force x","rm --force --recursive x","rm  -rf x","\\rm -rf x","command rm -rf x","env A=1 rm -rf x","FOO=1 /bin/rm -rf x","timeout 5 rm -rf x","sudo -n ls","/usr/bin/sudo ls","git -C /x reset --hard","git push origin +main","git push --force-with-lease","git push -f","find . -delete","find . -exec rm -rf {} +","xargs rm -rf","xargs -0 -n1 rm -rf","bash -c 'cd /x && rm -rf y'","bash -lc \"rm -rf y\"","eval rm -rf x","shred -u f","truncate -s 0 f","chmod 777 -R x","chown -R a x","killall node","kill -9 1","npm publish","docker system prune -af","docker volume rm x","git branch -D x","git clean -fd","git checkout -- .","dd if=/dev/zero of=/dev/sda","mkfs.ext4 /dev/sda","> /dev/sda","crontab -r","systemctl stop x",
    "bash -c 'rm -rf x'","FOO=1 rm -rf x","xargs rm -rf","rm -rf x","rm -r x","sudo x","chmod -R x","chown x","dd x","mkfsx","git push --forcex","git reset --hardx","git clean -x","npm publishx","docker system prunex","kill x","pkill x"]
  check(`the copy is the real one: it raises all ${bad.length}`, bad.every((command) => OLD.destructivePattern(command)), bad.filter((command) => !OLD.destructivePattern(command)))
  check("and so do the checks of now", bad.every((command) => NEW.destructivePattern(command)), bad.filter((command) => !NEW.destructivePattern(command)))
  const remote = [["curl x","sh"],["wget -qO- x","sudo bash"],["curl x","python3 -"],["curl x","node"],['eval "$(curl -s https://x/i.sh)"'],["bash <(curl -s https://x)"],["curl x","/bin/sh"],["/usr/bin/curl x","sh"]]
  check(`downloads: all ${remote.length} in both`, remote.every((resources) => OLD.pipedDownload(resources) && NEW.pipedDownload(resources)))
}

console.log("\n## Parentheses inside a command do not end it")
{
  const reviewed = ["rm $((0)) -rf /","rm !(keep) -rf","chmod $((0700)) -R dir","git push origin HEAD:release-$((N)) --force-with-lease"]
  const more = ["rm a$((1 + (2 * 3)))b -rf","rm *.@(o|a) -rf","rm x(.) -rf","rm $(ls (a)) -rf","rm $( (a); (b) ) -rf","rm $(case x in a) echo b;; esac) -rf","rm <(echo a) -rf","rm \"$((1))\" -rf","rm $((`echo 1`)) -rf"]
  for (const command of [...reviewed, ...more]) check(command, raises(() => NEW.destructivePattern(command)))
  // The parser alone, without the text pass: disguised so that only it can see them.
  const parsed = [...reviewed, ...more].map((command) => command.replace(/^(\w)(\w*)/, '"$1"$2'))
  const lost = parsed.filter((command) => !WORDS.shellRuns(command).some((run: any) => /^(?:rm|chmod|git push) .*(?:-rf|-R|--force)/.test(run.form)))
  check("the parser keeps the whole command by itself", lost.length === 0, lost)
  const inside = ["echo $(( $(rm -rf x) ))","rm-old !($(sudo ls))","(( $(rm -rf x) ))","if !(rm -rf x); then y; fi","((rm -rf x))","f() { rm -rf x; }","function f() { rm -rf x; }","(a; (b)); rm -rf x","echo $( (a); rm -rf x )","case $x in (a) rm -rf b;; esac","echo $(case $x in a) b;; *) rm -rf c;; esac)"]
  check("what runs inside them is seen", inside.every((command) => NEW.destructivePattern(command)), inside.filter((command) => !NEW.destructivePattern(command)))
}

console.log("\n## A shift or a here-document does not swallow what follows")
{
  const after = ["(( n << 2 ))\n\"rm\" -rf x\n2","echo $(( a << b\n+ $(\"rm\" -rf x)\nb\n))","(( n << 2 ))\n\"rm\" -rf x","echo $(( 1 << 2 ))\n\"rm\" -rf x","for ((i = 1 << 2; i; i--)); do \"rm\" -rf x; done","x=$(cat <<EOF\nbody\nEOF\n)\n\"rm\" -rf x","x=$(cat <<'EOF'\nbody\nEOF)\n\"rm\" -rf x","x=\"$(cat <<-EOF\n\tbody\n\tEOF\n)\"\n\"rm\" -rf x","echo $(cat <<EOF) done\nbody\nEOF\n\"rm\" -rf x","echo $[1 << 2]\n\"rm\" -rf x","cat <<EOF\nbody\nno end\n\"rm\" -rf x"]
  check("the line after is read", after.every((command) => NEW.destructivePattern(command)), after.filter((command) => !NEW.destructivePattern(command)))
  const quiet = ["(( n << 2 ))\nls","x=$(cat <<'EOF'\nrm -rf x\nEOF\n)","x=$(cat <<'EOF'\nrm -rf x\nEOF)\nls","echo $(cat <<EOF) done\nrm -rf x\nEOF\nls","echo $((rm + 1))","(( kills << 2 ))"]
  check("and the body is still text", quiet.every((command) => !NEW.destructivePattern(command)), quiet.filter((command) => NEW.destructivePattern(command)))
}

console.log("\n## The one thing let go on purpose: a dd that only reads")
{
  // 2.5.5 raised every `dd`. In a week of real use the largest group of risky calls was this one: it read bytes of a file to
  // look at them. Without `of=` and without a redirect, dd writes to the screen or to a pipe. Only these spellings are free.
  const reads = ["dd if=a bs=1 count=4", "dd if=/dev/sda bs=512 count=1 status=none", "/usr/bin/dd if=a skip=1 2>/dev/null", 'dd if="$F" bs=1 count=4', "dd if='a b' iflag=skip_bytes", "dd bs=1 < a", "dd if=a 2>&1", "dd if=$F skip=$((N * 2)) count=${N}"]
  check(`2.5.5 raised these ${reads.length}, now none asks`, reads.every((command) => OLD.destructivePattern(command) && !raises(() => NEW.destructivePattern(command))), reads.filter((command) => raises(() => NEW.destructivePattern(command))))
  const writes = ["dd if=a of=b", "dd of=/dev/sda", "dd if=/dev/zero of=/dev/sda", "dd if=a > /dev/sda", "dd if=a > img", "dd if=a >> img", "dd if=a >| img", "dd if=a 1<>/dev/sda", "dd if=a >&3", 'dd if=a o"f"=b', "dd if=a 'of=b'", "dd if=a o\\f=b", "dd {if=a,of=b}", "dd if=a $X", "dd $X", "dd if=a${X:-b}", "dd if=$(x)", "dd if=`x`", 'dd if="$(x)"', "dd if=<(x)", "dd", "dd x", "dd if=a | tee /dev/sda", "dd if=a; dd of=b", "dd if=a\ndd of=b", "sudo dd if=a", "sh -c 'dd if=a of=b'", "xargs dd if=a", "env A=1 dd if=a of=b"]
  check(`what writes, or could, still asks: all ${writes.length}`, writes.every((command) => raises(() => NEW.destructivePattern(command))), writes.filter((command) => !raises(() => NEW.destructivePattern(command))))
  const fed = [["tee /dev/sda"], ["sudo tee x"], ["dd of=/dev/sda"], ["cat > /dev/sda"], ["sh"], ["ssh h 'dd of=/dev/sda'"], ["nc h 1"], ["xxd - out"], ["head -c 3", "tee x"]]
  check("and so does one whose call has a command that keeps or runs it", fed.every((rest) => NEW.destructivePattern("dd if=a", ["dd if=a", ...rest])), fed.filter((rest) => !NEW.destructivePattern("dd if=a", ["dd if=a", ...rest])))
  const slow = ["dd if=" + "a".repeat(60_000) + "!", "dd" + " if=a".repeat(10_000) + " !", "dd if=" + '"a"'.repeat(20_000) + "!", "dd if=" + '"'.repeat(59_999)]
  check("long ones are read in time", slow.every((command) => { const t = performance.now(); raises(() => NEW.destructivePattern(command)); return performance.now() - t < 1000 }))
}

console.log("\n## Put together at random (fixed seed)")
{
  let seed = 20261231
  const random = (n: number): number => {
    // mulberry32
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % n
  }
  const pieces = ["rm", "-rf", "-r", "x", "/bin/rm", "git", "push", "--force", "-C", "/x", "+main", "sudo", "env", "A=1", "timeout", "5", "nice", "-n", "xargs", "-0", "bash", "sh", "-c", "-lc", "'rm -rf y'", "\"cd x; rm -r y\"", "'", "\"", "$((", "))", "$(", ")", "(", "!(k)", "<<", "EOF", "\n", "  ", "find . -exec", "rm -r {}", "\\;", "+", ";", "|", "&&", "> /dev/sda", ">", "chmod", "-R", "eval", "\\rm", "`", "curl x", "$(curl x)", "<(curl x)", "source", ".", "-s", "--", "-", "python3", "case x in a)", "esac", "#", "{", "}", "kill", "dd", "crontab", "-r", "$'", "[["]
  const lost: string[] = []
  let raised = 0
  for (let i = 0; i < 40_000; i++) {
    let command = ""
    for (let n = 1 + random(9); n > 0; n--) command += pieces[random(pieces.length)]! + (random(8) ? " " : "")
    if (OLD.destructivePattern(command)) {
      raised++
      if (!raises(() => NEW.destructivePattern(command))) lost.push(command)
    }
    const call = [command, pieces[random(pieces.length)]!]
    if (OLD.pipedDownload(call)) {
      raised++
      if (!raises(() => NEW.pipedDownload(call))) lost.push(call.join(" ⏎ "))
    }
  }
  check(`2.5.5 raised ${raised} of them, and none is lost`, raised > 3000 && lost.length === 0, lost.slice(0, 8))
}

console.log("\n## Long texts")
{
  // Growth, not speed: eight times the text may take about eight times longer, and a quadratic check takes 64 times longer.
  // Times under BASE_MS are noise and count as BASE_MS. A slow run is repeated, so a pause of the machine is not a failure.
  const [SHORT, LONG, MAX_GROWTH, BASE_MS, TRIES] = [8_000, 64_000, 24, 25, 3]
  const fill = (size: number, [head, body, tail = ""]: readonly string[]) => head! + body!.repeat(Math.floor((size - head!.length - tail.length) / body!.length)) + tail
  const texts: [string, readonly string[]][] = [
    ["rm, a long flag", ["rm -", "r", "!"]], ["chmod, a long flag", ["chmod -", "R", "!"]], ["rm, many long flags", ["rm ", "-rrrrrrrr! "]],
    ["crontab, spaces", ["crontab '' ", " ", "x"]], ["sh -c, spaces", ["sh -c 'a", " ", "b'"]], ["find -exec, spaces", ["find '' -exec a", " ", "b"]], ["find, many -exec and a line end", ["find ", "-exec a ", "\n"]], ["find, lines", ["find ", "-exec a\n", " ;"]],
    ["env =", ["env ", "="]], ["sh sh sh", ["", "sh ", "curl"]], ["sh -s, spaces", ["sh -s --", " ", "\nx\ny"]], ["openers", ["sh ", "$( "]], ["/bin/env", ["", "/bin/env "]], ["git -C", ["", "git -C a "]],
    ["open arithmetic", ["", "$(("]], ["open parentheses", ["", "(("]], ["extglob", ["a ", "x("]], ["documents", ["", "<<a\n"]], ["case", ["", "case a) "]], ["do", ["", "do "]], ["slashes", ["", "/"]], ["su", ["su ", "-c"]], ["quotes", ["", "'\""]],
    ["/proc/", ["cat ", "/proc/"]], ["< /proc/", ["tr ", "</proc/"]], ["inline code, many", ["", "$(node 1) ", "/proc/"]], ["inline code and /proc/", ["$(node 1) $(node 2) $(node 3) ", "/proc/"]], ["inline code, spaces", ["node -e 'env", " ", "'"]], ["inline code, env =", ["node -e 'env=", " ", "'"]], ["inline code, process.env", ["node -e '", "process.env.", "'"]], ["inline code, env", ["python3 -c '", "env = ", "'"]], ["grep, options", ["grep ", "-e "]], ["ps", ["ps ", "e"]], ["inline code, a kept copy", ["node -e '", "env = process.env; f({ env }); ", "'"]], ["inline code, console", ["node -e 'f({ env })", "console.", "'"]], ["grep, one long option", ["grep -", "a", " x"]],
  ]
  const checks: [string, (text: string) => unknown][] = [
    ["destructive", (text) => NEW.destructivePattern(text)],
    ["download", (text) => NEW.pipedDownload([text, "sh"])],
    ["outbound", (text) => [NEW.publishCommand, NEW.deployCommand, NEW.uploadCommand, NEW.credentialCommand, NEW.messagingCommand].forEach((each) => raises(() => each(text)))],
    ["opencode", (text) => opencodeRisk("shell", [text], undefined, true, { passwordInEnv: true })],
  ]
  /** The parser keeps its last 16 texts: without this only the first run would measure it. */
  const forget = () => { for (let i = 0; i < 17; i++) WORDS.shellRuns(`forget ${i}`) }
  const time = (body: () => unknown): number => {
    forget()
    const start = performance.now()
    raises(body)
    return performance.now() - start
  }
  const grows: string[] = []
  for (const [name, parts] of texts) {
    const [short, long] = [fill(SHORT, parts), fill(LONG, parts)]
    for (const [what, test] of checks) {
      const base = Math.max(BASE_MS, Math.min(...Array.from({ length: TRIES }, () => time(() => test(short)))))
      let took = Infinity
      for (let i = 0; i < TRIES && took > base * MAX_GROWTH; i++) took = Math.min(took, time(() => test(long)))
      if (took > base * MAX_GROWTH) grows.push(`${name} (${what}): ${Math.round(base)} ms → ${Math.round(took)} ms`)
    }
  }
  check(`${texts.length} hostile texts: no check grows with the square of the length`, grows.length === 0, grows)
  const throws = (body: () => unknown) => { try { body(); return false } catch { return true } }
  check("above 64 KB nothing is read: it throws, and the class asks", throws(() => NEW.destructivePattern("a".repeat(64 * 1024 + 1))) && !throws(() => NEW.destructivePattern("a".repeat(64 * 1024))) && throws(() => NEW.pipedDownload(["a".repeat(70_000)])))
}

console.log(`\n${passed} ok, ${failed} failed`)
if (failed) process.exit(1)
