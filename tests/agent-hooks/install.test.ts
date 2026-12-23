// Tests installAgentHooks(), uninstallAgentHooks(), agentHookStatus(), hookHandler(), autoEnableAgentHooks(), ensureDefaultAgentHooks() and recordHookChoice() in src/agent-hooks/install.ts for Claude Code and Codex settings files.
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { agentHookStatus, autoEnableAgentHooks, ensureDefaultAgentHooks, hookCommand, hookHandler, installAgentHooks, recordHookChoice, uninstallAgentHooks } from "../../src/agent-hooks/install.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

const directories: string[] = [];
const temp = () => { const path = makeTempDir(); directories.push(path); return path; };
afterEach(() => { for (const path of directories.splice(0)) cleanupTempDir(path); });

const launcher = ["/opt/code butler/code-butler"];
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

describe("Claude Code hooks", () => {
  it("adds Butler's hooks next to the person's own settings and hooks, once", () => {
    const home = temp(), settingsPath = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".claude"));
    const userHook = { matcher: "Bash", hooks: [{ type: "command", command: "~/bin/audit.sh" }] };
    writeFileSync(settingsPath, JSON.stringify({ model: "opus", hooks: { PreToolUse: [userHook] } }));

    const options = { home, env: {}, launcher, platform: "darwin" as const };
    installAgentHooks("claude", options);
    installAgentHooks("claude", options); // Installing twice replaces, it does not duplicate.
    const settings = readJson(settingsPath);
    expect(settings.model).toBe("opus");
    expect(settings.hooks.PreToolUse).toHaveLength(2);
    expect(settings.hooks.PreToolUse[0]).toEqual(userHook);
    expect(settings.hooks.PreToolUse[1].hooks[0].command).toBe('"/opt/code butler/code-butler" hooks run pre-tool-use --client claude');
    expect(settings.hooks.SessionStart[0].matcher).toBe("startup|resume|clear|compact");

    const status = agentHookStatus("claude", options);
    expect(status.installed).toEqual(["session-start", "pre-tool-use", "post-tool-use"]);
    expect(status.current).toBe(true);

    uninstallAgentHooks("claude", options);
    expect(readJson(settingsPath)).toEqual({ model: "opus", hooks: { PreToolUse: [userHook] } });
  });

  it("refuses to overwrite settings it cannot parse", () => {
    const home = temp();
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "settings.json"), "{ not json");
    expect(() => installAgentHooks("claude", { home, env: {}, launcher })).toThrow(/not valid JSON/);
  });
});

describe("Codex hooks", () => {
  it("writes hooks.json under CODEX_HOME and reminds the person to trust the hooks", () => {
    const codexHome = temp();
    writeFileSync(join(codexHome, "config.toml"), "[features]\nhooks = false\n");
    const status = installAgentHooks("codex", { home: temp(), env: { CODEX_HOME: codexHome }, launcher });
    const hooksFile = readJson(join(codexHome, "hooks.json"));
    expect(hooksFile.hooks.PreToolUse[0].matcher).toBe("^(Bash|apply_patch|Edit|Write)$");
    expect(status.notes.join(" ")).toMatch(/trust/);
    expect(status.notes.join(" ")).toMatch(/turned off/);
  });

  it("installs into the project when asked", () => {
    const projectRoot = temp();
    installAgentHooks("codex", { scope: "project", root: projectRoot, launcher });
    expect(existsSync(join(projectRoot, ".codex", "hooks.json"))).toBe(true);
    expect(hookCommand(["code-butler"], "session-start", "codex")).toBe("code-butler hooks run session-start --client codex");
  });
});

describe("hooks on by default", () => {
  it("turns hooks on once for connected clients and leaves unconnected clients alone", () => {
    const home = temp(), markerPath = join(temp(), "auto-enabled.json");
    const options = { home, env: {}, launcher, markerPath };
    const firstRun = autoEnableAgentHooks(["claude"], options);
    expect(firstRun.map(item => [item.client, item.outcome])).toEqual([["claude", "enabled"], ["codex", "skipped"]]);
    expect(agentHookStatus("claude", options).installed).toHaveLength(3);
    expect(existsSync(join(home, ".codex", "hooks.json"))).toBe(false);

    // Codex connects later and gets its hooks then.
    expect(autoEnableAgentHooks(["claude", "codex"], options).map(item => item.outcome)).toEqual(["skipped", "enabled"]);
  });

  it("never turns hooks back on after the person turned them off", () => {
    const home = temp(), markerPath = join(temp(), "auto-enabled.json");
    const options = { home, env: {}, launcher, markerPath };
    autoEnableAgentHooks(["claude"], options);
    uninstallAgentHooks("claude", options);
    expect(autoEnableAgentHooks(["claude"], options)[0]!.outcome).toBe("skipped");
    expect(agentHookStatus("claude", options).installed).toEqual([]);
  });

  it("respects a choice made by hand before the client was ever connected", () => {
    const home = temp(), markerPath = join(temp(), "auto-enabled.json");
    recordHookChoice("codex", markerPath);
    expect(autoEnableAgentHooks(["codex"], { home, env: {}, launcher, markerPath })[1]!.outcome).toBe("skipped");
  });
});

