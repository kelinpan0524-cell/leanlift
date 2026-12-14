# 家庭离线伴侣（Home Companion）使用说明

> 可选个人工具（仅在 `tools/mcp-bridge/` 内），面向 Mac 或 Linux NAS 用户。
> **不需要云服务器、不改手机局域网桥默认边界；`home.mjs` 本身不开任何监听端口，另提供独立按需启用的 Tailscale 私有接收端 `receiver.mjs`。**
>
> Optional personal companion (in `tools/mcp-bridge/` only) for a home Mac or Linux NAS.
> **No cloud server; `home.mjs` opens zero listening ports. An optional separate Tailscale-only HTTPS push receiver (`receiver.mjs`) is available for manual phone sync.**

---

## 中文指南

### 1. 它做什么

手机在可信家庭 Wi-Fi 开启既有的「局域网连接」时，`home.mjs` 用你配对好的 `~/.baoji-bridge.json` 只读拉取一份**有界训练快照**（近期训练明细、训练摘要、计划与 7 天日程），以 `0600` 权限原子落盘到本地；随后 `home.mjs serve` 通过标准 **MCP stdio** 提供离线只读查询，手机不在家、锁屏或关停开关时，AI 客户端依然可以查询快照。

需要 Node.js 22+，零第三方依赖。

### 2. 快速上手

1. **在可信家庭 Wi-Fi 完成配对（复用原脚本，只需一次）**：
   ```bash
   node tools/mcp-bridge/baoji-mcp.mjs pair --host 192.168.1.5 --port 8765 --code 123456
   ```
2. **在明确可信的家庭 Wi-Fi 下手动同步一次（有界，默认最近 100 次训练 + 近 8 周摘要）**：
   ```bash
   node tools/mcp-bridge/home.mjs sync
   # 可选范围：--sessions 1-500  --weeks 1-52  --config <路径>  --cache <路径>
   ```
3. **可选：仅限本机数字回环（`127.0.0.0/8`）的有界定时同步（默认 900 秒，范围 60–86400 秒，不重叠，Ctrl+C/SIGTERM 优雅退出）**：
   ```bash
   node tools/mcp-bridge/home.mjs watch --interval 900
   ```
   > 安全边界：为防止便携设备离开家里、切到陌生 Wi-Fi 后无人值守向外发送明文局域网令牌，`watch` **仅允许数字回环 IPv4（`127.0.0.0/8`）**，拒绝所有局域网地址且**不提供 CLI 绕过参数**。局域网场景请在确认处于可信家庭 Wi-Fi 时手动运行单次 `home.mjs sync`，或改用下文经 Tailscale 加密通道的 `receiver.mjs`。
4. **查看状态（不含任何令牌）**：
   ```bash
   node tools/mcp-bridge/home.mjs status
   ```
5. **本地接入 MCP 客户端（如 Claude Desktop / Cursor）**：
   ```json
   {
     "mcpServers": {
       "baoji-home": {
         "command": "node",
         "args": ["/绝对路径/leanlift/tools/mcp-bridge/home.mjs", "serve"]
       }
     }
   }
   ```
   可选环境变量：`BAOJI_BRIDGE_CONFIG`（默认 `~/.baoji-bridge.json`）、`BAOJI_HOME_CACHE`（默认 `~/.baoji-home-cache.json`）、`BAOJI_HOME_STALE_HOURS`（默认 `24`，范围 `1–720`）。

### 3. 通过既有 Tailscale SSH 远程只读访问（受限 SSH 写法）

如果你出门在外、家里 Mac / Linux NAS 已在你的 Tailscale 网络中，可通过标准 SSH 管道直接走 **MCP stdio**，**无需在 NAS 上开放任何 HTTP 端口**：

```json
{
  "mcpServers": {
    "baoji-home-ssh": {
      "command": "ssh",
      "args": [
        "-i", "/Users/你/.ssh/id_ed25519_baoji_ro",
        "-o", "IdentitiesOnly=yes",
        "user@home-nas",
        "baoji-home-serve"
      ]
    }
  }
}
```

**推荐给这把专用 SSH 公钥加受限强制命令**（在家庭 Mac / Linux NAS 的 `~/.ssh/authorized_keys` 中，把 `/usr/bin/node` 换成 `which node` 的真实路径，禁止 shell、端口转发、Agent 转发和 PTY）：

```text
command="/usr/bin/node /绝对路径/leanlift/tools/mcp-bridge/home.mjs serve",restrict,no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 AAAA... baoji-home-readonly
```

这样这把密钥只能启动只读的 `home.mjs serve` stdio 进程，拿不到远程 shell，也不能操作其他文件。

