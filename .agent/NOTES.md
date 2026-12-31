# NOTES.md — Active Contracts and Runtime Memory

> Stores active runtime contracts (WHAT interacts with WHAT), live communication topology, and critical gotchas.
> Historical architectural decisions live in [`docs/adr/decisions.md`](../docs/adr/decisions.md).

---

## How to Use this File

1. **Read before planning:** Active contracts and gotchas here take precedence over unstated defaults.
2. **Keep this file lean:** Only store ACTIVE contracts, live topology, open technical debt, and critical gotchas.
3. **Architectural decisions:** Record in [`docs/adr/decisions.md`](../docs/adr/decisions.md). Do NOT accumulate historical decisions here to prevent context bloat.

4. **CRITICAL INVARIANT:** NEVER create task-specific headings (e.g., `## [Task XX.Y] Description` or `### [Task XX.Y]`) in `NOTES.md`. Task completion details live in `git log` and `.agent/ARCHIVE.md`. Architectural decisions live in `docs/adr/decisions.md`. In `NOTES.md`, maintain and update ONLY the live tables/lists of active contracts, interfaces, and topology.

---

## Active Contracts

- **Pre-Approved Tasks (`APPROVED`), Parallel Waves (`[PARALLEL: Wx]`) & `task-queue` Skill:** Tasks finalized during interactive planning use `Status: APPROVED` in `.agent/TASK.md` (with independent disjoint-file tasks tagged `[PARALLEL: Wx]` + `Paths:`), allowing fresh sessions (`proceed`) or isolated worker subagents and multi-account quota failover (`task-queue` skill on `proceed queue`) to transition directly to `RUNNING` without a redundant `PLANNING` pause, halting only when ambiguities, unapproved dependencies, or blockers require human intervention.


### 1. Engine & Orchestrator Lifecycle States

The Failover Orchestrator operates as a strict finite state machine (FSM):

| State | Primary (Baileys) | Standby (WWebJS) | Outbound Queue (`BLPOP`) | Notes |
|---|---|---|---|---|
| `PRIMARY_ACTIVE` | Running / Connected | Sleeping (Chromium terminated) | Bound to Baileys | Steady state (90%+ of runtime) |
| `FENCING` | Disconnecting / Killed | Dormant | Paused / Buffered in Redis | Triggered by 3–5 consecutive failures |
| `COLD_START_STANDBY` | Dead | Launching Puppeteer (~15–30s) | Paused / Buffered in Redis | Transition window |
| `FALLBACK_ACTIVE` | Silent Probe (Isolated Socket) | Running / Connected | Bound to WWebJS | Outbound restored; Baileys probing |
| `MAINTENANCE_KEEPALIVE` | Running / Connected | Temporary Wakeup (~2 min) | Bound to Baileys | Periodic anti-expiration keep-alive |
| `RECOVERY_SWAP` | Restoring Active Listeners | Draining & Destroying Chromium | Bound to Baileys | Failback complete; RAM released |
| `SHUTDOWN` | Disconnected / Disposed | Disconnected / Destroyed | Drained / Re-queued | Terminal lifecycle state |

---

### 2. Common Driver Interface (`IWhatsAppDriver`)

Both engine adapters must implement the identical contract:

```typescript
export interface IWhatsAppDriver {
  readonly name: "baileys" | "wwebjs";
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  sendMessage(to: string, content: OutboundMessage): Promise<MessageReceipt>;
  sendPresence?(to: string, state: PresenceState): Promise<void>;
  onMessage(handler: (msg: InboundMessage) => Promise<void>): void;
  onStatusChange(handler: (status: EngineStatus) => void): void;
  getStatus(): EngineStatus;
}
```

---

### 3. Redis Messaging & Fencing Contracts

