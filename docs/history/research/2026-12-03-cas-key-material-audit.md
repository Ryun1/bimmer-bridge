# CAS jobs refused in job policy version 7, the key-material audit and the pre-flight regression check

> Historical record: job policy version 7 (release 0.14.0), the CAS key-material audit and the
> first pre-flight regression check, all of 2026-12-03, moved word for word from docs/safety.md.
> For the current state, see [docs/safety.md](../../safety.md#jobs-refused-by-module-and-why).

## Policy version 7: the CAS jobs refused, and why (0.14.0)

Version 7 (2026-12-03) adds `deny.ecuJobs` entries only; the file's shape is unchanged. Each
entry has its reason in `policy/deny-reasons.json`. The CAS entries are on every name that
carries the CAS entries (`CAS`, `CAS_RR` and the groups `D_0032`, `D_0040`, `D_CAN`, `D_CAN2`,
`D_CAS`, `D_EXX`, `D_FDM`, `D_MOST`, `D_RLS`); `CAS4` and `CAS4_2` (a later CAS whose jobs send
differently; this car has `CAS.prg`) get `STATUS_EWS4_SK` only.

| Job | Ruling | Reason (as the refusal prints it) |
|---|---|---|
| `STATUS_WAKEUP_HISTORY` | refused: would latch | sends $31 2A (start routine); the telegram gate refuses it and would latch the agent |
| `STATUS_KL15_ABSCHALTUNG`, `STATUS_CC_DATEN_ARG`, `STATUS_FNDCOM_FUNKTION` | refused: would latch | sends $31 (start routine); the telegram gate refuses it and would latch the agent |
| `STATUS_CAS_DIAGNOSE` | refused: would latch | sends $30 01 01 (I/O control, report current state); the gate allows $30 only as reviewed exact telegrams, none for CAS, so it would latch the agent |
| `STATUS_EWS4_SK` | refused: key material | returns immobiliser/key secrets (the EWS4 secret keys: STAT_EWS4_SERVER_SK, STAT_EWS4_CLIENT_SK in CAS.prg; STAT_EWS4_TRSP_SK, STAT_EWS4_DMEDDE_SK in cas4.prg) |
| `STATUS_ISN` | refused: key material | returns immobiliser/key secrets (DATEN: the ISN) |
| `STATUS_SCHLUESSEL_DATEN` | refused: key material | returns immobiliser/key secrets (SECRET_KEY, PASSWORD_TRANSPONDER) |
| `STATUS_MECHANISCHER_SCHLUESSELCODE` | refused: key material | returns immobiliser/key secrets (SCHLUESSELCODE: the mechanical key code) |
| `STATUS_TRANSPONDER_PAGE` | refused: key material | returns immobiliser/key secrets (TRANSPONDER_PAGE: raw transponder data) |
| `STATUS_XTRSP_TEST_DATA` | refused: key material | returns immobiliser/key secrets (TEST_DATA: raw transponder test data) |
| `NVE_65` `STATUS_PAIRING` | refused: would latch | sends 31 FA; the gate refuses it and latches the agent (0.10.0) |

`STATUS_FBD_DATEN` and `STATUS_HS_DATEN` (refused since version 6) now print a reason too.
The `$30` of `STATUS_CAS_DIAGNOSE` is report-current-state, read-like by content, but the
telegram rule allows `$30` only as two reviewed exact telegrams (for `NVE_65` and `IHKA60`), so on
the CAS the gate would refuse it and latch: the same decision as for `STATUS_WAKEUP_HISTORY`. The
telegram rule itself is unchanged (`$31` and `$30` stay refused on the CAS).

**The key-material audit** (2026-12-03, `ediabas_describe CAS job=…` from the file; nothing
sent). Every runnable CAS job whose name suggests key material was described, and refused only
on what its results return:

| Job | Result (evidence) | Ruling |
|---|---|---|
| `STATUS_EWS4_SK` | `STAT_EWS4_SERVER_SK` / `STAT_EWS4_CLIENT_SK`, "Server secret key", 16 bytes | refused |
| `STATUS_ISN` | `DATEN`, "die ausgelesenen ISN Daten" | refused |
| `STATUS_SCHLUESSEL_DATEN` | `SECRET_KEY`, `PASSWORD_TRANSPONDER` | refused |
| `STATUS_MECHANISCHER_SCHLUESSELCODE` | `SCHLUESSELCODE`, "den mechanischen Schlüsselcode" | refused |
| `STATUS_TRANSPONDER_PAGE` | `TRANSPONDER_PAGE`, raw transponder data, 4 bytes | refused |
| `STATUS_XTRSP_TEST_DATA` | `TEST_DATA`, raw transponder test data | refused |
| `STATUS_TRSP_DATEN` | status bytes only | runnable |
| `STATUS_SET_PAGE_TRSP` | `TEST_FLAG` | runnable |
| `STATUS_EWS` | lock status only | runnable |
| `STATUS_FBD_PERSONALISIERUNG` | no key material | runnable |

`N62_TUE`, `KGM_60` and `KOMB60` have no runnable job whose results match ISN, SECRET, SK,
PASSWORD, SCHLUESSELCODE or TRANSPONDER (`ediabas_find_jobs`, 2026-12-03).

Four CAS jobs stay "needs review" (`STATUS_KLEMMENVERHINDERER`, `STATUS_ELV_HISTORY_AUS_BUFFER`,
`STATUS_RDL`, `STATUS_RDU`): the analyser finds only `$21` or `$22` in their code, and a word in
their description matches the screen. Nothing pins them automatically. The owner may pin
`STATUS_KLEMMENVERHINDERER` or `STATUS_ELV_HISTORY_AUS_BUFFER` as with any job
([below](../../safety.md#approving-one-job)). `STATUS_RDL` and `STATUS_RDU`: do not pin yet: their SGBD descriptions mention a $31 date/time routine that the code analyser does not find; until that is explained, the pre-flight's clear verdict for them is not trusted. The skill's job cookbook lists each with what it sends.

## The pre-flight regression check, first run (2026-12-03)

From the regression check's entry in docs/safety.md "The pre-flight telegram check":

On 2026-12-03: 19 proven jobs,
10 clear, 9 not checked, none would latch; of 72 audit-only jobs one would latch,
`CAS STATUS_WAKEUP_HISTORY`, which was sent on 2026-11-23 before the gate existed and answered
`ERROR_ECU_SUBFUNCTION_NOT_SUPPORTED` (refused by name in version 7 too).