### 4. 暴露的 5 个只读 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `get_companion_status` | 报告 `unsynced` / `synced` / `stale`、同步时间（`asOf`）、同步上限与覆盖范围 |
| `list_recent_sessions` | 查询缓存内近期训练明细（最新优先，支持 `limit` 1–100、`from`/`to`、`includeSets`；区分计时秒数而非次数） |
| `get_training_summary` | 读取缓存的手机 Markdown 训练摘要（带 `asOf`、过期提示与 `maxChars` 500–50000 限制） |
| `get_exercise_progress` | 基于缓存窗口计算单动作重量进展（支持辅助器械负重、排除纯热身/无正式组/纯计时场次）、计时总秒数与全组疼痛标记（含热身与力竭组，按 `exerciseKey` 归并改名动作）；不传参数时列出缓存动作概览 |
| `get_cached_plan` | 读取上次同步捕获的计划与 7 天日程快照；明确标注捕获日（`capturedDate`）与当前日期差异，绝不把旧计划称为“今天” |

### 5. 停用与撤销（Disable / Revoke）

1. **手机端**：设置 → 连接与智能 → 局域网连接 → 对该设备点「断开」（并按需关闭常驻或总开关）。
2. **Mac / Linux NAS 端**：
   - 停止正在运行的 `home.mjs watch`；
   - 如配置了专用 SSH 公钥，从 `~/.ssh/authorized_keys` 删除该行；
   - 从 AI 客户端移除 `baoji-home` 配置；
   - 删除配对配置与本地快照：
     ```bash
     rm -f ~/.baoji-bridge.json ~/.baoji-home-cache.json
     ```
   > 只要删除或替换了 `~/.baoji-bridge.json`，`home.mjs serve` 会**立刻拒绝**读取旧快照，不会继续吐出历史数据。

### 6. 信任模型与隐私边界

- **仅限可信家庭局域网**：手机桥走明文 HTTP，请只在家里明确可信的 Wi-Fi 手动配对和执行单次 `home.mjs sync`；无人值守 `home.mjs watch` 强制仅允许数字回环 IPv4（`127/8`），不提供局域网绕过参数，防止设备更换网络后自动外发明文令牌。
- **硬地址与传输护栏**：手动 `sync` 仅直连配置文件中显式配对的私有局域网 IPv4（`10/8`、`172.16/12`、`192.168/16`）或回环 IPv4（`127/8`），`watch` 仅直连数字回环 IPv4（`127/8`）；均忽略 `HTTP_PROXY`/`ALL_PROXY`，禁止跟随任何 HTTP 重定向，也不接受 MCP 工具传入任何 URL 或主机参数。
- **凭据隔离与身份绑定**：本地快照以 `0600` 原子写入，**不包含配对令牌原文**，只记录配对配置的不可逆 SHA-256 摘要；所有输出与报错都会自动擦除令牌。配对缺失或发生变更时立即拒绝读取；任何网络中断、401 或畸形响应均完整保留上一份有效快照。
- **静态存储说明**：本地缓存 JSON 以明文保存你的训练记录（依赖操作系统 `0600` 文件权限保护），请仅部署在你本人掌控的家庭 Mac / NAS 账号下。

### 7. 离线局限（务必知晓）

- **纯只读**：无法修改计划、无法记录训练组。
- **时点快照（as-of）与有界窗口**：仅包含截至 `asOf` 的最近 `--sessions` 次训练和近 `--weeks` 周摘要；出门训练的新记录在下次家庭 Wi-Fi 同步前不会出现，窗口外的更早历史不计入动作进展与窗口最高重量。
- **计划不是实时“今天”**：跨天后 `get_cached_plan` 绝不把旧快照叫“今天”；仅当当前日期落在捕获时的 7 天窗口内才标明为“基于旧快照的缓存推算”，且无法反映你在手机上同步后做的计划修改。
- **区分未同步与空数据**：从未同步时明确返回 `unsynced`，绝不伪装成“0 次训练”。

### 8. 可选：Tailscale 私有手动推送接收端（`receiver.mjs`）

如果你希望外出或在家时**由手机手动点一次同步**直接把快照推到家庭 Mac / Linux NAS（无需开手机局域网监听），可按需使用独立脚本 `receiver.mjs`。它写入与 `home.mjs` 完全兼容的 `v1` 本地缓存，只读 MCP 仍由 `home.mjs serve` 提供（5 个工具不变，不新增任何 MCP 写入）。

#### 初始化与运行

