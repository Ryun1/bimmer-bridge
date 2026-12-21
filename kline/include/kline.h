/* kline: the K+DCAN cable layer (FTDI FT232R, K-line) for macOS and Linux. GPL-3.0.
 *
 * Every int return is a kline_reason. A null handle gives KLINE_IO; nothing crashes on it.
 * One handle per open cable (or replayed recording). kline_cancel may be called from any
 * thread; every other call on a handle must come from one thread at a time. */
#ifndef KLINE_H
#define KLINE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct kline kline_t;

enum kline_reason {
    KLINE_OK = 0,
    KLINE_NO_DEVICE = 1,       /* no such device, or no such recording */
    KLINE_LOCKED = 2,          /* another process holds the cable */
    KLINE_NOT_FTDI = 3,        /* not an FTDI FT232R (0403:6001) */
    KLINE_PERMISSION = 4,
    KLINE_GATE_REFUSED = 5,    /* the gate refused a send, concept or break; latched until close */
    KLINE_IO = 6,
    KLINE_TIMEOUT = 7,
    KLINE_CANCELLED = 8,
    KLINE_REPLAY_MISMATCH = 9, /* replay: a call differs from the recording, or it ran out */
    KLINE_UNSUPPORTED = 10,
    KLINE_NOT_RECORDED = 11    /* the send could not be logged (kline_sent_*) or recorded: nothing written */
};

/* Opens the cable with its lock, exclusive access and 1 ms latency. record_dir may be NULL;
 * otherwise every event goes to <record_dir>/kline-<UTC time>-<pid>.jsonl. The open succeeds
 * when that file cannot be created, but a record_dir that cannot be written refuses every send
 * with KLINE_NOT_RECORDED, as does one whose recording fails later. */
int  kline_open(const char *path, const char *record_dir, kline_t **out);
/* kline_open with the latency timer chosen: latency_ms must be 1 or 16, otherwise
 * KLINE_UNSUPPORTED and nothing is opened. kline_open means latency 1. */
int  kline_open_ex(const char *path, const char *record_dir, unsigned latency_ms, kline_t **out);
/* The latency the open applied: "1ms", "16ms" or "unsupported"; "" for a replay or NULL. */
const char *kline_latency(const kline_t *k);
/* Opens a recording in place of the cable, replayed leniently: kline_open_replay_ex with
 * flags 0 and no record dir. */
int  kline_open_replay(const char *recording_path, kline_t **out);
/* Replay flags. */
#define KLINE_REPLAY_STRICT 1u
/* Opens a recording in place of the cable (see README.md "Replay" for the rules).
 *
 * Lenient (flags 0): each send must match the next recorded send, and receive returns the
 * bytes recorded after it; a DSR read returns the next recorded one, 0 when none is left;
 * anything else is accepted and does nothing.
 * Strict (KLINE_REPLAY_STRICT): every call must be the recording's next event (open, close and
 * refused and sendfail skipped) with the same values: line baud/bits/parity, DTR/RTS/break on, an accepted
 * concept's params, the inter-byte ms, purge, an accepted send's bytes, and a receive's length,
 * timeout_ms and tel_end_ms; a receive returns what was recorded, a recorded failure as its
 * reason (KLINE_TIMEOUT, KLINE_CANCELLED, else KLINE_IO) with the bytes that did arrive at the
 * start of buf. The gate still runs first: a refused send or concept uses no event.
 * Either way, the first mismatch returns KLINE_REPLAY_MISMATCH, and so does every later call
 * that reaches the replay (lenient: every later send); kline_replay_mismatch says what it was.
 *
 * A strict open needs a recording made since 2026-12-04, whose every receive has its want.
 * One from before (no "v", no "want", no event for an empty receive) is refused as a bad
 * recording, KLINE_IO. Re-record it through a replay: open it leniently with a record_dir,
 * make the same calls, and replay the recording that writes strictly.
 *
 * A recording_path that is not a regular file (a FIFO, a device, a folder) or holds more than
 * 256 MiB is not read: KLINE_IO, and the open does not wait for a FIFO's writer.
 *
 * record_dir may be NULL; otherwise the replay session is recorded as a device session is,
 * to <record_dir>/kline-<UTC time>-<pid>.jsonl, its open event with "path":"replay". If that
 * file cannot be created (record_dir is not a folder, say), the open fails with KLINE_IO and
 * nothing is opened; a device open in the same case opens and refuses every send. A call
 * that mismatches is not recorded. Any flag but KLINE_REPLAY_STRICT is KLINE_UNSUPPORTED and
 * nothing is opened. */
int  kline_open_replay_ex(const char *recording_path, unsigned flags, const char *record_dir, kline_t **out);
/* The first replay mismatch as text, e.g. "event 7 (line): recorded 9600 8 even, asked
 * 115200 8 none" or "recording ended: asked send 8212F11A80A0" (the event's 1-based position
 * in the file). Returns the text's length, 0 when there is none (or on a device or NULL);
 * writes at most len-1 bytes of it and a NUL to buf. */
size_t kline_replay_mismatch(kline_t *k, char *buf, size_t len);
/* The replay's events not yet used: strict, those after the cursor other than open, close,
 * refused and sendfail; lenient, the recorded sends not yet matched. 0 on a device or NULL. */
size_t kline_replay_remaining(kline_t *k);
void kline_close(kline_t *k);
/* Line settings, DTR and RTS: KLINE_GATE_REFUSED once latched, and nothing reaches the port. A
 * line setting needs an accepted concept and must be its own line (BMW-FAST and D-CAN 115200 8N1,
 * KWP2000* 9600 8E1); any other is KLINE_GATE_REFUSED and latches, what "line". */
