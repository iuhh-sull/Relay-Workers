# Relay Workers

[中文](README.md) | **English**

A local copy-isolation workbench, CLI, and MCP server for Windows + WSL2.

When mixing open-source models, local gateways, or third-party OpenAI-compatible APIs into a real codebase, telling an agent "only touch these two files" rarely holds past a few tool calls. Relay Workers takes a direct approach: **your real repo stays on Windows, and the agent only works on a filtered copy inside an isolated WSL2 container**. Changes stay in the task store by default so you can inspect `changes.patch` first; if you opt into automatic merging for a workspace, only conflict-free edits write back and any batch can be undone.

![Relay Workers Workbench](docs/images/workbench-main-en.png)

## Why

- **Physical context scoping**: Hand over only the folders or file list needed for the task. Smaller and open-source models stay on track much better when the rest of the monorepo is not there to distract them.
- **Safe edits & recoverable merges**: Workers read, edit, and run tests inside an isolated copy. Results stay in the review area by default; workspace-level auto-merge applies only conflict-free changes and supports batch undo without clobbering later local edits.
- **Reusable project presets**: Pick a folder, assistant, provider, and permission level once via **Import workspace**, then reuse it across runs. Flagged sensitive lines pause for local review before anything is sent.
- **Host-to-worker delegation**: Hook it into Codex CLI, Antigravity, or scripts via MCP or `relay.mjs` so your primary agent handles architecture and review while cheaper or local models run tests, refactors, docs, or second opinions in parallel.

## What It Includes

- **Local Workbench (EN / ZH)**: Workbench, Task Board, Schedule Queue (with visual dependency DAG), and Assistants views with offline Markdown/code rendering, session archiving/trash, import tree, live change preview, interactive 3-way / per-hunk conflict merge, built-in Doctor diagnostics, and Dry-Run disk cleanup.
- **Copy filtering, sync & inheritance**: Applies nested `.gitignore`, `.relayignore`, and `.relayprivacy` (including controlled Shannon-entropy secret checks on security-adjacent assignments) before launch with exact file counts, bytes, and SHA-256, supporting Standard and Large project tiers (up to 10,000 files, 8 GiB per file, 16 GiB total). **Sync workspace** imports new files and refreshes untouched ones while keeping local conflicts intact; `inherit_from` branches a new job from an existing verified copy while preserving read-only and file-scope limits.
- **Kernel-level WSL2 isolation & tool images**: Runs the image-pinned Linux CLI inside WSL2 Ubuntu `amd64` with `systemd-run --user`, `bwrap`, Landlock, and `seccomp`. `/mnt/c`, `/run/WSL`, `/run/docker.sock`, and host credentials are not mounted. With per-command approval enabled, commands run as `argv` arrays (no `/bin/bash`) checked against `.rules`.
- **Four workspace presets**: **Read-Only Review**, **Standard Dev**, **High-Autonomy Dev**, and **All Allow** (`preset:"all_allow"`), configuring workspace CLI tools, allowlisted package downloads, public search, native subagents, GPU/Cycles rendering, and persistent dev in one place. See [COMPUTE.md](release/COMPUTE.md), [IMAGES.md](release/IMAGES.md), and [RENDER.md](release/RENDER.md).
- **Live WebSocket terminal & native Codex exec**: Follows the workbench theme, supports `/`, `/skills`, `$`, `/model`, mid-run steering below the terminal, and opening the same session in a native Windows console. Direct-exec interactive tasks automatically enable native `exec_command`, `write_stdin`, and official `apply_patch`. Answered sessions release provider concurrency immediately; idle terminals sleep after 10 minutes by default.
- **Host MCP & CLI**: Exposes 12 compact MCP tools with standard `ToolAnnotations` via `relay-workers-v2` (`worker_run`, `worker_continue`, `worker_collect`, plus read-only `relay://job/{job_id}/result` & `/patch` resources; set `RELAY_MCP_PROFILE=full` for all 40), and `relay-restricted` for locked-down third-party clients. Prefer scripting? Run `relay.cmd` / `node relay.mjs` directly from the extracted folder, including `disk`, `prune`, and `doctor` (JSON output, no browser needed).
- **Direct providers, local gateways, continuous retries & zero interactive token cutoffs**: Works with direct OpenAI Responses endpoints (keys stored in Windows DPAPI, optional multi-site failover) and local gateways (Ollama, LiteLLM, Bifrost, Magpie; registered local Magpie can auto-start with Relay). Enable continuous retry mode (`--retry continuous`, rounds of 5 retries) for flaky relays and stop it anytime with `stop-retry` without closing the terminal. Supports reminder-only token budgets up to 1B for interactive tasks with non-cached token & cache-hit ratio visibility (never hard-cutting interactive runs; background SDK tasks still honor hard budgets), plus semantic stuck detection that soft-pauses repeat-error / ping-pong / no-op loops with full state preserved.
- **Portable skills & encrypted memory**: Edit and export selected assistant instructions and `SKILL.md` files as plain JSON (no credentials). Local memories are stored in SQLite with AES-256-GCM encryption.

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

### 1. Download and install

