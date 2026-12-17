# Relay Workers 2.0.4

[中文](README.md) | **English**

Hand off vetted text or isolated file copies to external coding assistants while keeping your original repository under your own control. Workers run inside an isolated workspace to read files, edit code, run tests, or perform public searches—and every launch, permission escalation, and export requires your explicit confirmation.

**Decide what is safe to leave your machine first.** Once a task starts, approved inputs are sent to the selected model endpoint, which may retain prompts, file contents, command outputs, and conversation traces. Even when the sandbox container has no network access, model API requests still go out, so never include private keys, session tokens, or unvetted directories.

## What It Does Not Do

Version 2.0.4 enforces a few hard boundaries up front:

- **No automatic merges.** Downloaded copies and `changes.patch` stay in the review area. Relay never writes back to your original repository or executes returned test scripts on your host.
- **No billing or balance management.** Relay cannot read your real upstream account balance, nor can it guarantee that 503s, dropped streams, or cancelled requests won't be billed by the provider.
- **No silent escalation or provider switching.** External assistants and MCP clients cannot self-approve permissions, enable web search, or switch providers. Direct multi-provider failover only runs within the fallback list you explicitly approved before launch.
- **No third-party gateway management.** When connecting to local gateways such as Magpie, LiteLLM, or Ollama, Relay only talks to the explicit loopback address you confirm. It does not spawn gateway processes, edit their configs, or scan local ports.
- **No bundled offline demo.** The release package removes earlier demo entry points and ships only the three formal interfaces: the Workbench, Host MCP, and Restricted Client.

## Key Features

### 4+1 Workbench & Offline Rendering

The left navigation provides four views: **Workbench**, **Task Board**, **Schedule Queue**, and **Assistants**. Inside a session, four workspace tabs (**Chat**, **Changes & Tests**, **Terminal**, and **Run & Recovery**) pair with the right-hand **Task Settings** drawer and **Status** panel. The Workbench supports one-click Chinese/English UI switching and full lifecycle management for finished sessions (archive, unarchive, move to trash, restore, and permanent deletion). Markdown, tables, code blocks, and links render completely offline with no external image loads. The terminal streams over same-origin WebSocket, switches to read-only on disconnect, and never replays unconfirmed keystrokes.

### WSL2 Isolated Sandbox & Per-Command Approval

Interactive tasks run the pinned official Linux CLI `0.177.4` inside WSL2 Ubuntu `amd64`, isolated with `systemd-run --user`, `bwrap`, Landlock ABI 3+, and `libseccomp2`. Inside the container, `/mnt/c`, `/run/WSL`, `/run/docker.sock`, and host credentials are not visible. Three resource tiers (2 / 4 / 8 GiB) are supported, along with optional private loopback testing inside the sandbox (requires Landlock ABI 4+). When per-command approval is enabled, `run` accepts an `argv` array instead of invoking `/bin/bash`, validates `.rules` locally via `codex execpolicy check`, and sends unmatched commands over a `UNIX SEQPACKET` channel for your click-to-allow decision.

### Host MCP & Restricted Clients

The host MCP server `relay-workers-v2` exposes 9 compact tools by default (`worker_discover`, `worker_spawn`, `worker_wait`, `worker_inspect`, `worker_message`, `worker_control`, `worker_panel`, `worker_admin`, `worker_memory`). Setting `RELAY_MCP_PROFILE=full` and restarting switches back to all 35 standalone tools. Third-party clients can attach via `relay-restricted` to a single existing job or bind to a fixed copy and single provider/model using `--bundle` and `--copy read|write|exec`, without changing materials, enabling search, or switching providers.

### Local Loopback Gateways & Direct Failover

Supports local OpenAI Responses streaming gateways already running on your machine—including Magpie (default `http://127.0.0.1:3425/v1`), LiteLLM, Bifrost, and Ollama—with a clear distinction between flexible routing and strict single-destination reminders, using either a placeholder Bearer token or Windows DPAPI credentials. Marking a site as an upstream aggregator defaults to at most 1 extra retry and isolates 429, 503, and stream-drop cooldowns per model. For direct providers, you can opt into automatic failover across 1–7 backup direct sites (aggregators and strict-destination sites are excluded).

### Encrypted Memory, Project Instructions & Data Relocation

Task, assistant, and project memories are stored in SQLite with AES-256-GCM encryption and a host HMAC rather than plaintext. Project instruction extensions (each `.md` ≤ 32 KiB; up to 16 per task, ≤ 64 KiB total) are registered, enabled, approved by you, and assembled with HMAC-SHA-256 receipts. Task databases, copies, and monitoring records can be relocated to a new empty directory via **Settings → Storage & WSL**.

