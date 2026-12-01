# NCS Expert, Tool32 and INPA screens on this install

*Recorded on the VM of a 2005 E61 550i, from the owner's screenshots at the car on 2026-11-29.
Other installs have other versions, profiles and scripts; read the labels from a fresh
screenshot before naming a key.*

Built only from real screenshots, as `inpa-screens.md` is. Flag every key that writes before
the user presses anything near it.

## Mac keyboards

Plain F-keys go to macOS, not the VM (one opened the Windows Start menu, 2026-11-29). Use
**fn + F-key**, or click the on-screen buttons and menus.

## NCS Expert

- **Profile:** *Expertenmodus* on this install (not *EXPERT MAN*).
- **Loading the car:** F1 *VIN/ZCS/FA* → F3 *ZCS/FA f. ECU*. The screen truncates the FA; the
  full one is in `C:\NCSEXPER\WORK\fa.trc`.
- **Main menu after loading:** shows "Get coded: 25 modules, JOBNAME = SG_CODIEREN".
  - F3 *Process car*: **WARN: codes the whole car.** Do not press it to read anything.
  - F3 *Choose ECU*: opens a manual "CBD auswählen" list; cancel it.
  - F4 *Process ECU* → module list → pick the module → F2 *Read ECU*: reads the coding (no job
    change needed). Reading a module also opens `NETTODAT.TRC` in Notepad.
- **LMA** (`LM_AHL.C20`): an "Enter SGET data" box appears. Other names seen: the DME is `8BMOT`,
  the CAS `CAS2.C05`.
- Coding on this build is CAS-only for the battery (VO + `KLASSE_BATTERIE`): after a recode,
  register the battery again (Tool32, below).

## Tool32 4.0.3

- In `N62_TUE`, `steuern_batterietausch_registrieren` sits below `adap_selektiv_loeschen` and
  above `start_systemcheck_pm_messemode` (two below `steuern_pm_histogram_reset`). By their
  names the neighbours change things too (`loeschen` = clear, `start`): check the highlighted name
  before running.
- The job window is small (a scroll bar only). A single click only selects a job; the job-info
  pane shows its telegram. The result window shows `_TEL_AUFTRAG` / `_TEL_ANTWORT`.
- **Battery registration** (a write, the user's by hand): do it before the first engine start
  after a battery swap; register again after any recode of the CAS battery coding (above).
  What a registration resets in the DME is in the `bimmer-bridge` skill's `job-cookbook.md`
  ("At the car, 2026-11-29"): read the battery jobs first.

## INPA (BimmerGeeks loader 10/10/2017, E60 script V1.29)

- Engine → *ME 9 For N62* gives "Versions do not match": OK it; read and clear worked.
- Module screens: F4 *Error* → F1 *Read EM*, **F2 *Clear EM* (writes)**, F3 *Read IM*,
  **F4 *Clear IM* (writes)**. EM is fault memory, IM info memory. Read and record before any
  clear.
- **F6 *Activate*** on the main menus: actuations that move real parts. Warn before it.
