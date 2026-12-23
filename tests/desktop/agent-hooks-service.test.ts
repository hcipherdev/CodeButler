// Tests the ai.hooks.status and ai.hooks.set desktop actions in src/desktop/service.ts, which back the "Enforce memory and rules" switches, and the hooks-on-by-default step of ai.clients.ensure.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

const installedCommand = vi.hoisted(() => ({ value: ["/opt/code-butler/code-butler"] as string[] | undefined }));
const connectOutcomes = vi.hoisted(() => ({ value: [] as Array<{ client: "claude" | "codex"; label: string; outcome: string; detail: string; installed?: boolean }> }));
vi.mock("../../src/desktop/ai-clients.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../../src/desktop/ai-clients.js")>()),
  installedLauncherCommand: () => installedCommand.value,
  autoConnectAiClients: () => connectOutcomes.value,
  checkInstalledServer: async () => ({ ok: true })
}));
const { handleDesktopRequest } = await import("../../src/desktop/service.js");

const directories: string[] = [];
const temp = () => { const path = makeTempDir(); directories.push(path); return path; };
let claudeDir: string, codexDir: string;
beforeEach(() => {
  installedCommand.value = ["/opt/code-butler/code-butler"];
  claudeDir = temp(); codexDir = temp();
  vi.stubEnv("CLAUDE_CONFIG_DIR", claudeDir);
  vi.stubEnv("CODEX_HOME", codexDir);
  vi.stubEnv("CODE_BUTLER_HOME", temp()); // Each test starts with no recorded hook choices.
});
afterEach(() => { vi.unstubAllEnvs(); for (const path of directories.splice(0)) cleanupTempDir(path); });

type Summary = { client: string; enabled: boolean; current: boolean; notes: string[] };

describe("desktop agent hook switches", () => {
  it("reports both clients as off before anything is installed", async () => {
    const summaries = await handleDesktopRequest({ version: 1, action: "ai.hooks.status" }) as Summary[];
    expect(summaries.map(item => [item.client, item.enabled])).toEqual([["claude", false], ["codex", false]]);
  });

  it("turns Claude Code hooks on with the installed launcher and off again", async () => {
    const enabledSummary = await handleDesktopRequest({ version: 1, action: "ai.hooks.set", client: "claude", enabled: true }) as Summary;
    expect(enabledSummary).toMatchObject({ client: "claude", enabled: true, current: true });
    const settings = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
    // On Windows a launcher that is not on PATH is called through PowerShell.
    const launcherCall = process.platform === "win32" ? "& '/opt/code-butler/code-butler'" : "/opt/code-butler/code-butler";
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe(`${launcherCall} hooks run pre-tool-use --client claude`);

    const disabledSummary = await handleDesktopRequest({ version: 1, action: "ai.hooks.set", client: "claude", enabled: false }) as Summary;
    expect(disabledSummary.enabled).toBe(false);
  });

  it("tells the person to trust Codex hooks after turning them on", async () => {
    const codexSummary = await handleDesktopRequest({ version: 1, action: "ai.hooks.set", client: "codex", enabled: true }) as Summary;
    expect(codexSummary.enabled).toBe(true);
    expect(codexSummary.notes.join(" ")).toMatch(/trust/);
  });

  it("refuses to register a bundled engine path when the code-butler command is not installed", async () => {
    installedCommand.value = undefined;
    await expect(handleDesktopRequest({ version: 1, action: "ai.hooks.set", client: "claude", enabled: true })).rejects.toThrow(/not installed/);
  });
});

describe("automatic client setup", () => {
  it("turns rule checks on for connected clients but not for clients without a working connection", async () => {
    connectOutcomes.value = [
      { client: "claude", label: "Claude Code", outcome: "already", detail: "Connected for all projects.", installed: true },
      { client: "codex", label: "Codex", outcome: "skipped", detail: "Codex is not installed.", installed: false }
    ];
    const outcomes = await handleDesktopRequest({ version: 1, action: "ai.clients.ensure" }) as Array<{ client: string; hooks?: { outcome: string } }>;
    expect(outcomes.map(item => [item.client, item.hooks?.outcome])).toEqual([["claude", "enabled"], ["codex", "skipped"]]);

    // Turning the switch off is final, even across later automatic runs.
    await handleDesktopRequest({ version: 1, action: "ai.hooks.set", client: "claude", enabled: false });
    const later = await handleDesktopRequest({ version: 1, action: "ai.clients.ensure" }) as Array<{ client: string; hooks?: { outcome: string } }>;
    expect(later[0]!.hooks?.outcome).toBe("skipped");
    const summaries = await handleDesktopRequest({ version: 1, action: "ai.hooks.status" }) as Summary[];
    expect(summaries[0]!.enabled).toBe(false);
  });
});
