---
'@signalwire/js': patch
---

Fix `addInputDevice()` driving `screenShareStatus$`: adding a webcam or microphone no longer pushes the screen-share status stream through `'starting'` → `'started'`.
