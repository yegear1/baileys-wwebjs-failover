# TASK.md — Current Task and Roadmap

> WHAT to do now. Detailed history lives in `git log`. User requests during conversation
> take precedence — report discrepancies before acting.

---

## Active Task

### [06.4] Reliable Inbound Publication

**Status:** `RUNNING`
**Objective:** Preserve distinct inbound messages and remove the failure window between deduplication and inbox publication.

- [x] Prefer the WhatsApp message ID scoped to the conversation. Use a text and media digest fallback for events without a comparable ID.
- [x] Commit deduplication and inbox publication in one Redis script. Retry ambiguous results by the same identity and surface exhausted publication failures.
- [x] Verify with real Redis that cross-engine identity fixtures and a lost Redis response produce one inbox item, distinct IDs with repeated content produce two, and a rejected write leaves the event retryable.
- [ ] Validate replay during a prolonged Redis outage with both real drivers. If replay is unavailable, use durable ingress staging before considering the event accepted.

**Implementation checkpoint:** `cf554e4`. `pnpm test` passed 281 tests, including real Redis coverage. `pnpm typecheck`, `pnpm lint`, `pnpm build`, and `git diff --check` passed. Live-driver replay remains open.

---

## Completed Tasks Log

| Task | Title | Commit(s) | Date |
|---|---|---|---|
| [06.2] | Redis Persistence Hygiene & Worker Exponential Backoff | [`bc96b43`](file:///home/luis/Github/ye-dev/baileys-wwebjs-failover/bc96b43) | 2026-11-05 |
| [06.1] | Configurable GATEWAY_MODE (failover vs baileys_only) | [`e201c97`](file:///home/yegear/github/ye-dev/baileys-wwebjs-failover/e201c97) | 2026-11-03 |
| *(Archived)* | Tasks [00.0] through [05.3] archived to [`.agent/ARCHIVE.md`](ARCHIVE.md) under `[v0.1.0]` | [`c2b22c8`](file:///home/yegear/github/ye-dev/baileys-wwebjs-failover/c2b22c8) | 2026-11-02 |

---

## Backlog (Upcoming, in priority order)

> Tag pre-approved tasks having strictly disjoint file scopes with `` `` and `Paths: ...` for concurrent `task-queue` execution.

- **[06.5] Recoverable Outbound Dispatch.** Preserve existing queues, payloads, and priority. Reserve each item with a unique ID, source queue, and recovery deadline before sending. Complete the reservation after success or confirmed transfer to retry or DLQ. Recover abandoned items after restart and distinguish uncertain external delivery. Prove recovery with real Redis by interrupting the worker after reservation and by rejecting retry and DLQ writes. Rehearse draining or returning pending reservations before reverting to an older worker.
- **[06.3] Operational Observability & Production Rollout Verification.** Resume after both queue changes. Run the candidate pinned by digest in an isolated production canary with separate Redis, volumes, and paired test sessions. Disconnect Baileys while Redis and WAN stay available. Reconcile IDs at the recipient and inbox before, during, and after the WWebJS promotion and automatic failback. Proposed acceptance is first confirmed WWebJS delivery within 60 seconds of `FENCING`, all test IDs accounted for, zero unexpected duplicates or DLQ entries, and zero abandoned reservations. Verify the main account in an approved window or observe a live transition. Abort on confirmed loss, flapping, more than one minute of downtime, or sustained DLQ growth. Preserve the previous image digest and apply the rollout runbook.

---

## Release / Cycle Wrap-up (Not the next task)

Release/tag only with explicit human request. When triggered, the ID is `[99.1]`. Do not number feature, hygiene, or CI tasks as `99.x`. Do not calculate next task ID from this section.

---

## How to Keep this File Lean

1. Detail only in the active task. When complete $\rightarrow$ log one line and promote the next task.
2. Backlog is a list of titles. Full spec only when an item becomes the active task.
3. Next ID = last ID in log (or active task). Cycle wrap-up and `[99.1]`: see `AGENTS.md`.