| Channel / Key | Role | Type | TTL / Contract | Notes |
|---|---|---|---|---|
| `gateway:active_engine` | Distributed Fencing Lock | String (`"baileys"` \| `"wwebjs"`) | Managed by Orchestrator | Prevents split-brain consumption |
| `dedupe:msg:v2:*` | Inbound Deduplication | Key flag (`"1"`) | 300 seconds (`EX 300`) | Committed with the inbox write in Redis |
| `whatsapp:receive:inbox` | Normalized Incoming Messages | Redis Queue (`LPUSH`) | `InboundMessagePayload` | Consumed by downstream workers |
| `whatsapp:send:priority` | Priority Outbound Dispatch | Redis Queue (`BLPOP`) | `SendMessagePayload` (`urgent` \| `normal`) | Drained strictly before low-priority queue |
| `whatsapp:send:low` | Low-Priority Outbound Dispatch | Redis Queue (`BLPOP`) | `SendMessagePayload` (`low`) | Consumed when priority queue is empty |
| `whatsapp:send:dlq` | Dead Letter Queue | Redis Queue (`LPUSH`) | Exhausted / malformed payloads | Unroutable messages after 3 retries |

**Inbound Publication:**
* Identity uses the normalized conversation, direction, and comparable WhatsApp stanza ID. Serialized WWebJS IDs are unwrapped when their conversation and direction match.
* Fallback identity combines normalized sender and conversation, direction, type, text, and media digest within ±5 seconds. Only the event's own second is marked.
* Keep the public `dedupHash` field and inbox payload compatible with downstream consumers. Redis Lua removes its marker if the inbox write is rejected. A retry after an ambiguous response uses the same identity.
* The manager retries failed publication twice. Replay or durable staging across a prolonged Redis outage remains an operational acceptance item.

**Outbound Reliability, Anti-Ban Jitter & WAN Invariants:**
* Baileys send operations race against a deterministic 15s timeout (`SEND_MESSAGE_TIMEOUT_MS`).
* Multi-tier outbound worker executes `BLPOP` across `[whatsapp:send:priority, whatsapp:send:low]`, enforcing randomized anti-ban dispatch delays (`urgent`: 300–800ms, `normal`: 1500–3500ms, `low`: 10000–20000ms) and proportional `composing` presence before message dispatch.
* Transient outbound dispatch failures are re-queued to their originating queue key up to `MAX_SEND_RETRIES` (default: 3) before routing to `DLQ_QUEUE_KEY`.
* Host network WAN connectivity probe validates internet reachability prior to WWebJS standby activation, preventing false failover during host internet outages.
* Shutdown lifecycle ordering drains and cancels in-flight orchestrator buffer items before worker shutdown, safely re-queueing to Redis without retry penalty or DLQ escalation to prevent deadlocks on exit.
* Circuit breaker consecutive failure counter strictly tracks unexpired errors within the sliding window, guaranteeing consistent decay under sustained errors, intermittent bursts, or idle periods.
* Outbound queue worker pauses BLPOP dequeuing during failover transitions (`FENCING`, `COLD_START_STANDBY`, `RECOVERY_SWAP`), persisting burst messages safely in Redis with zero loss across failover switches.
* Dynamic timer and listener hygiene: `runWithTimeout` cancels timeout races upon resolution; `RedisOutboundWorker` clears wakeup and backoff timers on pause/stop; `FailoverOrchestrator` clears listener sets on shutdown; `GatewayApplication` deregisters OS signal handlers on stop, guaranteeing bounded heap delta and zero dangling handles across repeated lifecycle loops.
* Redis Persistence Hygiene & Worker Backoff: Redis runs strictly with AOF (`appendonly yes`) and RDB snapshots disabled (`--save ""` and `--stop-writes-on-bgsave-error no`), preventing fork-induced SIGKILL crashes and write-lockouts in resource-constrained environments. `RedisOutboundWorker` and `RedisReactWorker` apply interruptible exponential backoff (1s -> 2s -> 4s -> 8s -> 15s cap) on consecutive `blPop` loop errors, avoiding telemetry log storms during transient Redis degradation.

---

### 4. HTTP Observability & QR Pairing Contracts

