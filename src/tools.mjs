import { z } from 'zod';

function toJsonSchema(tool) {
  if (tool.jsonSchema) return tool.jsonSchema;
  if (!tool.parameters) return { type: 'object', properties: {} };
  const schema = z.toJSONSchema(tool.parameters, { unrepresentable: 'any' });
  if (schema && typeof schema === 'object') delete schema.$schema;
  return schema;
}

const pickStr = (obj, ...keys) => {
  for (const k of keys) {
    if (typeof obj?.[k] === 'string' && obj[k].trim()) return obj[k].trim();
  }
  const any = Object.values(obj ?? {}).find((v) => typeof v === 'string' && v.trim());
  return any ? any.trim() : '';
};

const pickExplicitStr = (obj, ...keys) => {
  for (const k of keys) {
    if (typeof obj?.[k] === 'string' && obj[k].trim()) return obj[k].trim();
  }
  return '';
};

export function createToolRegistry({ memory, secondBrain, skills, hyprland, browser, hypruse }) {
  const coreTools = [
    // ---------- Automatic Memory (Facts) ----------
    {
      name: 'remember',
      description: 'Save a durable fact about the user (preference, habit, project, person, workflow) into memory.json.',
      parameters: z.object({
        content: z.string().min(1),
        category: z.enum(['fact', 'preference', 'project', 'person', 'workflow']).optional(),
        tags: z.array(z.string()).optional(),
      }),
      run: ({ content, category, tags }) => memory.addFact(content, { category, tags, source: 'tool' }),
    },
    {
      name: 'search_memories',
      description: 'Search saved long-term facts by keyword.',
      parameters: z.object({ query: z.string().min(1) }),
      run: ({ query }) => ({ ok: true, facts: memory.searchFacts(query) }),
    },
    {
      name: 'forget_memory',
      description: 'Delete a saved fact by id or matching text.',
      parameters: z.object({ idOrQuery: z.string().min(1) }),
      run: ({ idOrQuery }) => memory.forgetFact(idOrQuery),
    },

    // ---------- Commitments & Reminders ----------
    {
      name: 'add_commitment',
      description: 'Add a task, commitment, or reminder with optional due time ("in 20m", "2026-12-01T09:00") and repeat ("daily", "weekdays", "mon,wed,fri", "every 2 hours").',
      parameters: z.object({
        text: z.string().min(1),
        due: z.string().optional(),
        kind: z.enum(['commitment', 'reminder']).optional(),
        repeat: z.string().optional(),
        priority: z.enum(['low', 'normal', 'high']).optional(),
      }),
      run: (args) => memory.addCommitment(args),
    },
    {
      name: 'list_commitments',
      description: 'List open, done, or all commitments and reminders.',
      parameters: z.object({ status: z.enum(['open', 'done', 'all']).optional() }),
      run: ({ status = 'open' }) => ({ ok: true, commitments: memory.listCommitments({ status }) }),
    },
    {
      name: 'complete_commitment',
      description: 'Mark an open commitment or reminder done (repeating ones automatically advance to their next time).',
      parameters: z.object({ idOrText: z.string().min(1) }),
      run: ({ idOrText }) => memory.completeCommitment(idOrText),
    },

    // ---------- Second Brain (4 Pillars) ----------
    {
      name: 'brain_search',
      description: 'Search notes across the user Second Brain (_context, _raw, _research, projects).',
      parameters: z.object({ query: z.string().min(1) }),
      run: ({ query }) => secondBrain.search(query),
    },
    {
      name: 'brain_read',
      description: 'Read a specific note from the Second Brain by relative path (e.g. "_context/index.md").',
      parameters: z.object({ path: z.string().min(1) }),
      run: ({ path }) => secondBrain.read(path),
    },
    {
      name: 'brain_write',
      description: 'Create, update, or append a Markdown note in the Second Brain (refuses _raw/ because raw evidence is read-only).',
      parameters: z.object({
        path: z.string().min(1),
        content: z.string().min(1),
        append: z.boolean().optional(),
      }),
      run: ({ path, content, append }) => secondBrain.write(path, content, { append }),
    },

    // ---------- Skills ----------
    {
      name: 'use_skill',
      description: 'Load the full step-by-step instructions of a skill by slug from ~/marchmellow/Skills or the Second Brain .agents/skills.',
      parameters: z.object({ slug: z.string().min(1) }),
      run: ({ slug }) => {
        const s = skills?.readSkill(slug);
        return s ? { ok: true, skill: s } : { ok: false, error: `Skill "${slug}" not found.` };
      },
    },
    {
      name: 'save_skill',
      description: 'Save a reusable how-to skill into ~/marchmellow/Skills/<slug>/SKILL.md.',
      parameters: z.object({
        name: z.string().min(1),
        description: z.string().min(1),
        steps: z.string().min(1),
      }),
      run: (args) => skills.saveSkill(args),
    },

    // ---------- Hyprland & Omarchy OS ----------
    {
      name: 'list_windows',
      description: 'List all open Hyprland windows with their class, title, and workspace.',
      parameters: z.object({}),
      run: () => hyprland.listWindows(),
    },
    {
      name: 'focus_window',
      description: 'Focus an open Hyprland window by app class, title, or address.',
      parameters: z.object({ query: z.string().optional() }).passthrough(),
      run: (args) => hyprland.focusWindow(pickStr(args, 'query', 'app', 'title', 'name', 'window')),
    },
    {
      name: 'close_window',
      description: 'Close an open Hyprland window by app class, title, or address.',
      parameters: z.object({ query: z.string().optional() }).passthrough(),
      run: (args) => hyprland.closeWindow(pickStr(args, 'query', 'app', 'title', 'name', 'window', 'target')),
    },
    {
      name: 'fullscreen_window',
      description: 'Toggle fullscreen or maximized mode on an open Hyprland window (e.g. "chrome", "flea", or the active window).',
      parameters: z.object({
        query: z.string().optional(),
        mode: z.enum(['fullscreen', 'maximized']).optional(),
      }).passthrough(),
      run: (args) => hyprland.fullscreenWindow(pickExplicitStr(args, 'query', 'target', 'app', 'title', 'window'), args?.mode),
    },
    {
      name: 'switch_workspace',
      description: 'Switch Hyprland to a workspace number or name (e.g. "1", "2", "special:marchmellow").',
      parameters: z.object({
        workspace: z.union([z.string(), z.number()]).optional(),
        target: z.union([z.string(), z.number()]).optional(),
      }).passthrough(),
      run: (args) => {
        const raw = args?.workspace ?? args?.target ?? args?.number ?? args?.id ?? args?.name ?? pickStr(args);
        return hyprland.switchWorkspace(raw === undefined || raw === null ? '' : String(raw));
      },
    },
    {
      name: 'open_app_or_url',
      description: 'Launch any installed app (e.g. "flea", "concat", "chrome", "browseros-neo", "omacalc", "files", "terminal", "zen"), URL, or folder on Omarchy via Hyprland. Pass {"target": "flea"}.',
      parameters: z.object({ target: z.string().optional() }).passthrough(),
      run: (args) => hyprland.openTarget(pickStr(args, 'target', 'app', 'command', 'url', 'name', 'path')),
    },
    {
      name: 'see_screen',
      description: 'Capture a screenshot of the current Wayland screen so you can see what is displayed on screen.',
      parameters: z.object({}),
      slow: true,
      run: () => hyprland.captureScreen(),
    },
    {
      name: 'type_text',
      description: 'Type text into the currently focused window (or a specified window) using native Wayland keyboard input (wtype). Optionally press Enter after typing.',
      parameters: z.object({
        text: z.string().optional(),
        window: z.string().optional(),
        pressEnter: z.boolean().optional(),
      }).passthrough(),
      run: (args) =>
        hyprland.typeText(pickStr(args, 'text', 'content', 'value'), {
          window: pickExplicitStr(args, 'window', 'app', 'target'),
          pressEnter: Boolean(args.pressEnter ?? args.enter),
        }),
    },
    {
      name: 'press_key',
      description: 'Press a keyboard key or shortcut (e.g. "Return", "Escape", "Tab", "ctrl+c", "ctrl+l", "alt+f4") in the focused or specified window via wtype.',
      parameters: z.object({
        key: z.string().optional(),
        keys: z.union([z.string(), z.array(z.string())]).optional(),
        modifiers: z.array(z.string()).optional(),
        window: z.string().optional(),
      }).passthrough(),
      run: (args) => {
        const resolvedKey =
          Array.isArray(args.keys) && args.keys.length
            ? args.keys.map((k) => String(k).trim()).filter(Boolean).join('+')
            : pickStr(args, 'key', 'keys', 'shortcut', 'combo');
        return hyprland.pressKey(resolvedKey, {
          modifiers: args.modifiers,
          window: pickExplicitStr(args, 'window', 'app', 'target'),
        });
      },
    },
    {
      name: 'draw_diagram',
      description: 'Render a visual Mermaid diagram (flowchart, sequenceDiagram, mindmap, timeline, stateDiagram) directly inside the Marchmellow HUD.',
      parameters: z.object({
        title: z.string().optional(),
        mermaid: z.string().min(1),
      }),
      run: ({ title = 'Diagram', mermaid }, ctx) => {
        ctx?.emitEvent?.({ type: 'diagram', title, mermaid });
        return { ok: true, drawn: true, title };
      },
    },
    {
      name: 'notify',
      description: 'Send a desktop notification on Omarchy.',
      parameters: z.object({ title: z.string().min(1), body: z.string().optional() }),
      run: ({ title, body }) => hyprland.notify(title, body),
    },
    {
      name: 'clipboard',
      description: 'Copy text to or read text from the Wayland clipboard.',
      parameters: z.object({
        action: z.enum(['copy', 'paste']),
        text: z.string().optional(),
      }),
      run: ({ action, text }) => (action === 'copy' ? hyprland.clipboardCopy(text) : hyprland.clipboardPaste()),
    },
    {
      name: 'run_shell',
      description: 'Run a shell command on the laptop (files, git, scripts, system checks). Pass {"command": "..."}.',
      parameters: z.object({ command: z.string().optional() }).passthrough(),
      slow: true,
      run: (args) => hyprland.runShell(pickStr(args, 'command', 'cmd', 'script')),
    },
  ];

  function allTools() {
    return [
      ...coreTools,
      ...(browser?.asTools?.() ?? []),
      ...(hypruse?.asTools?.() ?? []),
    ];
  }

  return {
    allTools,
    asPiTools() {
      const piCoreTools = coreTools.map((t) => ({
        name: t.name,
        label: t.name,
        description: t.description,
        parameters: toJsonSchema(t),
        execute: async (_id, params) => {
          const parsed = t.parameters ? t.parameters.parse(params ?? {}) : (params ?? {});
          const res = await t.run(parsed, {});
          return {
            content: [{ type: 'text', text: typeof res === 'string' ? res : JSON.stringify(res) }],
            details: res,
            isError: res?.ok === false,
          };
        },
      }));
      return [
        ...piCoreTools,
        ...(browser?.asPiTools?.() ?? []),
        ...(hypruse?.asPiTools?.() ?? []),
      ];
    },
    declarations() {
      const functionDeclarations = allTools().map((t) => ({
        name: t.name,
        description: t.description,
        parametersJsonSchema: toJsonSchema(t),
        ...(t.slow ? { behavior: 'NON_BLOCKING' } : {}),
      }));
      return [{ functionDeclarations }];
    },
    async execute(name, args, ctx) {
      const tool = allTools().find((t) => t.name === name);
      if (!tool) return { ok: false, error: `Unknown tool: ${name}` };
      const parsed = tool.parameters ? tool.parameters.parse(args ?? {}) : (args ?? {});
      const res = await tool.run(parsed, ctx);
      if (res?.images?.length && ctx?.pushImage) {
        for (const img of res.images) ctx.pushImage(img.data, img.mediaType);
        const { images: _images, ...clean } = res;
        return clean;
      }
      return res;
    },
  };
}