Download [Relay-Workers-2.7.0.zip](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.7.0/Relay-Workers-2.7.0.zip) and [SHA256SUMS](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.7.0/SHA256SUMS). Verify the checksum, then extract the entire archive into an empty folder. Keep hidden directories such as `.agents`. See the [v2.7.0 release](https://github.com/iuhh-sull/Relay-Workers/releases/tag/v2.7.0) for upgrade instructions.

- **Preview the UI first**: double-click `启动本目录新版.cmd`
- **Fresh install** (with Codex CLI and Ubuntu WSL2 ready): double-click `一键安装.cmd` to verify the base image, register the plugin, and open the Workbench
- **Upgrade from 2.6.0 / 2.5.0 / 2.4.x / 2.3.1**: save tasks, close the old Workbench daemon and Codex windows, then run `一键升级.cmd` (`一键回退.cmd` rolls back; see [MIGRATION.md](release/MIGRATION.md))

<details>
<summary>Optional: verify SHA256SUMS or run manual sandbox/MCP setup</summary>

```powershell
# Verify checksums
Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hash) { throw "Checksum mismatch: $file" }
}
# Unblock downloaded scripts if running .ps1 manually
Get-ChildItem -Recurse -File | Unblock-File

# Manual WSL2 sandbox & Codex MCP setup (already handled by 一键安装.cmd)
# $env:RELAY_WSL_DISTRO = 'Ubuntu-24.04'
.\manage.ps1 -Action SetupSandbox -Groups base
.\manage.ps1 -Action Configure
# Optional: sync Antigravity skills only (never touches mcp_config.json)
.\manage.ps1 -Action Install -SyncAntigravity
.\manage.ps1 -Action Check
```

</details>

### 2. Add a provider or local gateway

Open **Settings → Providers & Limits → Register Site**:

- **Direct HTTPS provider**: Enter the base URL and default model, then run the generated `SetKey` command in PowerShell 7 so your key is entered in a local secure prompt and encrypted via Windows DPAPI.
- **Local loopback gateway (Magpie / Ollama / LiteLLM)**: Switch to **Local Loopback Gateway**, enter `http://127.0.0.1:<port>/v1` (one-click preset for Magpie), choose **Placeholder Bearer** if no key is required, and save. See [LOCAL-GATEWAY.md](release/LOCAL-GATEWAY.md).

### 3. Run a task

- **Workbench**: Click **Import workspace** on Home to pick a folder, assistant, provider, and preset (check **Trust and import** on reviewed repos to auto-include project docs and skills).
- **Host MCP**: Point your primary agent at a folder and goal (`worker_run` / `worker_continue` / `worker_collect`).
- **Host CLI**:

```powershell
$job = .\relay.cmd run "Run the tests" --bundle demo | ConvertFrom-Json
.\relay.cmd wait $job.job_id
.\relay.cmd ask $job.job_id "Fix the first failing test"
.\relay.cmd collect $job.job_id

# Environment diagnostics, disk breakdown & safe pruning (Dry-Run by default)
.\relay.cmd doctor
.\relay.cmd disk
.\relay.cmd prune
```

## Limits to Keep in Mind

- **An offline sandbox does not stop API logging**: Whatever copy you approve is still sent to the model endpoint you chose, and that provider may log prompts and files. Keep keys, tokens, and unvetted secrets out of task copies.
- **Merges and billing**: Patches stay in the task library unless you enable conflict-free merging. Relay cannot read your upstream account balance or prevent providers from billing retried, failed, or cancelled requests.
- **Windows + WSL2 only**: Native macOS and Linux host backends are not supported yet.

## Local Data Paths

| Data | Default Location | Notes |
|---|---|---|
| Task DB, copies & encrypted memory | `D:\CodexWorkersV2` on new installs (fallback: `%LOCALAPPDATA%\CodexWorkersV2`) | Existing stores stay put; relocate via **Settings → Storage & WSL** |
| Credential vault | `%LOCALAPPDATA%\CodexWorkerVaultV2` | Per-user Windows DPAPI; does not move with task data |
| Legacy 1.1.0 data | `%LOCALAPPDATA%\CodexWorkers` | Kept separate from 2.x |

## Documentation (Chinese)

- [User Manual](release/docs/使用手册.md) · [Feature Overview](release/docs/功能说明.md) · [Release Notes](RELEASE-NOTES.md) · [Package Guide](release/README.md)
- [Sandbox & Isolation](release/SANDBOX.md) · [Compute & Presets](release/COMPUTE.md) · [Tool Images](release/IMAGES.md) · [GPU & Rendering](release/RENDER.md)
- [Local Gateways & Magpie](release/LOCAL-GATEWAY.md) · [Scheduling & Concurrency](release/SCHEDULING.md) · [Local Memory](release/MEMORY.md) · [Extensions & Rules](release/EXTENSIONS.md)
- [Troubleshooting](release/TROUBLESHOOTING.md) · [Restricted Client](release/clients/README.md) · [Architecture](release/ARCHITECTURE.md) · [Module Maintenance](release/MAINTENANCE.md) · [Upgrade & Rollback](release/MIGRATION.md)

---

This project recognizes and supports the [LINUX DO Community](https://linux.do). Discussions and feedback are welcome.