1. **查看 Android 手机的稳定 Tailscale Peer ID**（在家庭 Mac / Linux NAS 上从 `tailscale status --json` 中找到你本人 Android 手机条目的 `Peer[...].ID`）。
2. **初始化私有目录**（自动建 `0700` 目录、生成本地自签 RSA-2048 证书与 `0600` 文件；拒绝覆盖已有目录及符号链接；不会输出密钥或配对串）：
   ```bash
   node tools/mcp-bridge/receiver.mjs init --dir /绝对路径/private-receiver --peer <ANDROID_PEER_ID>
   ```
   同时会生成本地身份绑定配置 `phone.json`（含 `receiverOnly: true` 与永不外发的随机密钥，`home.mjs sync/watch` 会主动拒绝拉取该配置）。
3. **在交互式终端查看配对串**（仅交互 TTY 可打印，格式 `TailscaleIPv4#<64位小写SHA-256>`，粘贴进手机 App 家用私有同步页并核对指纹）：
   ```bash
   node tools/mcp-bridge/receiver.mjs pairing --dir /绝对路径/private-receiver
   ```
4. **手动启动接收端**（固定监听本机 Tailscale `100.64.0.0/10` IPv4 的 HTTPS 端口 `18765`，仅接受 `POST /v1/snapshot`）：
   ```bash
   node tools/mcp-bridge/receiver.mjs serve --dir /绝对路径/private-receiver
   ```
5. **用既有 `home.mjs serve` 只读查询**（指向同一私有目录里的 `phone.json` 和 `cache.json`）：
   ```bash
   node tools/mcp-bridge/home.mjs serve --config /绝对路径/private-receiver/phone.json --cache /绝对路径/private-receiver/cache.json
   ```

#### 停用与撤销（Revoke）

1. **手机端**：在 App 家用私有同步设置中点击「断开」，清除目标 IP、证书指纹与上次同步回执。
2. **Mac / Linux NAS 端**：停止 `receiver.mjs serve`，从 AI 客户端移除对应 MCP 配置，并删除整个私有目录：
   ```bash
   rm -rf /绝对路径/private-receiver
   ```
   > 删除 `phone.json` 后，`home.mjs serve` 会立刻拒绝读取任何残留缓存；删除 `key.pem`/`cert.pem` 后原证书指纹立即作废。

#### 隐私边界与离线局限

- **Tailscale 私有单点鉴权**：仅在 `BackendState == Running` 且 `Self.Online == true` 时绑定本机 CGNAT IPv4（`100.64.0.0/10`），不暴露公网或局域网、不经 DNS/代理、不修改 Tailscale ACL、不提供任何 `GET` 接口、忽略一切 `X-Forwarded-For`/`Forwarded` 转发头。每次 `POST /v1/snapshot` 在读请求体前与原子落盘前都会两次核对真实 TCP `socket.remoteAddress` 是否精确匹配指定 `peerId`（须与 `Self` 同 `UserID`、未过期、在线且为 Android）；任何校验或网络异常一律失败关闭并完整保留上一份有效快照。
- **本地明文静态存储**：`<dir>/cache.json` 以明文 JSON 存放在 `0700` 私有目录下的 `0600` 文件中，依赖本机操作系统账号权限保护，请仅在本人掌控的设备与个人账号下使用。
- **离线、非实时、纯只读**：快照仅在你于手机端手动点击同步后更新（固定窗口最近 100 次训练、近 8 周摘要与 7 天计划），不会后台自动上报，也不支持通过 MCP 反向写入手机数据。

---

## English Guide

### 1. What It Does

While your phone's existing **LAN Connection** is enabled on trusted home Wi-Fi, `home.mjs` reuses your paired `~/.baoji-bridge.json` to pull a **bounded read-only snapshot** (recent sessions, summary markdown, plan + 7-day window) and stores it atomically with `0600` permissions. `home.mjs serve` exposes a standard **read-only MCP stdio** server so your AI client can query training status, progress, and cached plans even while your phone is offline or away from home.

Requires Node.js 22+ with zero third-party dependencies.

### 2. Quick Start

1. **Pair once on trusted home Wi-Fi (using the existing bridge script)**:
   ```bash
   node tools/mcp-bridge/baoji-mcp.mjs pair --host 192.168.1.5 --port 8765 --code 123456
   ```
2. **Run a manual one-shot bounded sync on explicitly trusted home Wi-Fi (defaults: 100 sessions, 8-week summary)**:
   ```bash
   node tools/mcp-bridge/home.mjs sync
   # Optional: --sessions 1-500  --weeks 1-52  --config <path>  --cache <path>
   ```
