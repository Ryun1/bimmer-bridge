/**
 * The OBD live dashboard's page (spec 4.4, docs/history/specs/2026-12-21-obd-live-dashboard-design.md).
 * A placeholder for now: one self-contained document whose `<script>` and `<style>` tags carry the
 * response's CSP nonce, and no inline `style` attribute (the CSP allows styles by nonce only).
 */
export function renderDashboardPage(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OBD live</title>
<style nonce="${nonce}">body { font-family: system-ui, sans-serif; margin: 2rem; }</style>
</head>
<body>
<h1>OBD live</h1>
<p id="state">Connecting to the recorder</p>
<script nonce="${nonce}">
"use strict";
const state = document.getElementById("state");
const source = new EventSource("/events");
source.addEventListener("hello", (e) => { state.textContent = JSON.parse(e.data).running ? "Recording" : "No log yet"; });
source.addEventListener("end", () => { state.textContent = "Ended"; });
// The stream's own "error" events (an error line) carry data; a lost connection's do not.
source.onerror = (e) => { if (!("data" in e)) state.textContent = "Recorder not reachable"; };
</script>
</body>
</html>
`;
}