| Endpoint | Method | Response Payload | Description |
|---|---|---|---|
| `/health` | `GET` | `{ status: "ok" \| "degraded" \| "down", active_engine: "baileys" \| "wwebjs", primary: EngineStatusDto, standby: EngineStatusDto }` | Granular multi-engine health check |
| `/metrics` | `GET` | `text/plain; version=0.0.4` | Prometheus metrics exporter (`failover_events_total`, `outbound_buffer_depth`, `engine_status`, `queue_length`, `dlq_messages_total`, `engine_latency_seconds`, `chromium_restarts_total`) |
| `/qr/baileys` | `GET` | `{ engine: "baileys", status: "UNPAIRED" \| "PAIRING_QR_READY" \| "CONNECTED", qr_raw?: string, qr_svg?: string }` | Dedicated QR code for primary session |
| `/qr/wwebjs` | `GET` | `{ engine: "wwebjs", status: "UNPAIRED" \| "DISCONNECTED" \| "PAIRING_MODE" \| "PAIRING_QR_READY" \| "STANDBY_READY" \| "CONNECTED", qr_raw?: string, qr_svg?: string }` | Dedicated QR code for standby session. Lazily triggers detached pairing only when FSM is `PRIMARY_ACTIVE` and driver is idle (`DISCONNECTED`/`UNPAIRED`); on `authenticated`/`ready` persists creds, waits ~5s, destroys Chromium, rests as `STANDBY_READY`; 3-min timeout/auth failure returns to `DISCONNECTED`. Never touches queues or `active_engine`; `connect()` aborts any pairing session first. |

**VictoriaLogs NDJSON Logging Contract:**
- `createGatewayLogger()` emits single-line NDJSON on `stdout` (`NO_COLOR=1`, zero pretty-printers) with root `timestamp` (ISO-8601 UTC), lowercase `level` (`debug`, `info`, `warn`, `error`), `service`, `app`, `env`, and `message`. High-cardinality identifiers (JIDs, message IDs, request IDs) are strictly event-level properties, never stream labels.

---

### 5. Auth Storage & Chromium Hygiene Contracts

- **Storage Segregation:**
  - Baileys credentials: `/data/auth/baileys` (multi-file auth state).
  - WWebJS session: `/data/auth/wwebjs` (Chromium user data dir).
  - Directory permissions enforced on startup: `0700` (`rwx------`).
  - Companion logout auto-purge (`purgeAuthDirectory`): Wipes invalidated child entries while preserving the volume bind-mount root and `0700` permissions on explicit companion logout (`DisconnectReason.loggedOut` / 401 in Baileys or `LOGOUT` / `NAVIGATION` / `auth_failure` in WWebJS), automatically regenerating a fresh Baileys pairing QR (`PAIRING_QR_READY`) and immediately failing over to standby if primary is unlinked.
- **Chromium Docker Hygiene (aligned with `whatsapp-api`):**
  - Flags: `--no-sandbox`, `--disable-setuid-sandbox`, `--disable-dev-shm-usage`, `--disable-gpu`, `--no-first-run`, `--no-zygote`.
  - Process teardown: `client.destroy()` followed by tree kill (`process.kill(-pid, 'SIGKILL')`) if not exited within 5 seconds.
  - Container environment: Requires `init: true` (tini/dumb-init) and `shm_size: 2gb` minimum in Compose.
  - Stale lock cleanup: Recursively removes orphaned `SingletonLock`, `SingletonCookie`, and `SingletonSocket` files on launch and standby teardown.
  - Dynamic health probe: Inspects OS process liveness (`process.kill(pid, 0)`), zombie state in `/proc/${pid}/status`, CDP session status (`pupBrowser.isConnected()`), and page execution responsiveness (`pupPage.evaluate()`).
  - Standby restart recovery: Gracefully restarts Chromium up to 3 times with exponential backoff on crash/zombie detection, while orchestrator buffers outbound messages during `DEGRADED` state.
- **Standby Keep-Alive Rules:**
  - Jittered cron: runs every 3–5 days during quiet off-peak hours (02:30–05:40).
  - Recipient: strictly the bot's own self-chat / notes JID (`toMe`).
  - Simulation: dispatches typing presence (`composing`) for 3–5 seconds before sending dynamic text.

---

## Critical Gotchas & Pitfalls


