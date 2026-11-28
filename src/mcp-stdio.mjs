import { spawn } from 'node:child_process';

function sanitizeSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const clone = JSON.parse(JSON.stringify(schema));
  const clean = (node) => {
    if (!node || typeof node !== 'object') return;
    delete node.$schema;
    delete node.additionalProperties;
    if (Array.isArray(node.anyOf)) {
      const nonNull = node.anyOf.find((x) => x?.type && x.type !== 'null');
      if (nonNull) {
        Object.assign(node, nonNull);
        delete node.anyOf;
      }
    }
    if (node.properties && typeof node.properties === 'object') {
      for (const v of Object.values(node.properties)) clean(v);
    }
    if (node.items) clean(node.items);
  };
  clean(clone);
  if (!clone.type) clone.type = 'object';
  return clone;
}

function repairArgs(val) {
  if (typeof val === 'string') {
    const s = val.trim();
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
      try { return repairArgs(JSON.parse(s)); } catch {}
    }
    return val;
  }
  if (Array.isArray(val)) return val.map(repairArgs);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = repairArgs(v);
    return out;
  }
  return val;
}

/**
 * Lightweight stdio JSON-RPC 2.0 MCP client for Hypruse (native Hyprland computer-use MCP).
 */
export function createStdioMcpClient({ name = 'hypruse', prefix = 'hypruse_', getCommand, args = [], exclude = [], spawnImpl = spawn } = {}) {
  const excluded = new Set(exclude);
  let proc = null;
  let nextId = 1;
  let buffer = '';
  let connected = false;
  let lastError = '';
  let cachedTools = [];
  const pending = new Map();

  function rejectAll(err) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  }

  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject, timer } = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  }

  function sendRpc(method, params = {}, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      if (!proc || proc.killed || !proc.stdin?.writable) {
        return reject(new Error(`${name} process is not running.`));
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${name} RPC "${method}" timed out.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function sendNotification(method, params = {}) {
    if (proc && !proc.killed && proc.stdin?.writable) {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    }
  }

  function stop() {
    connected = false;
    cachedTools = [];
    rejectAll(new Error(`${name} stopped.`));
    if (proc) {
      const p = proc;
      proc = null;
      try {
        p.kill('SIGTERM');
      } catch {}
    }
  }

  async function connect({ force = false } = {}) {
    if (connected && !force && proc && !proc.killed) {
      return { ok: true, count: cachedTools.length, tools: cachedTools.map((t) => t.name) };
    }
    stop();
    const cmd = String(getCommand?.() ?? '').trim();
    if (!cmd) {
      lastError = `${name} binary not configured.`;
      return { ok: false, error: lastError };
    }
    try {
      const child = spawnImpl(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      proc = child;
      buffer = '';
      const spawnErr = new Promise((_, reject) => {
        child.once('error', (err) => reject(err));
      });
      child.stdout.on('data', (chunk) => {
        if (proc !== child) return;
        buffer += chunk.toString('utf8');
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          handleLine(line);
        }
      });
      child.stderr.on('data', () => {});
      child.on('exit', () => {
        if (proc !== child) return;
        proc = null;
        connected = false;
        rejectAll(new Error(`${name} exited.`));
      });

      await Promise.race([
        sendRpc(
          'initialize',
          {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'marchmellow', version: '0.2.0' },
          },
          5_000,
        ),
        spawnErr,
      ]);
      sendNotification('notifications/initialized', {});
      const listed = await sendRpc('tools/list', {}, 5_000);
      cachedTools = (Array.isArray(listed?.tools) ? listed.tools : []).filter((t) => !excluded.has(t.name));
      connected = true;
      lastError = '';
      return { ok: true, count: cachedTools.length, tools: cachedTools.map((t) => t.name) };
    } catch (err) {
      stop();
      lastError = err?.code === 'ENOENT' ? `${cmd} not installed.` : err?.message || String(err);
      return { ok: false, error: lastError };
    }
  }

  async function callTool(toolName, toolArgs = {}) {
    if (!connected) {
      const res = await connect();
      if (!res.ok) return { ok: false, error: `${name} is offline (${res.error}).` };
    }
    try {
      const result = await sendRpc('tools/call', { name: toolName, arguments: repairArgs(toolArgs) }, 30_000);
      const textParts = (result?.content ?? [])
        .filter((c) => c?.type === 'text' && c.text)
        .map((c) => c.text);
      const imageParts = (result?.content ?? [])
        .filter((c) => c?.type === 'image' && c.data)
        .map((c) => ({ data: c.data, mediaType: c.mimeType || 'image/png' }));
      return {
        ok: !result?.isError,
        output: textParts.join('\n').slice(0, 12_000) || JSON.stringify(result ?? {}),
        ...(imageParts.length ? { images: imageParts } : {}),
      };
    } catch (err) {
      lastError = err?.message || String(err);
      return { ok: false, error: lastError };
    }
  }

  return {
    connect,
    stop,
    callTool,
    status() {
      return {
        command: getCommand?.() || '',
        connected,
        toolCount: cachedTools.length,
        tools: cachedTools.map((t) => t.name),
        lastError,
      };
    },
    asTools() {
      return cachedTools.map((t) => ({
        name: `${prefix}${t.name}`,
        description: `[${name}] ${t.description || t.name}`,
        jsonSchema: sanitizeSchema(t.inputSchema),
        slow: true,
        run: (toolArgs) => callTool(t.name, toolArgs),
      }));
    },
  };
}
