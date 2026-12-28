# A second wait for the first echo (2026-12-28)

Issue [#220](https://github.com/Ryun1/bimmer-bridge/issues/220). Ryan chose the longer first wait on 2026-12-28.
It is option B of [the spike](../spikes/2026-12-11-late-first-echo.md#6-what-the-engines-could-do-not-chosen).

**Why.** After the cable is plugged into the Mac, the first exchange's echo can come 226 to 237 ms after the
send. The engine waits 120 ms, so a new user's first read can fail with `IFH-0003` with everything in order.

**What.** On the first exchange after the port is opened, when the 120 ms echo wait ends and **no byte came**,
the engine asks once more for the echo, for 180 ms (300 ms in all). Then it goes on as before: an echo that came is
compared, one that did not is `IFH-0003` after the drain.

- Nothing more is sent, and nothing is sent twice.
- An echo in time, a part of one, a wrong one, and every exchange after the first: call for call as today.
- "First" is per open of the port, not per plug-in. Each request opens the port anew, and the engine cannot see a
  plug-in. The failure of 2026-12-26 came after an open that sent nothing, so "the first open" would miss it.
- With no echo at all (the switch on D-CAN, no 12 V), a request takes 180 ms longer to say so.

**Approaches.**

| | For | Against |
|---|---|---|
| One wait of 300 ms | one call | the wait is in every recording and golden file, and a strict replay compares it: every first exchange would differ from the .NET engine's, on-time ones too |
| **A second wait, only after an empty first one** (chosen) | an exchange that works today is unchanged, call for call | one more receive when no echo came; two golden cases differ |
| Send the request again | also covers a later echo | sends twice, which the trip rules forbid |

**Difference from the .NET engine:** D80 in [DIFFERENCES.md](../../../ediabasd/DIFFERENCES.md). The .NET engine and the
golden files stay as they are.

**What the desk cannot show.** The cause is not known, so a plug-in at the car is the real test: a recording
(`recordDir`) of a late echo shows an empty 120 ms receive, then the echo in the second one. An echo later than
300 ms still fails as today. #220 asks for at least five recorded plug-ins.
