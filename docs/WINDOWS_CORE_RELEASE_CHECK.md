# Public Ramo Windows release candidate: final checks

Use a fresh extracted copy of the candidate ZIP and a disposable profile for destructive test cases. Do not use the personal application or profile.

1. **First reply:** With an Ollama-compatible endpoint that rejects the optional `think` field, complete QuickStart and send a real chat. Both should select the same model and work; a legitimate error should still be shown.
2. **Core:** On a hybrid laptop, open the public Core with no model loaded. Verify the automatically selected adapter and the used/total VRAM readout against Windows Task Manager. Load an existing local model on the discrete GPU and verify the indicator follows credible activity without flipping to integrated graphics. Use a cloud model and confirm the readout does not imply that model is running on the GPU. Check a CPU-only/unsupported machine shows unavailable values rather than invented zeroes.
3. **Text-only cold start:** Open chat without using voice and confirm there is no speech-model download or speech worker. Explicitly use the microphone, then check speech still initializes.
4. **Chat recovery:** Use a disposable test profile to confirm unreadable index recovery preserves chat metadata, then reopen, rewind, and search earlier messages in an active branch. Verify deleted or hidden branches are not surfaced. Open a long saved conversation on the phone and verify a lost acknowledgment still produces exactly one turn after retry.
5. **Package:** Rebuild from a clean stage, verify the complete contents, then confirm a ZIP has the exact tested commit and a matching SHA-256. Verify normal exit still releases the extracted folder.

Synthetic checks can verify code paths and counts; these native Windows and phone checks are separate.
