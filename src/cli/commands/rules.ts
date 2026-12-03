import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { getApplicableRules, type RuleQuery } from "../../rules/match.js";
import { rulesDir } from "../../rules/identity.js";
import { captureRulesFiles, listRules, readRule, resolveRuleConflict } from "../../rules/store.js";
import { decodeRulesFiles, stateHash } from "../../rules/merge.js";
import { globalRulesSyncStatus, setGlobalRulesSyncEnabled, syncGlobalRules } from "../../rules/sync.js";
import { errorOutcome } from "../../cloud/outcome.js";
import { listAttestations, recordAttestation, revokeAttestation, type RecordAttestationInput } from "../../rules/attestations.js";
import { verificationSubjects } from "../../rules/format.js";
import { tryResolveProjectRoot } from "../../project-root.js";
import { projectRuleInputSchema, readProjectRules, resolveProjectRuleConflict, reviewProjectRule, type ProjectRuleProposal } from "../../rules/project-rules.js";

/** `ssh-host:SHA256:…` splits at the first colon; `project` alone derives the key from the current project. */
function parseSubject(value: string): { kind: typeof verificationSubjects[number]; key?: string } {
  const split = value.indexOf(":"), kind = split < 0 ? value : value.slice(0, split), key = split < 0 ? undefined : value.slice(split + 1);
  if (!(verificationSubjects as readonly string[]).includes(kind)) throw new Error(`Use --subject ${verificationSubjects.map(k => k === "project" ? k : `${k}:<key>`).join(" or ")}`);
  return { kind: kind as typeof verificationSubjects[number], ...(key ? { key } : {}) };
}
function parseFlags(rest: string[], allowed: string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i]!;
    if (!allowed.includes(flag) || flags.has(flag)) throw new Error(`Unknown or duplicate option: ${flag}`);
    if (!rest[i + 1]) throw new Error(`Missing value for ${flag}`); flags.set(flag, rest[i + 1]!);
  }
  return flags;
}

