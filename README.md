# Marchmellow

Clean, Omarchy-native voice assistant:
- **In-Process Agent Brain:** Powered by the Pi SDK (`@earendil-works/pi-coding-agent`) with configurable providers (`google`, `ollama`, `openai`, `anthropic`)
- **Streaming Voice & Barge-In:** Local Piper streaming TTS over PipeWire (`pw-record` / `pw-play`) with instant barge-in interrupt, plus optional Gemini Live native-audio mode (`VOICE_MODE=gemini-live`)
- **Code-Enforced Safety (`src/safety.mjs`):** `allowActions: false` read-only default, click-only Approval Cards in the HUD, hands-off terminal/password-manager guards, and permanently read-only `_raw/` Second Brain files
- **Desktop Automation (`hypruse`):** Native Hyprland computer-use MCP with `HYPRUSE_BACKGROUND=1` support for isolated background workspaces `90–99`
- **Browser Control:** BrowserOS Neo over MCP (`BROWSEROS_MCP_URL` HTTP or `BROWSEROS_MCP_BIN` stdio)
- **Memory & UI:** Persistent automatic memories, skills, Second Brain vault (`$HOME/marchmellow/SecondBrain` / `$SECOND_BRAIN_DIR`), and native Wayland floating HUD (`SUPER + M`)

## Quick Start

```bash
cd $HOME/marchmellow
npm install
cp .env.example .env   # add GEMINI_API_KEY (or configure local Ollama)
./bin/marchmellow doctor
./bin/marchmellow --hud
```

- Setup, Hyprland rules, `hypruse` background workspaces, and BrowserOS Neo MCP: [docs/omarchy-hyprland.md](docs/omarchy-hyprland.md)
- License: [MIT](LICENSE)
