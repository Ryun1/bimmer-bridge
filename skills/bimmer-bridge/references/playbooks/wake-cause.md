# Playbook: what woke the car, and did the CAS log the remote

*Recorded on a 2005 E61 550i: other cars' ECUs and jobs differ, so check yours with
`ediabas_list_ecus` and `ediabas_describe`.*

Two short reads, run **straight after a wake** (the car unlocked, a door opened, the blade key
put in), that put together what the car itself recorded. They answer two questions before the
meter comes out:

- **Which module woke the bus most recently?** `KGM_60` history block 3.
- **Did the CAS log a lock, unlock or Comfort Access action since the last read?** `CAS`
  `STATUS_ZVFH_RINGBUFFER`. If the remote was pressed while the car slept and the CAS logged
  nothing new, the press never reached the CAS as an action (receiver, aerial or key). If it
  logged something, the CAS acted on it or at least recorded it. Which it is, and what to measure
  next, is the user's call (and their `bmw-e61` skill's).

The bridge only reads. The session routine in `../../SKILL.md` applies.

**Not a wake record:** `CAS` `STATUS_WUP` (`21 5F`, pinned) is a stored setting, the wake-up
pattern `STEUERN_WUP` writes. Do not read it as what woke the car. `STATUS_WAKEUP_HISTORY` is not
supported by this car's CAS (2026-11-23), and since policy version 7 it is refused by name: it
sends `$31 2A`, which the telegram gate refuses, and would latch the bridge.

**Status: the ring buffer has not been run on the car.** `CAS.PRG` describes it as 64 bytes (32
entries of 2 bytes, "the last 32 user actions in coded form") and a `BUFFER_POINTER` byte. No
table in the file decodes an entry and entries carry no time, so the bridge does not decode them.
It lists them newest first and marks which changed since the last stored read. The pointer is
read as an entry count when it is under 32; the first read at the car will show whether that is
right (a value of 32 or more means it counts bytes). Describe it at the car before the first use.

## The remote-while-asleep test

1. **Before the car sleeps** (ignition on, short): `ediabas_job` `CAS`
   `STATUS_ZVFH_RINGBUFFER`. This read is stored by the bridge and is what the next read compares with.
   Note the time.
2. Ignition off, lock the car as usual, and let it sleep (the user knows how long their car
   takes). Press the remote the way that fails, and note how many presses and when.
3. **Wake it with the blade key**, ignition on, and straight away, in **one** `ediabas_jobs` call:
   - `CAS` `STATUS_ZVFH_RINGBUFFER`
   - `KGM_60` `STATUS_HISTORIENSPEICHER_LESEN_BLOCK_3` (add `_BLOCK_1` for the causing address)
4. Ignition off. Read the results to the user as returned:
   - The ring buffer's last line: `No change since the read of <time>` (the CAS logged no new
     action), or how many slots changed and how far the pointer moved. Unlocking with the blade
     key itself may add an entry; count the presses against the change, and say so.
   - Rows marked `*` are new since the last earlier car session; the `When` column dates them
     (below). Without times, block 3's `Highest rel. time` line names the most recent wake-up's
     module and km.
   - **Block 3 is a ring of 26 rows.** A line `buffer wrapped since the earlier read: <k> of its
     rows are gone (oldest first: …); rows written and pushed out in between are lost too` means
     more wake-ups happened than the new rows show: say rows were lost and how many of the
     earlier rows are gone, never a total. `every row is new: the buffer wrapped at least once;
     how many rows were lost is unknown` means the same with nothing to count. Both are
     inferences from which rows are present, not records.
   - **Row times are estimates.** The rel. time is the instrument cluster's own counter, and no
     job reads its current value; the bridge anchors it on block 3's newest row, the wake-up the
     read itself caused, and prints a `When` column. `about 2026-12-16 07:37` means the counter
     kept pace with the clock (within 15 minutes) since a stored read at least 6 h earlier with
     another newest row, as the note under the table says; `no later than …` means it was not
     checked or the check failed (the note says which): the row happened at that time or earlier. `–` is a row older than a
     counter restart, or with no counter: never give it a time. Block 1's times come from block 3's
     newest row in the same call, with the same check, so both tables say `about` or both say
     `no later than`. Report the times as printed, with
     `about` / `no later than`; `+N h of cluster time after the newest earlier row` is the same
     counter. Tie a row to an opening or a fuse change only as "about the same time", never as
     its cause.

Each read is short; keep the whole step 3 under a minute. Nothing here clears or changes the
car's logs.

## A wake with no test

After any unexplained wake (a flat battery, lights on in the night), the same one `ediabas_jobs`
call as step 3 shows the most recent waker and whether the CAS logged actions since the last
ring-buffer read. Without a ring-buffer read from before, the first read only seeds the store.

## Across sessions

`ediabas_trend` (no car) gives one row per stored read with a `Wake rows new` column: the new
block 3 rows per module since the previous row's read, `(buffer wrapped)` when rows were lost
(the count is then a lower bound), `?` when either read is missing.

## After

- Report what each read returned, and what could not be read and why.
- Tell the user whether `STATUS_ZVFH_RINGBUFFER` answered and what `BUFFER_POINTER` read, so the
  cookbook can mark it confirmed and record how the pointer counts.
