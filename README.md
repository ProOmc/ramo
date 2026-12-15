# Ramo

Ramo is a Windows desktop assistant for chat, research, documents, and working with local files. Use models installed with Ollama, your own cloud-provider accounts, or both.

## Install and run (Windows x64)

1. In [Releases](https://github.com/ProOmc/ramo/releases), choose the Windows x64 ZIP under **Assets**, not either source-code download.
2. Right-click the ZIP, choose **Extract All**, and open **Ramo → Ramo.exe**.
3. Choose **Use this PC** or **Use a cloud provider**. Ramo can download a starter Ollama model, use a model you already installed, or list models available through a supported provider.
4. Choose **Test and open chat**. You only need one model to get started. See the [first-run guide](docs/FIRST_RUN.md) for step-by-step instructions.

Keep the extracted folder together so `Ramo.exe` can find its DLLs, `resources`, and `locales`.

## Search and cloud providers

- **AnySearch** is the primary web-search provider. It works with an optional API key; anonymous access depends on AnySearch's availability and limits.
- **Tavily** can be configured as a backup when AnySearch is unavailable.
- Cloud-model key slots support **OpenAI, OpenRouter, Anthropic, Google Gemini, and NVIDIA**. Add a model in Setup with its exact provider model ID, or choose one from the provider's catalogue.
- Search keys stay in local app storage, and cloud keys and saved connection credentials are protected by your Windows account. Fields are masked and keys are excluded from chats and exports.
- Search requests go directly to the selected provider.

Return to **Settings → Setup** to change models, tiers, endpoints, or keys. Setup can be completed with local models, cloud models, or a mixture of both.

## Connections: phone, Discord, and email (no terminal needed)

**Settings → Connections** configures the optional extras in plain language, each with a built-in step-by-step guide, masked secret fields, and a **Test connection** button:

- **Phone access (Tailscale):** install Tailscale on this PC and your phone with the same account, turn phone access on, and open the shown private address on your phone. Ramo listens only on your Tailscale address — never on Wi-Fi LAN or the public internet. You can also set a private access code, then enter it on the phone sign-in screen, and change the default port.
- **Discord bot:** create a free bot at the Discord Developer Portal, enable Message Content Intent, paste the token and Application ID, allow your own user ID, then test and start it. An invite-link builder adds the bot to your server. Only allowlisted users are answered.
- **Email:** connect a supported Gmail, iCloud, Yahoo, or custom IMAP/SMTP account using an app password. Accounts that require OAuth, including typical Outlook.com accounts, are not supported by this password-based connection.

Saved Discord, email, and phone secrets are encrypted for the current Windows account. After updating, Ramo migrates credentials saved by earlier versions when it first reads the settings. Backups made before that update may still contain the old plaintext values. Secret fields are write-only: Ramo shows only a masked hint of what is saved, leaves the saved value untouched when a field is blank, and never puts keys in chats or exports. The same **Connections** page is available from the phone web client (**Settings → Connections**).

Closing the last Ramo window normally stops its background process. If phone access, the Discord bot, or your own scheduled automations are active, Ramo keeps running for them. Use **Tasks → Phone access and background service → Quit Ramo** to stop them and pause unfinished work before replacing the Ramo folder. Services started independently are not stopped.

## Documents, voice, and speech

Document tools set up a local Python environment on first use. Scanned documents use **OCRia-nano-1** through LiteParse on your CPU; the first OCR setup downloads about 60–75 MB. Its [model license and usage terms](https://huggingface.co/llamaindex/OCRia-nano-1/blob/main/LICENSE) are separate from Ramo's license. Voice output and speech recognition are optional and can be enabled in Settings.

## Network and release notes

Network access is used for web search, document downloads, cloud providers, and first-time tool setup. Ramo has no analytics, telemetry, crash uploads, or automatic-update service. The executable is unsigned, so Windows SmartScreen may warn; verify the release SHA-256 before running it.

This is an early Windows-x64 release. Search availability and model compatibility can vary by provider and hardware. Support is best-effort.

## Build from source

Use Node 22.19+ and npm on Windows x64. Bootstrap versions and archive SHA-256 values are pinned in `tools/bootstrap.cjs`.

```powershell
npm ci
npm run bootstrap
npm run check
npm run build
npm test
node tools/stage.cjs
node tools/verify.cjs
```

Use a clean public checkout for staging. Each stage replaces the generated `release/Ramo` tree, rather than overlaying old runtime files. Its `RAMO-BUILD.json` records the full source commit, public mode, version and SHA-256 of every other file; `verify.cjs` checks the whole tree against that manifest. When building from a trusted source archive rather than Git, set `RAMO_SOURCE_COMMIT` to its full commit SHA. Publish under a new tag pointing to the same commit, and publish the final ZIP checksum separately. Run `release/Ramo/Ramo.exe` directly. These checks are model-free and do not assess answer quality or live-search availability.

## More information

- [First-run guide](docs/FIRST_RUN.md) and [Troubleshooting](docs/TROUBLESHOOTING.md)
- [How the core presents messages, tools, status and thinking](docs/core-information-display.md)
- [Security policy](SECURITY.md) and [Changelog](CHANGELOG.md)
- Chats, settings, and provider configuration are stored in your Windows application-data profile, not in the extracted app folder.
- Ramo's agent kernel is derived in part from Pi 1.4.0 (MIT). Third-party notices and license files are included.

## License

Apache-2.0. See [LICENSE](LICENSE). Third-party components retain their own licenses.
