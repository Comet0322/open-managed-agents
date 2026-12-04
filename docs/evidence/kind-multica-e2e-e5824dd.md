# Multica e2e on the delivery head e5824dd: cancel ×5 (the first right after deploy), a, b, h

Date: 2026-12-04 (times +08:00), local kind cluster `sandbox-dev`. This is
a normal build: no spike patch, both c1 fixes in (f5d50e8 server, 62bb3ee
runner).

## Versions

The harness `multica-oma-e2e` `scripts/oma-e2e` at 356e4cb7b ran
`up.sh ../multica-oma-pr9 --take-kind`, with
`OMA_E2E_OMA_REF=e5824dd8` and `OMA_E2E_SANDBOX_SERVICE_REF=c9914f1`.

- OMA e5824dd8b. Sandbox image `oma-e2e-sandbox:e5824dd8b87e`, built by the
  harness from that commit.
- sandbox-service c9914f181 (execd from the OpenSandbox security fork).
- Multica `oma/final` cfd91622b: 8bb0e5b6b ("interrupt a cancelled session
  once and let it settle") plus an evidence commit.

`up.sh` finished at 13:37. c1 started at 13:38:10, so it is the first cancel
after the fresh deploy, the timing at which the Multica rerun's c1 failed.

## c: cancel through Multica during `trap '' TERM; sleep 300`

| run | process gone | idle after the cancel | user.interrupt events | work-finalize | next comment |
|---|---|---|---|---|---|
| c1 | 5 s | 11 s | 1 | 200 committed | completed, `pong`, same session |
| c2 | 4 s | 11 s | 1 | 200 committed | completed, `pong`, same session |
| c3 | 2 s | 11 s | 1 | 200 committed | completed, `pong`, same session |
| c4 | 2 s | 11 s | 1 | 200 committed | completed, `pong`, same session |
| c5 | 2 s | 11 s | 1 | 200 committed | completed, `pong`, same session |

Sessions: `session_-Q3BodhJF4TuZmMy0OGR7`, `session_a7cSxcayHyqw-AirBNFEx`,
`session_nmAujUCCxunmpsUCBMdr3`, `session_26BW5b_jvTA9xnARldWCo`,
`session_Kh6zbqJ9Q5Ya-fCX2iz9e`. Each task ended `cancelled`.

The OMA log over the whole run (05:38–05:42Z) has `inputs-read` 409: 0 and
`work-finalize` rejected: 0.

## a, b, h

- **a: PASS.** Session `session__lMlnZ1ZzejVkt2TVKEUw`, completed in 17 s
  (baseline 15 s, limit 30 s). Issue `in_review`, the agent's comment posted
  through Multica MCP.
- **b: PASS.** The follow-up reused `session_ZzSoMqBVbakPoatsx9VJu` and
  remembered the first turn (`word10459`). Both turns completed (15 s).
- **h: PASS.** The agent read `/data/attachments/e2e-probe.png` (40×30, red
  and blue halves), with 0 calls to `attachment_download`. The pod had the
  file under `/data/attachments`. The report run's `e2e-report.md` landed on
  the issue (`e2e-report-3028`).

## State after

The harness deployment is left up on kind (sandbox-service c9914f1, OMA
e5824dd8) for the next step.
