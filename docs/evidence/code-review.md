# OMA fork code review (OpenSandbox managed launch, reconnect, cancel, proxies)

Review only, no fixes. Repository `oma-opensandbox-managed`, remote `fork`.

## Scope and refs

- Base: upstream `b51ca89`.
- Delivery head at review time: `fork/fix/opensandbox-work-reconnect` = **`f93e57ee`**
  (moved during the review from `6207ea7f`: the restack put the file-placement fix
  `0d5f1209` (was `26567da`), the MCP SSE streaming fix `d6616aee` and three evidence
  commits on it; it does **not** hold the idle-exit change).
- Idle exit: `c7557368` on `fork/wip/opensandbox-work-idle-exit` (head `963cc0ff`),
  reviewed as its own diff. It is WIP and its kind proof is still pending.
- Reviewed from a detached read-only worktree, since removed. The `code-review` skill was
  invoked at `high`, but it reviewed the sandbox-manager checkout (the session's cwd), not
  this diff, so its output was discarded. The review below was done by hand on
  `git diff b51ca89 f93e57ee` plus `git show c7557368`. Tests were not run (instructions).

## Summary

I found no critical or token-leak bug. The trust boundaries the fork adds hold: launcher
file checks, holder binding, exact locators, `x-oma-*` stripping and header value
filtering, and the stopping-Work read admission. The real issues:

1. Interrupt and Work-end kills can leave tool processes running (the SIGTERM-only tree
   pass in the `@openma/common` patch, and process-group kill vs `setsid`).
2. Skipping a Work sealed for another gateway origin can leave it stuck forever once every
   host has moved to the new `PUBLIC_BASE_URL`.
3. File placement runs on every Work dispatch, so it overwrites files the agent changed.

---

## Real bugs / risks

### M1. Tree kill can miss tool processes: SIGKILL never reaches orphaned descendants (medium, confidence high on code, medium on how often it happens)

`patches/@openma__common@0.14.0.patch`: `killProcessTree` gathers descendants through `/proc`
**at each call**. `NodeSpawner.kill` (patched `dist/acp-runtime/spawners/node.js` ~L184-193)
works like this:

- It sends SIGTERM to the tree, then waits 2 s for the **agent** to exit.
- If the agent exits, it returns and never sends SIGKILL.
- If the agent does not exit, SIGKILL calls `descendantPids` again. By then, children whose
  parent died on SIGTERM have been reparented to pid 1 (or a subreaper), so the `ppid`
  walk no longer finds them.
- `if (child.exitCode !== null ...) return` skips everything when the agent has already
  exited. Its `setsid` tools are then never signalled.

The Work-level kill does not cover these processes either.
`template/managed-launcher.mjs:396-418` signals only the runner's process group (`-pid`).
Claude Code's Bash tools run under `setsid`, which is exactly why the patch exists, so they
are outside that group.

Failure scenario:
1. The agent runs a tool that handles or ignores SIGTERM: `trap '' TERM; sleep 600`, a dev
   server with a slow graceful shutdown, or a `cmd &` whose bash parent has already exited.
2. The user sends `user.interrupt`, and after the 3 s grace the harness is stopped.
3. claude-agent-acp exits on SIGTERM, so `kill` returns.
4. The tool keeps running in the sandbox after the turn ends `end_turn`. The launcher's
   group kill does not reach it after the Work ends either. It survives until the sandbox
   is paused or deleted, using CPU and ports and possibly still writing to the workspace.

The kind proofs used `sleep 300`, which dies on SIGTERM, so they do not cover this.

### M2. A Work sealed for another gateway origin is skipped forever after a full `PUBLIC_BASE_URL` move (medium, confidence medium)

- `packages/control-plane-node/src/lib/node-environment-work-worker.ts` (`sameGatewayOrigin`
  branch, ~L219-222) throws `WorkDispatchRejectedError("gateway_origin_changed")` with no `stop`.
- `packages/managed-runtime-host/src/dispatched-environment-worker.ts` (~L221-242) then only
  logs, reports and `continue`s. The Work is neither ACKed nor stopped, and its reservation
  times out.

That is correct during a rolling change. But nothing ends the Work once **no** host can run
it, for example after every replica has moved to the new URL (the case 754263f0 originally
fixed by stopping).

Failure scenario: the operator changes `PUBLIC_BASE_URL` and all hosts roll. Works queued
before the change come back after each reservation timeout (60 s) on every host, are
skipped each time, and log `work.dispatch.rejected` each time. Their Sessions never run and
never fail.

To decide: a deadline, or stop once the Work is older than a rollout window. Alternatively,
document that operators must drain before changing the URL.

Related, low: `sameGatewayOrigin` returning `undefined` (sealed URL does not parse) still
throws a plain `Error`, so the drain stops at that Work. This is the stall 754263f0 fixed.

### M3. File placement runs on every Work dispatch and overwrites the agent's changes (medium, confidence medium)

`node-environment-work-worker.ts` (~L306) calls `sandbox.placeWorkFiles()` unconditionally
on every dispatch, after `prepareWorkEnvironment`. That includes an exact attach to the
Session's existing sandbox, and a sandbox restored from the Work checkpoint.
`NodeManagedSessionInputPreparer.placeFiles` (`node-managed-session-inputs.ts:351-366`)
downloads each file and writes it with `writeFileBytes`, which overwrites.

Upstream's session-execution path runs `prepareInputs` from `prepareSandbox` (cold
preparation), not on each warm reuse.

