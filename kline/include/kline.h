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
    KLINE_REPLAY_MISMATCH = 9, /* replay: the send differs from the recording, or it ran out */
    KLINE_UNSUPPORTED = 10
};

/* Opens the cable with its lock, exclusive access and 1 ms latency. record_dir may be NULL;
 * otherwise every event goes to <record_dir>/kline-<UTC time>-<pid>.jsonl. */
int  kline_open(const char *path, const char *record_dir, kline_t **out);
/* kline_open with the latency timer chosen: latency_ms must be 1 or 16, otherwise
 * KLINE_UNSUPPORTED and nothing is opened. kline_open means latency 1. */
int  kline_open_ex(const char *path, const char *record_dir, unsigned latency_ms, kline_t **out);
/* The latency the open applied: "1ms", "16ms" or "unsupported"; "" for a replay or NULL. */
const char *kline_latency(const kline_t *k);
/* Opens a recording in place of the cable. */
int  kline_open_replay(const char *recording_path, kline_t **out);
void kline_close(kline_t *k);
/* Line settings, DTR and RTS: KLINE_GATE_REFUSED once latched, and nothing reaches the port. */
int  kline_set_line(kline_t *k, uint32_t baud, uint8_t data_bits, uint8_t parity /* 0 none, 1 even, 2 odd */);
int  kline_set_dtr(kline_t *k, int on);
int  kline_set_rts(kline_t *k, int on);
int  kline_get_dsr(kline_t *k, int *dsr);
/* Held until cleared; the caller times it. Setting a break needs an accepted concept: with
 * none it is KLINE_GATE_REFUSED and latches. Clearing one is always allowed. */
int  kline_set_break(kline_t *k, int on);
/* The SGBD's communication parameters; params[0] is the concept, judged here: one the gate
 * refuses (DS2, KWP2000 BMW 0x010C, any unknown) is KLINE_GATE_REFUSED and latches. Sends fail
 * closed until one is set. count 0 clears the concept, never the latch. */
int  kline_set_concept(kline_t *k, const uint32_t *params, size_t count);
int  kline_set_interbyte(kline_t *k, uint32_t ms);
int  kline_send(kline_t *k, const uint8_t *data, size_t len);
int  kline_receive(kline_t *k, uint8_t *buf, size_t len, uint32_t timeout_ms, uint32_t tel_end_ms);
int  kline_purge(kline_t *k);
void kline_cancel(kline_t *k, int on);              /* thread-safe */
int  kline_last_error(kline_t *k);                  /* sticky KLINE_GATE_REFUSED once latched */
/* What the gate refused first, when the handle latched. */
typedef struct {
    uint32_t concept;      /* the declared concept; valid when has_concept != 0 */
    int      has_concept;
    char     what[8];      /* "send", "concept" or "break", NUL-terminated */
    char     reason[24];   /* the rule's reason, as in policy/telegram-cases.json */
    size_t   frame_len;    /* the refused frame's whole length; 0 for concept and break */
    uint8_t  frame[64];    /* its first min(frame_len, 64) bytes */
} kline_refusal_t;
/* 1 and *out filled when this handle has latched, else 0. Never fails on a null handle (0). */
int  kline_refusal(kline_t *k, kline_refusal_t *out);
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
