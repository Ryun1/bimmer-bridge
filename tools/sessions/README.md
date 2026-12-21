# tools/sessions: the trips' job lists and calls

The job lists and tool calls run at the car, kept so a run can be repeated or replayed at the
desk. A job list is a JSON array of `{ "ecu": …, "job": … }` for `car-compare.ts run --jobs` and
`m2-corpus.ts build --jobs`; a call is `{ "tool": …, "args": { … } }` for `mcp-call.ts`
([tools/README.md](../README.md)). `tools/test/car-compare.test.ts` reads the four job lists and
holds each to `gate-refused.json`: no list may hold a read the gate screen refused.

| File | What it is |
|---|---|
| `session-b.json` | job list: `NVE_65 IDENT` (one job) |
| `session-c.json` | job list of 20 jobs: the four of `ediabas_vehicle_status` (`UTILITY STATUS_ZUENDUNG`, `UTILITY STATUS_UBATT`, `TMODE LESE_SPANNUNG_KL30`, `TMODE LESE_SPANNUNG_KL15`), then fault and info memory, `IDENT`, `KGM_60`'s three history blocks, `CAS`'s wake-up status, `KOMB60`'s `STATUS_KL30_H_ZAEHLER` and `STATUS_KLEMMENSPANNUNG` and `CAS C_FA_LESEN` (whose reply holds the VIN) |
| `session-d-warm.json` | job list: `UTILITY STATUS_UBATT`, `NVE_65 IDENT` |
| `session-e-volts.json` | job list: `KOMB60 STATUS_KLEMMENSPANNUNG` |
| `session-e-mcp.json` | call: `ediabas_read_faults` of `NVE_65` |
| `session-f-status.json` | call: `ediabas_vehicle_status`, no arguments |
| `gate-refused.json` | not a job list: the jobs whose first telegram the frame gate refuses, as the gate screen wrote them (`gate-screen --refused`, [reference/harness/README.md](../../reference/harness/README.md)) under job policy version 5 (`policyVersion`): 243 `refused` entries (`ecu`, `job`, `service`, the first telegram's service byte) and 7 `unscreened` entries (`ecu`, `reason`) |
