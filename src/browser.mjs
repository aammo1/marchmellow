/**
 * Lightweight MCP Streamable-HTTP client for BrowserOS Neo.
 * Connects to BrowserOS Neo's local MCP endpoint, discovers its browser tools
 * (tabs, navigate, snapshot, act, read, grep, run, etc.), and calls them directly.
 */

function parseMcpResponse(text, contentType = '') {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  if (contentType.includes('text/event-stream') || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const messages = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          messages.push(JSON.parse(payload));
        } catch {}
      }
    }
    return messages.find((m) => 'result' in m || 'error' in m) ?? messages.at(-1) ?? null;
  }
  return JSON.parse(trimmed);
}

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

export function createBrowserClient({ getUrl, fetchImpl = globalThis.fetch } = {}) {
  let sessionId = null;
  let nextId = 1;
  let connected = false;
  let lastError = '';
  let cachedTools = [];

  async function rpc(method, params = {}, { timeoutMs = 30_000 } = {}) {
    const url = getUrl?.();
    if (!url) throw new Error('BROWSEROS_MCP_URL is not configured.');

    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (sessionId) headers['mcp-session-id'] = sessionId;

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
        signal: ac.signal,
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) sessionId = sid;
      const body = await res.text();
      if (!res.ok) throw new Error(`BrowserOS MCP HTTP ${res.status}: ${body.slice(0, 200)}`);
      const msg = parseMcpResponse(body, res.headers.get('content-type') || '');
      if (!msg) return null;
      if (msg.error) throw new Error(msg.error.message || JSON.stringify(msg.error));
      return msg.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function connect() {
    try {
      sessionId = null;
      await rpc(
        'initialize',
        {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'marchmellow', version: '0.1.0' },
        },
        { timeoutMs: 4_000 },
      );
      const listed = await rpc('tools/list', {}, { timeoutMs: 4_000 });
      cachedTools = Array.isArray(listed?.tools) ? listed.tools : [];
      connected = true;
      lastError = '';
      return { ok: true, count: cachedTools.length, tools: cachedTools.map((t) => t.name) };
    } catch (err) {
      connected = false;
      cachedTools = [];
      lastError = err?.message || String(err);
      return { ok: false, error: lastError };
    }
  }

  async function callTool(name, args = {}) {
    if (!connected) {
      const res = await connect();
      if (!res.ok) {
        return {
          ok: false,
          error: `BrowserOS Neo is not connected (${res.error}). Start BrowserOS Neo and verify BROWSEROS_MCP_URL.`,
        };
      }
    }
    try {
      const result = await rpc('tools/call', { name, arguments: args }, { timeoutMs: 32_000 });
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
      connected = false;
      lastError = err?.message || String(err);
      return { ok: false, error: lastError };
    }
  }

  return {
    connect,
    callTool,
    status() {
      return {
        url: getUrl?.() || '',
        connected,
        toolCount: cachedTools.length,
        tools: cachedTools.map((t) => t.name),
        lastError,
      };
    },
    /** Expose discovered BrowserOS Neo tools in Marchmellow's tool shape. */
    asTools() {
      return cachedTools.map((t) => ({
        name: `browser_${t.name}`,
        description: `[BrowserOS Neo] ${t.description || t.name}`,
        jsonSchema: sanitizeSchema(t.inputSchema),
        slow: true,
        run: (args) => callTool(t.name, args),
      }));
    },
  };
}