- **Pre-Approved Tasks (`APPROVED`), Parallel Waves (`[PARALLEL: Wx]`), Sequential Batches (`[BATCH: Bx]`):** Tasks finalized during interactive planning use `Status: APPROVED` in `.agent/TASK.md` (with independent disjoint-file tasks tagged `[PARALLEL: Wx]` and sequential same-layer subtasks grouped in 2–4 item `[BATCH: Bx]` chains anchored to `.agent/scratch/specs/XX-YY.md`), allowing fresh sessions (`proceed`) or isolated worker subagents (`delegate_task`) to execute cleanly without intermediate planning pauses.
- **Multi-Device Ratchet Desynchronization:** Baileys and WWebJS cannot share or hot-swap the same authentication credentials. They MUST be paired as two independent companion devices on the same phone.
- **WWebJS Chromium Cold-Start Delay:** Launching Puppeteer, passing browser sandbox validation, navigating to WhatsApp Web, and waiting for script injection takes **15 to 35 seconds**. Outbound queues will buffer during this window.
- **WhatsApp Idle Companion Expiration:** Linked devices with zero network activity for 14+ days are silently unlinked by WhatsApp. Standby daemon must run keep-alives every 3–5 days with randomized jitter strictly to self-chat.
- **Memory Reclaim on Failback:** Simply disconnecting WWebJS leaves Chromium child processes zombie/active in memory. The orchestrator must explicitly call `client.destroy()` and guarantee process-tree `SIGKILL` to free the 500+ MB RAM.

---

## Deliberate Technical Debt

| Debt | Rationale | Revisit When |
|---|---|---|
| Inbound recovery during a prolonged Redis outage | Atomic inbox publication and bounded retries cover ambiguous writes while Redis is available. | Verify real-driver replay or add durable staging before certifying recovery across a sustained outage. |
| Cold-start delay on failover | Accepting a 15–30s delay during failover eliminates the continuous 500 MB RAM overhead of a hot-standby browser. | If sub-second failover SLA becomes a mandatory business requirement (can switch to Warm-Standby). |

---

### Multi-Agent Collaboration Contracts

> Canonical 3-tier subagent topology, Tier 2 (`dev-harness`) micro-contracts, worktree isolation, and hermetic sandboxes.

| Role | Interface / Channel | Responsibilities | Boundary & Invariants |
|---|---|---|---|
| **`Lead / Orchestrator`** | `.agent/TASK.md` / Interactive Prompt | Decomposes initiatives into tasks, manages task lifecycle, routes to model/quota tiers, interacts with human. | Sole manager of `TASK.md` and commit log. Does not run parallel worker tasks directly. |
| **`Worker / Implementer`** | Worktree / Target Workspace | Executes atomic code/doc changes strictly adhering to delegated micro-contract (`files_read`, `files_edit`, `verify`). | Restricted exclusively to `files_edit`. Adheres to DoD in `AGENTS.md`. |
| **`Reviewer / Sentinel`** | Diffs / Test Harness (`verify`) | Read-only inspection of diffs against task DoD, regression tests, and security blast radius. | Read-only; reports structured Pass/Fail diagnostic payload. |

#### Worktree Isolation & Dependency Bootstrap Contract

| Element | Protocol / Mechanism | Invariant / Boundary |
|---|---|---|
| **Workspace Provisioning** | `git worktree add -b task-<id> <path> HEAD` | Default ephemeral path (`${TMPDIR:-/tmp}/worktrees/task-<id>`) or `.worktrees/task-<id>` (`.worktrees/` in `.gitignore`). |
| **Dependency Bootstrap** | Fast-Link vs. Isolated-Install | Fast-Link (symlink `node_modules/` or `.venv/`) when `files_edit` has no manifest changes (<50ms, zero-copy). Isolated-Install when manifests change. |
| **Environment Injection** | Copy `.env` / `.env.example` to worktree | Ensures test harness execution without leaking uncommitted tokens or mutating root config. |
| **Teardown & GC** | `git worktree remove --force` + `branch -D` + `prune` | Immediate cleanup post-integration; trap declared in runners to prevent dangling worktree locks. |

#### Project Lifecycle Hooks & Fast-Link Bootstrap Contract

