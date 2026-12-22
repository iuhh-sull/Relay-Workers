# Relay Workers

**2.5.0 local candidate**　Review flagged lines in the local workbench. Inclusion applies only to the content you reviewed for this request. Reviewers keep read-only access. After an interrupted sync, run Sync workspace again. Unconfirmed files stay out of the merge. Undo preserves later edits and keeps the undone version in the copy across turns. Use Reapply on the local review screen to write it back. Back up the task data before switching versions. See [migration instructions](release/MIGRATION.md).

A trusted host can run `worker_run({folder:"D:/artwork",task:"Check the project"})` to import the specified folder and start in an isolated copy. Include provider when multiple sites are configured. Automatic whole-folder projects import additions and refresh unchanged copies before follow-ups. Conflicts and deletions preserve the working copy. Use `worker_continue({job_id})` to resume, or open the local CLI from the dashboard.

Version 2.5.0 includes `worker_run`, `worker_continue` and `worker_collect`. Extended automatic recovery is enabled by default. Opt in per workspace to merge conflict-free additions and edits into the local project.

[中文](README.md) | **English**

A local copy-isolation workbench and MCP server for Windows + WSL2.

When mixing open-source models, local gateways, or third-party OpenAI-compatible APIs with a coding workflow, telling an agent "only touch these two files" rarely holds for long. Relay Workers takes a simpler approach: **your real repo stays on Windows, and the agent only sees a filtered copy inside an isolated WSL2 container**. When it finishes, you inspect `changes.patch` and the execution log before deciding whether to apply anything.

![Relay Workers Workbench](docs/images/workbench-main-en.png)

## Why

- **Physical context scoping**: Hand over only the folders and files needed for the task. Smaller and open-source models stay on track much better when the rest of the monorepo is not there to distract them.
- **Isolated editing**: Workers read, edit, and run tests inside an isolated copy. Enable automatic merge per workspace to apply conflict-free changes.
- **Reusable project presets**: Pick a folder, assistant, provider, and permission level once via **Import workspace**, then reuse it to auto-start, ask before commands, or review every run.
- **Host-to-worker delegation**: Hook it into Codex CLI, Antigravity, or another MCP host so your main agent handles architecture and review while cheaper or local models run tests, refactors, docs, or second-opinion reviews in parallel.

## Delegate from the command line

In 2.5.0, a trusted agent can use MCP or run `node relay.mjs help` from the extracted folder. With a configured workspace, try `node relay.mjs run "Run the tests" --bundle demo`. Use the returned job ID with `wait` or `ask`. Jobs keep running after the command exits. The default answer preview is limited to 240 characters. Use `result` with the returned `reply` and `next_offset` for more detail. No browser is needed for these commands.

## Continue a job, branch from a copy, or start fresh

| Goal | Call | Files used |
|---|---|---|
| Continue with the same worker | `worker_continue({job_id})` | The existing copy. Authorized automatic sync still runs before follow-ups. |
| Start a separate job at the same point | `worker_run({inherit_from:job_id,task:"Review changes"})` | The source job’s current verified copy. Read-only access and file restrictions carry over. |
| Start from the current local project | `worker_run({bundle:"demo",task:"Review changes"})` | Local files within the workspace grant. |

If the inherited copy contains flagged lines, review them for the new job in the local workbench. You can skip a file for a whole project. An exact list must remain complete. If the source reply or files change during review, submit the job again.

Open a past reply to see its original changes. If you restored an earlier local file after sync, check for conflicts before collecting results. An inherited copy keeps an undone version out of automatic merges. Files with unconfirmed sync receipts stay on hold.

## Keep retrying after a disconnect

Choose continuous retries in the workbench or add `--retry continuous` to a run. For an existing job, use `node relay.mjs retry-mode JOB_ID continuous`. After the initial request, temporary failures trigger repeated rounds of five retries. Each attempt may incur charges. Use `node relay.mjs stop-retry JOB_ID` to stop the current retry cycle. The terminal stays open and any reply already in flight can finish. Existing site settings apply unless you override them.

### Direct connections and proxies in WSL

Check the result of the specific download inside your selected WSL distribution. A startup warning about a localhost proxy under NAT can appear even when local checks succeed. If you use a proxy, verify that the distribution can reach it and that it accepts the request. Relay does not switch to a direct connection when the proxy fails. Keep proxy credentials private.

