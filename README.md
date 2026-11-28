# Marchmellow

Clean, Omarchy-native voice assistant:
- **Voice & Brain:** Gemini Live API (`pw-record` / `pw-play` over PipeWire — zero Rust voice helper)
- **Browser Control:** BrowserOS Neo over MCP (click, type, read DOM, switch tabs)
- **Laptop & Tasks:** Native `hyprctl` window/workspace control, clipboard, notifications, safe shell, persistent **Memories**, **Tasks**, and **Second Brain** vault
- **UI:** Native Wayland floating HUD (`SUPER + M` Hyprland scratchpad)

## Quick Start

```bash
cd /home/tal7a/Work/marchmellow
npm install
cp .env.example .env   # add GEMINI_API_KEY
./bin/marchmellow --hud
```

See `docs/omarchy-hyprland.md` for Hyprland scratchpad keybinds and BrowserOS Neo MCP setup.