export async function runRulesCommand(args: string[], cwd: string, output: (text: string) => void): Promise<number> {
  const [command, ...rest] = args;
  const emit = (value: unknown) => output(JSON.stringify(value, null, 2));
  if (command === "project") return runProjectRulesCommand(rest, cwd, output);
  if (command === "path") { output(rulesDir()); return 0; }
  if (command === "list") { emit(listRules()); return 0; }
  if (command === "show") { const found = readRule(rest[0] ?? ""); if (!found) throw new Error("Rule missing, invalid, or conflicted"); emit(found); return 0; }
  if (command === "conflicts") { emit(listRules().conflicts.map(c => ({ ...c, expectedStateHash: stateHash(decodeRulesFiles(captureRulesFiles()).get(c.id)) }))); return 0; }
  if (command === "match") {
    const input: RuleQuery = { actions: [], paths: [] };
    for (let i = 0; i < rest.length; i++) {
      const flag = rest[i]; if (flag === "--json") continue;
      const value = rest[++i]; if (!value) throw new Error(`Missing value for ${flag}`);
      if (flag === "--action") input.actions!.push(value as NonNullable<RuleQuery["actions"]>[number]);
      else if (flag === "--path") input.paths!.push(value);
      else if (flag === "--task") input.task = value;
      else if (flag === "--cursor") input.cursor = value;
      else if (flag === "--platform" || flag === "--shell" || flag === "--location") input.targetEnvironment = { ...input.targetEnvironment, [flag.slice(2)]: value };
      else if (flag === "--id") (input.ids ??= []).push(value);
      else if (flag === "--mode") input.mode = value as "match" | "catalog";
      else if (flag === "--scope") input.scope = value as "all" | "global" | "project";
      else if (flag === "--subject") { const subject = parseSubject(value); if (!subject.key) throw new Error("--subject needs kind:key; project subjects are derived automatically"); (input.subjects ??= []).push({ kind: subject.kind, key: subject.key }); }
      else throw new Error(`Unknown rules match option: ${flag}`);
    }
    emit(getApplicableRules(tryResolveProjectRoot({ cwd })?.rootDir ?? cwd, input)); return 0;
  }
  if (command === "attestations") {
    const flags = parseFlags(rest.filter(flag => flag !== "--json"), ["--rule"]);
    emit(listAttestations(undefined, flags.get("--rule"))); return 0;
  }
  if (command === "attest") {
    const flags = parseFlags(rest.slice(1), ["--subject", "--label", "--outcome", "--ttl", "--note"]);
    const subject = flags.get("--subject"); if (!subject) throw new Error("Use --subject, for example ssh-host:SHA256:<fingerprint>");
    const label = flags.get("--label"), note = flags.get("--note"), ttl = flags.get("--ttl");
    emit(await recordAttestation({ ruleId: rest[0] ?? "", subject: { ...parseSubject(subject), ...(label ? { label } : {}) },
      outcome: (flags.get("--outcome") ?? "satisfied") as RecordAttestationInput["outcome"], ...(note ? { evidence: note } : {}), ...(ttl ? { ttl } : {}) }, { by: "user", projectRoot: cwd }));
    return 0;
  }
  if (command === "revoke") {
    const subject = parseFlags(rest.slice(1), ["--subject"]).get("--subject"); if (!subject) throw new Error("Use --subject to choose the result to revoke");
    emit(await revokeAttestation(rest[0] ?? "", parseSubject(subject), { projectRoot: cwd })); return 0;
  }
  if (command === "resolve") {
    const id = rest[0] ?? "", flags = new Map<string, string>();
    for (let i = 1; i < rest.length; i += 2) {
      const flag = rest[i]!;
      if (!["--conflict", "--expected-state", "--variant", "--file"].includes(flag) || flags.has(flag)) throw new Error(`Unknown or duplicate resolution option: ${flag}`);
      if (!rest[i + 1]) throw new Error("Missing resolution option"); flags.set(flag, rest[i + 1]!);
    }
    if (flags.has("--file") === flags.has("--variant")) throw new Error("Choose exactly one of --variant or --file");
    const conflictId = flags.get("--conflict"), expectedStateHash = flags.get("--expected-state");
    if (!conflictId || !expectedStateHash) throw new Error("Use --conflict and --expected-state from rules conflicts to reject stale resolutions");
    await resolveRuleConflict(id, { conflictId, expectedStateHash, ...(flags.has("--file") ? { edited: readFileSync(flags.get("--file")!, "utf8") } : { variant: flags.get("--variant") ?? "" }) });
    emit({ resolved: id }); return 0;
  }
  if (command === "sync") {
    const operation = rest[0] ?? "status";
    if (operation === "status") emit(globalRulesSyncStatus());
    else if (operation === "enable" || operation === "disable") emit(await setGlobalRulesSyncEnabled(operation === "enable"));
    else if (operation === "now") {
      try {
        const watcherPass = Boolean(process.env.CODE_BUTLER_WATCH_TOKEN);
        const result = await syncGlobalRules({ background: watcherPass });
        // The watcher logs its own line for the pass; the full status on every pass filled its log.
        if (!watcherPass) emit(result);
        const outcome = result.outcome === "failed" ? "failed" : "queued" in result && result.queued ? "deferred" : "success";
        process.send?.({ type: "watch-result", stage: "cloud", outcome, ...(result.binding?.syncError ? { reason: result.binding.syncError } : {}) });
        return outcome === "failed" ? 1 : outcome === "deferred" ? 75 : 0;
      } catch (error) {
        process.send?.({ type: "watch-result", ...errorOutcome(error, "cloud") });
        throw error;
      }
    }
    else throw new Error("Use rules sync status|enable|disable|now");
    return 0;
  }
  output("code-butler rules path|list|show <id>|match|project|conflicts|resolve <id>|attestations|attest <id>|revoke <id>|sync status|enable|disable|now"); return command ? 1 : 0;
}

