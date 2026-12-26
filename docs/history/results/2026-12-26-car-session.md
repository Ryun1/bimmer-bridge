# At the car, 2026-12-26: cable reads, INPA's trace, the reader after a log

The visit of [the plan](../plans/2026-12-24-next-car-session.md), engine off throughout, charger on. The bridge was
0.18.0 (`b55ab607`), driven from Claude Code with Ryan at the car: an exception for this visit. The trace, the photos
and the session report stay on Ryan's Mac, as they can hold the VIN.

## Part 1: the cable (12:56)

| What | Result |
|---|---|
| First exchange after the plug-in | `IFH-0003` on the first module read, although `ediabas_vehicle_status` came first. The same call 19 s later, on Ryan's word, was clean. So a status call first does not always avoid the late first echo (issue #220). |
| `ediabas_drain_read`, first run at the car | complete in one call, 1.6 s, all three steps, nothing missing |
| `ediabas_sweep` with `census: true`, first run at the car | 43 of 43 in one call, 14.8 s; census unchanged. It sends `startWithinSeconds` (D75) with its groups: no error from it. |
| Silent modules | `DWA_E65` (F51 out) and `PGS_65_2` (F36 out), both expected from the car log |
| Sleep-cycle pairing | not printed: block 3 had wrapped since 2026-12-20 |
| Latches, refusals | none |

### The drain numbers

- The comparison printed 234 mA on average with the engine off (31.457 Ah over 134.5 h). **It is not the parked draw.**
  It counts ignition-on time too, and the battery sensor read 17 to 19 A with the ignition on at every stored read:
  under two hours of that would account for the whole 31 Ah.
- The DME's own record: 6 new sleep cycles, all without a closed-circuit current violation. `SOC_FIT` 82.8 to 91.0 %.
- The comparison said "driven 0 mi" from the DME's mileage, which had not moved. Block 3's dash mileage went from
  196,968 km to 197,176 km over the same reads, so the car was driven.
- The cluster's seconds counter restarted at least twice between the reads, the last time no later than about 15:52 on
  2026-12-24: Ryan had disconnected the battery that day.

## Part 2: INPA's requests, from its trace (12:58 to 13:05)

20 distinct requests in all, only services `$1A`, `$22` and `$30`. Every `$30` request ended in `01`, report current
state, and each was answered.

| Page | Expected | Sent |
|---|---|---|
| N62, Oil values | `30 0E 01` | `83 12 F1 30 0E 01` |
| N62, analog value 3 | `30 48 01`, `30 45 01` | `83 12 F1 30 48 01`, `83 12 F1 30 45 01` |
| Gateway, MPM | `30 20 01` | `83 00 F1 30 20 01` |
| Gateway, ZV / Door locks | `30 27 01`, `30 28 01` | `83 00 F1 30 27 01`, `83 00 F1 30 28 01` |
| Gateway, Light | `30 21 01`, `30 22 01` | `83 00 F1 30 21 01`, `83 00 F1 30 22 01` |
| Light module, inputs and outputs | `30 06 01`, `30 07 01` | `83 70 F1 30 06 01`, `83 70 F1 30 07 01` |
| Light module, hour meter | `30 03 01`, `30 04 01` | `83 70 F1 30 03 01`, `83 70 F1 30 04 01` |

- **PR #201's three telegrams are the bytes INPA sends.** The bridge itself has not sent them yet.
- The light module also got `30 09 01` once: `STATUS_LAMPEN_DIGITAL`, the lamps' on or off state.
- Oil reply `70 0E 01 C6 00 C5 62`: `C6` is the 58.01 of "Sensor value Oil level" (× 75/256) and `00 C5` the 19.70 of
  the oil temperature (× 0.1). INPA also showed a short-time mean of 0.00, a long-time mean of 31.35 and a permittivity
  of 2.32. With a cold, stopped engine this says nothing about the oil level.
- Rear O2 replies `00 5E` and `00 5D` (seen at 12:59) are the 0.46 V and 0.45 V on the page (× 5/1024). Cold sensors.
- The page's learned multiplicative fuel correction: 1.08 on bank 1, 1.03 on bank 2.
- INPA shows the light module's low beam time as -3498 min. The raw count is `FB 72` in steps of 3 min, read as signed;
  unsigned it is about 3,220 h. The overall time is shown as 402 h, from the low 16 bits of `00 02 1F 6A`; the whole
  number is about 6,960 h. Both are calculated here, not confirmed.

Not opened, for time: the air conditioning and the *disa values* pages.

## Part 3: the reader after a log (13:09)

`obd_health` on a fresh pairing, a `drive` log of 2 minutes that ended at its limit (481 samples, 4.0 a second, no gap),
then, with no new pairing, `obd_read`: 0 rpm, coolant 16 °C. **PR #200's fix holds at the car** for a log that ends by
itself. One stopped by hand was not tried.

## Left

- PR #201: the first run of its three jobs through the bridge, beside INPA's values, with the engine warm.
- What the plan lists under [Left for other days](../plans/2026-12-24-next-car-session.md#left-for-other-days).
