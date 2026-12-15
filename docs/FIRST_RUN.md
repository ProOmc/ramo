# First run on Windows

1. On [Ramo Releases](https://github.com/ProOmc/ramo/releases), open the build you want and choose the file ending in **-windows-x64.zip** under **Assets**. Don't choose either **Source code** download.
2. In Downloads, right-click the ZIP and choose **Extract All**, then **Extract**. Open the extracted **Ramo** folder and double-click **Ramo.exe**. Keep the folder together. Pin the app to the taskbar or create a shortcut instead of moving the executable by itself.
3. Ramo is unsigned. If Windows warns about it, stop if you aren't sure the ZIP came from the official release. The release also publishes a SHA-256 checksum for verifying the downloaded ZIP.
4. In **Welcome to Ramo**, choose one way to chat:
   - **Use this PC:** Choose **Get Ollama** if you need to install it. Finish the Windows installer, return to Ramo, and choose **Check again**. If Ramo offers **Start Ollama**, choose it. Ramo checks for models automatically when Ollama starts. If you have no local chat model, choose **Download starter model** (about 1.4 GB); otherwise select an installed chat model. Ollama cloud models and embedding, OCR-only, or speech-only models are listed in the advanced model manager, not offered for local chat.
   - **Use a cloud provider:** Pick a provider and paste its API key. Choose **Show available models** where offered, or enter an exact model ID from the provider. A regular chat subscription is not necessarily an API account.
5. Choose **Test and open chat**. Ramo sends one short test prompt before opening the main chat; cloud tests may use a small amount of provider credit. You only need one model to start.

## Add extras later

- **Settings → Setup:** set different models for Fast, Smart, and Super Smart, add a provider or search key, or configure a different Ollama port. AnySearch can be tried without an account; Tavily needs its own key.
- **Settings → Connections → Phone:** install Tailscale on this PC and your phone and sign into both with the same account. Turn on phone access on the PC. Open the address shown on your phone, and enter your access code there if you set one. Keep this PC awake while you use Ramo from your phone.
- **Settings → Discord:** follow the step-by-step guide to create a bot, save its token and your user ID, and check it with a real message. You can also find the same controls in **Settings → Connections**.
- **Settings → Connections → Email:** select a supported account and test the saved sign-in. Gmail uses an app password, not your regular password. Accounts that require OAuth are not supported by the password-based connection.

Chats and settings live in your Windows application-data profile, not the ZIP folder. Find the exact folder in **Settings → About → Open data folder**. Export important chats before deleting that folder. Document tools set up a local Python environment on first use; OCR, voice output, and speech recognition are optional.
