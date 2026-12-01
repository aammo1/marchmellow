# Omarchy / Hyprland Setup for Marchmellow

Marchmellow runs as a **native Wayland floating scratchpad** — no XWayland, no blur hacks, no custom Rust AT-SPI2 helper.

## 1. Install `hypruse` (AUR)

Install `hypruse` for native Hyprland computer-use MCP automation:

```bash
yay -S hypruse
```

If `hypruse` is installed outside `PATH`, set `HYPRUSE_BIN=/path/to/hypruse` in `.env`.

## 2. Keybindings

Add the HUD, voice toggle, and emergency stop bindings.

**Omarchy Lua (`~/.config/hypr/bindings.lua`):**

```lua
o.bind("SUPER + M", "Marchmellow HUD", "marchmellow --hud")
o.bind("SUPER + SHIFT + M", "Marchmellow Toggle Voice", "marchmellow --talk")
o.bind("SUPER + SHIFT + BackSpace", "Emergency Stop Hypruse", "hypruse stop")
```

**Hyprland `.conf` (`~/.config/hypr/hyprland.conf`):**

```ini
bind = SUPER, M, exec, marchmellow --hud
bind = SUPER SHIFT, M, exec, marchmellow --talk
bind = SUPER SHIFT, BackSpace, exec, hypruse stop
```

`SUPER SHIFT + BackSpace -> hypruse stop` acts as the emergency kill switch for active desktop automation.

## 3. Window Rules & Focus Protection

Prevent background automation from stealing focus (`misc:focus_on_activate = false`), configure the floating HUD scratchpad, and isolate `hypruse-live` to background workspaces `90–99`.

**Hyprland `.conf` (`~/.config/hypr/hyprland.conf`):**

```ini
misc {
  focus_on_activate = false
}

windowrule {
  name = hypruse-live
  match:class = ^(hypruse-live)$
  workspace = 90-99 silent
}
```

**Omarchy Lua (`~/.config/hypr/hyprland.lua`):**

> Note: In Omarchy's Lua config, set `misc:focus_on_activate` to `false` (for example via `o.set("misc:focus_on_activate", false)` or an included `.conf` snippet) so background apps never steal focus.

```lua
o.window({ class = "^marchmellow-hud$" }, {
  float = true,
  size = "520 720",
  center = true,
  workspace = "special:marchmellow",
})

o.window({ class = "^hypruse-live$" }, {
  workspace = "90-99 silent",
})
```

To run `hypruse` in background workspaces `90–99`, enable `HYPRUSE_BACKGROUND=1` in `.env` or toggle **Hypruse Background** directly in the HUD.

Reload Hyprland after editing:

```bash
hyprctl reload
```

## 4. Memory & Second Brain Paths

- **Automatic Memory (Facts + Commitments/Reminders):** `$HOME/marchmellow/Data/memory.json`
- **Personal Skills:** `$HOME/marchmellow/Skills/<slug>/SKILL.md`
- **Second Brain (4 Pillars):** `$HOME/marchmellow/SecondBrain` (override with `$SECOND_BRAIN_DIR` in `.env`: `_raw/`, `_context/index.md`, `_research/`, `projects/`, `AGENTS.md`, `.agents/skills/`) — click **Create / Connect** in the Second Brain tab to scaffold it automatically.

## 5. BrowserOS Neo MCP & Diagnostics

- **BrowserOS Neo (HTTP MCP):** Copy the local MCP HTTP URL from BrowserOS Neo → MCP Connections → Manual Setup into `.env` (`BROWSEROS_MCP_URL=http://127.0.0.1:9100/mcp`).
- **BrowserOS Neo (stdio MCP):** Optionally set `BROWSEROS_MCP_BIN=/path/to/browseros-mcp` in `.env` if launching via stdio.
- **Diagnostics:** Run `marchmellow doctor` (or `./bin/marchmellow doctor`) before starting the HUD to verify Node, PipeWire, Piper TTS, Hyprland, `hypruse`, and BrowserOS Neo MCP connectivity.

## 6. Safety Model Summary

Marchmellow enforces safety in code (`src/safety.mjs`):

- **Read-only default (`allowActions: false`):** Mutating tools (shell writes, GUI/browser input, file edits) require approval unless explicitly enabled.
- **Click-only Approval Cards:** Pending actions appear as Approval Cards in the HUD and must be clicked to approve or deny — voice approval is disabled.
- **Immutable `_raw/`:** The Second Brain `_raw/` directory is permanently read-only (`rawReadOnly: true`).