When downloading a pinned CLI, wheel or Blender archive, Relay retries once if the connection resets before the response or a gateway returns 502, 503 or 504 without a retry delay. An interrupted body or a failed integrity check leaves the active image unchanged. Refresh the image list before starting a new build. Offline mode requires a verified cache.

## Run project tools directly

New workspaces with automatic command execution can run compatible Linux tools from the approved copy. Existing workspaces keep their permissions. Choose **All Allow** or use `preset:"all_allow"` on first import to enable subagents, public search, downloads from approved registries, GPU detection, rendering and persistent development. See [resources](release/COMPUTE.md), [tool images](release/IMAGES.md) and [GPU and rendering](release/RENDER.md).

## What It Includes

- **Steer a running task.** Type below the live terminal or schedule a message for the next reply. You can also open the same CLI session in a separate Windows console.
- **Continue with the same task ID.** Sync additions and clean updates while preserving local edits. Send a message to wake a saved session. If a tool receipt is missing, review the saved copy and continue without replaying old commands.

- **Local Workbench (EN / ZH)**: Workbench, Task Board, Schedule Queue, and Assistants views with offline Markdown/code rendering, session archiving, and trash management.
- **Local copy filtering & redaction**: Applies nested `.gitignore`, `.relayignore`, and `.relayprivacy` rules before launch and shows exact file counts, bytes, and SHA-256. Project copies support **Standard**, **Large project** (up to 10,000 files, 8 GiB per file, 16 GiB total), and **Custom** limits.
- **Kernel-level WSL2 isolation**: Runs the pinned Linux CLI inside WSL2 Ubuntu `amd64` with `systemd-run --user`, `bwrap`, Landlock, and `seccomp`. `/mnt/c`, `/run/WSL`, `/run/docker.sock`, and host credentials are not mounted. With per-command approval enabled, commands run as `argv` arrays (no `/bin/bash`), checked against `.rules` before prompting you to allow.
- **Native Codex commands** are enabled automatically for interactive tasks with direct execution permission. Codex manages `exec_command` and `write_stdin`. Writable copies use the official `apply_patch` engine through Relay’s permission checks. See **Task tools** for availability.
- **Live WebSocket terminal & capacity release**: The live terminal and saved snapshots follow the workbench theme. The terminal supports `/`, `/skills`, `$`, `/model`, and mid-run budget/idle adjustments. Answered sessions release provider concurrency slots immediately; idle terminals sleep after 10 minutes by default.
- **Direct providers & local gateways**: Works with direct OpenAI Responses endpoints (keys stored in Windows DPAPI, optional multi-site failover) and local loopback gateways (Ollama, LiteLLM, Bifrost, Magpie). Registered local Magpie instances can start automatically with Relay.
- **Host MCP & restricted clients**: Exposes 12 compact MCP tools by default via `relay-workers-v2` (set `RELAY_MCP_PROFILE=full` for all 40), plus `relay-restricted` for binding third-party clients to a single task or fixed copy.
- **Portable skills & encrypted memory**: Edit and export selected assistant instructions and `SKILL.md` files as plain JSON (without credentials). Local memories are stored in SQLite with AES-256-GCM encryption.

<details>
<summary>More screenshots (copy filter, local gateway setup, task board)</summary>

![New Task copy filter and scope review](docs/images/new-task-scope-en.png)

![Local loopback gateway (Magpie) registration](docs/images/local-gateway-setup-en.png)

![Task Board view](docs/images/board-en.png)

</details>

## Requirements

Runtime dependencies and frontend assets are pre-bundled. No `npm install` needed.

- **UI & task drafting**: Windows, PowerShell 7 (`pwsh.exe`), Node.js ≥ 24
- **Isolated sandbox execution**: WSL2 Ubuntu `amd64` (`systemd`, `bwrap`, `libseccomp2`, Python ≥ 3.11, kernel with Landlock ABI 3+)
- **Host MCP orchestration (optional)**: Codex CLI or any MCP-compatible client (e.g. Antigravity)

## Quick Start

### 1. Download and open the Workbench

Extract a trusted `Relay-Workers-2.5.0.zip` to an empty folder, keeping hidden directories such as `.agents`. Open `启动本目录新版.cmd` to preview the workbench. With Codex CLI and Ubuntu WSL2 ready, run `一键安装.cmd` for a fresh install. For 2.4.x or 2.3.1, save your tasks, exit the running workbench and related Codex processes, then run `一键升级.cmd`. Use `一键回退.cmd` from the same folder to roll back.