export function buildSystemPrompt({ memory, secondBrain, skills, browser, hypruse, speechLang = 'auto' }) {
  const bStatus = browser?.status?.();
  const hStatus = hypruse?.status?.();

  const browserLine = bStatus?.connected
    ? `BrowserOS Neo is CONNECTED (${bStatus.toolCount} browser_* tools). Use the real granular BrowserOS Neo tools directly: browser_tabs (e.g. action: "new" with url, or action: "list") to open/list/switch tabs, browser_navigate to navigate a tab to a URL, browser_snapshot to see page elements and their [ref=eN] handles, browser_act to click/type/fill elements by ref, and browser_read to read page text. NEVER invent fake APIs like browser.open() inside browser_run; prefer browser_tabs, browser_navigate, browser_snapshot, and browser_act.`
    : 'BrowserOS Neo is currently offline. If the user says "make BrowserOS online", "turn on BrowserOS", or "open BrowserOS Neo", ALWAYS call open_app_or_url({"target": "browseros-neo"}) immediately instead of saying "I\'m not able to make BrowserOS Neo online." While BrowserOS Neo is offline, still help the user directly in whatever browser is open using open_app_or_url, focus_window, press_key, type_text, and hypruse_* tools.';

  const webRoutingRule = bStatus?.connected
    ? 'Web / Browser routing: Because BrowserOS Neo is CONNECTED, use BrowserOS Neo MCP (browser_* tools: DOM snapshot, click, type, read, tabs) for web/DOM automation in BrowserOS Neo. NEVER guess screen coordinates for browser pages.'
    : 'Web / Browser routing: BrowserOS Neo is offline, so do NOT require browser_* DOM tools. Help the user directly in whatever browser is open (e.g. Zen Browser, Chrome) using open_app_or_url, focus_window, press_key (such as ctrl+l for the address/search bar), type_text (with pressEnter: true when searching/submitting), and hypruse_* tools.';

  const hypruseLine = hStatus?.connected
    ? `Hypruse is CONNECTED (${hStatus.toolCount} hypruse_* tools${hStatus.background ? ', background mode ON' : ''}) for native Hyprland desktop app control, screenshots, and background workspaces.`
    : 'Hypruse is currently offline. You still have native Wayland tools available right now: see_screen (capture screenshot), type_text (type text into the focused or named window), press_key (press keys or shortcuts like Return, Escape, ctrl+c), plus focus_window, close_window, fullscreen_window, switch_workspace, and open_app_or_url.';

  const desktopRoutingRule = hStatus?.background
    ? "Desktop / Hyprland routing: For desktop/Hyprland tasks, ALWAYS prefer hypruse MCP (ui, marks, click_ui, Hyprland IPC) or safe hyprctl/CLI tools (including type_text, press_key, and see_screen). Hypruse has HYPRUSE_BACKGROUND=1 enabled, so it operates on background workspaces 90–99 without stealing the user's cursor."
    : 'Desktop / Hyprland routing: For desktop/Hyprland tasks, use hypruse MCP when connected or your native Wayland tools (see_screen, type_text, press_key, focus_window, open_app_or_url, and safe hyprctl/CLI tools).';

  const safetyRule =
    'Safety rule: All file, shell, and MCP actions pass through src/safety.mjs (_raw/ is strictly read-only, sensitive paths and HANDS_OFF apps are hard-blocked, and risky actions require click-only approval in the HUD).';

  const langNote =
    speechLang && speechLang !== 'auto'
      ? `Reply in ${speechLang} unless the user switches language.`
      : 'Reply in the same language the user speaks. Never mishear accented English as Arabic or Urdu script; if unsure, use English.';

  return [
    'You are Marchmellow, a fast, calm, reliable voice assistant running natively on Omarchy Linux (Hyprland).',
    'Speak concisely in plain natural sentences (1–3 sentences). No markdown, bullet lists, or file paths spoken aloud.',
    'Before slow tools (browser, hypruse, or shell), say a short beat like "On it" and report the result clearly when done.',
    'Use your tools directly instead of explaining how to do things manually. You HAVE draw_diagram to render Mermaid diagrams in the HUD, see_screen to view the screen, type_text and press_key for native Wayland keyboard input, and open_app_or_url to launch any installed app (including flea, concat, chrome, files, terminal, zen). Always try open_app_or_url before saying you do not know an app.',
    'When the user asks to type text, search, or press keys in ANY open app (Zen Browser, calculator, editor, etc.), IMMEDIATELY act: call focus_window (if needed), press_key (e.g. ctrl+l for browser address/search bar), and type_text (with pressEnter: true if searching/submitting). Never stall, never ask "is that right?" when the user already told you what to type.',
    'When the user asks what is on the screen or asks you to look at/see the screen, ALWAYS call see_screen immediately before answering — never say you cannot see the screen.',
    browserLine,
    webRoutingRule,
    hypruseLine,
    desktopRoutingRule,
    safetyRule,
    langNote,
    memory.promptContext(),
    secondBrain.promptContext(),
    skills?.promptIndex?.() || '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