describe("Windows hook commands", () => {
  const storeAlias = "C:\\Users\\Jo Doe\\AppData\\Local\\Microsoft\\WindowsApps\\code-butler.exe";
  const windowsEnv = { Path: "C:\\Windows\\system32;C:\\Users\\Jo Doe\\AppData\\Local\\Microsoft\\WindowsApps\\" };

  it("calls the Store alias by its bare name, which Git Bash, PowerShell and cmd all resolve", () => {
    for (const client of ["claude", "codex"] as const) {
      expect(hookHandler([storeAlias], "pre-tool-use", client, { platform: "win32", env: windowsEnv })).toEqual({ command: `code-butler.exe hooks run pre-tool-use --client ${client}` });
    }
  });

  it("runs a launcher that is not on PATH through PowerShell for Claude, and keeps backslashes away from Git Bash", () => {
    const legacyLauncher = ["C:\\Users\\Jo Doe\\AppData\\Local\\CodeButler\\node24\\node.exe", "C:\\Users\\Jo Doe\\AppData\\Local\\CodeButler\\node24\\node_modules\\code-butler\\dist\\cli.js"];
    const claudeHandler = hookHandler(legacyLauncher, "session-start", "claude", { platform: "win32", env: { Path: "C:\\Windows" } });
    expect(claudeHandler.shell).toBe("powershell");
    expect(claudeHandler.command).toBe(`& 'C:\\Users\\Jo Doe\\AppData\\Local\\CodeButler\\node24\\node.exe' 'C:\\Users\\Jo Doe\\AppData\\Local\\CodeButler\\node24\\node_modules\\code-butler\\dist\\cli.js' hooks run session-start --client claude`);
    // Codex picks the shell itself (PowerShell or cmd): a path without spaces works plainly in both.
    expect(hookHandler(["C:\\CB\\node.exe", "C:\\CB\\cli.js"], "session-start", "codex", { platform: "win32", env: {} })).toEqual({ command: "C:\\CB\\node.exe C:\\CB\\cli.js hooks run session-start --client codex" });
    expect(hookHandler(legacyLauncher, "session-start", "codex", { platform: "win32", env: {} }).command.startsWith("& '")).toBe(true);
  });

  it("repairs hooks an older build wrote with an unquoted Windows path, even after the one-time default", () => {
    const home = temp(), markerPath = join(temp(), "auto-enabled.json");
    mkdirSync(join(home, ".claude"));
    const brokenCommand = (event: string) => `${storeAlias.replace("Jo Doe", "jo")} hooks run ${event} --client claude`;
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ hooks: {
      SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: brokenCommand("session-start") }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: brokenCommand("pre-tool-use") }] }],
      PostToolUse: [{ matcher: "x", hooks: [{ type: "command", command: brokenCommand("post-tool-use") }] }]
    } }));
    recordHookChoice("claude", markerPath);
    const options = { home, env: windowsEnv, platform: "win32" as const, launcher: [storeAlias], markerPath };
    expect(agentHookStatus("claude", options).current).toBe(false);

    const repairRun = autoEnableAgentHooks([], options);
    expect(repairRun[0]!.outcome).toBe("repaired");
    const settings = readJson(join(home, ".claude", "settings.json"));
    expect(settings.hooks.PreToolUse.map((group: { hooks: Array<{ command: string }> }) => group.hooks[0]!.command)).toEqual(["code-butler.exe hooks run pre-tool-use --client claude"]);
    expect(agentHookStatus("claude", options).current).toBe(true);
    expect(autoEnableAgentHooks([], options)[0]!.outcome).toBe("skipped");
  });
});

describe("hooks from a build that watched fewer tools", () => {
  it("adds PowerShell to Claude's hook automatically and leaves Codex's trusted hook alone", () => {
    const home = temp(), markerPath = join(temp(), "auto-enabled.json"), settingsPath = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".claude"));
    const options = { home, env: {}, launcher, markerPath };
    installAgentHooks("claude", options);
    const olderSettings = readJson(settingsPath);
    expect(olderSettings.hooks.PreToolUse[0].matcher).toBe("Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell");
    olderSettings.hooks.PreToolUse[0].matcher = "Edit|Write|MultiEdit|NotebookEdit|Bash";
    writeFileSync(settingsPath, JSON.stringify(olderSettings));
    recordHookChoice("claude", markerPath);
    expect(agentHookStatus("claude", options).current).toBe(false);
    expect(autoEnableAgentHooks([], options)[0]!.outcome).toBe("repaired");
    expect(readJson(settingsPath).hooks.PreToolUse.map((group: { matcher: string }) => group.matcher)).toEqual(["Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell"]);
  });
});

describe("default-on conditions", () => {
  const outcome = (client: "claude" | "codex", extra: object) => ({ client, label: client, outcome: "already" as const, detail: "", ...extra });

  it("skips clients that are only registered in a leftover settings file", async () => {
    const home = temp(), markerPath = join(temp(), "auto-enabled.json");
    const results = await ensureDefaultAgentHooks([outcome("claude", { installed: false }), outcome("codex", { installed: true })], { home, env: {}, launcher, markerPath, serverStarts: async () => true });
    expect(results.map(item => item.hooks?.outcome)).toEqual(["skipped", "enabled"]);
  });

  it("turns nothing on while the installed code-butler command does not start, and tries again next time", async () => {
    const home = temp(), markerPath = join(temp(), "auto-enabled.json");
    const options = { home, env: {}, launcher, markerPath };
    const failing = await ensureDefaultAgentHooks([outcome("claude", { installed: true })], { ...options, serverStarts: async () => false });
    expect(failing[0]!.hooks?.outcome).toBe("skipped");
    const working = await ensureDefaultAgentHooks([outcome("claude", { installed: true })], { ...options, serverStarts: async () => true });
    expect(working[0]!.hooks?.outcome).toBe("enabled");
  });
});