<details>
<summary>Optional: verify SHA256SUMS, unblock scripts, or launch from the extracted folder</summary>

```powershell
# Verify checksums
Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hash) { throw "Checksum mismatch: $file" }
}
# Unblock downloaded scripts if running .ps1 manually
Get-ChildItem -Recurse -File | Unblock-File
# Launch from this folder instead of an already-installed plugin cache
.\Open-Workbench.ps1 -Local
```

</details>

### 2. Add a provider or local gateway

Open **Settings → Providers & Limits → Register Site**:

- **Direct HTTPS provider**: Enter the base URL and default model, then run the generated `SetKey` command in PowerShell 7 so your key is entered in a local secure prompt and encrypted via Windows DPAPI.
- **Local loopback gateway (Magpie / Ollama / LiteLLM)**: Switch to **Local Loopback Gateway**, enter `http://127.0.0.1:<port>/v1` (one-click preset available for Magpie), choose **Placeholder Bearer** if no key is required, and save. See [LOCAL-GATEWAY.md](release/LOCAL-GATEWAY.md).

### 3. Set up the WSL2 sandbox & optional Host MCP

Skip to step 4 after a successful one-click install. For manual setup, use PowerShell 7 from the extracted root.

```powershell
# Optional: target a specific Ubuntu amd64 distro
# $env:RELAY_WSL_DISTRO = 'Ubuntu-24.04'
.\manage.ps1 -Action SetupSandbox -Groups base
.\manage.ps1 -Action Configure
```

To dispatch workers from Codex CLI over MCP:

```powershell
.\manage.ps1 -Action Install
.\manage.ps1 -Action Check
```

Restart your client to pick up `relay-workers-v2`. For upgrades from earlier versions, see [MIGRATION.md](release/MIGRATION.md).

### 4. Run a task

The main agent can delegate tasks and follow up within the approved scope. A file list supplied on first import limits the entire workspace. Later tasks can use a subset. Web search is off by default for new workspaces. Enable it for non-sensitive projects under **Project settings**. Existing tasks can opt in under **Task tools**.

In 2.3.1 or later, choose **Trust and import** under **Import workspace** or **Project settings** for a folder you have already reviewed. Future imports include `AGENTS.md`, `MEMORY.md`, rules and skills within the selected scope. Clear **Trust this workspace** to return to manual selection.

Click **Import workspace** on Home to pick a folder, assistant, provider, and permission preset, or click **New Task** to drag in a folder for a one-off copy. When the run finishes, inspect `changes.patch` and command receipts under **Changes & Tests**.

## Limits to Keep in Mind

- **API logging**: Whatever copy you approve is still sent to the model endpoint you chose, and that provider may log prompts and files. Keep keys, tokens, and unvetted secrets out of task copies.
- **Merges and billing**. Patches remain in the task library unless you enable conflict-free merging. Relay cannot read your upstream account balance or prevent providers from billing failed/cancelled streams.
- **Windows + WSL2 only**: Native macOS and Linux host backends are not supported yet.

## Local Data Paths

| Data | Default Location | Notes |
|---|---|---|
| Task DB, copies & encrypted memory | `D:\CodexWorkersV2` on new installs (fallback: `%LOCALAPPDATA%\CodexWorkersV2`) | Existing stores stay put; relocate via **Settings → Storage & WSL** |
| Credential vault | `%LOCALAPPDATA%\CodexWorkerVaultV2` | Per-user Windows DPAPI; does not move with task data |
| Legacy 1.1.0 data | `%LOCALAPPDATA%\CodexWorkers` | Kept separate from 2.x |

## Documentation (Chinese)

- [User Manual](release/docs/使用手册.md) · [Feature Overview](release/docs/功能说明.md) · [Release Notes](RELEASE-NOTES.md)
- [Sandbox & Isolation](release/SANDBOX.md) · [Local Gateways & Magpie](release/LOCAL-GATEWAY.md) · [Scheduling & Concurrency](release/SCHEDULING.md)
- [Local Memory](release/MEMORY.md) · [Extensions & Rules](release/EXTENSIONS.md) · [Troubleshooting](release/TROUBLESHOOTING.md)
- [Restricted Client](release/clients/README.md) · [Architecture](release/ARCHITECTURE.md) · [Module Maintenance](release/MAINTENANCE.md) · [Upgrade & Rollback](release/MIGRATION.md)

---

This project recognizes and supports the [LINUX DO Community](https://linux.do). Discussions and feedback are welcome.