![Workbench main view (English UI) with isolated Python security review](docs/images/workbench-main-en.png)

![New Task copy filter, PII redaction, and scope review (English UI)](docs/images/new-task-scope-en.png)

![Local loopback gateway (Magpie) registration form (English UI)](docs/images/local-gateway-setup-en.png)

![Task Board view (English UI)](docs/images/board-en.png)

## Prerequisites

Frontend assets and runtime dependencies are bundled in the release archive—no `npm install` is needed.

| Mode | Windows Host Requirements | Additional Requirements |
|---|---|---|
| Inspect Workbench & draft tasks | Windows, PowerShell 7 (`pwsh.exe`), Node.js ≥ 24 | No plugin, WSL, or model account needed; sends no inference requests |
| Connect to a local loopback gateway | Same as above | A running local gateway supporting OpenAI Responses streaming (`POST /v1/responses`) |
| Run interactive tasks in WSL2 sandbox | Same as above | WSL2 Ubuntu `amd64` (regular Linux user, `systemd` user services, `bwrap`, `systemd-run`, `apt-get`, `dpkg-deb`, `flock`, `libseccomp2`, Python ≥ 3.11, kernel Landlock ABI 3+, ABI 4+ for loopback tests) plus Windows DPAPI key or local gateway |
| Host MCP orchestration (optional) | All of the above | Codex CLI (`codex.exe` or `codex.cmd`) with local plugin & MCP support, or any MCP host (e.g. Antigravity) |

## Quick Start

### 1. Extract and Verify the Release Archive

