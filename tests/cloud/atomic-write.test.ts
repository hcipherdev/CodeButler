// Tests atomicWrite(), atomicJson() and replaceFile() in src/cloud/state.ts: retrying a file replacement Windows refuses for a moment, and leaving no temporary files behind.
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { atomicJson, atomicWrite, replaceFile } from "../../src/cloud/state.js";
import { cleanupTempDir, makeTempDir } from "../helpers/temp.js";

const refusal = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });

describe("atomic file replacement", () => {
  let directory: string;
  beforeEach(() => { directory = makeTempDir(); });
  afterEach(() => { cleanupTempDir(directory); });

  it.each(["EPERM", "EACCES", "EBUSY"])("retries on Windows while the target is refused with %s", code => {
    let attempts = 0;
    replaceFile("temporary", "target", { platform: "win32", rename: () => { attempts += 1; if (attempts < 3) throw refusal(code); } });
    expect(attempts).toBe(3);
  });

  it("gives up after about a second and reports Windows' own error", () => {
    const started = performance.now();
    expect(() => replaceFile("temporary", "target", { platform: "win32", rename: () => { throw refusal("EPERM"); } })).toThrow("EPERM");
    expect(performance.now() - started).toBeGreaterThan(900);
  });

  it.each([["darwin", "EPERM"], ["win32", "ENOENT"]] as const)("does not retry on %s for %s", (platform, code) => {
    let attempts = 0;
    expect(() => replaceFile("temporary", "target", { platform, rename: () => { attempts += 1; throw refusal(code); } })).toThrow(code);
    expect(attempts).toBe(1);
  });

  it("removes its temporary file when the replacement fails", () => {
    const blockedTarget = join(directory, "status.json");
    mkdirSync(join(blockedTarget, "in-the-way"), { recursive: true });
    expect(() => atomicWrite(blockedTarget, "{}")).toThrow();
    expect(readdirSync(directory)).toEqual(["status.json"]);
  });

  it.runIf(process.platform === "win32")("replaces a file that another program holds open for a moment", async () => {
    const target = join(directory, "status.json");
    writeFileSync(target, JSON.stringify({ pass: 1 }));
    const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$held = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', 'Read'); 'held'; Start-Sleep -Milliseconds 400; $held.Close()"],
    { env: { ...process.env, HELD_FILE: target }, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    const exited = new Promise(resolve => holder.once("exit", resolve));
    await new Promise<void>((resolve, reject) => {
      holder.stdout.once("data", () => resolve());
      holder.once("error", reject);
      holder.once("exit", () => reject(new Error("The file holder exited early.")));
    });
    atomicJson(target, { pass: 2 });
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ pass: 2 });
    expect(readdirSync(directory)).toEqual(["status.json"]);
    await exited;
  }, 30_000);
});
