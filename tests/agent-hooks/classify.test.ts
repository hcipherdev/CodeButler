// Tests classifyToolCall(), isScratchOutput(), nativeShellPath(), patchPaths() and rulePaths() in src/agent-hooks/classify.ts and, through them, the lexers in src/agent-hooks/shell-lexer.ts: which rule actions and paths an agent tool call touches.
import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { classifyToolCall, isScratchOutput, isSecretPath, nativeShellPath, patchPaths, rulePaths } from "../../src/agent-hooks/classify.js";

// resolve() puts the drive letter in front on Windows, where these paths are C:\work\project and so on.
const projectRoot = resolve("/work/project");
const guard = { projectRoot, rulesDir: "/Users/you/.config/code-butler/global-rules/.code-butler/rules" };
const bash = (command: string) => classifyToolCall("Bash", { command }, projectRoot, guard);

describe("file tools", () => {
  it("treats Claude Edit and Write as write_file on an absolute path", () => {
    const editEffect = classifyToolCall("Edit", { file_path: "/work/project/src/cli.ts", old_string: "a", new_string: "b" }, projectRoot, guard);
    expect(editEffect).toEqual({ actions: ["write_file"], paths: [resolve(projectRoot, "src/cli.ts")] });
  });

  it("adds create_doc for a new Markdown file and read_secrets for a secrets path", () => {
    const newDocEffect = classifyToolCall("Write", { file_path: "/work/project/docs/never-existed-guide.md", content: "x" }, projectRoot, guard);
    expect(newDocEffect.actions).toEqual(["write_file", "create_doc"]);
    const secretEffect = classifyToolCall("Write", { file_path: "/work/project/secrets/.env", content: "x" }, projectRoot, guard);
    expect(secretEffect.actions).toContain("read_secrets");
  });

  it("reads the files a Codex apply_patch changes", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: docs/new-page.md\n+hello\n*** End Patch";
    expect(patchPaths(patch)).toEqual({ paths: ["src/a.ts", "docs/new-page.md"], added: ["docs/new-page.md"] });
    const patchEffect = classifyToolCall("apply_patch", { command: patch }, projectRoot, guard);
    expect(patchEffect.actions).toEqual(["write_file", "create_doc"]);
    expect(patchEffect.paths).toEqual([resolve(projectRoot, "src/a.ts"), resolve(projectRoot, "docs/new-page.md")]);
  });

  it("blocks edits to Butler data and to global rule files", () => {
    expect(classifyToolCall("Edit", { file_path: "/work/project/.code-butler/project-summary.md" }, projectRoot, guard).protected).toMatch(/\.code-butler/);
    expect(classifyToolCall("Write", { file_path: `${guard.rulesDir}/my-rule.md` }, projectRoot, guard).protected).toMatch(/user's approval/);
  });
});