| Hook / Phase | Script Target | Invocation & Contract |
|---|---|---|
| **Fast-Link Bootstrap** | `bootstrap-worktree.sh` | Zero-copy symlinking of `node_modules/` and `.venv/`, `.env` isolation copy, and `.agent/scratch/` provisioning. |
| **Post-Provisioning** | `.agent/hooks/post-worktree-create` | Executed post-bootstrap for test DB seeding, port binding, and ephemeral fixtures. Halts on non-zero exit. |
| **Pre-Verification** | `.agent/hooks/pre-verify` | Executed before `verify` command execution to ensure clean test state and fixture validation. |
| **Post-Teardown** | `.agent/hooks/post-worktree-teardown` | Executed prior to worktree removal (`git worktree remove`) for graceful daemon/resource teardown. |

#### Multi-Account Quota Routing & Failover Contract

| Element | Protocol / Mechanism | Invariant / Boundary |
|---|---|---|
| **Profile Routing Priority** | `select-profile.sh --exclude-current` | Autonomous workers route to secondary accounts with highest quota; active IDE profile reserved for Lead Orchestrator. |
| **Quota Floor Circuit Breaker** | `remaining_fraction <= 0.05` | Immediate disqualification of profiles with <=5% quota; halts execution if all candidate profiles are below floor. |
| **Model Tier Selection** | `default-tier` / `escalation-tier` (mapped via `WORKER_MODEL_DEFAULT_TIER` / `WORKER_MODEL_ESCALATION_TIER`) | Low token footprint default; escalation to `escalation-tier` permitted only for complex architecture or max 1 retry after verification failure. |
| **Cooldown Tracking** | `<profile>/.multigravity/quota-history.jsonl` | 429 rate limit backoff and cooldown persistence to prevent immediate re-dispatch. |
| **Worktree Recovery** | Worktree verify on timeout | Runs `verify` inside worktree on timeout; if code 0 and matches `files_edit`, recovers diff cleanly. |

#### Hermetic Agent Sandbox & Container Isolation Contract

| Element | Protocol / Mechanism | Invariant / Boundary |
|---|---|---|
| **Tier 1 (Bubblewrap)** | `bwrap --unshare-all --ro-bind /usr ...` | Rootless user namespace, read-only system binaries, ephemeral tmpfs `/tmp`, worktree read-write bind, `--die-with-parent`. |
| **Tier 2 (Rootless Container)** | `podman run --read-only --cap-drop=ALL` | Rootless OCI container, read-only rootfs, `no-new-privileges`, memory (2G) and CPU (2.0) limits, tmpfs `/tmp` with `noexec`. |
| **Network Namespacing** | `--unshare-net` / `--network none` | Hermetic air-gap by default; egress permitted exclusively for explicit external API or dependency fetching tasks. |
| **Fallback & Escalation** | `audit-command-security.sh` | Static pre-execution audit for hazardous commands (`sudo`, `/etc` writes, curl pipes) when namespaces unavailable. |

#### LLM Gateway & Virtual Model Routing Contract

| Element | Protocol / Mechanism | Invariant / Boundary |
|---|---|---|
| **API Protocol** | OpenAI v1 (`/v1/chat/completions`, `/v1/models`, `/v1/hydra/models`) | Standard JSON schema, streaming SSE, tool calling via `hydra-llm-router`; discover operator-configured virtual aliases via `/v1/models` or `/v1/hydra/models` with zero provider-specific SDK lock-in. |
| **Virtual Model Routing** | `fast` vs. `deep` | Operator-configured virtual aliases (`fast` default for low-latency <1.5s intent/extractions; `deep` opt-in for complex reasoning/synthesis up to 1M tokens). |
| **Network Isolation** | `hydra_shared_net` (`external: true`) | Co-located sibling containers join `hydra_shared_net` for direct DNS `http://hydra-llm-router:3000/v1` (external hosts use `https://hydra-router.homelab.yegear.dev/v1`). Joining `hydra_router_internal` or legacy `hydra_ai_net` is strictly forbidden. |
| **Client Timeout & Budget** | `LLM_TIMEOUT_SECONDS >= 180` | Minimum 180s timeout for deep reasoning calls; minimum `max_tokens >= 60` on test probes to prevent empty completions caused by reasoning token consumption. |
