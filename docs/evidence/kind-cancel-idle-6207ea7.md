# Kind proof: an interrupt ends the turn, the Session returns to idle, the next message works

> **Build note.** This run used the wip build `c755736` (branch
> `wip/opensandbox-work-idle-exit`), which also holds the idle-exit change
> (c755736, inert here: `OPENMA_WORK_IDLE_EXIT_MS` unset). This file was moved
> onto the delivery branch `fix/opensandbox-work-reconnect` at e47477c (the
> file placement fix there is 0d5f120), which does not hold the idle-exit
> code. A re-proof on the delivery head is in
> `docs/evidence/kind-delivery-head.md`.

Date: 2026-12-04, local kind cluster `sandbox-dev`.

## Versions

- OMA: c755736 (branch `wip/opensandbox-work-idle-exit`) = 6207ea7 plus the
  idle-exit change, with `OPENMA_WORK_IDLE_EXIT_MS` unset, so that change was
  inert. The interrupt path is 6207ea7's.
- Sandbox image `oma-sandbox-claude:fix`
  (sha256:c58ee6378b878a7d80b63e5d6fea0229d1200b869997196b2a3b6f633ad8ee7b):
  node:22-slim, git, ca-certificates, procps,
  `@agentclientprotocol/claude-agent-acp@0.94.0`, the trusted launcher
  (`template/managed-launcher.mjs`) and the runner bundle
  (`node-work-item-cli.js`) built from that OMA commit.
- sandbox-service 5416b23 (the `oma` runtime in `sbx-b`; only the pod
  template's image was switched to the image above for the run).
- OMA main-node on the host, `SANDBOX_PROVIDER=opensandbox`,
  `OPENSANDBOX_RUNTIME=kubernetes`, acp-sandbox agent (Claude Code over ACP).

## Run

A turn asks the agent to run `sleep 300; echo done` with its Bash tool. Once
`sleep 300` runs in the Session's pod, one `user.interrupt` is sent; then a
follow-up message on the same Session.

- Session `session_orFiYiy7MrsQydEhULivw`, sandbox
  `sbxa23be6e84f6556c864ab23fe`, pod `sbx-b/dev-2604e28621`.

```
sleep alive=1 at 09:36:07
POST user.interrupt -> sevt_rrEg0zoDrrq-j1e5Chdqp
interrupt sent 09:36:08
09:36:10 status=running sleep_alive=0
09:36:12 status=running sleep_alive=0
09:36:14 status=running sleep_alive=0
09:36:16 status=running sleep_alive=0
09:36:18 status=idle sleep_alive=0
```

Events (in order):

```
user.message
span.model_request_start
session.status_running
session.usage
user.interrupt
session.status_idle {"type": "end_turn"}
-- follow-up "Reply with exactly the word: pong"
session.status_running
session.usage
span.model_request_end
agent.message pong
session.usage
session.status_idle {"type": "end_turn"}
```

## Result

- The `sleep` process tree was gone within 2 s of the interrupt.
- The Session was idle with `end_turn` 10 s after it.
- The next message on the same Session ran normally (`pong`, then idle).

## Cleanup

The Session was archived: its sandbox was released and the sandbox-service
list was empty. OMA was stopped. Left in `sbx-b`: only the `oma` warm-pool pod.
