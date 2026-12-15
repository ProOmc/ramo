# Changelog

## Unreleased

- Add a guided first run with an in-app starter model download and a short connection test.
- Use the model and Ollama port chosen in Setup across desktop, phone, and Discord.
- Fix fresh installs getting stuck after saving a connection and prevent desktop and phone from overwriting each other's settings.
- Protect saved provider and connection credentials with Windows account encryption, and make shared provider key rotation apply to linked profiles.
- Fix phone pairing and reconnect behavior. Retrying an interrupted send while the page stays open reuses the original request.

- Rename the app entry point to `Ramo.exe`.
- Allow cloud API profiles in every tier and create them during first-run setup.
- Add Ollama start, port, and connection-error handling.

## 3.0.0 — 2026-11-24

- First public Windows-x64 build.
- Ollama detection, user-assigned Fast/Smart/Super Smart tiers, and one first-run setup screen.
- Direct anonymous AnySearch, optional AnySearch/Tavily keys, and local slots for OpenAI, OpenRouter, Anthropic, Gemini and NVIDIA keys.
- Local MarkItDown documents with CPU-only OCRia-nano-1 through LiteParse.
- Direct executable entry point and clean per-user defaults.
