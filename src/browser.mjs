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
  let connectingPromise = null;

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

  async function notify(method, params = {}, { timeoutMs = 2_000 } = {}) {
    const url = getUrl?.();
    if (!url) return;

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
        body: JSON.stringify({ jsonrpc: '2.0', method, params }),
        signal: ac.signal,
      });
      const sid = res.headers?.get?.('mcp-session-id');
      if (sid) sessionId = sid;
      await res.text?.().catch(() => {});
    } finally {
      clearTimeout(timer);
    }
  }

  async function connect() {
    if (connectingPromise) return connectingPromise;
    const p = (async () => {
      try {
        sessionId = null;
        await rpc(
          'initialize',
          {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'marchmellow', version: '0.2.0' },
          },
          { timeoutMs: 4_000 },
        );
        try {
          await notify('notifications/initialized', {}, { timeoutMs: 2_000 });
        } catch {}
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
      } finally {
        if (connectingPromise === p) connectingPromise = null;
      }
    })();
    connectingPromise = p;
    return p;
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
    let result;
    try {
      result = await rpc('tools/call', { name, arguments: args }, { timeoutMs: 32_000 });
    } catch (err) {
      const msg = err?.message || String(err);
      if (/HTTP 404|Session not found/i.test(msg)) {
        connected = false;
        sessionId = null;
        const reconnected = await connect();
        if (!reconnected.ok) {
          lastError = reconnected.error || msg;
          return { ok: false, error: lastError };
        }
        try {
          result = await rpc('tools/call', { name, arguments: args }, { timeoutMs: 32_000 });
        } catch (retryErr) {
          connected = false;
          lastError = retryErr?.message || String(retryErr);
          return { ok: false, error: lastError };
        }
      } else {
        connected = false;
        lastError = msg;
        return { ok: false, error: lastError };
      }
    }
    const textParts = (result?.content ?? [])
      .filter((c) => c?.type === 'text' && c.text)
      .map((c) => c.text);
    const imageParts = (result?.content ?? [])
      .filter((c) => c?.type === 'image' && c.data)
      .map((c) => ({ data: c.data, mediaType: c.mimeType || 'image/png' }));
    const textOutput = textParts.join('\n').slice(0, 12_000);
    const output = textOutput || (imageParts.length > 0 ? '[image]' : JSON.stringify(result ?? {}));
    return {
      ok: !result?.isError,
      output,
      ...(imageParts.length ? { images: imageParts } : {}),
    };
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
        slow: false,
        run: (args) => callTool(t.name, args),
      }));
    },
    /** Expose discovered BrowserOS Neo tools as Pi SDK ToolDefinition objects. */
    asPiTools() {
      return cachedTools.map((t) => ({
        name: `browser_${t.name}`,
        label: `BrowserOS Neo: ${t.name}`,
        description: `[BrowserOS Neo] ${t.description || t.name}`,
        parameters: sanitizeSchema(t.inputSchema),
        execute: async (_toolCallId, params) => {
          const res = await callTool(t.name, params ?? {});
          const content = [];
          if (res.ok) {
            if (res.output) content.push({ type: 'text', text: res.output });
            if (Array.isArray(res.images)) {
              for (const img of res.images) {
                content.push({
                  type: 'image',
                  data: img.data,
                  mimeType: img.mediaType || 'image/png',
                });
              }
            }
            if (content.length === 0) content.push({ type: 'text', text: '' });
          } else {
            content.push({
              type: 'text',
              text: res.error || res.output || `BrowserOS Neo tool "${t.name}" failed.`,
            });
          }
          return { content, details: res, isError: !res.ok };
        },
      }));
    },
  };
}
