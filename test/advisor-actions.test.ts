/**
 * `advisor.actions` (core/advisor-actions.ts): exact names, and `*` as any run of characters; everything else literal.
 * Run: bun test/advisor-actions.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { actionFilter } = await import(`${APEX}/core/advisor-actions.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
  }
}

console.log("exact names")
{
  const judges = actionFilter(["shell", "edit"])
  check("an exact name matches", judges("shell") && judges("edit"))
  check("another tool does not", !judges("read"))
  check("a name that only shares a prefix does not", !judges("shell_extra") && !judges("shel"))
}

console.log("patterns")
{
  const prefix = actionFilter(["browse_*"])
  check("prefix pattern: browse_click", prefix("browse_click") && prefix("browse_"))
  check("prefix pattern: not browser_click nor browse", !prefix("browser_click") && !prefix("browse"))
  const middle = actionFilter(["beeper_*_message"])
  check("pattern in the middle", middle("beeper_send_message") && middle("beeper_edit_message"))
  check("pattern in the middle: the end must match", !middle("beeper_send_messages") && !middle("beeper_list_chats"))
  const all = actionFilter(["*"])
  check("a lone * matches everything", all("shell") && all("browse_click") && all(""))
  const mixed = actionFilter(["shell", "browse_*"])
  check("exact and pattern together", mixed("shell") && mixed("browse_tab") && !mixed("edit"))
}

console.log("empty list")
{
  check("an empty list judges every tool", actionFilter([])("anything") && actionFilter(undefined)("shell"))
}

console.log("regex characters are literal")
{
  const dot = actionFilter(["a.b"])
  check("a dot is a dot", dot("a.b") && !dot("axb"))
  const odd = actionFilter(["x+(y)?[z]|w$^\\*"])
  check("+ ( ) ? [ ] | $ ^ \\ are literal", odd("x+(y)?[z]|w$^\\") && odd("x+(y)?[z]|w$^\\tail") && !odd("xx(y)[z]w"))
  const question = actionFilter(["read?"])
  check("? is not a wildcard", question("read?") && !question("reads"))
}

console.log("same result as the old exact-name set when no entry has a *")
{
  const lists = [[""], [" shell", "shell "], ["shell", "shell", "edit"], ["a b", "", "read"], ["shell"]]
  const names = ["", " ", "shell", " shell", "shell ", "edit", "a b", "a", "read", "reads", "Shell"]
  const differs: string[] = []
  for (const list of lists) {
    const old = new Set(list)
    const judges = actionFilter(list)
    for (const name of names) {
      const before = old.size === 0 || old.has(name)
      if (judges(name) !== before) differs.push(`${JSON.stringify(list)} ${JSON.stringify(name)}`)
    }
  }
  check("empty string, spaces, duplicates: no difference", differs.length === 0)
}

console.log("repeated stars and a pathological pattern")
{
  const double = actionFilter(["browse_**"])
  check("** is the same as *", double("browse_click") && double("browse_") && !double("browser_x"))
  const both = actionFilter(["**a**"])
  check("**a** matches any name with an a", both("a") && both("xay") && !both("xyz"))
  const nasty = actionFilter(["*a*a*a*a*a*a*a*a*a*a*b"])
  const started = performance.now()
  const result = nasty("a".repeat(40))
  const long = nasty("a".repeat(100_000))
  const elapsed = performance.now() - started
  check("*a*a*a*a*a*a*a*a*a*a*b against 40 and 100,000 a's: no match, in well under a second", result === false && long === false && elapsed < 200)
  check("and it still matches when the b is there", nasty("a".repeat(40) + "b"))
  const overlap = actionFilter(["ab*ba"])
  check("first and last pieces may not overlap", !overlap("aba") && overlap("abba") && overlap("abxba"))
}

console.log(`\n${passed} ok, ${failed} failures`)
if (failed) process.exit(1)