3. **Optional bounded watch — numeric loopback (`127.0.0.0/8`) only (default 900s, range 60–86400s, non-overlapping, graceful SIGINT/SIGTERM stop)**:
   ```bash
   node tools/mcp-bridge/home.mjs watch --interval 900
   ```
   > Safety boundary: unattended `watch` fails closed unless the paired host is numeric IPv4 loopback (`127.0.0.0/8`), with **no CLI bypass flag**, so a laptop moving to another network can never transmit plaintext LAN tokens automatically. On explicitly trusted home Wi-Fi, run manual one-shot `home.mjs sync` (or use `receiver.mjs` over encrypted Tailscale HTTPS below).
4. **Inspect local status (never prints credentials)**:
   ```bash
   node tools/mcp-bridge/home.mjs status
   ```
5. **Wire into a local MCP client (Claude Desktop / Cursor)**:
   ```json
   {
     "mcpServers": {
       "baoji-home": {
         "command": "node",
         "args": ["/abs/path/to/leanlift/tools/mcp-bridge/home.mjs", "serve"]
       }
     }
   }
   ```
   Optional env vars: `BAOJI_BRIDGE_CONFIG` (default `~/.baoji-bridge.json`), `BAOJI_HOME_CACHE` (default `~/.baoji-home-cache.json`), `BAOJI_HOME_STALE_HOURS` (default `24`, range `1–720`).

### 3. Scoped Remote Access via Existing Tailscale SSH

If your home Mac / Linux NAS is already on your Tailscale network, run MCP stdio directly over SSH — **no HTTP port or server daemon needed**:

```json
{
  "mcpServers": {
    "baoji-home-ssh": {
      "command": "ssh",
      "args": [
        "-i", "/Users/you/.ssh/id_ed25519_baoji_ro",
        "-o", "IdentitiesOnly=yes",
        "user@home-nas",
        "baoji-home-serve"
      ]
    }
  }
}
```

Scope a dedicated SSH key in the home machine's `~/.ssh/authorized_keys` (replace `/usr/bin/node` with `which node`) so it can **only** launch read-only `home.mjs serve` with no interactive shell, forwarding, or PTY:

```text
command="/usr/bin/node /abs/path/to/leanlift/tools/mcp-bridge/home.mjs serve",restrict,no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty ssh-ed25519 AAAA... baoji-home-readonly
```

### 4. Read-Only MCP Tools

| Tool | Purpose |
| --- | --- |
| `get_companion_status` | Reports `unsynced` / `synced` / `stale`, `asOf` timestamp, sync limits, and date coverage |
| `list_recent_sessions` | Bounded recent cached sessions (newest-first; `limit` 1–100, `from`/`to`, `includeSets`; distinguishes timed seconds from reps) |
| `get_training_summary` | Cached phone summary Markdown with `asOf`, staleness/date warnings, and `maxChars` (500–50000) |
| `get_exercise_progress` | Offline exercise progression (supports signed assisted weights, excludes no-working/timed-only entries from load trends), timed totals, and pain flags across all actual sets including warmups/failure (merges renames via `exerciseKey`; omit `name`/`key` for exercise index) |
| `get_cached_plan` | Cached plan + 7-day window from `capturedDate`; never calls an old snapshot "today" |

### 5. Disable / Revoke

1. **On your phone**: Settings → LAN Connection → **Revoke** that device (and disable keep-alive / switch if desired).
2. **On your Mac / Linux NAS**:
   - Stop `home.mjs watch` if running.
   - Remove the scoped key from `~/.ssh/authorized_keys` (if configured).
   - Remove the `baoji-home` entry from your MCP client config.
   - Delete local config and snapshot:
     ```bash
     rm -f ~/.baoji-bridge.json ~/.baoji-home-cache.json
     ```
   > Deleting or replacing `~/.baoji-bridge.json` immediately causes `home.mjs serve` to reject cached reads even before the cache file is removed.

### 6. Trust & Privacy Model

- **Trusted home Wi-Fi only**: the phone bridge uses plaintext HTTP on LAN; only pair and run manual one-shot `home.mjs sync` on your own explicitly trusted home Wi-Fi. Unattended `home.mjs watch` is restricted strictly to numeric loopback IPv4 (`127/8`) with no CLI bypass flag so moving networks never leaks plaintext credentials.
- **Strict transport guardrails**: manual one-shot `sync` connects directly to explicitly paired RFC1918 private LAN IPv4 (`10/8`, `172.16/12`, `192.168/16`) or loopback IPv4 (`127/8`) literals only, while `watch` permits numeric loopback IPv4 (`127/8`) only; both ignore `HTTP_PROXY`/`ALL_PROXY`, block all HTTP redirects, open zero listening sockets, and reject URL/host inputs in MCP tool calls.
- **Private identity-bound storage**: snapshots are written atomically with mode `0600`, contain **no raw tokens**, and are bound to a SHA-256 digest of the active pairing config. Missing or changed pairing rejects reads; malformed, revoked, or partial sync failures preserve the last good snapshot.
- **Data at rest**: workout history in `~/.baoji-home-cache.json` is plaintext JSON protected by OS `0600` permissions — run only under a personal account on hardware you control.

