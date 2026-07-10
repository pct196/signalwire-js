---
'@signalwire/js': patch
---

Cancelling the screen-share picker no longer destroys the call. Failures of additional peer connections (screen share, extra input devices) are reported as non-fatal `MediaTrackError`s instead of escalating to a fatal call error, and `startScreenShare()` now rejects with the original cause (e.g. `NotAllowedError` when the user dismisses the picker) instead of resolving as if the share had started.
