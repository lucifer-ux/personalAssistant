# Telegram-to-OpenCode chat connection — progress

## Status

- **Branch:** `feature/telegram-opencode-assistant`
- **Implementation:** chat connection complete in working tree; nothing deployed.
- **Telegram webhook:** unchanged (no `setWebhook`, no `deleteWebhook`, no deployment).
- **Deferred:** video rendering pipeline and Google Drive upload integration.
- **Next activation step:** explicit approval to deploy the Worker, create the local bridge environment file, and enable the systemd user service. See [Activation](#activation-not-yet-run).

## Completed work

### Cloudflare Worker

- Added a separate `AssistantDurableObject` (`src/assistantDurableObject.ts`) and additive `ASSISTANT_DO` binding/migration `assistant-v1` in `wrangler.jsonc`.
- Preserved `EmailApprovalDurableObject`, `email-approval-v1`, all existing newsletter routes, Jev classification, Gmail, Sheets and approval handlers.
- Added `/new <name>`, `/sessions`, `/use <session>`, `/status`, `/cancel`, `/assistant_off`, plus the explicit one-shot `/newsletter <message>` escape route.
- Assistant commands, ordinary assistant text, and permission callbacks require both an allowlisted Telegram user and a private chat in the Worker and again in the Durable Object.
- While assistant mode is active, ordinary text is persisted as a prompt job and never classified by Jev. `/assistant_off` restores normal newsletter behavior; `/newsletter <message>` explicitly sends one message through the newsletter classifier without changing assistant mode.
- Telegram updates are deduplicated by update ID; callback queries are deduplicated by callback query ID. Jobs and outbox replies are stored before the webhook handler returns.
- Added durable job lanes: one `task` at a time plus independent `control` jobs for cancellation and permission replies. `/status` is answered from Durable Object state while a task is leased.
- Added job leases, heartbeats, lease expiry to `ambiguous` (never auto-replayed), acknowledgement idempotency, and restart-safe pending jobs.
- Added persistent session mappings and per-session `lastMessageCursor` values.
- Added execution reconciliation barriers: claiming a prompt records a running execution; timeout/lease expiry/uncertain failure marks the session uncertain and blocks new tasks until the bridge interrupts and confirms the OpenCode session idle (or remains blocked when uncertain).
- Made completion outcomes recoverably idempotent: job completion stores an `outcomeApplied` marker, retries recover unfinished outcomes, session/cursor writes are repeatable, and durable outbox records use deterministic deduplication with sent markers so notifications are not duplicated.
- Added authenticated bridge routes under `/internal/bridge/` (`poll`, `heartbeat`, `ack`, `event`, `reconcile`) guarded by `BRIDGE_TOKEN` using constant-time comparison.
- Added expiring server-side permission bindings and inline buttons with opaque callback tokens bound to the originating user, private chat, session and request. Supports **Approve once** and **Reject** only; no automatic approval.
- Added a durable Telegram outbox with retry backoff and an alarm for lease expiry/outbox flushing.

### Dell bridge

- Added `bridge/` with no additional runtime dependencies (Node 22 built-ins only):
  - `config.mjs` — environment configuration; never logs secrets.
  - `opencode.mjs` — HTTP client for the existing OpenCode 2.3.0 loopback service. Reads the existing service password from `~/.config/opencode/service.json` (not copied into Git) and uses Basic auth. Never launches a server and never specifies a model or agent override, preserving existing OpenCode model policy and avoiding paid fallbacks.
  - `worker-client.mjs` — authenticated outbound polling, heartbeat, acknowledgement, event and reconciliation calls.
  - `bridge.mjs` — idle combined polling plus an active-task control loop. Heartbeats leases, forwards permission requests once, executes permission replies/cancellation while a prompt is waiting, reconciles timed-out/lost-lease/restarted sessions by interrupting and confirming idle, blocks on uncertain reconciliation, retries transient poll/ack failures, and stops without acknowledging on shutdown or lease loss.
  - `run.mjs` — entrypoint with SIGINT/SIGTERM handling.
- Added `deploy/personal-assistant-bridge.service` user systemd unit. Credentials are read from `~/.config/personal-assistant-bridge/bridge.env`, outside the repository, Git and the Nix store.

## Review fixes

- **Execution coupling:** prompt claims create a per-session execution barrier. Lease expiry/timeout/uncertain ack marks it uncertain; bridge reconciles by interrupting and waiting for idle with a bounded timeout, reports `reconciled` or `uncertain`, and reconciles on startup/restart from poll responses. New tasks stay blocked until the session is confirmed idle.
- **Recoverable outcome processing:** acknowledgement first persists job status/result and `outcomeApplied=false`, then applies session/cursor/outbox changes idempotently and marks `outcomeApplied=true`. Any request/alarm sweep recovers unfinished outcomes; retrying the same ack finishes incomplete work without duplicating notifications.
- **Polling reduction:** idle mode uses one combined `any` poll every 15 seconds (no separate task/control polls). Active tasks poll only the control lane every 2 seconds and heartbeat every 10 seconds. Cancellation and permission replies remain responsive during active work.
- **Systemd/NixOS:** corrected `ProtectHome=read-only`, pinned the validated Node 22 executable path, kept a fixed system/profile `PATH` for `opencode`, and verified the user unit with `systemd-analyze --user verify` (exit 0). Current linger state is `Linger=no`; logout persistence requires the activation step below.

## Files

Added:

- `src/assistant.ts`
- `src/assistantDurableObject.ts`
- `bridge/config.mjs`
- `bridge/opencode.mjs`
- `bridge/worker-client.mjs`
- `bridge/bridge.mjs`
- `bridge/run.mjs`
- `deploy/personal-assistant-bridge.service`
- `tests/helpers.mjs`
- `tests/assistantDurableObject.test.mjs`
- `tests/bridge.test.mjs`
- `tests/worker-config.test.mjs`
- `PROGRESS.md`

Modified:

- `src/index.ts`
- `src/types.ts`
- `wrangler.jsonc`
- `package.json`

Unchanged newsletter implementation files (verified with `git diff --stat`): `emailApprovalDurableObject.ts`, `emailWorkflow.ts`, `sender.ts`, `subscribers.ts`, `newsletterTemplate.ts`, `jev.ts`, `stringMessage.ts`, `userFetch.ts`, `newsletter-template.html`.

## Test results

Executed on this workstation with Node 22.24.0:

```text
node --test tests/*.test.mjs
# tests 26
# pass 26
# fail 0
```

Coverage includes:

- unauthorized users, non-private chats and unauthorized/expired/wrong-owner permission callbacks
- duplicate Telegram updates and duplicate callback queries
- job persistence before acknowledgement, polling, leases, heartbeat renewal, ack idempotency and lease-loss rejection
- expired lease becoming `ambiguous` with no automatic replay, plus pending-job recovery across bridge restart
- execution barriers blocking new tasks while a timed-out/lost-lease/restarted session is uncertain, and unblocking only after reconciliation
- acknowledgement crash recovery (both before outcome and after partial cursor write) without duplicate notifications
- one active task at a time, while `/status`, `/cancel` and permission replies remain responsive
- session mapping selection, `/assistant_off` fallback and `/newsletter` parsing
- permission forwarding once, bound expiring buttons, approve-once/reject decisions
- mocked OpenCode Basic auth, no model/agent overrides, message cursor pagination and text extraction
- bridge timeout reconciliation (idle-confirmed and uncertain), lease-loss reconciliation without acknowledgement, and restart poll reconciliation
- bridge transient poll/ack retry, cancellation interrupt and permission reply while waiting
- idle polling defaults/lane usage and active control polling configuration
- Worker bridge token authentication (including reconciliation route) and additive configuration validation
- systemd unit `ProtectHome=read-only`, executable path validation and no inline secrets

### Polling request estimate with defaults

- Idle: one combined `/internal/bridge/poll` (`lane: any`) per 15 s = **5,760 Worker requests/day** (24 h idle), versus the previous separate 2 s task + 1 s control polls (~129,600/day).
- During a continuous active task: one control lane poll per 2 s = 43,200/day plus heartbeat per 10 s = 8,640/day, i.e. **51,840 Worker requests/day** for a task running all 24 h. Permission polling is loopback-only to the existing OpenCode service every 2 s while a task is active.
- `/status` and other commands are answered directly by the Durable Object without bridge polling; `/cancel` and permission replies are dispatched by the 2 s active control loop.

Additional validation performed:

```text
npx wrangler deploy --dry-run --outdir /tmp/personalassistant-dry-run
# Build succeeded with EMAIL_APPROVAL_DO and ASSISTANT_DO bindings; no deployment performed.
```

`tsc --noEmit` on the touched Worker files reported only the two pre-existing repository issues (`inline_keyboard` typing in the existing email callback handler and the existing `.html` import declaration); no new source errors were reported for the assistant files. The Wrangler bundle/build succeeded.

## Credentials and secret names

No secret values are stored in source, Git, tests or this document.

### Cloudflare Worker secrets

New secret:

- `BRIDGE_TOKEN` — random high-entropy value shared only with the Dell bridge.

Existing secrets remain as configured and must not be changed for this chat connection:

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_WEBHOOK_SECRET`
- `OPENROUTER_API_KEY`
- `ALLOWED_TELEGRAM_USER_ID`
- `GOOGLE_SERVICE_ACCOUNT_EMAIL`
- `GOOGLE_PRIVATE_KEY`
- `GOOGLE_SPREADSHEET_ID`
- `USER_FETCH_SECRET`
- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`
- `GOOGLE_REFRESH_TOKEN`
- `GOOGLE_SENDER_EMAIL`

### Dell bridge environment file

Path: `~/.config/personal-assistant-bridge/bridge.env` (directory mode `700`, file mode `600`; outside Git and the Nix store).

Required variable names (values filled privately, never committed):

- `WORKER_URL` — Worker HTTPS origin, no trailing slash
- `BRIDGE_TOKEN` — same value as the Worker secret
- `BRIDGE_WORKER_ID` — stable label for this Dell bridge, e.g. `dell-bridge`

Optional variables with defaults:

- `OPENCODE_SERVER_URL` — default discovered from `opencode service status`, observed `http://127.0.0.1:49374`
- `OPENCODE_SERVICE_FILE` — default `~/.config/opencode/service.json` (existing OpenCode password file, read in place, not copied)
- `OPENCODE_WORKING_DIRECTORY` — default `/home/lucifer/workspace`
- `BRIDGE_IDLE_POLL_INTERVAL_MS` (default `15000`; legacy alias `BRIDGE_POLL_INTERVAL_MS`), `BRIDGE_ACTIVE_CONTROL_POLL_MS` (default `2000`; legacy alias `BRIDGE_CONTROL_POLL_INTERVAL_MS`), `BRIDGE_HEARTBEAT_INTERVAL_MS` (default `10000`), `BRIDGE_PERMISSION_POLL_MS` (default `2000`), `BRIDGE_TASK_TIMEOUT_MS`, `BRIDGE_RECONCILE_TIMEOUT_MS` (default `15000`), `BRIDGE_REQUEST_TIMEOUT_MS`

## Activation (not run)

Do not execute these steps until the owner explicitly approves deployment. Nothing below changes the Telegram webhook.

### 1. Node executable for the user service

The unit currently uses the validated NixOS Node 22 path:

```text
/nix/store/g6sw5j5mggzyrfay7r8xd8i2wkkmkw35-nodejs-22.24.0/bin/node
```

Verified with `node --version` (`v22.24.0`) and `systemd-analyze --user verify` (exit 0). If Nix garbage collection or an upgrade removes that store path, update `ExecStart` to the current `command -v node` path before enabling the service. Keep `PATH=/run/current-system/sw/bin:/home/lucifer/.nix-profile/bin` so `opencode service status` resolves.

### 2. Set the new Worker secret

Generate a random `BRIDGE_TOKEN` in a password manager or secure terminal (do not paste it into source or shell history) and run:

```bash
cd /home/lucifer/workspace/personalAssistant
npx wrangler secret put BRIDGE_TOKEN
```

Verify the Worker configuration and deploy only when approved:

```bash
npx wrangler deploy --dry-run --outdir /tmp/personalassistant-dry-run
npx wrangler deploy
```

`wrangler deploy` applies the additive `assistant-v1` migration. Do **not** run `setWebhook` or otherwise alter the current Telegram webhook.

### 3. Create the private bridge environment file

```bash
install -d -m 700 "$HOME/.config/personal-assistant-bridge"
install -m 600 /dev/null "$HOME/.config/personal-assistant-bridge/bridge.env"
"${EDITOR:-nano}" "$HOME/.config/personal-assistant-bridge/bridge.env"
```

Fill only the required variable names above (with real private values), save, then verify permissions without printing contents:

```bash
stat -c '%a %n' "$HOME/.config/personal-assistant-bridge" "$HOME/.config/personal-assistant-bridge/bridge.env"
```

Confirm the existing OpenCode background service is running (do not start a second server):

```bash
opencode service status
```

### 4. Enable logout persistence, install and start the user systemd service

Current state is `Linger=no`. Before relying on the bridge after logout, enable lingering for the user (this may require administrator/polkit approval and is not run here):

```bash
loginctl enable-linger lucifer
loginctl show-user lucifer -p Linger
```

Then install/start the user unit:

```bash
systemd-analyze --user verify /home/lucifer/workspace/personalAssistant/deploy/personal-assistant-bridge.service
install -d -m 755 "$HOME/.config/systemd/user"
ln -sf /home/lucifer/workspace/personalAssistant/deploy/personal-assistant-bridge.service \
  "$HOME/.config/systemd/user/personal-assistant-bridge.service"
systemctl --user daemon-reload
systemctl --user enable --now personal-assistant-bridge.service
systemctl --user status personal-assistant-bridge.service
journalctl --user -u personal-assistant-bridge.service -f
```

### 5. Activation verification

In a private Telegram chat from the allowlisted account:

1. `/status` — confirms assistant mode is off/on and service responses.
2. `/new chat test` — creates and selects a session through the existing Dell OpenCode service.
3. Send a simple prompt and confirm it reaches that persistent session.
4. `/cancel` and `/status` remain responsive while a long prompt is running.
5. Trigger a permission request and confirm buttons work only for the originating user/chat until expiry; reject/approve once, never auto-approve.
6. `/assistant_off` then an ordinary message confirms the existing newsletter classifier is restored.
7. Restart the bridge (`systemctl --user restart personal-assistant-bridge.service`) and confirm sessions/cursors persist, interrupted jobs are marked ambiguous rather than replayed, and any uncertain active OpenCode session is reconciled/blocked before a new task can run.

## Rollback

Stop the bridge without touching Telegram:

```bash
systemctl --user disable --now personal-assistant-bridge.service
```

If Worker rollback is later required, use the prior approved Wrangler deployment/rollback process; the `assistant-v1` Durable Object migration is additive and does not alter `EmailApprovalDurableObject` data.