### 7. Offline Limitations

- **Read-only**: cannot log sets or edit plans.
- **Point-in-time & bounded**: reflects only data up to `asOf` within `--sessions` / `--weeks`; workouts logged while away from home appear after the next LAN sync, and window stats are not guaranteed to be all-time PRs when truncated.
- **Cached plan is not live "today"**: once the date rolls over, `get_cached_plan` never calls the captured day "today" and explicitly flags any matching `next7` entry as a cached projection from `capturedDate`.
- **Unsynced vs. empty**: before the first successful sync, tools report `unsynced` rather than pretending your workout history is empty.

### 8. Optional: Tailscale-Only Private Push Receiver (`receiver.mjs`)

If you prefer a **manual push from your phone** over Tailscale instead of running the phone's LAN bridge, use the separate opt-in `receiver.mjs` subcommand. It writes the exact same `v1` cache consumed by read-only `home.mjs serve` (same 5 read-only MCP tools, zero new MCP writes).

#### Setup & Run

1. **Locate your Android phone's stable Tailscale Peer ID** (`Peer[...].ID` for your own Android device from `tailscale status --json`).
2. **Initialize a private `0700` directory** (generates a local self-signed RSA-2048 cert and `0600` files; refuses existing non-empty directories and symlinks; prints no keys, secrets, paths, or pairing string):
   ```bash
   node tools/mcp-bridge/receiver.mjs init --dir /abs/path/to/private-receiver --peer <ANDROID_PEER_ID>
   ```
   This also creates `phone.json` (`receiverOnly: true` with a local random identity secret that is never transmitted; `home.mjs sync` and `watch` reject `receiverOnly` configs).
3. **Display the pairing string in an interactive terminal** (`<TailscaleIPv4>#<64-char-lowercase-sha256>` of the leaf cert DER; paste into the Android app's Home Sync settings and verify the fingerprint):
   ```bash
   node tools/mcp-bridge/receiver.mjs pairing --dir /abs/path/to/private-receiver
   ```
4. **Run the receiver manually** (binds strictly to `Self` Tailscale CGNAT IPv4 `100.64.0.0/10` on HTTPS port `18765`, `POST /v1/snapshot` only):
   ```bash
   node tools/mcp-bridge/receiver.mjs serve --dir /abs/path/to/private-receiver
   ```
5. **Query read-only via `home.mjs serve`**:
   ```bash
   node tools/mcp-bridge/home.mjs serve --config /abs/path/to/private-receiver/phone.json --cache /abs/path/to/private-receiver/cache.json
   ```

#### Disable / Revoke

1. **On your phone**: disconnect/forget the home target in the app's Home Sync settings.
2. **On your Mac / Linux NAS**: stop `receiver.mjs serve`, remove the MCP entry from your AI client, and delete the private directory:
   ```bash
   rm -rf /abs/path/to/private-receiver
   ```
   > Deleting `phone.json` immediately causes `home.mjs serve` to reject reading any remaining cache; deleting `key.pem`/`cert.pem` permanently invalidates the pinned certificate.

#### Privacy & Offline Limitations

- **Strict Tailscale-only authorization**: binds only to `Self` CGNAT IPv4 (`100.64.0.0/10`) while `BackendState == Running` and `Self.Online == true`; no public/LAN/DNS/proxy exposure, no Tailscale ACL edits, no `GET` endpoints, and all forwarding headers are ignored. Every `POST /v1/snapshot` is authorized before reading the body and again before atomic commit using the actual TCP `socket.remoteAddress` matched to the exact configured online, non-expired Android peer under the same `UserID`; any failure fails closed and leaves the previous cache untouched.
- **Local plaintext cache at rest**: `<dir>/cache.json` stores workout history as plaintext JSON (`0600` file inside a `0700` private directory) protected by OS account permissions — run only under a personal account on hardware you control.
- **Offline, non-realtime, read-only**: the snapshot reflects only the last manual push from your phone (bounded to 100 sessions, 8-week summary, and 7-day plan); it does not auto-sync in the background and provides no write-back path.
