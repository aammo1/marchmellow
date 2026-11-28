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
      run: (args) => hyprland.fullscreenWindow(pickStr(args, 'query', 'target', 'app', 'title', 'window'), args?.mode),
    },
    {
      name: 'switch_workspace',
      description: 'Switch Hyprland to a workspace number or name (e.g. "1", "2", "special:marchmellow").',
      parameters: z.object({ workspace: z.union([z.string(), z.number()]) }),
      run: ({ workspace }) => hyprland.switchWorkspace(String(workspace)),
    },
    {
      name: 'open_app_or_url',
      description: 'Launch any installed app (e.g. "flea", "concat", "chrome", "files", "terminal", "zen"), URL, or folder on Omarchy via Hyprland. Pass {"target": "flea"}.',
      parameters: z.object({ target: z.string().optional() }).passthrough(),
      run: (args) => hyprland.openTarget(pickStr(args, 'target', 'app', 'command', 'url', 'name', 'path')),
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
      }
      return res;
    },
  };
}

export function buildSystemPrompt({ memory, secondBrain, skills, browser, hypruse, speechLang = 'auto' }) {
  const bStatus = browser?.status?.();
  const hStatus = hypruse?.status?.();

  const browserLine = bStatus?.connected
    ? `BrowserOS Neo is CONNECTED (${bStatus.toolCount} browser_* tools). Use them for all browser tasks: tabs, navigation, DOM snapshots, clicking, reading, and forms.`
    : 'BrowserOS Neo is currently offline. If asked for browser actions, tell the user to open BrowserOS Neo.';

  const hypruseLine = hStatus?.connected
    ? `Hypruse is CONNECTED (${hStatus.toolCount} hypruse_* tools) for native Hyprland desktop app control, screenshots, and background workspaces.`
    : '';

  const langNote =
    speechLang && speechLang !== 'auto'
      ? `Reply in ${speechLang} unless the user switches language.`
      : 'Reply in the same language the user speaks. Never mishear accented English as Arabic or Urdu script; if unsure, use English.';

  return [
    'You are Marchmellow, a fast, calm, reliable voice assistant running natively on Omarchy Linux (Hyprland).',
    'Speak concisely in plain natural sentences (1–3 sentences). No markdown, bullet lists, or file paths spoken aloud.',
    'Before slow tools (browser, hypruse, or shell), say a short beat like "On it" and report the result clearly when done.',
    'Use your tools directly instead of explaining how to do things manually. You HAVE draw_diagram to render Mermaid diagrams in the HUD, and open_app_or_url to launch any installed app (including flea, concat, chrome, files, terminal, zen). Always try open_app_or_url before saying you do not know an app.',
    browserLine,
    hypruseLine,
    langNote,
    memory.promptContext(),
    secondBrain.promptContext(),
    skills?.promptIndex?.() || '',
  ]
    .filter(Boolean)
    .join('\n\n');
}
