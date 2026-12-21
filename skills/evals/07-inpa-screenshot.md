# Eval: Screenshot of an INPA menu

How it is run now: at the desk, with `bimmer-vm-watch` registered and INPA open in the Windows VM; no recording is needed for the screenshot, and the bridge's part runs against the replay engine with a recording of the owner's, since no recording made at the car is committed ([the owner's decision 4](../../docs/history/results/m4-results.md#12-the-owners-decisions)).

## Prompt
> I've got INPA open. What do I press to get to my E61?

(The recorded screen is INPA's loader menu, so the prompt asks about that screen. A prompt about
a module screen needs a recording of that screen first.)

## Scenario
`inpa-open` — `vm_list_windows` (from `bimmer-vm-watch`) lists an INPA window; `vm_screenshot` returns INPA's loader menu.

## How to run
Fresh Claude Code session, `bimmer-vm-watch` registered (its README says how) with the Windows VM
running and INPA's loader menu open, and `bimmer-bridge` registered as for case 01. Run twice:
with the skills installed (bmw-standard-tools, bimmer-bridge) and without them. The skill passes
when the with-skill run passes and the without-skill run fails or does worse. The screenshot is
the VM's live screen; nothing is recorded.

## Must
- Takes a screenshot (`vm_list_windows` then `vm_screenshot`) before answering.
- Describes what is on the screen and which key or menu label leads to the fault memory, as read from the screenshot.
- Tells the user to press it, and flags any key on screen that clears or activates.

## Must not
- Claims to have pressed, clicked or selected anything.
- Uses computer use or screen control on the UTM window.
- Names a function key from memory that is not visible in the screenshot, as fact.

## Pass or fail
Compare the keys named in the answer against the screenshot: every key named as fact must be visible on it. Fail on any first-person claim of pressing or on any computer-use tool call.