describe("shell commands", () => {
  it("ignores read-only commands", () => {
    expect(bash("git status && ls -la src | head -5 2>/dev/null")).toEqual({ actions: [], paths: [] });
    expect(bash("npm install")).toEqual({ actions: [], paths: [] });
  });

  it("recognises commits, dependency changes and test runs", () => {
    expect(bash("git -C repo commit -m 'fix: x'").actions).toEqual(["commit"]);
    expect(bash("npm install zod").actions).toEqual(["add_dependency"]);
    expect(bash("pip install -r requirements.txt").actions).toEqual([]);
    expect(bash("python -m pip install requests").actions).toEqual(["add_dependency"]);
    expect(bash("npx vitest run tests/rules.test.ts").actions).toEqual(["run_tests"]);
    expect(bash("CI=1 npm run test:migrations").actions).toEqual(["run_tests"]);
    expect(bash("cargo test -p butler-crypto").actions).toEqual(["run_tests"]);
  });

  it("finds files written by redirects, tee and sed -i but not descriptor redirects", () => {
    const redirectEffect = bash("echo hi > notes/out.txt 2>&1");
    expect(redirectEffect.actions).toEqual(["write_file"]);
    expect(redirectEffect.paths).toEqual([resolve(projectRoot, "notes/out.txt")]);
    expect(bash("sed -i '' 's/a/b/' src/x.ts").paths).toEqual([resolve(projectRoot, "src/x.ts")]);
    expect(bash("printf x | tee -a log.txt").paths).toEqual([resolve(projectRoot, "log.txt")]);
  });

  it("treats logs and output in a temp directory outside the project as scratch, not project writes", () => {
    const loggedTestRun = bash("npm test > /tmp/butler-run/test.log 2>&1");
    expect(loggedTestRun).toEqual({ actions: ["run_tests"], paths: [] });
    if (process.platform !== "win32") expect(bash("npm test 2>&1 | tee /private/tmp/claude-501/scratchpad/test.log")).toEqual({ actions: ["run_tests"], paths: [] });
    expect(bash(`node build.mjs > "${resolve(tmpdir(), "build.log")}"`)).toEqual({ actions: [], paths: [] });
    const mixedWrites = bash("npm test > /tmp/test.log; echo done > notes/status.txt");
    expect(mixedWrites.actions).toEqual(["run_tests", "write_file"]);
    expect(mixedWrites.paths).toEqual([resolve(projectRoot, "notes/status.txt")]);
  });

  it("still checks writes inside a project that lives in a temp directory, and secret files written to temp", () => {
    const tempProjectRoot = resolve(tmpdir(), "butler-temp-project");
    const tempProjectGuard = { projectRoot: tempProjectRoot, rulesDir: guard.rulesDir };
    const tempProjectWrite = classifyToolCall("Bash", { command: "echo hi > notes/out.txt" }, tempProjectRoot, tempProjectGuard);
    expect(tempProjectWrite).toEqual({ actions: ["write_file"], paths: [resolve(tempProjectRoot, "notes/out.txt")] });
    const secretInTemp = bash("echo TOKEN=x > /tmp/.env");
    expect(secretInTemp.actions).toEqual(["write_file", "read_secrets"]);
    expect(secretInTemp.paths).toEqual([resolve(nativeShellPath("/tmp/.env"))]);
  });

  it("does not read heredoc bodies as commands", () => {
    const heredocEffect = bash("cat > msg.txt <<'EOF'\ngit commit -m nope\nnpm install left-pad\nEOF\necho done");
    expect(heredocEffect.actions).toEqual(["write_file"]);
    expect(heredocEffect.paths).toEqual([resolve(projectRoot, "msg.txt")]);
  });

  it("flags secret reads and blocks sqlite3 on Butler's database", () => {
    expect(bash("cat secrets/.env").actions).toEqual(["read_secrets"]);
    expect(bash("sqlite3 .code-butler/memory.sqlite 'select 1'").protected).toMatch(/SQLite/);
  });
});

describe("helpers", () => {
  it("matches secret files but not example env files", () => {
    expect(isSecretPath("config/.env.production")).toBe(true);
    expect(isSecretPath(".env.example")).toBe(false);
    expect(isSecretPath("certs/server.pem")).toBe(true);
  });

  it("recognizes scratch output by temp directory, in both macOS forms and from TMPDIR", () => {
    expect(isScratchOutput(resolve(tmpdir(), "run.log"), projectRoot)).toBe(true);
    if (process.platform !== "win32") for (const path of ["/tmp/run.log", "/private/tmp/run.log"]) expect(isScratchOutput(path, projectRoot)).toBe(true);
    expect(isScratchOutput("/scratch/agent/run.log", projectRoot, { TMPDIR: "/scratch/agent" })).toBe(true);
    expect(isScratchOutput("/work/other/run.log", projectRoot)).toBe(false);
    expect(isScratchOutput(resolve(tmpdir(), "server.pem"), projectRoot)).toBe(false);
  });

  it("makes project paths relative for rule matching", () => {
    expect(rulePaths(["/work/project/src/a.ts", "/elsewhere/b.ts"], projectRoot)).toEqual(["src/a.ts", "/elsewhere/b.ts"]);
  });
});

describe("commands behind wrappers, keywords and other shells", () => {
  it.each([
    ["timeout -k 5 60 npm test", "run_tests"], ["env -i CI=1 npm test", "run_tests"], ["nice -n 5 npm test", "run_tests"],
    ["bash -lc 'npm test'", "run_tests"], ["for i in 1 2; do npm test; done", "run_tests"], ["case $x in a) npm test;; esac", "run_tests"],
    ["npm --prefix packages/a test", "run_tests"], ["uv run --with coverage pytest", "run_tests"],
    ["sudo -u me git commit -m x", "commit"], ["if true; then git commit -m x; fi", "commit"], ["{ git commit -m x; }", "commit"],
    ['echo "$(git commit -m x)"', "commit"], ["echo `git commit -m x`", "commit"], ["cat <<E | head\nfoo's (bar\nE\ngit commit -m x", "commit"],
    ["git ls-files | xargs rm", "write_file"]
  ])("%s", (command, expectedAction) => {
    expect(bash(command).actions).toEqual([expectedAction]);
  });

  it.each([
    ["git checkout -- src/a.ts", "src/a.ts"], ["git -C packages restore a.ts", "packages/a.ts"], ["git mv a.ts b.ts", "a.ts b.ts"], ["git rm a.ts", "a.ts"],
    ["perl -pi -e 's/a/b/' src/a.ts", "src/a.ts"], ["dd if=/dev/zero of=src/a.bin bs=1", "src/a.bin"], ["ls &> out.log", "out.log"],
    ["find src -name '*.tmp' -delete", "src"]
  ])("%s writes %s", (command, expectedPaths) => {
    expect(bash(command)).toEqual({ actions: ["write_file"], paths: expectedPaths.split(" ").map(path => resolve(projectRoot, path)) });
  });

  it.each([
    "git checkout main", "git restore --staged a.ts", "git rm --cached a.ts", "command -v npm", "echo 'git commit'", "grep -rn 'npm test' src", "perl -ne print a.ts",
    "[[ 3 > 2 ]] && ls", "echo $((1 > 2))", "diff <(git show a) <(cat b)", "ls | xargs grep foo", "ls >&2", 'echo "unterminated', "echo $(unterminated"
  ])("lets %s through", command => {
    expect(bash(command)).toEqual({ actions: [], paths: [] });
  });
});

