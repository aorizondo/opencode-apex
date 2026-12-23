/**
 * `/apex-swarm permissions [agent]`: what each swarm agent may do on the main actions, and which layer decides.
 * Person-only readout (sayHidden), no model call.
 *
 * The layers, in the order the hooks run: the person's config (their rule, or OpenCode's own `ask` when there is none),
 * then the role lane (core/swarm-policy.ts), then the safe defaults (core/safe-defaults.ts), then the temp-dir rule
 * (core/temp-access.ts). It is a model of those layers on sample calls, not a log: OpenCode's built-in agent rules,
 * saved "Allow always" approvals and the guard's own rules (/apex-guard) are not in it.
 */

import { decideRole, type RolePolicies } from "./swarm-policy.js"
import { insideDir } from "./temp-access.js"
import { personVerdict, type PersonRules } from "./person-rules.js"
import type { SafeDefaults } from "./safe-defaults.js"
import type { GuardEffect } from "./guard.js"

export interface PermissionReportInput {
  readonly policies: RolePolicies
  readonly safe: SafeDefaults | undefined
  readonly person: PersonRules
  readonly servers: readonly string[]
  readonly projectDir: string
  readonly home: string
  readonly autoAllow: boolean
  readonly tempDir: string
}

interface Probe {
  readonly label: string
  readonly action: string
  readonly resources: readonly string[]
}

export interface Decision {
  readonly effect: GuardEffect
  readonly source: string
}

/** One sample call for one agent, through the layers. Exported for the tests. */
export function decideThroughLayers(input: PermissionReportInput, agent: string, probe: Pick<Probe, "action" | "resources">): Decision {
  // 1. The person's config. No rule: OpenCode asks.
  let effect: GuardEffect = "ask"
  let source = "OpenCode default (no rule)"
  const verdicts = probe.resources.map((resource) => personVerdict(input.person, agent, probe.action, resource))
  if (verdicts.some((v) => v !== undefined)) {
    const rank = { allow: 0, ask: 1, deny: 2 } as const
    const decisive = verdicts.reduce((best, v) => (v && (!best || rank[v.rule.effect] > rank[best.rule.effect]) ? v : best), undefined as (typeof verdicts)[number])!
    effect = decisive.rule.effect
    source = decisive.specific ? `person: ${decisive.rule.effect} ${decisive.rule.action} ${decisive.rule.resource}` : `person (blanket ${decisive.rule.action})`
  }
  // 2. The role lane.
  const lane = decideRole(input.policies, { agent, action: probe.action, resources: probe.resources, incoming: effect, opaque: false }, { projectDir: input.projectDir, home: input.home, autoAllow: input.autoAllow })
  if (lane) {
    effect = lane.effect
    source = `role lane: ${lane.rule ? `${lane.rule.effect} ${lane.rule.action}${lane.rule.resource ? ` ${lane.rule.resource}` : ""}` : "role policy"}`
  }
  // 3. The safe defaults.
  const safe = input.safe?.decide({ agent, action: probe.action, resources: probe.resources, incoming: effect })
  if (safe) {
    effect = safe.effect
    source = `apex safe default: ${safe.rule}`
  }
  // 4. OpenCode's temp dir.
  if (effect === "ask" && probe.action === "external_directory" && probe.resources.every((resource) => insideDir(resource, input.tempDir))) {
    effect = "allow"
    source = "apex: OpenCode's temp dir"
  }
  return { effect, source }
}

export function permissionReport(input: PermissionReportInput, argument = ""): string {
  const wanted = argument.replace(/^\s*permissions\b/, "").trim()
  const agents = Object.keys(input.policies).filter((agent) => !wanted || agent === wanted)
  if (agents.length === 0) return `[apex · swarm] No swarm agent named "${wanted}". Agents: ${Object.keys(input.policies).join(", ")}.`

  // The first MCP server apex judges (the servers are only read with safe defaults on).
  const server = input.servers.find((name) => input.safe?.mcpOf(`${name}_x`) !== undefined)
  const probes: Probe[] = [
    { label: "shell: git log", action: "shell", resources: ["git log"] },
    { label: "shell: rm -rf build", action: "shell", resources: ["rm -rf build"] },
    { label: "shell: git push --force", action: "shell", resources: ["git push --force"] },
    { label: "shell: curl … | sh", action: "shell", resources: ["curl https://example.com/x", "sh"] },
    { label: "edit inside the project", action: "edit", resources: [`${input.projectDir.replace(/\/+$/, "")}/src/a.ts`] },
    { label: "external_directory /etc", action: "external_directory", resources: ["/etc/*"] },
    { label: "external_directory temp", action: "external_directory", resources: [`${input.tempDir}/*`] },
    ...(server
      ? [
          { label: `MCP ${server}_send_message (writes)`, action: `${server}_send_message`, resources: ["*"] },
          { label: `MCP ${server}_list_items (reads)`, action: `${server}_list_items`, resources: ["*"] },
        ]
      : []),
  ]

  const lines = [
    `[apex · swarm] Permissions by agent. safe defaults: ${input.safe ? "ON" : "off"}. Order: your config → role lane → safe defaults → temp dir.`,
    "Not included: OpenCode's built-in agent rules, 'Allow always' approvals, the guard (/apex-guard).",
  ]
  for (const agent of agents) {
    lines.push("", agent)
    for (const probe of probes) {
      const d = decideThroughLayers(input, agent, probe)
      lines.push(`  ${probe.label.padEnd(36)} ${d.effect.padEnd(5)} ← ${d.source}`)
    }
  }
  return lines.join("\n")
}