async function runProjectRulesCommand(args: string[], cwd: string, output: (text: string) => void): Promise<number> {
  const positional: string[] = [];
  let projectRoot: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--project-root") {
      if (projectRoot || !args[i + 1] || args[i + 1]!.startsWith("--")) throw new Error("Pass one project folder with --project-root.");
      projectRoot = args[++i];
    } else if (arg.startsWith("-")) throw new Error("Unknown option: " + arg);
    else positional.push(arg);
  }
  const [operation, selectedId] = positional;
  if ((!operation || operation === "help") && positional.length <= 1) {
    output("code-butler rules project list|review [proposal-id or rule-id] [--project-root <path>]");
    return 0;
  }
  if ((operation !== "list" && operation !== "review") || positional.length > (operation === "list" ? 1 : 2)) {
    throw new Error("Use rules project list or rules project review [proposal-id or rule-id].");
  }
  const project = tryResolveProjectRoot({ cwd, projectRoot });
  if (!project) throw new Error("Run inside a project or pass --project-root.");
  const { rootDir: root } = project;
  const state = readProjectRules(root);
  const emit = (value: unknown) => output(JSON.stringify(value, null, 2));
  if (operation === "list") {
    emit({ project: root, ...state });
    return 0;
  }
  const pending = state.proposals.filter(item => item.status === "pending" || item.status === "stale");
  const queue = [...pending.map(item => ({ id: item.proposalId, title: item.rule.title, status: item.status })),
    ...state.conflicts.map(item => ({ id: item.ruleId, title: item.variants[0]!.rule.title, status: "conflict" }))];
  if (!selectedId && !queue.length) { output("No project rule proposals or conflicts to review."); return 0; }
  let terminal = process.stdin.isTTY && process.stdout.isTTY
    ? createInterface({ input: process.stdin, output: process.stdout })
    : undefined;
  try {
    let id = selectedId;
    if (!id) {
      emit({ project: root, waitingForReview: queue });
      if (!terminal) return 0;
      id = (await terminal.question("Enter a proposal or rule ID to review, or press Enter to cancel: ")).trim();
      if (!id) return 0;
    }
    const conflict = state.conflicts.find(item => item.ruleId === id);
    if (conflict) {
      emit({ project: root, ...conflict, variants: conflict.variants.map((variant, i) => ({ choice: i + 1, ...variant })) });
      if (terminal) {
        const choice = (await terminal.question("Enter the number of the version to apply, or press Enter to cancel: ")).trim();
        if (!choice) return 0;
        const variant = /^[1-9]\d*$/.test(choice) ? conflict.variants[Number(choice) - 1] : undefined;
        if (!variant) throw new Error("Choose a displayed version.");
        await resolveProjectRuleConflict(root, { ruleId: conflict.ruleId, revision: variant.revision, expectedHeads: conflict.variants.map(item => item.revision) });
        output("Project rule conflict resolved.");
      }
      return 0;
    }
    const proposal = state.proposals.find(item => item.proposalId === id);
    if (!proposal) throw new Error("Project rule proposal or conflict not found.");
    emit({ project: root, ...proposal });
    if (!terminal || proposal.status === "approved" || proposal.status === "rejected") return 0;
    const decision = (await terminal.question(proposal.status === "stale"
      ? "This proposal is stale. Type reject, or press Enter to cancel: "
      : "Type approve, edit, or reject, or press Enter to cancel: ")).trim().toLowerCase();
    if (!decision) return 0;
    if (decision === "edit" && proposal.status === "pending") {
      terminal.close();
      terminal = undefined;
      const editedRule = editProjectRuleProposal(proposal);
      emit({ project: root, proposalId: proposal.proposalId, editedRule });
      terminal = createInterface({ input: process.stdin, output: process.stdout });
      const confirmation = (await terminal.question("Type approve to apply the edited rule, or press Enter to cancel: ")).trim().toLowerCase();
      if (!confirmation) return 0;
      if (confirmation !== "approve") throw new Error("Enter approve to apply the edited rule.");
      await reviewProjectRule(root, { proposalId: proposal.proposalId, outcome: "approve", editedRule });
      output("Edited project rule approved.");
      return 0;
    }
    if (decision !== "approve" && decision !== "reject") {
      throw new Error(proposal.status === "stale" ? "Enter reject to dismiss a stale proposal." : "Enter approve, edit, or reject.");
    }
    const result = await reviewProjectRule(root, { proposalId: proposal.proposalId, outcome: decision });
    output(result.status === "approved" ? "Project rule approved." : "Project rule proposal rejected.");
    return 0;
  } finally { terminal?.close(); }
}

function editProjectRuleProposal({ rule }: ProjectRuleProposal) {
  const { title, body, severity, enabled, core, triggers, applies: { platforms, shells } } = rule;
  const initial = { title, body, severity, enabled, core, triggers, applies: { platforms, shells } };
  const windows = process.platform === "win32";
  const editor = process.env.VISUAL?.trim() || process.env.EDITOR?.trim() || (windows ? "notepad.exe" : "vi");
  const directory = mkdtempSync(join(tmpdir(), "code-butler-rule-review-"));
  const path = join(directory, "rule.json");
  try {
    writeFileSync(path, JSON.stringify(initial, null, 2) + "\n", { mode: 0o600 });
    // The editor is interactive and must be visible to the reviewer.
    const editorOptions = { stdio: "inherit", windowsHide: false } as const;
    // On POSIX, allow editor options such as "code --wait". Pass the file as a separate shell argument.
    const result = windows
      ? spawnSync(editor, [path], editorOptions)
      : spawnSync("/bin/sh", ["-c", 'exec ' + editor + ' "$1"', "code-butler-editor", path], editorOptions);
    if (result.error || result.status !== 0) throw new Error("The editor did not exit successfully. Check VISUAL or EDITOR and try again.");
    let edited: unknown;
    try { edited = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); }
    catch { throw new Error("The edited rule must contain valid JSON."); }
    return projectRuleInputSchema.parse(edited);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