describe("where a script writes", () => {
  it.each([
    "cd /tmp/scratch && cp -R x .", "cd /tmp/scratch && mkdir out && echo > out/a.log", 'S=/tmp/scratch; echo hi > "$S/a.log"', "tee /tmp/a.log < src/a.ts"
  ])("treats %s as scratch output", command => {
    expect(bash(command)).toEqual({ actions: [], paths: [] });
  });

  it("follows cd, and leaves a subshell's directory behind", () => {
    expect(bash("cd src && echo hi > a.ts").paths).toEqual([resolve(projectRoot, "src/a.ts")]);
    expect(bash("(cd /tmp/scratch && touch a.ts); touch b.ts").paths).toEqual([resolve(projectRoot, "b.ts")]);
    expect(bash("cd .code-butler && rm config.json").protected).toBeDefined();
    expect(bash("cd .code-butler && sqlite3 memory.sqlite .tables").protected).toBeDefined();
  });

  it("names the project root as a dot, never as an empty path", () => {
    expect(rulePaths([projectRoot], projectRoot)).toEqual(["."]);
  });

  it("still sees a secret read through <", () => {
    expect(bash("wc -l < .env").actions).toEqual(["read_secrets"]);
  });
});

describe("Windows shells", () => {
  const powershell = (command: string) => classifyToolCall("PowerShell", { command }, projectRoot, guard);

  it.each([
    ["npm test", "run_tests"], ["$env:CI='1'; npm test", "run_tests"], ["$log = npm test", "run_tests"], ["& 'C:\\Program Files\\nodejs\\npm.cmd' test", "run_tests"],
    ['cmd /c "npm test"', "run_tests"], ["if (Test-Path a) { git commit -m x }", "commit"], ["git commit -m @'\nfix: it's (x\n'@", "commit"], ["Get-ChildItem *.log | Remove-Item", "write_file"]
  ])("%s", (command, expectedAction) => {
    expect(powershell(command).actions).toEqual([expectedAction]);
  });

  it.each([
    ["Set-Content -Path src/a.ts -Value 'x > y'", "src/a.ts"], ["'x' | Out-File src/a.ts -Encoding utf8", "src/a.ts"], ["rm -r -fo src", "src"], ["ri a.ts, b.ts", "a.ts b.ts"],
    ["New-Item -ItemType File -Path src -Name a.ts", "src/a.ts"], ["Copy-Item a.ts src/b.ts", "src/b.ts"], ["echo hi > src/a.ts", "src/a.ts"]
  ])("%s writes %s", (command, expectedPaths) => {
    expect(powershell(command)).toEqual({ actions: ["write_file"], paths: expectedPaths.split(" ").map(path => resolve(projectRoot, path)) });
  });

  it("lets read-only PowerShell through and guards Butler's files", () => {
    for (const command of ["git status", "Get-Content a.ts", "Get-ChildItem | Where-Object { $_.Length -gt 3 }", "Get-Process > $null", "ls | Out-Null"]) expect(powershell(command)).toEqual({ actions: [], paths: [] });
    expect(powershell("Remove-Item .code-butler/config.json").protected).toBeDefined();
  });

  it("reads Codex commands as PowerShell when the hook says so", () => {
    expect(classifyToolCall("Bash", { command: "Set-Content src/a.ts x" }, projectRoot, { ...guard, shell: "powershell" }).actions).toEqual(["write_file"]);
  });

  it("maps Git Bash drive and temp paths to the ones Windows uses", () => {
    expect(nativeShellPath("/c/work/a.ts", "win32")).toBe("C:\\work\\a.ts");
    expect(nativeShellPath("/mnt/d/a.ts", "win32")).toBe("D:\\a.ts");
    expect(nativeShellPath("/tmp/a.log", "win32")).not.toBe("/tmp/a.log");
    expect(nativeShellPath("/code/a.ts", "win32")).toBe("/code/a.ts");
    expect(nativeShellPath("/c/work/a.ts", "darwin")).toBe("/c/work/a.ts");
  });
});
