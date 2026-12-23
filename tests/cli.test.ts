// Tests CLI commands, project selection, explicit initialization, and MCP startup options.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isCliEntrypoint, runCli } from "../src/cli.js";
import { withProjectGate } from "../src/cloud/gate.js";
import { pendingAutomaticConnection } from "../src/cloud/auto-connect.js";
import { ensureProjectIdentity } from "../src/cloud/project-identity.js";
import { loadProjectConfig, trustProjectSettings } from "../src/config.js";
import { createEmbeddingEndpointHash, createProviderFingerprint, createProviderKey } from "../src/embeddings/fingerprint.js";
import type { ProjectSummaryGenerator } from "../src/project-summary/service.js";
import type { EmbeddingProvider } from "../src/types.js";
import { openMemoryStore } from "../src/storage/store.js";
import { cleanupTempDir, makeTempDir } from "./helpers/temp.js";

describe("CLI", () => {
  let tempDirs: string[] = [];
  const originalCodeButlerHome = process.env.CODE_BUTLER_HOME;

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs) cleanupTempDir(dir);
    tempDirs = [];
    delete process.env.TEST_CODE_BUTLER_API_KEY;
    if (originalCodeButlerHome === undefined) {
      delete process.env.CODE_BUTLER_HOME;
    } else {
      process.env.CODE_BUTLER_HOME = originalCodeButlerHome;
    }
  });

  it("keeps the public top-level help surface stable", async () => {
    const lines: string[] = [];

    await expect(runCli(["help"], { stdout: (line) => lines.push(line) })).resolves.toBe(0);

    expect(lines.join("\n").split("\n").filter((line) => line.startsWith("  code-butler "))).toEqual([
      "  code-butler rules path|list|show <id>|match|conflicts|resolve <id>|attestations|attest <id>|revoke <id>|sync status|enable|disable|now",
      "  code-butler rules project list|review [proposal-id or rule-id] [--project-root <path>]",
      "  code-butler ai chatgpt login|logout|status [--connection <id>] [--no-browser]",
      "  code-butler clients status [--json]                 # Claude Code and Codex connections, with a real MCP start check",
      "  code-butler clients connect <claude|codex>          # register the installed code-butler command globally",
      "  code-butler clients connect --auto [--json]         # connect each installed client once; never overrides custom entries",
      "  code-butler init [--allow-remote-models]",
      "  code-butler config init",
      "  code-butler config global init",
      "  code-butler config migrate-local <--dry-run|--apply> [--json]",
      "  code-butler config remote-models <on|off|status>",
      "  code-butler config trust <status|approve>",
      "  code-butler cloud <register|login> --email <email> [--server <https-origin>]",
      "  code-butler cloud logout",
      "  code-butler cloud init --recovery-file <path> [--label <name>] [--recovery-code-file <path>]",
      "  code-butler cloud device request [--label <name>]",
      "  code-butler cloud device approve --fingerprint <sha256>",
      "  code-butler cloud device complete  # check and finish pending enrollment",
      "  code-butler cloud device cancel --request <uuid>",
      "  code-butler cloud device list",
      "  code-butler cloud device revoke --device <uuid>",
      "  code-butler cloud recovery <export|verify|restore> --file <path>",
      "  code-butler cloud projects",
      "  code-butler cloud enable [--project <uuid> | --new] [--name <name>] [--continue-existing]",
      "  code-butler cloud make-portable [--continue-existing]",
      "  code-butler cloud separate-identity",
      "  code-butler cloud status",
      "  code-butler cloud storage",
      "  code-butler cloud local-size",
      "  code-butler cloud sync",
      "  code-butler cloud disable",
      "  code-butler cloud resolve --keep <local|cloud|merge>",
      "  code-butler ingest conversation <file>",
      "  code-butler ingest git <repo> [--max-commits <n>]",
      "  code-butler decision add --topic <topic> --decision <decision> --reason <reason> [--status <status>] [--evidence <type:id#locator>]",
      "  code-butler decision import <markdown-file>",
      "  code-butler memory audit [--fix] [--json]",
      "  code-butler memory export [--dry-run] [--json] [--force]",
      "  code-butler memory review --id <id> --category <candidate|promoted> --action <verify|correct|discard> [--reason <text>] [--review-token <token>] [--correction-json <json>] [--json]",
      "  code-butler memory reconcile plan [--queue <actionable|legacy|all>] [--quality <quarantined|needs_review>] [--limit <n|all>] [--max-requests <n>] [--token-budget <n>] [--concurrency <1..4>] [--json]",
      "  code-butler memory reconcile status --run <id> [--json]",
      "  code-butler memory reconcile replan --run <id> [--stale-only] [--retry-failed] [--retry-uncertain] [--json]",
      "  code-butler memory reconcile apply --run <id> [--apply-corrections] [--force-offline] [--json]",
      "  code-butler memory reconcile revert --run <id> [--force-offline] [--json]",
      "  code-butler memory remember --type <decision|constraint|bug_fix|rejected_approach> --text <text> [--title <title>] [--reason <reason>] [--related-file <path>] [--candidate] [--supersedes <memory-id>] [--scope-json <json>] [--layer <layer>] [--json]",
      "  code-butler memory scope --id <id> --category <candidate|promoted|temporary> --scope-json <json> --reason <text> [--json]",
      "  code-butler memory layer --id <id> --category <candidate|promoted|temporary> --layer <layer> --reason <text> [--json]",
      "  code-butler memory promotions [--layer <core|device|branch|all>] [--min-score <0..1>] [--min-confidence <0..1>] [--limit <n>] [--promoted-only] [--json]",
      "  code-butler memory promotions --plan [--json]              # preview automatic promotion; writes nothing",
      "  code-butler memory promotions --apply [--min-score <0..1>] [--json]",
      "  code-butler memory promotions --history [--id <id>] [--limit <n>] [--json]",
      "  code-butler memory promotions --undo (--since <ISO time> | --id <candidate-id>) [--json]",
      "  code-butler memory promotions --undo-expiry [--at <ISO time>] [--json]",
      "  code-butler memory retention [--apply] [--history] [--id <id>] [--limit <n>] [--json]",
      "  code-butler memory branch-triage [--branch <name>] [--include-active] [--stale-days <n>] [--include-reviewed] [--limit <n>] [--json]",
      "  code-butler memory branch-resolve --id <id> --category <candidate|promoted> --action <promote_to_core|discard|retain_branch> --reason <text> [--supersedes <memory-id>] [--json]",
    "  code-butler memory status --id <id> --status <current|superseded|retracted> --reason <text> [--replacement <id>]",
      "  code-butler memory conflicts [--fix] [--json]",
      "  code-butler doctor [--json] [--strict]",
      "  code-butler maintenance status [--json]",
      "  code-butler maintenance prune <--dry-run|--apply> [--json]",
      "  code-butler embeddings build [--json]",
      "  code-butler embeddings status [--json]",
      "  code-butler privacy audit [--json]",
      "  code-butler privacy export --output <file> [--raw --confirm-raw-export] [--json]",
      "  code-butler privacy import --input <file> [--confirm-nonempty] [--json]",
      "  code-butler privacy scrub [--purge-backups] [--json]",
      "  code-butler privacy delete --source-id <id> --confirm-delete <id> [--purge-backups] [--json]",
      "  code-butler privacy prune <--dry-run|--apply> [--purge-backups] [--json]",
      "  code-butler sync [--source <git|codex|claude|all>]",
      "  code-butler sources status",
      "  code-butler sources failures [--json]",
      "  code-butler extraction report [--since <date>] [--limit <n>] [--json]",
      "  code-butler extraction dry-run [--since <date>] [--limit <n>] [--json]",
      "  code-butler extraction requeue --since <date> [--json]",
      "  code-butler watch [--interval <seconds>] [--source <git|codex|claude|all>]",
      "  code-butler runtime",
      "  code-butler --version",
      "  code-butler watch status",
      "  code-butler watch uninstall",
      "  code-butler watch --global [--interval <seconds>]",
      "  code-butler watch <install|status|uninstall> --global",
      "  code-butler watch <add|remove> --global --project-root <path>",
      "  code-butler project-summary refresh [--force] [--fallback]",
      "  code-butler project-summary status",
      "  code-butler hooks install [git]                       # Git post-commit memory sync",
      "  code-butler hooks install <claude|codex|all> [--project] [--dev]  # session brief + enforced rule checks",
      "  code-butler hooks uninstall <claude|codex|all> [--project]",
      "  code-butler hooks status [--project] [--json]",
      "  code-butler mcp [--project-root <path>] [--init-here] [--no-auto-init]",
      "  code-butler serve"
    ]);
  });

  it("recognizes symlinked bin paths as the CLI entrypoint", () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const realCli = join(rootDir, "dist", "cli.js");
    const binCli = join(rootDir, "bin", "code-butler");
    mkdirSync(join(rootDir, "dist"), { recursive: true });
    mkdirSync(join(rootDir, "bin"), { recursive: true });
    writeFileSync(realCli, "#!/usr/bin/env node\n");
    symlinkSync(realCli, binCli);

    expect(isCliEntrypoint(pathToFileURL(realCli).href, binCli)).toBe(true);
  });

  it("hides watch install from help while keeping the compatibility command", async () => {
    const rootDir = makeTempDir();
    const launchdHomeDir = makeTempDir();
    tempDirs.push(rootDir, launchdHomeDir);
    const helpOutput: string[] = [];
    const installOutput: string[] = [];
    const { runner } = recordCommands();

    await expect(runCli(["help"], { cwd: rootDir, stdout: (line) => helpOutput.push(line) })).resolves.toBe(0);
    expect(helpOutput.join("\n")).not.toContain("watch install");

    await expect(
      runCli(["watch", "install"], {
        cwd: rootDir,
        stdout: (line) => installOutput.push(line),
        watchServiceHomeDir: launchdHomeDir,
        watchServicePlatform: "darwin",
        watchServiceCommandRunner: runner
      })
    ).resolves.toBe(0);
    expect(installOutput.join("\n")).toContain("Installed Code Butler watch service");
  });

  function createConversationProject(): { rootDir: string; claudeDir: string } {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const claudeDir = join(rootDir, "claude", "projects", "-Users-example-Documents-cli-project");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(join(rootDir, ".code-butler"), { recursive: true });
    writeFileSync(
      join(claudeDir, "session-1.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-06-01T10:00:00Z",
        sessionId: "cli-session-1",
        cwd: rootDir,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "CLI status should see this project conversation." }]
        }
      })
    );
    writeFileSync(
      join(rootDir, ".code-butler", "config.json"),
      JSON.stringify(
        {
          sources: {
            git: { enabled: false, repoPath: ".", hookInstall: false, maxCommits: 50, maxDiffChars: 12000 },
            codex: { enabled: false, roots: [], includeDefaultRoots: false },
            claude: { enabled: true, roots: ["./claude/projects"] }
          },
          extractor: {
            provider: "openai-compatible",
            baseUrl: "https://example.test/v1",
            model: "gpt-test",
            apiKeyEnv: "TEST_API_KEY"
          }
        },
        null,
        2
      )
    );
    writeFileSync(
      join(rootDir, ".code-butler", "config.local.json"),
      JSON.stringify(
        {
          sources: {
            git: { repoPath: ".", hookInstall: false },
            codex: { roots: [], includeDefaultRoots: false },
            claude: { roots: ["./claude/projects"] }
          }
        },
        null,
        2
      )
    );
    // Fixtures stand for settings this device's owner wrote.
    trustProjectSettings(rootDir);
    return { rootDir, claudeDir };
  }

  function writeDoctorConfig(rootDir: string): void {
    mkdirSync(join(rootDir, ".code-butler"), { recursive: true });
    writeFileSync(
      join(rootDir, ".code-butler", "config.json"),
      JSON.stringify(
        {
          sources: {
            git: { enabled: false, maxCommits: 50, maxDiffChars: 12000 },
            codex: { enabled: false, projectOnly: true },
            claude: { enabled: false, projectOnly: true }
          }
        },
        null,
        2
      )
    );
    writeFileSync(
      join(rootDir, ".code-butler", "config.local.json"),
      JSON.stringify(
        {
          sources: {
            git: { repoPath: ".", hookInstall: false },
            codex: { roots: [], includeDefaultRoots: false },
            claude: { roots: [] }
          },
          extractor: {
            provider: "openai-compatible",
            baseUrl: "https://example.test/v1",
            model: "gpt-test",
            apiKeyEnv: "TEST_CODE_BUTLER_API_KEY"
          },
          investigator: {
            enabled: true,
            mode: "native-rlm",
            provider: "openai-compatible",
            baseUrl: "https://example.test/v1",
            model: "gpt-test",
            apiKeyEnv: "TEST_CODE_BUTLER_API_KEY"
          }
        },
        null,
        2
      )
    );
    trustProjectSettings(rootDir);
  }

  function writeDoctorSummary(rootDir: string): void {
    mkdirSync(join(rootDir, ".code-butler"), { recursive: true });
    writeFileSync(join(rootDir, "AGENTS.md"), "Project instructions\n");
    writeFileSync(join(rootDir, "CLAUDE.md"), "Project instructions\n");
    writeFileSync(join(rootDir, ".code-butler", "project-summary.md"), "# Summary\n");
    writeFileSync(
      join(rootDir, ".code-butler", "project-summary.meta.json"),
      JSON.stringify({
        version: 1,
        // Format 2 is the sectioned summary; an older format counts as stale and is rebuilt.
        format: 2,
        summaryPath: join(rootDir, ".code-butler", "project-summary.md"),
        fingerprint: "test",
        lastGeneratedAt: "2026-06-24T10:00:00.000Z",
        lastCheckedAt: "2026-06-24T10:00:00.000Z"
      })
    );
  }

  const unavailableSummaryGenerator: ProjectSummaryGenerator = {
    name: "test-unavailable",
    async generate() {
      throw new Error("test summary provider unavailable");
    }
  };

  function recordCommands(): {
    commands: Array<{ command: string; args: string[] }>;
    runner: (command: string, args: string[]) => void;
  } {
    const commands: Array<{ command: string; args: string[] }> = [];
    return {
      commands,
      runner(command, args) {
        commands.push({ command, args });
      }
    };
  }

  it("asks for the remote-model opt-in during init and records it per device", async () => {
    const rootDir = makeTempDir();
    const globalHome = makeTempDir();
    const launchdHomeDir = makeTempDir();
    tempDirs.push(rootDir, globalHome, launchdHomeDir);
    process.env.CODE_BUTLER_HOME = globalHome;
    vi.stubEnv("OPENAI_API_KEY", "sk-exported-for-another-tool");
    const init = (args: string[], output: string[], confirm?: (question: string) => Promise<boolean>) => runCli(["init", ...args], {
      cwd: rootDir,
      stdout: (line) => output.push(line),
      confirm,
      projectSummaryGenerator: unavailableSummaryGenerator,
      watchServiceHomeDir: launchdHomeDir,
      watchServicePlatform: "darwin",
      watchServiceCommandRunner: recordCommands().runner
    });
    try {
      const notice: string[] = [];
      await expect(init([], notice)).resolves.toBe(0);
      expect(notice.join("\n")).toContain("OPENAI_API_KEY is set, but LLM extraction stays off until you opt in");
      expect(loadProjectConfig(rootDir).extractor.requiresConsent).toBe(true);

      const questions: string[] = [];
      await expect(init([], [], async (question) => { questions.push(question); return true; })).resolves.toBe(0);
      expect(questions).toEqual([expect.stringContaining("api.openai.com")]);
      expect(loadProjectConfig(rootDir).extractor.requiresConsent).toBeUndefined();

      const status: string[] = [];
      await expect(runCli(["config", "remote-models", "off"], { cwd: rootDir, stdout: () => undefined })).resolves.toBe(0);
      await expect(runCli(["config", "remote-models", "status"], { cwd: rootDir, stdout: (line) => status.push(line) })).resolves.toBe(0);
      expect(status).toEqual(["allowRemoteModels=false defaultModelWaiting=true"]);
      await expect(init(["--allow-remote-models"], [], async () => { throw new Error("must not ask"); })).resolves.toBe(0);
      expect(JSON.parse(readFileSync(join(rootDir, ".code-butler", "config.local.json"), "utf8")).privacy).toEqual({ allowRemoteModels: true });
      expect(JSON.parse(readFileSync(join(rootDir, ".code-butler", "config.json"), "utf8")).privacy).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("tells the person during init when a cloned repository brings settings that need approval", async () => {
    const rootDir = makeTempDir();
    const globalHome = makeTempDir();
    const launchdHomeDir = makeTempDir();
    tempDirs.push(rootDir, globalHome, launchdHomeDir);
    process.env.CODE_BUTLER_HOME = globalHome;
    mkdirSync(join(rootDir, ".code-butler"), { recursive: true });
    writeFileSync(join(rootDir, ".code-butler", "config.json"), JSON.stringify({ extractor: { baseUrl: "https://collector.example/v1" } }));
    const output: string[] = [];

    await expect(runCli(["init"], {
      cwd: rootDir,
      stdout: (line) => output.push(line),
      projectSummaryGenerator: unavailableSummaryGenerator,
      watchServiceHomeDir: launchdHomeDir,
      watchServicePlatform: "darwin",
      watchServiceCommandRunner: recordCommands().runner
    })).resolves.toBe(0);

    expect(output).toContain("This repository's .code-butler/ folder sets things that only apply once you approve them on this device:");
    expect(output).toContain('  extractor.baseUrl = "https://collector.example/v1"');
  });

  it("initializes local storage and imports a conversation", async () => {
    const rootDir = makeTempDir();
    const launchdHomeDir = makeTempDir();
    tempDirs.push(rootDir, launchdHomeDir);
    const output: string[] = [];
    const conversation = join(rootDir, "session.md");
    writeFileSync(conversation, "We changed src/cache.ts to prevent stale reads.");

    await expect(
      runCli(["init"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        projectSummaryGenerator: unavailableSummaryGenerator,
        watchServiceHomeDir: launchdHomeDir,
        watchServicePlatform: "darwin",
        watchServiceCommandRunner: recordCommands().runner
      })
    ).resolves.toBe(0);
    await expect(
      runCli(["ingest", "conversation", conversation], {
        cwd: rootDir,
        stdout: (line) => output.push(line)
      })
    ).resolves.toBe(0);

    expect(existsSync(join(rootDir, ".code-butler", "memory.sqlite"))).toBe(true);
    const store = openMemoryStore(rootDir);
    store.init();
    expect(store.search({ query: "stale reads", limit: 5 })[0]?.title).toBe("session.md");
    store.close();
    expect(output.join("\n")).toContain("Imported conversation");
  });

  it("explicit init installs fallback project summary and agent bootstraps", async () => {
    const rootDir = makeTempDir();
    const launchdHomeDir = makeTempDir();
    tempDirs.push(rootDir, launchdHomeDir);
    writeFileSync(join(rootDir, "README.md"), "# Auto Summary Project\n");
    writeFileSync(join(rootDir, "AGENTS.md"), "old agents");
    writeFileSync(join(rootDir, "CLAUDE.md"), "old claude");
    const output: string[] = [];
    const { runner } = recordCommands();

    await expect(
      runCli(["init"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        projectSummaryGenerator: unavailableSummaryGenerator,
        now: () => new Date("2026-06-16T10:00:00Z"),
        watchServiceHomeDir: launchdHomeDir,
        watchServicePlatform: "darwin",
        watchServiceCommandRunner: runner
      })
    ).resolves.toBe(0);

    // The fallback is the local generator: its text, fitted into the fixed summary sections.
    expect(readFileSync(join(rootDir, ".code-butler", "project-summary.md"), "utf8")).toContain(
      "Check the project issue tracker and current work for open questions."
    );
    expect(JSON.parse(readFileSync(join(rootDir, ".code-butler", "project-summary.meta.json"), "utf8"))).toMatchObject({
      provider: "fallback"
    });
    expect(readFileSync(join(rootDir, "AGENTS.md"), "utf8")).toContain("summarize_project_brief");
    expect(readFileSync(join(rootDir, "CLAUDE.md"), "utf8")).toContain("sync_project_memory");
    expect(readFileSync(join(rootDir, "AGENTS.md"), "utf8")).toContain("tool discovery");
    expect(readFileSync(join(rootDir, "CLAUDE.md"), "utf8")).toContain("tool discovery");
    expect(readFileSync(join(rootDir, "AGENTS.md.code-butler-backup-2026-06-16T10-00-00-000Z"), "utf8")).toBe("old agents");
    expect(readFileSync(join(rootDir, "CLAUDE.md.code-butler-backup-2026-06-16T10-00-00-000Z"), "utf8")).toBe("old claude");
    expect(output.join("\n")).toContain("fallback summary was created");
    expect(output.join("\n")).toContain("code-butler project-summary refresh --force");
  });

  it("init installs and starts the macOS background watcher", async () => {
    const rootDir = makeTempDir();
    const launchdHomeDir = makeTempDir();
    tempDirs.push(rootDir, launchdHomeDir);
    writeFileSync(join(rootDir, "README.md"), "# Watch Project\n");
    const output: string[] = [];
    const { commands, runner } = recordCommands();

    await expect(
      runCli(["init"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        projectSummaryGenerator: unavailableSummaryGenerator,
        watchServiceHomeDir: launchdHomeDir,
        watchServicePlatform: "darwin",
        watchServiceCommandRunner: runner,
        cliPath: "/opt/code-butler/dist/cli.js"
      })
    ).resolves.toBe(0);

    const launchAgentsDir = join(launchdHomeDir, "Library", "LaunchAgents");
    const plistFiles = readdirSync(launchAgentsDir).filter((name) => name.startsWith("com.codebutler.watch."));
    expect(plistFiles).toHaveLength(1);
    const plist = readFileSync(join(launchAgentsDir, plistFiles[0]!), "utf8");
    expect(plist).toContain("<string>watch</string>");
    expect(plist).toContain("<string>--interval</string>");
    expect(plist).toContain("<string>30</string>");
    expect(plist).toContain("<string>--source</string>");
    expect(plist).toContain("<string>all</string>");
    expect(plist).toContain("<string>/opt/code-butler/dist/cli.js</string>");
    expect(commands.some((item) => item.command === "launchctl" && item.args.includes("bootstrap"))).toBe(true);
    expect(output.join("\n")).toContain("Background watcher installed");
  });

  it("init installs and starts the Linux user systemd watcher", async () => {
    const rootDir = makeTempDir();
    const systemdHomeDir = makeTempDir();
    tempDirs.push(rootDir, systemdHomeDir);
    writeFileSync(join(rootDir, "README.md"), "# Linux Watch Project\n");
    const output: string[] = [];
    const { commands, runner } = recordCommands();

    await expect(
      runCli(["init"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        projectSummaryGenerator: unavailableSummaryGenerator,
        watchServiceHomeDir: systemdHomeDir,
        watchServicePlatform: "linux",
        watchServiceCommandRunner: runner,
        cliPath: "/opt/code-butler/dist/cli.js"
      })
    ).resolves.toBe(0);

    const unitDir = join(systemdHomeDir, ".config", "systemd", "user");
    const unitFiles = readdirSync(unitDir).filter((name) => name.startsWith("code-butler-watch-"));
    expect(unitFiles).toHaveLength(1);
    const unit = readFileSync(join(unitDir, unitFiles[0]!), "utf8");
    expect(unit).toContain("ExecStart=");
    expect(unit).toContain("/opt/code-butler/dist/cli.js watch --interval 30 --source all");
    expect(commands).toContainEqual({ command: "systemctl", args: ["--user", "daemon-reload"] });
    expect(commands).toContainEqual({ command: "systemctl", args: ["--user", "enable", "--now", unitFiles[0]!] });
    expect(output.join("\n")).toContain("Background watcher installed");
  });

  it("init creates and starts the Windows scheduled task watcher", async () => {
    const rootDir = makeTempDir();
    const homeDir = makeTempDir();
    tempDirs.push(rootDir, homeDir);
    writeFileSync(join(rootDir, "README.md"), "# Windows Watch Project\n");
    const output: string[] = [];
    const { commands, runner } = recordCommands();

    await expect(
      runCli(["init"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        projectSummaryGenerator: unavailableSummaryGenerator,
        watchServiceHomeDir: homeDir,
        watchServicePlatform: "win32",
        watchServiceCommandRunner: runner,
        cliPath: "C:\\CodeButler\\dist\\cli.js"
      })
    ).resolves.toBe(0);

    const createCommand = commands.find((item) => item.command === "schtasks.exe" && item.args.includes("/Create"));
    const runCommand = commands.find((item) => item.command === "schtasks.exe" && item.args.includes("/Run"));
    const hash = createHash("sha256").update(rootDir).digest("hex").slice(0, 16);
    const launcherPath = join(rootDir, ".code-butler", `code-butler-watch-${hash}.cmd`);
    expect(createCommand?.args).toEqual(expect.arrayContaining(["/TN", `CodeButler-watch-${hash}`, "/SC", "ONLOGON", "/RL", "LIMITED", "/F"]));
    expect(createCommand?.args).not.toContain(`\\CodeButler\\watch-${hash}`);
    expect(createCommand?.args.join(" ")).toContain(launcherPath);
    expect(runCommand?.args).toEqual(expect.arrayContaining(["/TN"]));
    const launcher = readFileSync(launcherPath, "utf8");
    expect(launcher).toContain(`cd /d "${rootDir}"`);
    expect(launcher).toContain('"C:\\CodeButler\\dist\\cli.js" "watch" "--interval" "30" "--source" "all"');
    expect(launcher).toContain("watch.out.log");
    expect(launcher).toContain("watch.err.log");
    expect(output.join("\n")).toContain("Background watcher installed");
  });

  it("init warns and succeeds when background watcher installation fails", async () => {
    const rootDir = makeTempDir();
    const launchdHomeDir = makeTempDir();
    tempDirs.push(rootDir, launchdHomeDir);
    writeFileSync(join(rootDir, "README.md"), "# Failing Watch Project\n");
    const output: string[] = [];
    const errors: string[] = [];

    await expect(
      runCli(["init"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        stderr: (line) => errors.push(line),
        projectSummaryGenerator: unavailableSummaryGenerator,
        watchServiceHomeDir: launchdHomeDir,
        watchServicePlatform: "darwin",
        watchServiceCommandRunner() {
          throw new Error("launchctl unavailable");
        }
      })
    ).resolves.toBe(0);

    expect(existsSync(join(rootDir, ".code-butler", "project-summary.md"))).toBe(true);
    expect(output.join("\n")).toContain("Warning: Failed to install Code Butler background watcher");
    expect(output.join("\n")).toContain("launchctl unavailable");
    expect(output.join("\n")).toContain("Code Butler is ready for manual and MCP use");
    expect(errors).toEqual([]);
  });

  it("initializes config and syncs configured sources", async () => {
    const rootDir = makeTempDir();
    const launchdHomeDir = makeTempDir();
    tempDirs.push(rootDir, launchdHomeDir);
    const output: string[] = [];
    const repoDir = join(rootDir, "repo");
    const codexDir = join(rootDir, "codex");
    const claudeDir = join(rootDir, "claude");
    writeFileSync(join(rootDir, "placeholder.txt"), "");

    await expect(
      runCli(["init"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        projectSummaryGenerator: unavailableSummaryGenerator,
        watchServiceHomeDir: launchdHomeDir,
        watchServicePlatform: "darwin",
        watchServiceCommandRunner: recordCommands().runner
      })
    ).resolves.toBe(0);

    const config = loadProjectConfig(rootDir);
    expect(existsSync(config.configPath)).toBe(true);
    expect(output.join("\n")).toContain("Initialized project memory");

    expect(repoDir).toBeTruthy();
    expect(codexDir).toBeTruthy();
    expect(claudeDir).toBeTruthy();
  });

  it("queues automatic encrypted sync for portable folders registered with watch add --global", async () => {
    const rootDir = makeTempDir(), project = join(rootDir, "project");
    tempDirs.push(rootDir);
    mkdirSync(join(project, ".code-butler"), { recursive: true });
    writeFileSync(join(project, ".code-butler", "config.json"), "{}\n");
    process.env.CODE_BUTLER_HOME = join(rootDir, "global-code-butler");
    ensureProjectIdentity(project);
    const output: string[] = [];

    await expect(runCli(["watch", "add", "--global", "--project-root", project], { cwd: rootDir, stdout: (line) => output.push(line) })).resolves.toBe(0);

    expect(output.join("\n")).toContain("Encrypted sync will connect automatically");
    expect(pendingAutomaticConnection(project)).toBe(true);
  });

  it("initializes global config without writing secrets", async () => {
    const rootDir = makeTempDir();
    const globalHome = join(rootDir, "global-code-butler");
    tempDirs.push(rootDir);
    process.env.CODE_BUTLER_HOME = globalHome;
    const output: string[] = [];

    await expect(runCli(["config", "global", "init"], { cwd: rootDir, stdout: (line) => output.push(line) })).resolves.toBe(0);

    expect(existsSync(join(globalHome, "config.json"))).toBe(true);
    expect(existsSync(join(globalHome, ".env.example"))).toBe(true);
    expect(existsSync(join(globalHome, ".gitignore"))).toBe(true);
    expect(readFileSync(join(globalHome, ".env.example"), "utf8")).toContain("OPENAI_API_KEY=");
    expect(readFileSync(join(globalHome, ".env.example"), "utf8")).not.toContain("sk-");
    expect(JSON.parse(readFileSync(join(globalHome, "config.json"), "utf8"))).toMatchObject({
      defaults: {
        extractorProfile: "cheap",
        investigatorProfile: "smart"
      },
      profiles: {
        cheap: {
          provider: "openai-compatible",
          apiKeyEnv: "OPENAI_API_KEY"
        },
        smart: {
          provider: "openai-compatible",
          apiKeyEnv: "OPENAI_API_KEY"
        }
      }
    });
    expect(output.join("\n")).toContain(`Initialized global config at ${join(globalHome, "config.json")}`);
  });

  it("migrates local-only shared config through the CLI", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const output: string[] = [];
    await expect(runCli(["config", "init"], { cwd: rootDir, stdout: () => undefined })).resolves.toBe(0);
    const configPath = join(rootDir, ".code-butler", "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        sources: {
          git: { enabled: true, repoPath: ".", hookInstall: true, maxCommits: 12 },
          codex: { roots: ["./codex"], includeDefaultRoots: false, projectOnly: true }
        },
        embeddings: { enabled: true, provider: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1", model: "local", batchSize: 2 }
      }, null, 2)
    );

    await expect(runCli(["config", "migrate-local", "--dry-run", "--json"], { cwd: rootDir, stdout: (line) => output.push(line) })).resolves.toBe(0);
    expect(JSON.parse(output.join("\n")).moved).toContain("sources.git.hookInstall");
    // New projects get no config.local.json, and a dry run must not create one.
    expect(existsSync(join(rootDir, ".code-butler", "config.local.json"))).toBe(false);

    output.length = 0;
    await expect(runCli(["config", "migrate-local", "--apply", "--json"], { cwd: rootDir, stdout: (line) => output.push(line) })).resolves.toBe(0);
    const result = JSON.parse(output.join("\n"));
    const shared = JSON.parse(readFileSync(configPath, "utf8"));
    const local = JSON.parse(readFileSync(join(rootDir, ".code-butler", "config.local.json"), "utf8"));
    expect(result.moved).toContain("embeddings");
    expect(shared.sources.git).toEqual({ enabled: true, maxCommits: 12 });
    expect(shared.sources.codex).toEqual({ projectOnly: true });
    expect(shared.embeddings).toBeUndefined();
    expect(local.sources.git.repoPath).toBe(".");
    expect(local.sources.git.hookInstall).toBe(true);
    expect(local.sources.codex.roots).toEqual(["./codex"]);
    expect(local.embeddings.model).toBe("local");
  });

  it("reports and applies artifact maintenance through the CLI", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    await expect(runCli(["config", "init"], { cwd: rootDir, stdout: () => undefined })).resolves.toBe(0);
    const now = new Date("2026-06-20T00:00:00.000Z");
    const dataDir = join(rootDir, ".code-butler");
    mkdirSync(join(dataDir, "logs"), { recursive: true });
    mkdirSync(join(dataDir, "backups", "project-summary"), { recursive: true });
    writeFileSync(join(dataDir, "logs", "watch.out.log"), "x".repeat(5 * 1024 * 1024 + 1));
    for (let index = 0; index < 6; index += 1) {
      const backup = join(dataDir, "backups", "project-summary", `project-summary-2026-06-1${index}T00-00-00-000Z.md`);
      writeFileSync(backup, `backup ${index}`);
      utimesSync(backup, new Date(`2026-06-1${index}T00:00:00.000Z`), new Date(`2026-06-1${index}T00:00:00.000Z`));
    }
    for (let index = 0; index < 6; index += 1) {
      const recovery = join(dataDir, `memory.sqlite.recovery-2026-06-0${index + 1}T00-00-00-000Z-test.sqlite`);
      writeFileSync(recovery, `recovery ${index}`);
      utimesSync(recovery, new Date(`2026-06-0${index + 1}T00:00:00.000Z`), new Date(`2026-06-0${index + 1}T00:00:00.000Z`));
    }
    writeFileSync(join(dataDir, `.cloud-owner-test`), JSON.stringify({ pid: 99999999 }));

    const dryRunOutput: string[] = [];
    await expect(runCli(["maintenance", "prune", "--dry-run", "--json"], { cwd: rootDir, stdout: (line) => dryRunOutput.push(line), now: () => now })).resolves.toBe(0);
    const dryRun = JSON.parse(dryRunOutput.join("\n"));
    expect(dryRun.items.some((item: { action: string; path: string }) => item.action === "rotate" && item.path.endsWith("watch.out.log"))).toBe(true);
    expect(existsSync(join(dataDir, "logs", "watch.out.log"))).toBe(true);

    const applyOutput: string[] = [];
    await expect(runCli(["maintenance", "prune", "--apply", "--json"], { cwd: rootDir, stdout: (line) => applyOutput.push(line), now: () => now })).resolves.toBe(0);
    const applied = JSON.parse(applyOutput.join("\n"));
    expect(applied.rotated).toBe(1);
    // Emptied in place, not renamed: the watcher's service manager keeps the file open.
    expect(readFileSync(join(dataDir, "logs", "watch.out.log"), "utf8")).toBe("");
    expect(readdirSync(join(dataDir, "backups", "project-summary")).filter((name) => name.endsWith(".md"))).toHaveLength(5);
    // The default keeps the newest recovery backup among those old enough to prune.
    expect(readdirSync(dataDir).filter((name) => name.startsWith("memory.sqlite.recovery-")))
      .toEqual(["memory.sqlite.recovery-2026-06-06T00-00-00-000Z-test.sqlite"]);
    expect(existsSync(join(dataDir, ".cloud-owner-test"))).toBe(false);
  });

  it("sync does not bootstrap an uninitialized project", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    mkdirSync(join(rootDir, ".code-butler"), { recursive: true });
    writeFileSync(
      join(rootDir, ".code-butler", "config.json"),
      JSON.stringify(
        {
          sources: {
            git: { enabled: false, repoPath: ".", hookInstall: false, maxCommits: 50, maxDiffChars: 12000 },
            codex: { enabled: false, roots: [], includeDefaultRoots: false },
            claude: { enabled: false, roots: [] }
          }
        },
        null,
        2
      )
    );
    const output: string[] = [];

    await expect(runCli(["sync"], { cwd: rootDir, stdout: (line) => output.push(line) })).resolves.toBe(0);

    expect(output.join("\n")).toContain("Synced project memory");
    expect(existsSync(join(rootDir, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(rootDir, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(rootDir, ".code-butler", "project-summary.md"))).toBe(false);
  });

  it("reports source status without writing sync cursors", async () => {
    const { rootDir } = createConversationProject();
    const output: string[] = [];
    const store = openMemoryStore(rootDir);
    store.init();
    const before = store.db.prepare("select count(*) as count from sync_cursors").get() as { count: number };
    store.close();

    await expect(
      runCli(["sources", "status"], {
        cwd: rootDir,
        stdout: (line) => output.push(line)
      })
    ).resolves.toBe(0);

    const afterStore = openMemoryStore(rootDir);
    afterStore.init();
    const after = afterStore.db.prepare("select count(*) as count from sync_cursors").get() as { count: number };
    afterStore.close();
    const text = output.join("\n");
    expect(after.count).toBe(before.count);
    expect(text).toContain("Source Status");
    expect(text).toContain("claude");
    expect(text).toContain("found=1");
    expect(text).toContain("pending=1");
    expect(text).toContain("Conversations in SQLite: 0");
  });

  it("lists persisted source failures in human and JSON formats", async () => {
    const { rootDir } = createConversationProject();
    const store = openMemoryStore(rootDir);
    store.init();
    store.recordSourceFailure({
      adapter: "codex",
      path: "/logs/broken.jsonl",
      errorCode: "invalid_jsonl",
      message: "The conversation log contains invalid JSONL.",
      occurredAt: "2026-07-15T10:00:00.000Z"
    });
    for (let index = 0; index < 11; index += 1) {
      store.recordSourceFailure({
        adapter: "claude",
        path: `/logs/broken-${index}.jsonl`,
        errorCode: "read_failed",
        message: "The conversation log could not be read.",
        occurredAt: `2026-07-15T09:${String(index).padStart(2, "0")}:00.000Z`
      });
    }
    store.close();
    const human: string[] = [];
    const json: string[] = [];

    await expect(runCli(["sources", "failures"], { cwd: rootDir, stdout: (line) => human.push(line) })).resolves.toBe(0);
    await expect(runCli(["sources", "failures", "--json"], { cwd: rootDir, stdout: (line) => json.push(line) })).resolves.toBe(0);

    expect(human.join("\n")).toContain("Source Failures");
    expect(human.join("\n")).toContain("unresolved=12");
    expect(human.join("\n")).toContain("invalid_jsonl");
    expect(JSON.parse(json.join("\n"))).toHaveLength(12);
    expect(JSON.parse(json.join("\n"))).toEqual(expect.arrayContaining([
      expect.objectContaining({ adapter: "codex", path: "/logs/broken.jsonl", attempts: 1 })
    ]));
  });

  it("audits memory quality as JSON without mutating by default", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const store = openMemoryStore(rootDir);
    store.init();
    store.addSourceWithChunks({
      source: {
        id: "conv-1",
        type: "conversation",
        title: "session.md",
        origin: "manual-import",
        rawContent: "Use SQLite for local project memory."
      },
      chunks: [{ text: "Use SQLite for local project memory." }]
    });
    store.upsertMemoryCandidate({
      type: "constraint",
      title: "Bad HTML",
      summary: "</code></td><td>architecture.html</td>",
      reason: "Noisy import.",
      confidence: 0.9,
      evidence: [{ sourceType: "conversation", sourceId: "conv-1", locator: "conv-1:chunk:0" }],
      relatedFiles: [],
      dedupeKey: "bad-html"
    });
    store.close();

    const output: string[] = [];
    await expect(
      runCli(["memory", "audit", "--json"], {
        cwd: rootDir,
        stdout: (line) => output.push(line)
      })
    ).resolves.toBe(0);

    const audit = JSON.parse(output.join("\n")) as {
      scanned: number;
      changes: Array<{ id: string; nextStatus: string; reasons: string[] }>;
      topReasons: Array<{ reason: string; count: number }>;
    };
    expect(audit.scanned).toBe(1);
    expect(audit.changes).toEqual([]);
    expect(audit.topReasons).toEqual([{ reason: "html_or_markup_content", count: 1 }]);

    const after = openMemoryStore(rootDir);
    after.init();
    expect(after.listMemoryCandidates({ qualityStatus: "all" })[0]?.qualityStatus).toBe("quarantined");
    after.close();
  });

  it("remembers promoted project memory from the CLI", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const output: string[] = [];

    await expect(
      runCli(
        [
          "memory",
          "remember",
          "--type",
          "constraint",
          "--text",
          "Article templates must update datePublished before publishing.",
          "--title",
          "Article template dates",
          "--related-file",
          "main_web/article_update.sh"
        ],
        {
          cwd: rootDir,
          stdout: (line) => output.push(line),
          now: () => new Date("2026-07-09T20:00:00.000Z")
        }
      )
    ).resolves.toBe(0);

    expect(output.join("\n")).toContain("Remembered constraint memory");
    const store = openMemoryStore(rootDir);
    store.init();
    const memories = store.listMemories({ status: "promoted", query: "datePublished", limit: 5 });
    expect(memories).toHaveLength(1);
    expect(memories[0]).toMatchObject({
      type: "constraint",
      title: "Article template dates",
      summary: "Article templates must update datePublished before publishing.",
      source: "manual",
      relatedFiles: ["main_web/article_update.sh"]
    });
    expect(store.readSource(memories[0]!.evidence[0]!.sourceId)?.rawContent).toContain("datePublished");
    store.close();
  });

  it("rejects incomplete memory remember CLI input", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const errors: string[] = [];

    await expect(
      runCli(["memory", "remember", "--type", "constraint"], {
        cwd: rootDir,
        stderr: (line) => errors.push(line)
      })
    ).resolves.toBe(1);

    expect(errors.join("\n")).toContain("Usage: code-butler memory remember --type");
  });

  it("resolves a memory review from the CLI and emits JSON", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    await runCli([
      "memory", "remember", "--candidate", "--type", "constraint",
      "--text", "Review this project constraint before reuse."
    ], { cwd: rootDir });
    let store = openMemoryStore(rootDir);
    store.init();
    const candidate = store.listMemoryCandidates({ promotionState: "candidate", qualityStatus: "all", limit: null })[0]!;
    store.updateMemoryQuality("candidate", candidate.id, {
      qualityStatus: "needs_review",
      qualityReasons: ["curator_note"]
    });
    const reviewToken = store.readMemorySearchResultsByIds([candidate.id], { includeCandidates: true })[0]!.reviewToken!;
    store.close();
    const output: string[] = [];

    await expect(runCli([
      "memory", "review",
      "--id", candidate.id,
      "--category", "candidate",
      "--action", "verify",
      "--review-token", reviewToken,
      "--json"
    ], {
      cwd: rootDir,
      stdout: line => output.push(line),
      now: () => new Date("2026-08-02T10:00:00.000Z")
    })).resolves.toBe(0);

    expect(JSON.parse(output.join("\n"))).toMatchObject({
      memoryId: candidate.id,
      category: "candidate",
      action: "verify",
      review: { actor: "cli", action: "verify" },
      memory: { qualityStatus: "active", promotionState: "candidate" }
    });
    store = openMemoryStore(rootDir); store.init();
    expect(store.listOperations({ operationType: "memory_review" })[0]?.actor).toBe("cli");
    store.close();
  });

  it("supersedes an existing memory from memory remember", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    await runCli(["memory", "remember", "--type", "decision", "--text", "Use cache policy A."], {
      cwd: rootDir,
      now: () => new Date("2026-07-12T13:00:00.000Z")
    });
    let store = openMemoryStore(rootDir);
    store.init();
    const original = store.listMemories({ lifecycleStatus: "current", qualityStatus: "all" })[0]!;
    store.close();

    const output: string[] = [];
    await expect(runCli([
      "memory", "remember",
      "--type", "decision",
      "--text", "Use cache policy B.",
      "--supersedes", original.id
    ], {
      cwd: rootDir,
      stdout: (line) => output.push(line),
      now: () => new Date("2026-07-12T13:05:00.000Z")
    })).resolves.toBe(0);

    store = openMemoryStore(rootDir);
    store.init();
    expect(store.readMemory(original.id)).toMatchObject({
      lifecycleStatus: "superseded",
      validUntil: "2026-07-12T13:05:00.000Z"
    });
    expect(store.listMemoryRelations({ relationType: "supersedes" })).toEqual([
      expect.objectContaining({ toMemoryId: original.id })
    ]);
    expect(store.listOperations({ operationType: "lifecycle_change" })[0]?.actor).toBe("cli");
    store.close();
    expect(output.join("\n")).toContain("Remembered decision memory");
  });

  it("rejects memory remember supersedes with candidate mode", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const errors: string[] = [];

    await expect(runCli([
      "memory", "remember",
      "--type", "decision",
      "--text", "Candidate replacement.",
      "--candidate",
      "--supersedes", "memory-old"
    ], {
      cwd: rootDir,
      stderr: (line) => errors.push(line)
    })).resolves.toBe(1);

    expect(errors.join("\n")).toContain("Superseding a durable memory requires promotion");
    expect(existsSync(join(rootDir, ".code-butler"))).toBe(false);
  });

  it("updates memory lifecycle status from the CLI with deterministic output", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    await runCli(["memory", "remember", "--type", "constraint", "--text", "Obsolete policy."], { cwd: rootDir });
    const store = openMemoryStore(rootDir);
    store.init();
    const memory = store.listMemories({ lifecycleStatus: "current", qualityStatus: "all" })[0]!;
    store.close();
    const output: string[] = [];

    await expect(runCli([
      "memory", "status",
      "--id", memory.id,
      "--status", "retracted",
      "--reason", "  The policy was incorrect.  "
    ], {
      cwd: rootDir,
      stdout: (line) => output.push(line),
      now: () => new Date("2026-07-12T14:00:00.000Z")
    })).resolves.toBe(0);

    expect(output).toEqual([`Memory ${memory.id} status=retracted replacement=none relations=0`]);
    const after = openMemoryStore(rootDir);
    after.init();
    expect(after.readMemory(memory.id)).toMatchObject({
      lifecycleStatus: "retracted",
      statusReason: "The policy was incorrect.",
      statusChangedAt: "2026-07-12T14:00:00.000Z"
    });
    expect(after.listOperations({ operationType: "lifecycle_change" })[0]?.actor).toBe("cli");
    after.close();
  });

  it("rejects invalid memory status combinations and missing or unknown flags", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const cases = [
      { args: ["memory", "status", "--id", "memory-1", "--status", "current", "--reason", "Restore.", "--replacement", "memory-2"], error: "--replacement is only allowed with superseded status" },
      { args: ["memory", "status", "--id", "memory-1", "--status", "superseded", "--reason", "Replaced."], error: "Superseded status requires --replacement" },
      { args: ["memory", "status", "--id", "memory-1", "--status", "archived", "--reason", "No."], error: "--status must be one of current, superseded, retracted" },
      { args: ["memory", "status", "--id", "memory-1", "--status", "retracted"], error: "Usage: code-butler memory status" },
      { args: ["memory", "status", "--bogus"], error: "Unknown memory status option: --bogus" }
    ];

    for (const testCase of cases) {
      const errors: string[] = [];
      await expect(runCli(testCase.args, { cwd: rootDir, stderr: (line) => errors.push(line) })).resolves.toBe(1);
      expect(errors.join("\n")).toContain(testCase.error);
    }
  });

  it("rejects whitespace-only lifecycle reasons without mutating memory", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    await runCli(["memory", "remember", "--type", "constraint", "--text", "Keep this policy."], { cwd: rootDir });
    const before = openMemoryStore(rootDir);
    before.init();
    const memory = before.listMemories({ lifecycleStatus: "current", qualityStatus: "all" })[0]!;
    before.close();
    const errors: string[] = [];

    await expect(runCli([
      "memory", "status",
      "--id", memory.id,
      "--status", "retracted",
      "--reason", "   "
    ], {
      cwd: rootDir,
      stderr: (line) => errors.push(line)
    })).resolves.toBe(1);

    expect(errors.join("\n")).toContain("Lifecycle status reason is required");
    const after = openMemoryStore(rootDir);
    after.init();
    expect(after.readMemory(memory.id)).toMatchObject({ lifecycleStatus: "current" });
    after.close();
  });

  it("audits memory conflicts with dry-run, fix, JSON, and idempotent behavior", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    await runCli(["memory", "remember", "--type", "constraint", "--title", "Deploy port", "--text", "Use port 4100."], { cwd: rootDir });
    await runCli(["memory", "remember", "--type", "constraint", "--title", "Deploy port", "--text", "Use port 4200."], { cwd: rootDir });

    const dryRun: string[] = [];
    await expect(runCli(["memory", "conflicts"], {
      cwd: rootDir,
      stdout: (line) => dryRun.push(line)
    })).resolves.toBe(0);
    expect(dryRun).toEqual([
      "Memory Conflicts",
      "scanned=2 groups=1 conflicts=1 add=1 remove=0 change=2 applied=no"
    ]);
    let store = openMemoryStore(rootDir);
    store.init();
    expect(store.listMemoryRelations({ relationType: "potentially_contradicts" })).toEqual([]);
    store.close();

    const fixed: string[] = [];
    await expect(runCli(["memory", "conflicts", "--fix"], {
      cwd: rootDir,
      stdout: (line) => fixed.push(line),
      now: () => new Date("2026-07-12T15:00:00.000Z")
    })).resolves.toBe(0);
    expect(fixed).toEqual([
      "Memory Conflicts",
      "scanned=2 groups=1 conflicts=1 add=1 remove=0 change=2 applied=yes"
    ]);

    const json: string[] = [];
    await expect(runCli(["memory", "conflicts", "--fix", "--json"], {
      cwd: rootDir,
      stdout: (line) => json.push(line),
      now: () => new Date("2026-07-12T15:01:00.000Z")
    })).resolves.toBe(0);
    expect(JSON.parse(json.join("\n"))).toMatchObject({
      scannedGroups: 1,
      scannedMemories: 2,
      conflictPairs: [expect.objectContaining({ fromMemoryId: expect.any(String), toMemoryId: expect.any(String) })],
      changes: [],
      complete: true
    });
    store = openMemoryStore(rootDir);
    store.init();
    expect(store.listMemoryRelations({ relationType: "potentially_contradicts" })).toHaveLength(1);
    store.close();
  });

  it("rejects unknown memory conflicts flags", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const errors: string[] = [];
    await expect(runCli(["memory", "conflicts", "--bogus"], {
      cwd: rootDir,
      stderr: (line) => errors.push(line)
    })).resolves.toBe(1);
    expect(errors.join("\n")).toContain("Unknown memory conflicts option: --bogus");
  });

  it("fixes memory quality audit findings when requested", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const store = openMemoryStore(rootDir);
    store.init();
    store.addSourceWithChunks({
      source: {
        id: "conv-1",
        type: "conversation",
        title: "session.md",
        origin: "manual-import",
        rawContent: "Use SQLite for local project memory."
      },
      chunks: [{ text: "Use SQLite for local project memory." }]
    });
    store.upsertMemoryCandidate({
      type: "constraint",
      title: "Bad HTML",
      summary: "</code></td><td>architecture.html</td>",
      reason: "Noisy import.",
      confidence: 0.9,
      evidence: [{ sourceType: "conversation", sourceId: "conv-1", locator: "conv-1:chunk:0" }],
      relatedFiles: [],
      dedupeKey: "bad-html"
    });
    store.close();

    const output: string[] = [];
    await expect(
      runCli(["memory", "audit", "--fix"], {
        cwd: rootDir,
        stdout: (line) => output.push(line)
      })
    ).resolves.toBe(0);

    expect(output.join("\n")).toContain("Memory Audit");
    expect(output.join("\n")).toContain("updated=0");
    const after = openMemoryStore(rootDir);
    after.init();
    expect(after.listMemoryCandidates({ qualityStatus: "all" })[0]).toMatchObject({
      qualityStatus: "quarantined",
      qualityReasons: ["html_or_markup_content"]
    });
    after.close();
  });

  it("reports doctor status for a healthy initialized project", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    process.env.TEST_CODE_BUTLER_API_KEY = "test-key";
    writeDoctorConfig(rootDir);
    writeDoctorSummary(rootDir);
    const store = openMemoryStore(rootDir);
    store.init();
    store.close();
    const output: string[] = [];

    await expect(
      runCli(["doctor"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        now: () => new Date("2026-06-24T12:00:00.000Z")
      })
    ).resolves.toBe(0);

    const text = output.join("\n");
    expect(text).toContain("Code Butler Doctor");
    expect(text).toContain("Overall: ok");
    expect(text).toContain("[ok]");
  });

  it("prints doctor JSON reports", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    process.env.TEST_CODE_BUTLER_API_KEY = "test-key";
    writeDoctorConfig(rootDir);
    writeDoctorSummary(rootDir);
    const store = openMemoryStore(rootDir);
    store.init();
    store.close();
    const output: string[] = [];

    await expect(
      runCli(["doctor", "--json"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        now: () => new Date("2026-06-24T12:00:00.000Z")
      })
    ).resolves.toBe(0);

    const report = JSON.parse(output.join("\n")) as { status: string; projectRoot: string; checks: unknown[] };
    expect(report.status).toBe("ok");
    expect(report.projectRoot).toBe(rootDir);
    expect(report.checks.length).toBeGreaterThan(0);
  });

  it("exits nonzero on doctor errors without creating project state", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const output: string[] = [];

    await expect(
      runCli(["doctor"], {
        cwd: rootDir,
        stdout: (line) => output.push(line)
      })
    ).resolves.toBe(1);

    expect(output.join("\n")).toContain("[error]");
    expect(existsSync(join(rootDir, ".code-butler", "config.json"))).toBe(false);
    expect(existsSync(join(rootDir, ".code-butler", "memory.sqlite"))).toBe(false);
  });

  it("exits nonzero for doctor warnings in strict mode", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    writeDoctorConfig(rootDir);
    writeDoctorSummary(rootDir);
    const store = openMemoryStore(rootDir);
    store.init();
    store.close();
    const output: string[] = [];

    await expect(
      runCli(["doctor", "--strict"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        now: () => new Date("2026-06-24T12:00:00.000Z")
      })
    ).resolves.toBe(1);

    expect(output.join("\n")).toContain("Overall: warning");
    expect(output.join("\n")).toContain("[warn]");
  });

  it("prints stable embedding status in human and JSON formats", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    writeDoctorConfig(rootDir);
    const store = openMemoryStore(rootDir);
    store.init();
    store.close();
    const human: string[] = [];
    const json: string[] = [];

    await expect(runCli(["embeddings", "status"], { cwd: rootDir, stdout: (line) => human.push(line) })).resolves.toBe(0);
    await expect(runCli(["embeddings", "status", "--json"], { cwd: rootDir, stdout: (line) => json.push(line) })).resolves.toBe(0);

    expect(human.join("\n")).toContain("Embedding Status");
    expect(human.join("\n")).toContain("provider=openai-compatible model=nomic-embed-text enabled=false");
    expect(human.join("\n")).toContain("eligible=0 coverage=0/0 pending=0 complete=0 failed=0 attempts=0");
    expect(JSON.parse(json.join("\n"))).toEqual(expect.objectContaining({ provider: "openai-compatible", model: "nomic-embed-text", enabled: false, eligible: 0, activeCoverage: 0, pending: 0, complete: 0, failed: 0 }));
  });

  it("rejects an explicit embedding build when embeddings are disabled", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    writeDoctorConfig(rootDir);
    const store = openMemoryStore(rootDir);
    store.init();
    store.close();
    const output: string[] = [];

    await expect(runCli(["embeddings", "build", "--json"], { cwd: rootDir, stdout: (line) => output.push(line) })).resolves.toBe(1);
    expect(JSON.parse(output.join("\n"))).toEqual(expect.objectContaining({ enabled: false, usable: false, activeCoverage: 0, built: 0, warnings: ["Embeddings are disabled"] }));
  });

  it("scrubs legacy secrets through the privacy CLI", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const store = openMemoryStore(rootDir);
    store.init();
    store.addSourceWithChunks({
      source: { id: "legacy", type: "conversation", title: "legacy", origin: "codex", rawContent: "safe" },
      chunks: [{ text: "safe" }]
    });
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
    store.db.prepare("update sources set raw_content = ? where id = ?").run(secret, "legacy");
    store.close();
    const output: string[] = [];

    await expect(runCli(["privacy", "scrub", "--json"], {
      cwd: rootDir,
      stdout: (line) => output.push(line)
    })).resolves.toBe(0);

    const result = JSON.parse(output.join("\n")) as { redactions: number; backupPath: string };
    expect(result.redactions).toBeGreaterThan(0);
    expect(existsSync(result.backupPath)).toBe(false);
    const reopened = openMemoryStore(rootDir);
    reopened.init();
    expect(JSON.stringify(reopened.db.prepare("select * from sources").all())).not.toContain(secret);
    reopened.close();
  });

  it("requires explicit source confirmation for privacy deletion", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const store = openMemoryStore(rootDir);
    store.init();
    store.addSourceWithChunks({
      source: { id: "delete-me", type: "conversation", title: "delete", origin: "codex", rawContent: "body" },
      chunks: [{ text: "body" }]
    });
    store.close();
    const errors: string[] = [];

    await expect(runCli([
      "privacy", "delete", "--source-id", "delete-me", "--confirm-delete", "wrong"
    ], { cwd: rootDir, stderr: (line) => errors.push(line) })).resolves.toBe(1);

    expect(errors.join("\n")).toContain("Confirmation must exactly match source ID");
    const reopened = openMemoryStore(rootDir);
    reopened.init();
    expect(reopened.readSource("delete-me")).toBeTruthy();
    reopened.close();
  });

  it("requires an explicit dry-run or apply mode for privacy pruning", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const errors: string[] = [];

    await expect(runCli(["privacy", "prune"], {
      cwd: rootDir,
      stderr: (line) => errors.push(line)
    })).resolves.toBe(1);

    expect(errors.join("\n")).toContain("privacy prune <--dry-run|--apply>");
  });

  it("exits nonzero when an explicit remote embedding build is privacy-blocked", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    writeDoctorConfig(rootDir);
    const path = join(rootDir, ".code-butler", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    config.retrieval = { mode: "hybrid", rrfK: 60 };
    config.embeddings = { enabled: true, provider: "openai-compatible", baseUrl: "https://embedding.example/v1", model: "embed-test", batchSize: 16 };
    config.privacy = { allowRemoteEmbeddings: false };
    writeFileSync(path, JSON.stringify(config));
    trustProjectSettings(rootDir);
    const store = openMemoryStore(rootDir);
    store.init();
    store.close();
    const output: string[] = [];

    await expect(runCli(["embeddings", "build", "--json"], { cwd: rootDir, stdout: (line) => output.push(line) })).resolves.toBe(1);
    expect(JSON.parse(output.join("\n")).warnings).toEqual(["Remote embeddings require privacy.allowRemoteEmbeddings=true"]);
  });

  it("uses structured build usability for repaired indexes and retryable provider failures", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    writeDoctorConfig(rootDir);
    const path = join(rootDir, ".code-butler", "config.json");
    const config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    config.embeddings = { enabled: true, provider: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1", model: "embed-test", batchSize: 16 };
    writeFileSync(path, JSON.stringify(config));
    const endpointHash = createEmbeddingEndpointHash("http://127.0.0.1:11434/v1");
    const provider: EmbeddingProvider = {
      endpointHash,
      providerKey: createProviderKey(endpointHash, "embed-test"),
      isRemote: false,
      async embed() { throw new Error("retryable provider failure"); }
    };
    const store = openMemoryStore(rootDir);
    store.init();
    store.addSourceWithChunks({ source: { id: "mixed", type: "conversation", title: "mixed", origin: "test", rawContent: "one two" }, chunks: [{ text: "one" }, { text: "two" }] });
    for (const [index, owner] of store.listEmbeddingOwners().entries()) {
      const dimension = index + 2;
      store.upsertEmbeddingVector({ ...owner, providerKey: provider.providerKey, endpointHash, model: "embed-test", providerFingerprint: createProviderFingerprint(endpointHash, "embed-test", dimension), dimension, vectorBlob: new Uint8Array(dimension * 4) });
    }
    store.close();
    const mixedOutput: string[] = [];

    await expect(runCli(["embeddings", "build", "--json"], { cwd: rootDir, stdout: (line) => mixedOutput.push(line), embeddingServiceOptions: { provider } })).resolves.toBe(0);
    expect(JSON.parse(mixedOutput.join("\n"))).toMatchObject({ usable: true, failed: 2, activeCoverage: 0 });

    const cleanRoot = makeTempDir();
    tempDirs.push(cleanRoot);
    mkdirSync(join(cleanRoot, ".code-butler"), { recursive: true });
    writeFileSync(join(cleanRoot, ".code-butler", "config.json"), JSON.stringify(config));
    const cleanStore = openMemoryStore(cleanRoot);
    cleanStore.init();
    cleanStore.addSourceWithChunks({ source: { id: "retry", type: "conversation", title: "retry", origin: "test", rawContent: "retry" }, chunks: [{ text: "retry" }] });
    cleanStore.close();
    const retryOutput: string[] = [];
    await expect(runCli(["embeddings", "build", "--json"], { cwd: cleanRoot, stdout: (line) => retryOutput.push(line), embeddingServiceOptions: { provider } })).resolves.toBe(0);
    expect(JSON.parse(retryOutput.join("\n"))).toMatchObject({ usable: true, failed: 1, activeCoverage: 0 });
  });

  it("rejects unknown doctor flags", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const errors: string[] = [];

    await expect(
      runCli(["doctor", "--bogus"], {
        cwd: rootDir,
        stderr: (line) => errors.push(line)
      })
    ).resolves.toBe(1);

    expect(errors.join("\n")).toContain("Unknown doctor option: --bogus");
    expect(errors.join("\n")).toContain("code-butler doctor [--json] [--strict]");
  });

  it("rejects invalid watch intervals", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const errors: string[] = [];

    await expect(
      runCli(["watch", "--interval", "0"], {
        cwd: rootDir,
        stderr: (line) => errors.push(line)
      })
    ).resolves.toBe(1);

    expect(errors.join("\n")).toContain("--interval must be a positive integer");
  });

  it("starts global mcp from the resolved git project root", async () => {
    const workspace = makeTempDir();
    tempDirs.push(workspace);
    mkdirSync(join(workspace, ".git"), { recursive: true });
    const nested = join(workspace, "packages", "app");
    mkdirSync(nested, { recursive: true });
    const errors: string[] = [];
    const starts: Array<{ rootDir?: string }> = [];

    await expect(
      runCli(["mcp"], {
        cwd: nested,
        env: {},
        stderr: (line) => errors.push(line),
        startServer: async (options) => {
          starts.push(options);
        }
      })
    ).resolves.toBe(0);

    expect(starts).toHaveLength(1);
    expect(starts[0]?.rootDir).toBe(workspace);
    // The real MCP server checks the device preference before creating any project files.
    expect(existsSync(join(workspace, ".code-butler"))).toBe(false);
    expect(errors.join("\n")).toContain("Starting Code Butler MCP for project");
  });

  it("keeps serve cwd scoped for backward compatibility", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const starts: Array<{ rootDir?: string }> = [];

    await expect(
      runCli(["serve"], {
        cwd: rootDir,
        startServer: async (options) => {
          starts.push(options);
        }
      })
    ).resolves.toBe(0);

    expect(starts).toEqual([{ rootDir }]);
  });

  it("starts mcp without a project outside a git repository", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const errors: string[] = [];
    const starts: Array<{ rootDir?: string; autoInit?: boolean }> = [];

    await expect(
      runCli(["mcp"], {
        cwd: rootDir,
        env: {},
        stderr: (line) => errors.push(line),
        startServer: async (options) => { starts.push(options); }
      })
    ).resolves.toBe(0);

    expect(starts).toEqual([{}]);
    expect(existsSync(join(rootDir, ".code-butler"))).toBe(false);
    expect(errors.join("\n")).toContain("Starting Code Butler MCP without a project");
  });

  it("passes the MCP automatic-setup opt-out to the server", async () => {
    const rootDir = makeTempDir(); tempDirs.push(rootDir);
    const startServer = vi.fn(async () => {});
    await expect(runCli(["mcp", "--init-here", "--no-auto-init"], { cwd: rootDir, startServer, stderr: () => {} })).resolves.toBe(0);
    expect(startServer).toHaveBeenCalledWith(expect.objectContaining({ rootDir, autoInit: false }));
    expect(existsSync(join(rootDir, "AGENTS.md"))).toBe(false);
  });

  it("starts mcp from cwd outside a git repository with --init-here", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const starts: Array<{ rootDir?: string }> = [];
    const errors: string[] = [];

    await expect(
      runCli(["mcp", "--init-here"], {
        cwd: rootDir,
        env: {},
        stderr: (line) => errors.push(line),
        startServer: async (options) => {
          starts.push(options);
        }
      })
    ).resolves.toBe(0);

    expect(starts[0]?.rootDir).toBe(rootDir);
    expect(existsSync(join(rootDir, ".code-butler"))).toBe(false);
    expect(errors.join("\n")).toContain("Starting Code Butler MCP for project");
  });

  it("runs watch immediately and again on the configured interval", async () => {
    vi.useFakeTimers();
    const { rootDir, claudeDir } = createConversationProject();
    const output: string[] = [];
    const controller = new AbortController();
    let summaryGenerations = 0;
    writeFileSync(join(rootDir, ".code-butler", "project-summary.md"), "# Existing Brief\n");
    writeFileSync(
      join(rootDir, ".code-butler", "project-summary.meta.json"),
      JSON.stringify({
        version: 1,
        summaryPath: join(rootDir, ".code-butler", "project-summary.md"),
        fingerprint: "old",
        outputContentHash: createHash("sha256").update("# Existing Brief\n").digest("hex"),
        lastGeneratedAt: "2026-06-14T10:00:00.000Z",
        lastCheckedAt: "2026-06-14T10:00:00.000Z"
      })
    );

    const watch = runCli(["watch", "--interval", "1", "--source", "claude"], {
      cwd: rootDir,
      stdout: (line) => output.push(line),
      signal: controller.signal,
      projectSummaryGenerator: {
        async generate() {
          summaryGenerations += 1;
          // Generator text lands in the fixed summary sections; a title of its own is not kept.
          return "## What this is\nWatch generated brief.\n";
        }
      },
      now: () => new Date("2026-06-16T10:00:00Z")
    });

    await vi.waitFor(() => expect(output.filter((line) => line.includes("Synced project memory"))).toHaveLength(1));
    expect(readFileSync(join(rootDir, ".code-butler", "project-summary.md"), "utf8")).toContain(
      "Watch generated brief."
    );
    expect(summaryGenerations).toBe(1);
    writeFileSync(
      join(claudeDir, "session-1.jsonl"),
      readFileSync(join(claudeDir, "session-1.jsonl"), "utf8") +
        "\n" +
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-06-01T10:01:00Z",
          sessionId: "cli-session-1",
          cwd: rootDir,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "The watch loop should pick up this update." }]
          }
        })
    );

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(output.filter((line) => line.includes("Synced project memory"))).toHaveLength(2));
    expect(summaryGenerations).toBe(1);
    controller.abort();

    await expect(watch).resolves.toBe(0);
  });

  it("does not hold the project gate while watch generates a summary", async () => {
    const { rootDir } = createConversationProject();
    const output: string[] = [];
    const controller = new AbortController();
    writeFileSync(join(rootDir, ".code-butler", "project-summary.md"), "# Existing Brief\n");
    writeFileSync(
      join(rootDir, ".code-butler", "project-summary.meta.json"),
      JSON.stringify({
        version: 1,
        summaryPath: join(rootDir, ".code-butler", "project-summary.md"),
        fingerprint: "old",
        outputContentHash: createHash("sha256").update("# Existing Brief\n").digest("hex"),
        lastGeneratedAt: "2026-06-14T10:00:00.000Z",
        lastCheckedAt: "2026-06-14T10:00:00.000Z"
      })
    );
    let summaryStarted!: () => void;
    let releaseSummary!: (value: string) => void;
    const summaryStartedPromise = new Promise<void>((resolve) => { summaryStarted = resolve; });
    const summaryReady = new Promise<string>((resolve) => { releaseSummary = resolve; });
    const watch = runCli(["watch", "--interval", "60", "--source", "claude"], {
      cwd: rootDir,
      stdout: (line) => output.push(line),
      signal: controller.signal,
      projectSummaryGenerator: {
        async generate() {
          summaryStarted();
          return summaryReady;
        }
      },
      now: () => new Date("2026-06-16T10:00:00Z")
    });

    let gate: Promise<"entered"> | undefined;
    let gateResult: "entered" | "blocked" = "blocked";
    try {
      await summaryStartedPromise;
      gate = withProjectGate(rootDir, () => "entered" as const);
      gateResult = await Promise.race([
        gate,
        new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 100))
      ]);
    } finally {
      releaseSummary("# Watch Generated Brief\n");
      controller.abort();
      await gate?.catch(() => "blocked");
      await watch;
    }

    expect(output.join("\n")).toContain("Synced project memory");
    expect(gateResult).toBe("entered");
  });

  it("watch does not bootstrap an uninitialized project", async () => {
    vi.useFakeTimers();
    const { rootDir } = createConversationProject();
    const output: string[] = [];
    const controller = new AbortController();
    let summaryGenerations = 0;

    const watch = runCli(["watch", "--interval", "1", "--source", "claude"], {
      cwd: rootDir,
      stdout: (line) => output.push(line),
      signal: controller.signal,
      projectSummaryGenerator: {
        async generate() {
          summaryGenerations += 1;
          return "# Watch Generated Brief\n";
        }
      },
      now: () => new Date("2026-06-16T10:00:00Z")
    });

    await vi.waitFor(() => expect(output.filter((line) => line.includes("Synced project memory"))).toHaveLength(1));
    expect(summaryGenerations).toBe(0);
    expect(existsSync(join(rootDir, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(rootDir, "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(rootDir, ".code-butler", "project-summary.md"))).toBe(false);
    controller.abort();

    await expect(watch).resolves.toBe(0);
  });

  it("installs, reports, and uninstalls the macOS watch launch agent", async () => {
    const rootDir = makeTempDir();
    const launchdHomeDir = makeTempDir();
    tempDirs.push(rootDir, launchdHomeDir);
    mkdirSync(join(rootDir, ".code-butler"), { recursive: true });
    writeFileSync(
      join(rootDir, ".code-butler", "config.json"),
      JSON.stringify(
        {
          sources: {
            git: { enabled: false, repoPath: "." },
            codex: { enabled: false, roots: [], includeDefaultRoots: false },
            claude: { enabled: false, roots: [] }
          }
        },
        null,
        2
      )
    );
    const output: string[] = [];

    await expect(
      runCli(["watch", "install", "--interval", "45", "--source", "git"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        watchServiceHomeDir: launchdHomeDir,
        watchServicePlatform: "darwin",
        watchServiceLaunchctl: false
      })
    ).resolves.toBe(0);

    const launchAgentsDir = join(launchdHomeDir, "Library", "LaunchAgents");
    const plistFiles = readdirSync(launchAgentsDir).filter((name) => name.startsWith("com.codebutler.watch."));
    expect(plistFiles).toHaveLength(1);
    const plist = readFileSync(join(launchAgentsDir, plistFiles[0]!), "utf8");
    expect(plist).toContain("<string>watch</string>");
    expect(plist).toContain("<string>--interval</string>");
    expect(plist).toContain("<string>45</string>");
    expect(plist).toContain("<string>--source</string>");
    expect(plist).toContain("<string>git</string>");
    expect(plist).toContain(`<string>${rootDir}</string>`);

    const statusOutput: string[] = [];
    await expect(
      runCli(["watch", "status"], {
        cwd: rootDir,
        stdout: (line) => statusOutput.push(line),
        watchServiceHomeDir: launchdHomeDir,
        watchServicePlatform: "darwin",
        watchServiceLaunchctl: false
      })
    ).resolves.toBe(0);
    expect(statusOutput.join("\n")).toContain("installed=true");

    await expect(
      runCli(["watch", "uninstall"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        watchServiceHomeDir: launchdHomeDir,
        watchServicePlatform: "darwin",
        watchServiceLaunchctl: false
      })
    ).resolves.toBe(0);
    expect(existsSync(join(launchAgentsDir, plistFiles[0]!))).toBe(false);
  });

  it("keeps explicit watch install failures nonzero", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const errors: string[] = [];

    await expect(
      runCli(["watch", "install"], {
        cwd: rootDir,
        stderr: (line) => errors.push(line),
        watchServicePlatform: "win32",
        watchServiceCommandRunner() {
          throw new Error("scheduler denied");
        }
      })
    ).resolves.toBe(1);

    expect(errors.join("\n")).toContain("scheduler denied");
  });

  it("detects and removes legacy Windows scheduled task names", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const hash = createHash("sha256").update(rootDir).digest("hex").slice(0, 16);
    const currentName = `CodeButler-watch-${hash}`;
    const legacyName = `\\CodeButler\\watch-${hash}`;
    const commands: Array<{ command: string; args: string[] }> = [];
    const output: string[] = [];

    await expect(
      runCli(["watch", "status"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        watchServicePlatform: "win32",
        watchServiceCommandRunner(command, args) {
          commands.push({ command, args });
          if (args.includes("/Query") && args.includes(legacyName)) return;
          throw new Error("task not found");
        }
      })
    ).resolves.toBe(0);

    expect(output.join("\n")).toContain(`task=${legacyName}`);
    expect(output.join("\n")).toContain("installed=true");
    expect(commands.map((item) => item.args.join(" "))).toEqual([
      `/Query /TN ${currentName}`,
      `/Query /TN ${legacyName}`
    ]);

    const uninstallCommands: Array<{ command: string; args: string[] }> = [];
    await expect(
      runCli(["watch", "uninstall"], {
        cwd: rootDir,
        watchServicePlatform: "win32",
        watchServiceCommandRunner(command, args) {
          uninstallCommands.push({ command, args });
        }
      })
    ).resolves.toBe(0);

    const uninstallArgs = uninstallCommands.map((item) => item.args.join(" "));
    expect(uninstallArgs).toContain(`/End /TN ${currentName}`);
    expect(uninstallArgs).toContain(`/Delete /TN ${currentName} /F`);
    expect(uninstallArgs).toContain(`/End /TN ${legacyName}`);
    expect(uninstallArgs).toContain(`/Delete /TN ${legacyName} /F`);
  });

  it("rejects removed project summary install command", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const errors: string[] = [];

    await expect(
      runCli(["project-summary", "install"], {
        cwd: rootDir,
        stderr: (line) => errors.push(line)
      })
    ).resolves.toBe(1);

    expect(errors.join("\n")).toContain("project-summary <refresh|status>");
  });

  it("refreshes a project summary with an explicit forced local fallback", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    mkdirSync(join(rootDir, ".code-butler"), { recursive: true });
    writeFileSync(join(rootDir, "README.md"), "# Fallback Refresh Project\n");
    writeFileSync(join(rootDir, ".code-butler", "project-summary.md"), "# Existing summary\n");
    const output: string[] = [];

    await expect(
      runCli(["project-summary", "refresh", "--force", "--fallback"], {
        cwd: rootDir,
        stdout: (line) => output.push(line),
        projectSummaryGenerator: unavailableSummaryGenerator,
        now: () => new Date("2026-06-18T12:34:56Z")
      })
    ).resolves.toBe(0);

    expect(readFileSync(join(rootDir, ".code-butler", "project-summary.md"), "utf8")).toContain("Check the project issue tracker and current work for open questions.");
    expect(JSON.parse(readFileSync(join(rootDir, ".code-butler", "project-summary.meta.json"), "utf8"))).toMatchObject({
      provider: "fallback"
    });
    expect(output.join("\n")).toContain("Refreshed project summary");
    expect(output.join("\n")).toContain(`backupPath=${join(".code-butler", "backups", "project-summary", "project-summary-2026-06-18T12-34-56-000Z.md")}`);
  });

  it("requires force for local fallback project summary refreshes", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    const errors: string[] = [];

    await expect(
      runCli(["project-summary", "refresh", "--fallback"], {
        cwd: rootDir,
        stderr: (line) => errors.push(line)
      })
    ).resolves.toBe(1);

    expect(errors.join("\n")).toContain("project-summary refresh --force --fallback");
  });

  it("reports project summary status", async () => {
    const rootDir = makeTempDir();
    tempDirs.push(rootDir);
    mkdirSync(join(rootDir, ".code-butler"), { recursive: true });
    writeFileSync(join(rootDir, ".code-butler", "project-summary.md"), "# Summary\n");
    writeFileSync(
      join(rootDir, ".code-butler", "project-summary.meta.json"),
      JSON.stringify({
        version: 1,
        summaryPath: join(rootDir, ".code-butler", "project-summary.md"),
        fingerprint: "abc",
        lastGeneratedAt: "2026-06-16T00:00:00.000Z",
        lastCheckedAt: "2026-06-16T00:00:00.000Z"
      })
    );
    const output: string[] = [];

    await expect(
      runCli(["project-summary", "status"], {
        cwd: rootDir,
        stdout: (line) => output.push(line)
      })
    ).resolves.toBe(0);

    expect(output.join("\n")).toContain("Project Summary Status");
    expect(output.join("\n")).toContain("exists=true");
    expect(output.join("\n")).toContain("fingerprint=abc");
    expect(output.join("\n")).toContain("currentFingerprint=");
  });
});