Failure scenario: the Session mounts `/data/attachments/report.csv` and the agent edits it
in place during turn 1. A new Work then starts: the next message after an interrupt, a
runner crash or host restart, or (with idle exit) any message after the idle period. The
original file is written back over the edit. Unplaceable files also re-emit the same
`session.warning` on every Work.

To fix: place files only when the sandbox is new to the Session (no restored checkpoint, no
exact attach), or skip files that already exist.

### L1. A stop that lands when no turn is running still kills the resident harness and ends in a failure settlement (low, confidence medium)

`packages/harness-runtime-acp/src/node-work-item.ts` (~L357-372, ~L402-462). `onWorkStopped`
covers the whole resident harness run, not one turn, and `active.completed` resolves only
when the harness exits. So after a stop notice the 3 s grace always fires (`stoppedByGrace`),
even if the turn completed within the grace. The comment there ("a turn that completed in
the meantime is an ordinary completion") does not hold for resident runners.

The catch block then runs:

- `settleInterrupted(admittedTurn)` returns `undefined`, because the turn already has a
  terminal.
- Execution falls through to `settleFailure(turnId, "run")` (when `workSignal` is not yet
  aborted) on that already-terminal turn.
- That is refused, and the runner throws an `AggregateError`.

Failure scenario: an interrupt arrives just as the turn completes, or the Work is stopped
while idle. The Work ends as a failed runner with noisy logs instead of a clean stop. The
canonical log is protected by the finalization CAS, so this is not data loss.

### L2. Supervisor stall over 30 s can run two managed processes in one slot (low, confidence medium)

`template/managed-launcher.mjs`:

- `busy()` (L255-259) treats a `starting` record older than `STALE_MS` (30 s) as free.
- `start()` gives up after 10 s, but when the supervisor has already taken the handoff it
  throws "outcome unknown" and leaves the record `starting`.
- The supervisor's `spawn` persist (L376-380) checks only `record.status === "starting"`,
  not `data.current === id`.

Failure scenario: the supervisor is slow (lock contention, a very loaded pod) for more than
30 s. A second `start` is accepted and launches a new runner. The first supervisor then
spawns its child too and marks the old record `running`. Two runners now share the
sandbox. This is unlikely, because the adapter closes the launcher on an unknown outcome
and a new adapter object is needed first.

### L3. Read-only reconnect does not close its SDK client (low, confidence low)

- `opensandbox.ts` `connectReadonly` returns a full `OpenSandbox` around a
  `Sandbox.connect` client.
- `NodeSessionSandboxes.reconnectWork` (`node-session-sandbox.ts:279-347`) never closes it,
  whether it throws (locator mismatch, authority changed) or returns.

Failure scenario: a host that retries finalization reconnects many times and builds up open
SDK clients or keep-alive sockets. Whether this leaks depends on what the SDK's `close()`
holds, which I did not check.

### L4. MCP SSE pass-through: the observer branch outlives the client unless `request.signal` aborts (low, confidence low)

`packages/http-routes/src/proxy/mcp-proxy-forward.ts` (d6616aee, `finish`): `response.body.tee()`.
Cancelling the caller's branch does not cancel the source while `readCapped` still reads
the other branch. The upstream fetch carries `exchange.signal` = `request.signal`, so this
is safe only if the Node adapter aborts that signal on client disconnect.

If it does not: every abandoned `subscriptions/listen` stream keeps an upstream connection
open until the upstream closes it.

If it does: each normal client disconnect logs `mcp_proxy.stream_observe_failed`, which is
log noise.

Worth a test with a client that disconnects.

### Idle exit (`c7557368`, WIP; not on the delivery head)

I checked the following and found no bug:

- The idle race in `work-turn-coordinator.ts`: an abandoned `iterator.next()` loses nothing,
  because consumption happens in common's `beforeDispatch` after a command is yielded
  (`@openma/common/dist/managed-runtime/index.js:146`), not inside `commands()`.
- `pauseIdleWorkSandbox` runs under the slot handoff and re-checks that no Work is live.

Points to settle before it ships:

- **I1 (low).** `suspendAfterRetire` runs after **any** retire of a non-current Work, not
  only idle exits: interrupts, failures, lease loss. With idle exit enabled, every
  interrupt therefore pauses the sandbox. On a filesystem pause (snapshot, pod freed) the
  next message waits for a resume.
- **I2 (low, uncertain).** `pauseIdleWorkSandbox` calls `sandboxes.build(...)`, which
  registers a facade for the Session. If `build` replaces the facade in
  `NodeSessionSandboxes.current`, a later `get()` (for example
  `checkpointNativeWork`'s facade lookup) gets the pause facade, which has no
  `workAuthority`. Worth confirming.
- `turnsInFlight` counts only `session.prompt`. A turn id the harness never completes keeps
  the runner resident. That direction is safe.
- The kind proof (N idle sessions paused, pods freed, a paused Session's next message works
  with files intact) is still missing, as the commit says.

---

## Nits

- `managed-launcher.mjs:198-202` `State.write`: the tmp file `state.json.<pid>.tmp` is
  opened with flag `"w"`, which follows a symlink, unlike every other file the launcher
  touches (`O_NOFOLLOW` / `wx`). Only the same user can plant one, so there is no privilege
  gain. Make it consistent with `wx`.
- `managed-launcher.mjs:232`: the lock release `rmSync(lockFile)` could remove a lock that
  another waiter re-took after renaming ours as stale. That needs a holder stalled over
  30 s.
- `session-metadata-headers.ts`: a card can hold a literal `X-Oma-Foo` and a template
  `x-oma-foo` (case variants are different keys). The template overrides the literal when
  the Session has a value, and the literal is sent when it has none. Validation could
  refuse case-insensitive duplicates.
- `node-session-sandbox.ts` `reportUnplacedFiles`: the provider error text goes into a
  client-visible `session.warning` (today "OpenSandbox request failed (HTTP 500)"). This is
  fine as long as provider errors never carry internal URLs.
- `environment-setup.ts` (8724b833): a preinstalled harness matched on id@version skips the
  registry install and any integrity pin. The operator vouches for the image, so this is
  acceptable; worth a line in the docs.
- Metadata headers are attribution, not authentication: anyone who can create or update the
  Session through the API chooses the value. The upstream gateway must not treat
  `x-oma-multica-task-id` as proof. Document this for the gateway owners.
- The host-restart finalization through `connectReadonly` (0f2f6ded) has unit tests but no
  kind proof among `docs/evidence/`.

---

## Checked and found sound

- **Launcher privilege checks** (`managed-launcher.mjs`):
  - `trustedFile`: regular, uid 0, not group or other writable, `nlink === 1`. It is
    applied to the launcher itself and to the command.
  - The request file is opened `O_NOFOLLOW`, checked with `fstat` (owner = euid, mode
    `& 077 == 0`, one link) and unlinked before parsing.
  - The state dir is checked with `lstat` (own, 0700). State and log files are opened
    `O_NOFOLLOW`, and the handoff is written with `wx`.
  - Native errors are not echoed back; only the launcher's own messages are.
  - The README is right that this is launch integrity, not secrecy (same uid). The kind
    pods run as `node`, so the root-owned checks do mean something there.
- **Holder binding:** the launcher's checksum and SHA-256 of the random part match
  `sandboxTokenSha256`. The sandbox id is bound in. `exact()` refuses unbound records when
  identity or `requireBound` is given, and refuses a holder or identity mismatch.
- **Kill targeting:**
  - `groupOf` refuses a live leader with a different start time.
  - A dead leader's group is checked by pgrp membership. Linux keeps the pid number
    reserved while it is any process's pgid, so a reused pid is never signalled.
  - The supervisor runs in its own group and survives to record the exit.
  - Kill on an `exited` record still clears group leftovers.
  - The slot stays busy while anything in the group lives.
- **Adapter** (`managed.ts`):
  - The credential stays off argv (owner-only request file, removed in `finally`).
  - An unknown outcome closes the launcher.
  - `restore` requires the bound identity and holder and checks status, so a slot match
    alone is not enough.
  - `inspect` checks the reply's sandbox id against the adapter's.
  - The gone-sandbox case answers exited only when the provider definitively reports it
    stopped or absent (d306341c).
- **Reconnect authority** (`reconnectWork`): the provider name must match the recorded
  handle. The locator is checked field by field (sandbox id, identity, attempt, holder
  hash, status vs terminal and republish). The fingerprint is re-checked in `isCurrent`.
  `connectReadonly` never resumes or renews, and reports gone only for
  terminated/deleted/failed or a 404.
- **Inference metadata headers:**
  - Inbound `x-oma-*` is dropped by `copyInboundHeadersForUpstream` before the card's
    headers are applied, so a sandbox can neither forge nor keep one (and there is a test).
  - Values must be printable ASCII (`[\x20-\x7e]`, so no CR/LF or control characters),
    non-empty and at most 1024 characters.
  - Names must match `x-oma-[a-z0-9-]`, and keys are limited to `[A-Za-z0-9_.-]{1,128}`.
  - Templates are split out on read in both repos (SQL and in-memory), so host harnesses,
    the probe and the CF path never send one as written. Create and update validate.
  - Metadata comes from the token-scoped Session (`findProxySession`), never from another
    Session's.
- **Stopping-Work read admission:**
  - `authenticateWorkInputBearer` admits `stopping` only for the exact `inputs-read` path.
  - Lease, generation, holder and secret are still checked.
  - The route answers `{type:"stopped"}` without reading, and refuses consume for a
    stopping claim (two layers).
  - The synthetic interrupt comes only from the live pump's reader. The recovery reader
    throws.
  - `settleInterrupted` finalizes only an orphaned consumed turn, under the CAS revision.
  - The process-global stop notice is safe because the runner CLI runs one Work per process.
- **Work dispatch rejection:** `stop: true` (missing or archived Session or Environment) is
  the only path that force-stops. A report or stop failure ends the drain as an ordinary
  dispatch failure. `isWorkDispatchRejected` also matches by shape across package copies.
- **Release on Session stop** (13267958, b0360e60):
  - The release now runs for every placement.
  - It is best effort (a lookup or release failure is logged, not raised).
  - The `Object.create` wrapper only overrides two methods, and the router uses TS
    `private`, not `#` fields, so the wrapper works.
  - A double release is idempotent for session-execution sandboxes.
- **`@openma/common` EPIPE patch** (9b740281): the permanent stdin error listener and the
  mapped rejection are correct, and the exit is still reported through `exited`.
- **File placement** (0d5f1209): each file is tried on its own, and a failure becomes a
  warning instead of aborting. Mount paths come from upstream's `planSessionResourceMounts`
  (the same validation as `prepareInputs`). M3 is the only issue there.
- **Work finalization logging** (e16bee7d): messages are bounded to 500 characters, and the
  holder is never logged (there is a test).
