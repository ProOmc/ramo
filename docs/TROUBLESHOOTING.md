# Troubleshooting

- **Ollama is unavailable:** start Ollama and confirm `ollama list` works in Terminal. Check the port in Setup; the default is `127.0.0.1:11434`.
- **No models appear:** after `ollama pull <model-id>` finishes, choose **Refresh detection**.
- **A model runs out of memory:** assign a smaller model in Settings → Setup. Check the model's documented RAM/VRAM requirements.
- **Anonymous search fails:** availability and limits are controlled by AnySearch. Add your own AnySearch key or configure Tavily as a backup.
- **Document setup fails:** install 64-bit Python 3.10–3.14 and retry. The first OCR setup also needs internet access for LiteParse's verified OCRia-nano-1.5 download.
- **Phone page will not load:** on the PC open **Settings → Connections → Phone access** and check Tailscale shows “Signed in”, then turn phone access on and copy the address shown there. Your phone must be signed in to Tailscale with the same account, and Ramo must be running on the PC.
- **Discord bot does not answer:** open **Settings → Connections → Discord**, run **Test connection**, and re-check the token (Bot page → Reset Token if in doubt), Message Content Intent is on, and your own user ID is in the allowlist. Use **Copy invite link** to add the bot to a server you manage. Only allowlisted people are answered.
- **Email test fails:** re-check the address and paste a fresh app password (normal account passwords are rejected by Gmail/Outlook/iCloud), confirm the provider preset matches your account, and try **Test connection** again. Ramo never displays the saved password.
- **Windows warns about the app:** this build is unsigned. Verify the release checksum and make sure the ZIP came from the official Ramo Releases page.
- **A cloud provider fails:** confirm the exact model ID, key, and provider quota. Do not include keys in bug reports.
