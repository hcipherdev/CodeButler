# Code Butler

**Project memory for coding agents.** Code Butler gives Claude Code, Codex, and
other MCP clients an evidence-backed memory of your project, so they can find
out *why* the code is the way it is before they change it.

[Website](https://codebutler.dev/) ·
[Download](https://codebutler.dev/#download) ·
[Documentation](https://hcipherdev.github.io/CodeButler/) ·
[npm](https://www.npmjs.com/package/code-butler)

Git tells an agent what changed. Code Butler helps it recover why it changed,
what was decided, and which constraints still apply. It builds that memory from
evidence already on your computer: Git history, Claude Code and Codex sessions,
and decisions you record. The memory stays in each repository's `.code-butler/`
folder, and agents reach it through MCP. It works offline and needs no API key.

## Why Code Butler

Every new agent session starts without the context of the last one. The
reasons behind your code are scattered across commits, chat logs, and notes,
and long `AGENTS.md` or `CLAUDE.md` files go stale. Code Butler turns that
scattered evidence into memory an agent can search before it edits.

Ask your agent things like:

- Why did this file change?
- Where were we before the last session ended?
- What constraints should I know before editing this area?
- Did we already reject another approach?

A representative answer:

```text
You: Use Code Butler to explain why src/cache.ts changed before you edit it.

Agent: I found:
- the commits that changed src/cache.ts
- the session where the cache invalidation bug was discussed
- a decision to invalidate cache entries after writes
- a rejected approach that tried time-based expiry only

Constraint: keep writes synchronous with cache invalidation so future reads
cannot observe stale data.
```

Answers come only from the evidence on your machine; Code Butler does not invent
project knowledge.

| Without Code Butler | What you get | What Code Butler adds |
| --- | --- | --- |
| Git history | What changed | Why it changed, linked to the discussion and decision behind it |
| Raw chat logs | Full conversation text | Project-scoped search, summaries, and MCP tools |
| `AGENTS.md` / `CLAUDE.md` as memory | Instructions agents read | Short, stable files that point agents to fresh memory |
| Manual notes | Human-written context | Evidence-backed decisions, constraints, and a generated project brief |

## Features

- **Memory from evidence you already have:** Git commits and changed files,
  Claude Code sessions, Codex sessions, conversation exports, and decisions you
  record. Saying `remember this decision: …` or `remember this constraint: …`
  in an agent session saves it, with no AI model involved.
- **Three memory layers:** temporary working context for "where were we?",
  candidate memories that still need evidence, and durable memories for
  decisions, constraints, bug fixes, and rejected approaches.
- **A project brief** in `.code-butler/project-summary.md` that agents read
  first. A daily check refreshes it when the project has changed, and your own
  notes in `.code-butler/project-summary-notes.md` are never overwritten.
- **MCP tools** for file history, recent activity, active context, and memory
  search. See the [full list](docs/mcp-setup.md#mcp-tools).
- **Rules agents follow:** global rules you write once for all your projects,
  and project rules that agents may propose but only you approve. See
  [global rules](docs/global-rules.md).
- **Rule checks for Claude Code and Codex:** each session starts with the
  project brief and your rules, and the agent has to read the rules that apply
  before it edits files, commits, runs tests, adds dependencies, or opens
  secrets. See [rule checks](#rule-checks).
- **Local search** with SQLite full-text search that puts the best matches
  first, plus optional hybrid semantic ranking through an embedding endpoint you
  configure. See [retrieval](docs/retrieval.md).
- **A desktop app** for macOS and Windows to add projects, browse and search
  memory, manage rules and rule checks, and connect your coding tools.
- **Optional end-to-end encrypted sync** of memory, global rules, and a
  project's `secrets/` folder between your computers (not yet independently
  audited).

## Install

**Desktop app (recommended).** Download it for macOS (Apple silicon) or Windows
10 and 11 from [codebutler.dev](https://codebutler.dev/#download). It includes
the `code-butler` command, the MCP server, the background watcher, and the
native helper for encrypted sync. It also connects Claude Code and Codex for you
and turns on [rule checks](#rule-checks).

**Command line only.** On macOS, Windows, or Linux, with
[Node.js](https://nodejs.org/) 24 or newer and Git:

```bash
npm install -g code-butler
code-butler --version
```

Run the same command again to update. Code Butler uses Node's built-in SQLite,
so older Node versions cannot run it. To build it yourself, see
[Build from source](#build-from-source).

## Get Started

### 1. Connect your coding agent

The desktop app does this for you. With the command line:

```bash
code-butler clients connect claude
code-butler clients connect codex
code-butler clients status   # checks registration and starts the server once
```

This registers one MCP server for each client. It serves whichever repository
the agent is working in, so you only do this once per computer. The same with
the clients' own commands:

```bash
claude mcp add --scope user code-butler -- code-butler mcp
codex mcp add code-butler -- code-butler mcp
```

To turn on [rule checks](#rule-checks) as well:

```bash
code-butler hooks install claude
code-butler hooks install codex   # then enter /hooks in Codex and trust them
```

For VS Code and other clients, see [Other MCP clients](#other-mcp-clients).

### 2. Set up a project

Choose **Add project** in the desktop app, or run this in the repository:

```bash
code-butler init
code-butler sync   # import existing commits and agent sessions now
```

`init` does the following:

- creates local memory in `.code-butler/`;
- writes the project brief `.code-butler/project-summary.md`;
- adds short instructions to `AGENTS.md` and `CLAUDE.md` that tell agents to
  consult Code Butler. Changed files are backed up first as
  `*.code-butler-backup-<timestamp>`;
- starts a background watcher that keeps memory current as you work.

Connecting an agent to a new repository does not set it up by itself. To allow
that on your computer, turn on **Settings → General → Automatically initialize
new projects** in the desktop app.

### 3. Ask your agent

Restart any agent sessions that were already open, then try:

```text
Use Code Butler's active context first. Where were we, and what should I do next?
```

```text
Use Code Butler to sync project memory, then tell me what changed recently and why.
```

```text
Use Code Butler to explain why src/cache.ts changed and what discussion led to it.
```

If something doesn't work, run `code-butler doctor`.

## Everyday Use

| To do this | Run |
| --- | --- |
| Import new commits and sessions now | `code-butler sync` |
| Check setup and memory health | `code-butler doctor` |
| See what each source has imported | `code-butler sources status` |
| Check the background watcher | `code-butler watch status` |
| See whether rule checks are on | `code-butler hooks status` |
| Save a decision, constraint, bug fix, or rejected approach | `code-butler memory remember --type constraint --text "…"` |
| Record a decision with its reason and evidence | `code-butler decision add --topic "…" --decision "…" --reason "…" --evidence commit:abc123` |
| Import a conversation export (`.md` or `.jsonl`) | `code-butler ingest conversation ./session.md` |
| Refresh the project brief | `code-butler project-summary refresh` |
| Check memory quality, then apply fixes | `code-butler memory audit`, then `code-butler memory audit --fix` |

**Project brief.** Without an AI model, Code Butler writes a local summary.
After you configure a provider, `code-butler project-summary refresh --force`
regenerates it and keeps a backup of the old one. Normal refreshes never
overwrite your manual edits.

**Background watcher.** `init` starts a watcher for that project. The desktop
app instead uses one watcher for all projects, which you can also install with
`code-butler watch install --global`. If the watcher cannot be installed,
everything still works through MCP and manual commands, or keep
`code-butler watch` running in a terminal. See
[background watching](docs/mcp-setup.md#global-background-watching).

**Keep agent files short.** `AGENTS.md` and `CLAUDE.md` should tell agents how
to consult Code Butler, not try to hold the project's memory themselves.

## Rule Checks

Agents can skip the instructions in `AGENTS.md` and `CLAUDE.md`. Rule checks use
the hooks built into Claude Code and Codex to make sure your rules are read:

- **At the start of a session**, the agent gets the project brief and the rules
  that always apply.
- **Before it edits files, commits, runs tests, adds dependencies, or opens
  secrets**, the agent has to read the rules that apply to that action. Until
  then the action is blocked, and the message tells the agent what to read.

They work only in projects set up with Code Butler; other repositories are not
affected. Apart from opening secrets, read-only commands are not blocked. The
checks confirm that the agent has read your rules, not that it follows them.
They can't see files written from inside a script, and they let the action
through if Code Butler isn't running.

The desktop app turns rule checks on once for each connected client. Codex runs
them only after you enter `/hooks` and trust the Code Butler hooks. To turn them
off, use **Settings → Coding tools** in the app, or run
`code-butler hooks uninstall claude` or `code-butler hooks uninstall codex`. Code
Butler won't turn them back on. See
[agent hooks](docs/mcp-setup.md#enforcing-the-flow-with-agent-hooks).

## Privacy and Local Data

- **Memory stays in your repository.** Each project's memory, settings, and
  imported conversations live in its `.code-butler/` folder. The generated
  `.code-butler/.gitignore` keeps everything there out of Git except
  `project-summary.md`, which you can choose to commit.
- **No model or network is needed** for syncing local sources, search,
  `remember this …` directives, manual decisions, or the MCP tools.
- **AI models are opt-in.** Code Butler sends redacted transcripts and diffs
  only to a provider you chose: a connection in the desktop app, a provider in a
  config file, or a local model server. An `OPENAI_API_KEY` that happens to be in
  your shell does not switch it on. To use the built-in default model, run
  `code-butler config remote-models on`.
- **Cloned settings need your approval.** Settings in a cloned repository's
  `.code-butler/` folder apply only after you approve them on your computer.
- **Never commit** `.code-butler/.env`, API keys, `memory.sqlite`, or imported
  conversation logs.

Details are in [privacy](docs/privacy.md).

## Encrypted Sync (Optional)

> **Status:** the cryptography and protocol have not been independently audited, and
> release testing (clean-device recovery, lost-device revocation, cross-platform
> pairing, backup restore) is still in progress. Local memory is the supported
> product; don't rely on sync as your only copy.

Encrypted sync carries a project's memory, your global rules, and, if you turn
it on, the project's `secrets/` folder between your computers. It runs on macOS
and Windows. Your agents and MCP tools keep running locally and keep working
offline.

- **Encrypted on your computer** before upload. The server stores ciphertext
  and a signed device registry. It still sees metadata such as opaque
  identifiers, object sizes, timing, and device labels.
- **Keys** travel between your computers with hybrid X25519 + ML-KEM-768 key
  delivery, and data is sealed with ChaCha20-Poly1305. Device signatures use
  classical Ed25519, so the system as a whole is not post-quantum secure.
- **Private keys stay out of JavaScript.** A native helper built from
  [`native/`](native/) keeps them in the macOS Keychain or Windows DPAPI.

**With the desktop app:** open **Account Center**, choose **Register**, and
follow the steps. Approve each additional computer from one that is already
approved. When the app sets up your vault on the hosted service, it stores an
encrypted recovery backup there. Keep your recovery code offline, and use
**Restore access** on a replacement computer.

**From the command line**, in the project you want to sync:

```bash
code-butler cloud login --email you@example.com
code-butler cloud init --recovery-file ./code-butler-recovery.json
code-butler cloud enable --new
code-butler cloud status
```

This writes an encrypted recovery file and prints a separate recovery code;
keep both somewhere safe and offline. For a self-hosted service, pass
`--server https://your-host` to `cloud login`.

<details>
<summary>Add a computer, resolve conflicts, and remove a device</summary>

On the new computer, sign in and request approval:

```bash
code-butler cloud login --email you@example.com
code-butler cloud device request
```

Compare the printed fingerprint, then approve it on a computer that is already
approved, in Account Center or with
`code-butler cloud device approve --fingerprint <fingerprint>`. Run
`code-butler cloud device complete` on the new computer until it reports
`enrolled`. Then, in a checkout of the same repository:

```bash
code-butler cloud projects
code-butler cloud enable --project PROJECT_UUID
```

Restart agent sessions that were already running. If two computers change
memory while offline, Code Butler merges what it can and pauses on real
conflicts. Resolve them with `code-butler cloud resolve --keep local` or
`--keep cloud`.

To remove a lost computer, run
`code-butler cloud device revoke --device DEVICE_ID`, which also rotates project
keys. To stop syncing a checkout, run `code-butler cloud disable`; local memory
stays on disk.

The 1.x beta cloud service has been retired. Register an account as above and
run `code-butler cloud enable --new` once per project to sync again.

</details>

More: [protocol and known limits](docs/encrypted-sync-protocol.md),
[`secrets/` folder sync](docs/secrets-sync.md). Report security issues as
described in [SECURITY.md](SECURITY.md).

## Other MCP Clients

Any MCP client can launch `code-butler mcp` over stdio. With no arguments, it
picks the Git repository the client is working in; add
`--project-root /absolute/path/to/project` to pin one repository. See
[how a connection chooses its project](docs/mcp-setup.md#how-a-connection-chooses-its-project).

**VS Code**, in `.vscode/mcp.json`:

```json
{
  "servers": {
    "code-butler": {
      "type": "stdio",
      "command": "code-butler",
      "args": ["mcp"]
    }
  }
}
```

**Codex**, edited by hand in `~/.codex/config.toml`:

```toml
[mcp_servers.code-butler]
command = "code-butler"      # "code-butler.cmd" on Windows
args = ["mcp"]
startup_timeout_sec = 120
```

**A source build** that you didn't install globally: use
`node /absolute/path/to/CodeButler/dist/cli.js mcp` as the command.

After you upgrade or rebuild Code Butler, restart open agent sessions. If an
older project config starts `dist/server.js` or `code-butler serve`, change it
to `code-butler mcp`.

## Build From Source

Local memory works on macOS, Windows, and Linux. Encrypted sync also needs the
native crypto helper, which needs a [Rust toolchain](https://rustup.rs/) on
macOS or Windows.

<details>
<summary>macOS and Linux</summary>

Install Node.js 24 or newer and Git. On macOS, `xcode-select --install` provides
Git and the compiler tools. With Homebrew or a version manager such as nvm,
`npm install -g` works without `sudo`; don't use `sudo` with npm.

```bash
git clone https://github.com/hcipherdev/CodeButler.git
cd CodeButler
npm ci
npm run package:crypto   # macOS, only for encrypted sync; needs Rust
npm pack
npm install -g "./code-butler-$(node -p 'require("./package.json").version').tgz"
code-butler --version
```

To update, run `git pull` and repeat the steps from `npm ci`.

</details>

<details>
<summary>Windows</summary>

Install Node.js 24 or newer from [nodejs.org](https://nodejs.org/) (keep "Add
to PATH" selected) and [Git for Windows](https://git-scm.com/download/win). For
encrypted sync, also install Rust from [rustup.rs](https://rustup.rs/) and let
it install the Visual Studio C++ Build Tools. Then open a **new** PowerShell
window:

```powershell
node --version   # must be v24 or newer
git clone https://github.com/hcipherdev/CodeButler.git
cd CodeButler
npm ci
npm run package:crypto   # only for encrypted sync; needs Rust
npm pack
$version = node -p "require('./package.json').version"
npm install -g ".\code-butler-$version.tgz"
code-butler --version
```

To update, run `git pull` and repeat the steps from `npm ci`.

- **"Running scripts is disabled":** use `npm.cmd` and `code-butler.cmd`, or
  run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
- **`code-butler` not found:** open a new PowerShell window and check that the
  folder printed by `npm prefix -g` is on your `PATH`.
- **Don't install into a Codex runtime folder** such as
  `AppData\Local\OpenAI\Codex\runtimes\...`. Codex can replace those folders
  during updates.

To keep Code Butler in its own user-local Node folder instead:

```powershell
$nodePrefix = "$env:LOCALAPPDATA\CodeButler\node24"
$env:PATH = "$nodePrefix;$env:PATH"

& "$nodePrefix\npm.cmd" ci
& ".\node_modules\.bin\tsc.cmd" -p tsconfig.build.json
& "$nodePrefix\npm.cmd" run package:crypto
& "$nodePrefix\npm.cmd" pack --ignore-scripts
$version = & "$nodePrefix\node.exe" -p "require('./package.json').version"
& "$nodePrefix\npm.cmd" install -g --prefix $nodePrefix ".\code-butler-$version.tgz"
```

If Codex can't find `code-butler.cmd`, give the server its own `PATH` in
`~/.codex/config.toml`:

```toml
[mcp_servers.code-butler.env]
PATH = 'C:\Users\you\AppData\Local\CodeButler\node24;C:\Windows\System32;C:\Windows;C:\Windows\System32\WindowsPowerShell\v1.0'
```

</details>

### Development

```bash
npm ci
npm run build              # compile to dist/
node dist/cli.js --help
npx tsx src/cli.ts --help  # run from TypeScript without building
npm run typecheck
npm test
```

## Documentation

- [Quick start](docs/quickstart.md): install, first project, and optional hybrid search
- [MCP setup](docs/mcp-setup.md): clients, project selection, background watching, and all MCP tools
- [Global rules](docs/global-rules.md): rules for every project, and project rules agents can propose
- [Retrieval](docs/retrieval.md): how search and ranking work
- [Operations](docs/operations.md): retention, promotion, review, backups, and sharing memory through Git
- [Privacy](docs/privacy.md): redaction, AI models, and repository settings
- [Architecture](docs/architecture.md): how the pieces fit together
- [Encrypted sync protocol](docs/encrypted-sync-protocol.md): what the server can and cannot see
- [`secrets/` folder sync](docs/secrets-sync.md): syncing a project's secrets between your computers

The same pages are on the [documentation site](https://hcipherdev.github.io/CodeButler/).

## Security and License

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).
Code Butler is licensed under the [Apache License 2.0](LICENSE).
