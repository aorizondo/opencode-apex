/** Nudge: writing into other memory systems counts as "memory saved" (2.4.16). */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const M = await import(`${APEX}/core/memory-track.ts`)
let failed = 0
const check = (name: string, ok: boolean) => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}`)
  }
}
const pats = [...["**/MEMORY.md"], ...M.otherMemoryPatterns({ opencodeFilesDir: "/d/opencode/files", claudeConfigDir: "/c/.claude", sourcePaths: ["/notes/vault", "/notes/one.md", "relative/dir"] })]
const hit = (p: string) => M.isMemoryPath(p, pats)
check("OpenCode home_memory file", hit("/d/opencode/files/memory/projects/x/a.md") && hit("/d/opencode/files/memory/user.md"))
check("OpenCode docs/ and scripts/ are not memory", !hit("/d/opencode/files/docs/a.md") && !hit("/d/opencode/files/scripts/a.sh"))
check("Claude Code project memory", hit("/c/.claude/projects/-home-u-proj/memory/feedback_x.md"))
check("Claude project transcripts are not memory", !hit("/c/.claude/projects/-home-u-proj/abc.jsonl"))
check("configured source folder and file", hit("/notes/vault/sub/a.md") && hit("/notes/one.md") && !hit("/notes/other.md"))
check("relative source paths ignored; empty input empty", !hit("relative/dir/a.md") && M.otherMemoryPatterns({}).length === 0)
if (failed) process.exit(1)
console.log("\nall passed")