Extract [Relay-Workers-2.0.4.zip](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.0.4/Relay-Workers-2.0.4.zip) into a new empty directory, preserving hidden directories such as `.agents` (do not overwrite an older `1.1.0` folder). From the extracted root, open PowerShell 7 to verify [SHA256SUMS](https://github.com/iuhh-sull/Relay-Workers/releases/download/v2.0.4/SHA256SUMS) and script syntax (you can also verify the zip SHA-256 against [RELEASE-NOTES.md](RELEASE-NOTES.md)):

```powershell
Get-Content -LiteralPath .\SHA256SUMS | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $hash) { throw "Checksum mismatch: $file" }
}
node.exe --check .\plugins\relay-workers\server.mjs
node.exe --check .\plugins\relay-workers\client.mjs
```

### 2. Launch the Workbench

Double-click [打开子代理工作台.cmd](release/windows/打开子代理工作台.cmd) to launch the Workbench (`2.0.4` includes `-ExecutionPolicy Bypass` so browser-downloaded archives no longer hit PowerShell unsigned-script errors; if Windows SmartScreen appears on first run, click **More info → Run anyway**).

If you prefer running [Open-Workbench.ps1](release/windows/Open-Workbench.ps1) or `manage.ps1` directly in PowerShell 7, unblock the extracted folder once after verifying `SHA256SUMS`:

```powershell
Get-ChildItem -Recurse -File | Unblock-File
```

You do not need to install the host plugin just to browse the UI, create assistants, register providers, or draft tasks. Never share your local Workbench URL.

If an earlier 2.0 plugin cache is already installed on this machine, the launcher opens the cached runtime by default. To launch directly from the freshly extracted folder, save tasks and stop the background daemon in the old Workbench first, then run:

```powershell
.\Open-Workbench.ps1 -Local
```

If you previously installed an early demo or preview build, remove it first following [MIGRATION.md](release/MIGRATION.md).

### 3. Register a Provider or Local Loopback Gateway

The release package ships with no built-in providers; existing local configurations continue to work. Open **Settings → Providers & Limits → Register Site**:

- **Public HTTPS provider**: Enter a site ID, an OpenAI Responses-compatible base URL, and a default model. Expand **Set Credential on This Machine**, copy the generated absolute-path command into PowerShell 7 (`manage.ps1` for extracted folders or `vault.ps1` for cached plugins), and enter the key only in the secure prompt.
- **Local loopback gateway (e.g. Magpie)**: Switch **Endpoint Type** to **Local Loopback Gateway**, click **Fill Magpie Default Address** (`http://127.0.0.1:3425/v1`) or enter your listening address. Use **Placeholder Bearer** if no Gateway Key is enabled, or switch to **Windows DPAPI Key** and store it via `SetKey`. Confirm the loopback checkbox, save, and click **Test Model Catalog**. See [LOCAL-GATEWAY.md](release/LOCAL-GATEWAY.md) for details.

### 4. Set Up the WSL2 Sandbox & Optional Host MCP

Interactive tasks require the isolated WSL2 image. If your default WSL distribution is not the target Ubuntu `amd64` instance, set `$env:RELAY_WSL_DISTRO` in the same PowerShell 7 session first:

```powershell
# Optional: specify a non-default Ubuntu amd64 distro
# $env:RELAY_WSL_DISTRO = 'Ubuntu-24.04'
.\manage.ps1 -Action SetupSandbox -Groups base
.\manage.ps1 -Action Configure
.\Open-Workbench.ps1
```

Using `-Groups base` speeds up initial setup (default is `extended`); additional packages can be added later via `worker_components`. To dispatch tasks from a local Codex CLI host over MCP, run the following in a standard (non-admin) PowerShell 7 terminal and restart Codex:

```powershell
.\manage.ps1 -Action Install
.\manage.ps1 -Action Check
```

### 5. Draft and Launch Your First Task

Create an assistant under **Assistants** with a default model and reasoning effort, then click **New Task**. For read-only, read-write, or exec copy modes, choose or drag in a folder. The Workbench reads nested `.gitignore`, `.relayignore`, and `.relayprivacy` rules locally in the browser and only submits retained files (up to 500 files, ≤ 32 MiB per file, ≤ 64 MiB total).

Click **Create & Review** (or check **Review & Start Here** for non-queued tasks), inspect file sizes, SHA-256 digests, and the outbound preview under **Scope**, then confirm launch. After completion, review tool receipts, exit codes, and `changes.patch` under **Run & Recovery** and **Changes & Tests** before accepting or following up.

## Data & Credential Paths

| Data | Default Path | Notes |
|---|---|---|
| Task database, copies, encrypted memory & monitoring | `%LOCALAPPDATA%\CodexWorkersV2` | Relocatable to an empty folder via **Settings → Storage & WSL**; host settings and client grants stay here |
| Windows DPAPI credential vault | `%LOCALAPPDATA%\CodexWorkerVaultV2` | Encrypted per-user via Windows DPAPI (`.dpapi` and `.bak`); does not move with task data |
| Legacy 1.1.0 data | `%LOCALAPPDATA%\CodexWorkers` | Kept completely separate from 2.0.4 |

## Documentation (Chinese)

- Guides & Release Notes: [User Manual](release/docs/使用手册.md) · [Feature Overview](release/docs/功能说明.md) · [Release Notes](RELEASE-NOTES.md)
- Sandbox, Scheduling & Troubleshooting: [Sandbox & Materials](release/SANDBOX.md) · [Scheduling & Usage](release/SCHEDULING.md) · [Troubleshooting](release/TROUBLESHOOTING.md)
- Local Gateway: [Local Loopback Gateway & Magpie](release/LOCAL-GATEWAY.md) · [Magpie Turn Guard & License](release/MAGPIE.md)
- Memory, Extensions & Compatibility: [Local Memory](release/MEMORY.md) · [Extensions & Rules](release/EXTENSIONS.md) · [Config Compatibility (106 items)](src/config/COMPATIBILITY.md)
- Clients & Operations: [Restricted Client Guide](release/clients/README.md) · [Architecture](release/ARCHITECTURE.md) · [Module Maintenance](release/MAINTENANCE.md) · [Upgrade & Rollback](release/MIGRATION.md) · [Third-Party Notices](https://github.com/iuhh-sull/Relay-Workers/releases/tag/v2.0.4)

## Verified Scope & Current Limits

- Release 2.0.4 passed 3 release-package checks and 20 baseline tests in isolation (1 test skipped pending a Windows + WSL host); offline Workbench returned HTTP 200.
- Real-machine verification completed on Windows + WSL2 Ubuntu (Landlock ABI 7) with Node.js 24, Antigravity `relay-workers-v2` MCP, and a live local Magpie loopback gateway (`http://127.0.0.1:3425/v1`) end-to-end session.
- Historical 2.0.0 suite results: `469/472` offline/Linux regression tests passed, `22/22` Workbench + official Linux CLI `0.177.4` integration tests passed, `6/6` offline install/rollback tests passed.
- Native Linux and macOS host backends are not included in this release.

---

## Community

This project recognizes and supports the [LINUX DO Community](https://linux.do). Discussions and feedback are welcome.
