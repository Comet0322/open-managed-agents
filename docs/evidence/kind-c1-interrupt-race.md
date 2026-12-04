# Kind proof: an interrupt that races an inputs read still ends the turn (Multica e2e c1)

Date: 2026-12-04 (times below +08:00), local kind cluster `sandbox-dev`.

## The failure

In the Multica cancel rerun, 1 run in 18 (c1, on OMA a2235aa) sent one
interrupt; the tool died, and the session stayed `running`. The OMA log showed
`inputs-read 409` right after the interrupt, then nothing for that Work.

Cause, from the code and reproduced below:

1. The route authenticated the runner's read while the Work was still
   active. The interrupt was accepted and stopped the Work before the read's
   own fence ran.
2. The read was rejected, and the route answered 409. The runner acts only
   on `stopped`, so it never heard of the stop.
3. The turn's final input drain (`drain-turn`) then failed on the 409. The
   runner leaves a drain-turn failure unsettled by design, and exited.
4. The consumed turn had no terminal, and the Work stayed `stopping` past its
   lease. Nothing settles that until new input arrives; a repeated
   `user.interrupt` did not (tried below).

## Fixes (delivery branch `fix/opensandbox-work-reconnect`)

- f5d50e8, server side: a rejected read is asked again with the same
  credential. If the Work is now stopping (same Work and generation; lease
  and generation still checked), the read answers `stopped`, not 409.
- 62bb3ee, runner side: on a drain-turn failure with no stop heard and no
  terminal published, the runner reads once more. If the server says
  `stopped`, the turn is settled as interrupted (`end_turn`), as a heard stop
  would be. Otherwise the failure stands.

## Runs

Every run is one turn of `trap '' TERM; sleep 300` and one `user.interrupt`
(`drun/interrupt.sh`). The image was `oma-sandbox-claude:fix`, and
sandbox-service c9914f1 was redeployed fresh (`up.sh`).

- **Fresh deploy, a2235aa, unmodified.** Interrupt at 12:53:13, idle at
  12:53:22. The race (a few ms in every 500 ms read) did not hit.
- **Injected, a2235aa** (spike only: a stopping Work's read answered 409).
  Reproduced the stuck state: the runner crashed with
  `Managed turn finalization failed (drain-turn): Work inputs HTTP 409` and
  the session stayed `running` for more than 4 minutes. A second interrupt was
  accepted, and the session was still `running` 60 s later.
- **Widened race, A: a2235aa** (spike only: 1.5 s between the route's
  authentication and the read). Session `session_acS2cHqF6N_nPiyolMjGo`:
  interrupt at 13:07:53, `inputs-read 409`, still `running` at 13:08:37.
  This is c1 again, through the race itself.
- **Widened race, B: f5d50e8 (server fix)**, three runs:

  | session | interrupt | idle |
  |---|---|---|
  | `session_Tt2IlDgkWL1KSBKKIGBja` | 13:13:01 | 13:13:11 |
  | `session_xXAvWiltBpMtFNBL5wapT` | 13:17:20 | 13:17:31 |
  | `session_HDwsStYkc_-rQ_pfQv_-6` | 13:21:40 | 13:21:51 |

  inputs-read answered 409 zero times.
- **Widened race, C: 62bb3ee runner with the server fix reverted** (the
  runner fallback alone; image rebuilt from 62bb3ee, sha256:d10d23bb…), two
  runs:

  | session | interrupt | idle |
  |---|---|---|
  | `session_qa_CMy79sZHL83WauVAjS` | 13:28:18 | 13:28:26 |
  | `session_NJE2d2Xk72A2wtF-rVFPa` | 13:32:35 | 13:32:44 |

  Each run had one 409, and the runner logged
  `acp.work_item.stop_found_after_drain_failure`.

## The bridge's 60 s re-interrupt

On the old code, a repeated interrupt did not recover a session stuck this
way (see the injected run). The Work was already stopping, and nothing settles
its open turn. With these fixes the stuck state does not arise from a 409:
either the read says `stopped`, or the runner finds the stop after the drain
fails. A runner that dies for any other reason still leaves its turn open
until the next user message, whose Work settles the orphaned turn as
`retries_exhausted`.

## Cleanup

All sessions archived. The spike patches (409 injection, widened window,
reverted route) were never committed and are reverted.
