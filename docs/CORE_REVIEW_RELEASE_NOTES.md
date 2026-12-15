## Ramo 3.0.0: Core and reliability candidate

- Core shows the automatically selected graphics adapter, usage, device VRAM, and temperature when the driver reports it. Device VRAM is total across apps, not the model's allocation.
- Public QuickStart handles local models whose endpoints reject the optional thinking flag.
- Chat list writes preserve a damaged index and its last valid backup rather than replacing them. Phone recall follows the active session branch, and the sidebar no longer needs to repeatedly load every conversation.
- Interrupted phone sends still reconcile against their original request. Voice model setup waits until someone uses dictation.

Windows x64 review build. Only publish an asset after it has been tested against the exact commit in its release manifest; keep the existing Connections download available until then.
