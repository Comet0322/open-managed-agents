# Kind proof of the review fixes M1 and M3 on the delivery branch

Date: 2026-12-04, local kind cluster `sandbox-dev`, one OMA session.

## Versions

- OMA: `fix/opensandbox-work-reconnect` at 8c3809d. That head holds the
  review fixes M1 (26c597e, the tree kill), M3 (75c2a10, placement never
  overwrites), M2, L1–L4, and no idle-exit code.
- Sandbox image `oma-sandbox-claude:fix`
  (sha256:0fbc5fc6c56ed2728c71da2279087a7b9be9c44453d8ae0672244271a23cc17b).
  It was built from that head: the runner bundle (with the patched
  `@openma/common` kill path: `OPENMA_PROCESS_TREE` is in the bundle) and the
  launcher, plus node:22-slim, git, procps and
  `@agentclientprotocol/claude-agent-acp@0.94.0`.
- sandbox-service a8200b3.

## Run

Session `session_bdegA1A8gUsmWZ6rIty6a`, sandbox
`sbx8aa2962b54c67d61c1b94aea`, pod `sbx-b/dev-ed1755d44e`. It has one file
resource, `/data/attachments/report.csv`, holding `line,original`.

1. Turn 1: the agent appends `line,agent-edit` to the attachment.
2. Turn 2: the agent runs `trap '' TERM; sleep 300; echo done`. Once it is
   running, one `user.interrupt` is sent. That stops this Work.
3. Turn 3 runs on a new Work, which places the Session's files again. The
   agent runs `cat /data/attachments/report.csv`.

```
03:22:49 turn 1: line,original / line,agent-edit
03:22:54 tool running (pod processes):
  324 /bin/bash -c ... eval 'trap '"'"''"'"' TERM; sleep 300; echo done' ...
  325 sleep 300
  sleep SigIgn: 0000000000004004        <- SIGTERM (bit 0x4000) ignored
03:22:54 interrupt sent
03:22:56 status=running sleep300=0
03:23:03 status=idle sleep300=0
03:23:08 after 5 s: processes in the pod:
  1 /opt/sandbox-execd/execd --init ... -- tail -f /dev/null
  29 tail -f /dev/null
  (and the listing's own sh)
03:23:21 turn 3: line,original / line,agent-edit
kubectl exec cat /data/attachments/report.csv: line,original line,agent-edit
Works that placed files for the Session: 2
```

Events: turn 1 ended in `end_turn`, then `user.interrupt`, then
`session.status_idle {"type": "end_turn"}`, then turn 3's `end_turn`. The
session never reached `terminated`.

## Result

- **M1.** The `sleep` ignored SIGTERM and ran in its own session under the
  Bash tool's `setsid`. It was gone within 2 s of the interrupt. The
  Session was idle 9 s after the interrupt, and nothing of the agent's was
  left in the pod.
- **M3.** The second Work's file placement ran (two `session-files`
  operations) and kept the agent's edit; the agent read it back.

## Observed, not a regression

The new Work after an interrupt reports `session.warning`
`acp_semantic_recovery`: "Agent-native session state was unavailable;
continued from canonical OpenMA history." The interrupted turn leaves no
native checkpoint. The cancel proofs on 6207ea7 (01:36) and f93e57e (02:09)
show the same warning on their follow-ups, before these fixes. The
follow-up works either way.

## Cleanup

The Session was archived: its sandbox was released and the sandbox-service
list was empty. OMA was stopped.
