# Omarchy / Hyprland Setup for Marchmellow

Marchmellow runs as a **native Wayland floating scratchpad** — no XWayland, no blur hacks, no custom Rust AT-SPI2 helper.

## 1. Keybindings (`~/.config/hypr/bindings.lua`)

```lua
o.bind("SUPER + M", "Marchmellow HUD", "marchmellow --hud")
o.bind("SUPER + SHIFT + M", "Marchmellow Toggle Voice", "marchmellow --talk")
```

## 2. Floating Scratchpad Rule (`~/.config/hypr/hyprland.lua`)

```lua
o.window({ class = "^marchmellow-hud$" }, {
  float = true,
  size = "520 720",
  center = true,
  workspace = "special:marchmellow",
})
```

Reload Hyprland after editing:

```bash
hyprctl reload
```

## 3. Memory & Second Brain Paths
- **Automatic Memory (Facts + Commitments/Reminders):** `~/marchmellow/Data/memory.json`
- **Personal Skills:** `~/marchmellow/Skills/<slug>/SKILL.md`
- **Second Brain (4 Pillars):** `~/tal7a marchmelowOS/` (`_raw/`, `_context/index.md`, `_research/`, `projects/`, `AGENTS.md`, `.agents/skills/`) — click **Create / Connect** in the Second Brain tab to scaffold it automatically.

## 4. BrowserOS Neo MCP + Hypruse MCP
- **BrowserOS Neo (browser tasks):** Copy the local MCP HTTP URL from BrowserOS Neo → MCP Connections → Manual Setup into `.env` (`BROWSEROS_MCP_URL=...`).
- **Hypruse (native Hyprland desktop apps + background workspaces):** Install `hypruse` so it's in `PATH` (or set `HYPRUSE_BIN=/path/to/hypruse` in `.env`) and click the **Hypruse** pill in the HUD.
