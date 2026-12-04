# Kind proof on the delivery head: interrupt, idle and next message; file placement at /data/attachments

Date: 2026-12-04, local kind cluster `sandbox-dev`, one OMA session.

## Versions

- OMA: `fix/opensandbox-work-reconnect` at 2f3fc75. It holds 6207ea7 (the
  interrupt), 0d5f120 (file placement) and d6616ae (MCP SSE streaming), and
  **not** the idle-exit change: the runner bundle built from it contains no
  `acp.work.idle_exit`.
- Sandbox image `oma-sandbox-claude:fix`
  (sha256:9e77fe458c7a245e70997e7f7609fd365b9f2d629bd228ae07069b02b145f618),
  rebuilt with that runner bundle: node:22-slim, git, procps,
  `@agentclientprotocol/claude-agent-acp@0.94.0` and the trusted launcher.
  Both pods below ran this image ID.
- sandbox-service a8200b3: oma pods have `/data` and `/mnt/session/uploads`
  volumes, and egress per runtime. Only the dev template's image was switched
  to the one above.

## 1. Interrupt → idle → next message

Session `session_BXN577UCtOGq0OOXaNBYo`, sandbox
`sbx33abad02163e3bc39e90a47f`, pod `sbx-b/dev-019a6db21a`.

```
sleep alive=1 at 10:09:06
interrupt sent 10:09:06 (sevt_GKJe3sFdzHqjYCWu2Ly1l)
10:09:08 status=running sleep_alive=0
10:09:10 status=running sleep_alive=0
10:09:12 status=running sleep_alive=0
10:09:14 status=idle sleep_alive=0
events: user.message, session.status_running, user.interrupt,
        session.status_idle {"type": "end_turn"}
-- follow-up "Reply with exactly the word: pong"
agent.message pong
session.status_idle {"type": "end_turn"}
```

The `sleep 300` process tree was gone within 2 s. The Session was idle with
`end_turn` 8 s after the interrupt, and the next message worked.

## 2. File placement

Upload `file_zYko4OVjTNZhMV_R8oXZ3` (69-byte PNG, md5
`ee76702403cd15dbc71587365494cbe5`). Session `session__Z709Ed64v-nmx1Ra7sbi`
has two file resources for it: `/data/attachments/e2e-probe.png`, and
`/etc/oma-unwritable/e2e-probe.png`, which the non-root user cannot create.
Sandbox `sbx305fbeb053c49848215a889e`, pod `sbx-b/dev-e7905f43f4`.

```
session.warning session_resources 2026-12-04T02:50:46.318Z
  File resource file_zYko4OVjTNZhMV_R8oXZ3 could not be placed at
  /etc/oma-unwritable/e2e-probe.png: OpenSandbox request failed (HTTP 500)
agent.tool_use {"command": "ls -l /data/attachments && md5sum /data/attachments/e2e-probe.png"}
agent.message
  -rw-r--r-- 1 node node 69 Dec  4 02:50 e2e-probe.png
  ee76702403cd15dbc71587365494cbe5  /data/attachments/e2e-probe.png
session.status_idle {"type": "end_turn"}
kubectl exec: uid 1000, the same file and md5;
  ls /etc/oma-unwritable: No such file or directory
```

## Cleanup

Both Sessions were archived: the sandbox-service list was empty and OMA was
stopped. Left in `sbx-b`: only the `oma` warm-pool pod.
