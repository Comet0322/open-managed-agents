# Kind proof: idle exit pauses idle Sessions' sandboxes, frees their pods, and resumes them with their files

Date: 2026-12-04 (UTC), local kind cluster `sandbox-dev`.

## Versions

- OMA `wip/opensandbox-work-idle-exit-3` at 2a3c981: the delivery branch's
  code through e5824dd plus the idle-exit commits. The run used
  `OPENMA_WORK_IDLE_EXIT_MS=60000` and `OPENSANDBOX_PAUSE_KEEPS=workspace`.
- Sandbox image `oma-sandbox-claude:fix`
  (sha256:99c5054ac46e04f48183de9fa85927ee3e876c05a6ec65a824b9760c66588ceb),
  with the runner bundle (`acp.work.idle_exit` in it) and the launcher, both
  built from that branch.
- sandbox-service c9914f1. The `oma` runtime has `max: 4` pods and snapshots
  `/workspace` on pause (the pod is deleted). Only the dev template's image was
  switched to the image above.

## Four idle Sessions paused, pods freed, a new Session runs, a paused one resumes with its files

`drun/idle-proof.sh 4`:

```
05:56:49 sessions 1–4 (session_nRjtXMaFTu-0VCZ63eUhS, session_NjgjpN9zqT21qHAXM34jE,
         session_YBstxCgHaKuCUSrWBvofH, session_ju9_GSaMxm1yxOf39lf0N) each write
         /workspace/marker-N.txt (marker-1-196767493, …)
05:57:12 all 4 first turns idle; 4 sandboxes Running, 5 oma pods (4 + warm)
05:58:02 paused=0/4
05:58:12 paused=3/4
05:58:22 paused=4/4   oma pods: 1 (the warm pod)   session statuses: idle idle idle idle
05:58:23 new session session_UfjGwRj3kEsuiorn--FAl: "fresh", end_turn (12 s)
05:58:35 next message to paused session 1: `cat /workspace/marker-1.txt`
05:58:53 session 1: agent.message marker-1-196767493, end_turn (18 s)
         its sandbox sbxbcc78a0a2902cd99df66fd88 is Running again (the same
         sandbox, resumed, not a new one); the other three stay Paused
05:58:54 session.status_terminated events in all 5 sessions: 0 0 0 0 0
```

The OMA host logged `sandbox_resumed_without_marker runtime=…` for the
resumed sandbox. Its pause kept only `/workspace`, so the generation marker in
`/tmp` was gone, and with `pauseKeeps: "workspace"` the core kept the sandbox
instead of releasing it (96b65a9).

## An interrupted Session: not paused right away, paused once quiet for the window

`drun/interrupt.sh`, then the sandbox state every 10 s. Session
`session_1pE-o3X0wl1JhcKTXtEsj`, sandbox `sbx23fb139d3ae541ddf760cb21`.

```
14:10:47 (+08) interrupt during `trap '' TERM; sleep 300`; 14:10:57 idle, end_turn
06:10:58–06:12:08 sandbox Running
06:12:18 sandbox Paused   (the idle window from the last event, plus the stopped Work's lease)
06:12:33 next message: pong; session.status_terminated events: 0
```

## Findings fixed during the proof (all on idle-exit-3)

1. **A resumed sandbox was deleted.** Its generation marker in `/tmp` was not
   kept by a workspace-only pause, so the core treated it as recycled and
   released it. Fixed by `pauseKeeps` (96b65a9).
2. **A paused Session's next message never ran.** The new Work's bootstrap
   stopped at `gap: terminal_attribution`: upstream expects a new Work only
   after an interrupt. Fixed by 5dde96c: a turn that an earlier Work consumed
   and finished itself is passed over. Before that fix, the Work started a
   runner, never acknowledged it, and was reclaimed every 90 s.
3. **An interrupted Session kept its pod.** It was skipped right after the
   interrupt (7e99715), but then no runner was left to exit on idle.
   40abcc8 re-checks once the idle window has passed. 2a3c981 stops a
   `stopping` Work past its lease (an interrupted Work stays `stopping` after
   its runner left) from counting as live.

## Expected behaviour, not a bug

After a resume, the next turn warns `acp_semantic_recovery` ("Agent-native
session state was unavailable; continued from canonical OpenMA history"). The
native Claude state lives outside `/workspace`, so the pause does not keep it,
just as after an interrupt. The turn continues from OMA's history.

## Base failure, not ours

`packages/sandbox-port-kit` `test/relay-bundle.test.ts` "starts as a plain
node process…" also fails on upstream b51ca89.

## Tests

On this branch:

- harness-runtime-acp 532/532
- session-runtime 474/474
- managed-agents-application 356/356
- http-routes 144/144
- main-node (idle pause, files, session sandbox, e2b, origin) 72/72

Typecheck is clean in all affected packages.

## Cleanup

All Sessions archived. OMA and the port-forward stopped (see the report).