int  kline_set_line(kline_t *k, uint32_t baud, uint8_t data_bits, uint8_t parity /* 0 none, 1 even, 2 odd */);
int  kline_set_dtr(kline_t *k, int on);
int  kline_set_rts(kline_t *k, int on);
int  kline_get_dsr(kline_t *k, int *dsr);
/* Held until cleared; the caller times it. Setting a break needs an accepted concept: with
 * none it is KLINE_GATE_REFUSED and latches. Clearing one is always allowed. */
int  kline_set_break(kline_t *k, int on);
/* The SGBD's communication parameters; params[0] is the concept, judged here: one the gate
 * refuses (DS2, KWP2000 BMW 0x010C, any unknown) is KLINE_GATE_REFUSED and latches. Sends fail
 * closed until one is set, and until a line is set for it (kline_send). count 0 clears the
 * concept, never the latch. */
int  kline_set_concept(kline_t *k, const uint32_t *params, size_t count);
int  kline_set_interbyte(kline_t *k, uint32_t ms);
/* The gate judges the frame first: the telegram rule with the declared concept, then the line.
 * A frame the rule allows is still KLINE_GATE_REFUSED, and latches (what "send", reason
 * "line_settings"), unless the last kline_set_line that succeeded was made under the concept
 * declared now: no line set since the open, a line setting that failed, or a concept changed
 * since (declaring the same concept again keeps its line). The same on a replay. An accepted
 * frame is logged (kline_sent_frame), with the
 * concept in force, and recorded before any byte is written; when it cannot be (the log's caps,
 * 4096 frames or 1 MiB a handle, no memory, or a record_dir that cannot be written), it is
 * KLINE_NOT_RECORDED and nothing is written. A write that fails or is cancelled part-way is
 * logged so, and recorded as a "sendfail" with the bytes the port accepted. */
int  kline_send(kline_t *k, const uint8_t *data, size_t len);
int  kline_receive(kline_t *k, uint8_t *buf, size_t len, uint32_t timeout_ms, uint32_t tel_end_ms);
int  kline_purge(kline_t *k);
void kline_cancel(kline_t *k, int on);              /* thread-safe; while on, send and receive return KLINE_CANCELLED */
int  kline_last_error(kline_t *k);                  /* sticky KLINE_GATE_REFUSED once latched */
/* What the gate refused first, when the handle latched. */
typedef struct {
    uint32_t concept;      /* the declared concept; valid when has_concept != 0 */
    int      has_concept;
    char     what[8];      /* "send", "concept", "break" or "line", NUL-terminated */
    char     reason[24];   /* the rule's reason, as in policy/cases/telegram-cases.json, or "line_settings"
                              (a line the concept does not use, or a send with no line set for it) */
    size_t   frame_len;    /* the refused frame's whole length; 0 for concept, break and line */
    uint8_t  frame[64];    /* its first min(frame_len, 64) bytes */
} kline_refusal_t;
/* 1 and *out filled when this handle has latched, else 0. Never fails on a null handle (0). */
int  kline_refusal(kline_t *k, kline_refusal_t *out);
/* The handle's sent log: every send the gate accepted since the open, in order, logged before
 * its bytes were written. A refused send, one refused while cancelled and a KLINE_NOT_RECORDED
 * one are not in it. kline_sent_count is 0 for NULL. kline_sent_frame gives frame i: *len its
 * whole length, its first min(*len, cap) bytes to buf (NULL when cap is 0), *concept the
 * concept in force (valid when *has_concept != 0), *status 0 sent (written whole, or matched on
 * a replay), 1 failed (the write failed, perhaps part-way; or a replay mismatch), 2 cancelled
 * part-way. KLINE_IO for NULL, a NULL out pointer, or i out of range. */
size_t kline_sent_count(const kline_t *k);
int  kline_sent_frame(const kline_t *k, size_t i, uint8_t *buf, size_t cap, size_t *len,
                      uint32_t *concept, int *has_concept, int *status);
/* Count of FTDI 0403:6001 devices; path is filled when exactly one. Opens nothing. */
int  kline_find_cable(char *path, size_t path_len);
/* The cable's state without opening it: identity check, then a try-lock of its lock file,
 * released at once. Never opens the tty. */
typedef enum {
    KLINE_CABLE_ABSENT = 0,
    KLINE_CABLE_FREE = 1,
    KLINE_CABLE_LOCKED = 2,   /* another session holds it */
    KLINE_CABLE_NOT_FTDI = 3,
    KLINE_CABLE_IO = 4
} kline_cable_state_t;
int  kline_cable_state(const char *path);
/* The pids, other than the caller's, that have the device at path open (path resolved as
 * realpath does; on macOS the holders of its cu./tty. sibling node too). The first cap are
 * written to pids; the result is the whole count, which may exceed cap, or -1 on an error (a
 * NULL path, or a NULL pids with cap > 0). A missing path is 0. Opens nothing.
 * Only processes the caller may inspect are listed (its own user's, unless it is root), on
 * macOS and Linux: 0 means none of this user's other processes, not nobody. The lock file and
 * the exclusive open remain the guard against the rest. */
int  kline_cable_holders(const char *path, int32_t *pids, size_t cap);
const char *kline_version(void);
/* The telegram rule version the frame gate enforces (2). */
uint32_t kline_rule_version(void);
/* The first 12 lower-case hex digits of the SHA-256 of the policy/telegrams.json built in. */
const char *kline_list_sha256_12(void);

#ifdef __cplusplus
}
#endif

#endif
