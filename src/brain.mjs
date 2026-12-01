import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import {
  DEFAULT_BRAIN_MODEL,
  DEFAULT_BRAIN_PROVIDER,
  DEFAULT_OLLAMA_BASE_URL,
} from './config.mjs';

const SENTENCE_BOUNDARY_RE = /^([\s\S]*?(?:[.!?]\s+|\n))/;

export class MarchmellowBrain extends EventEmitter {
  constructor(options = {}) {
    super();
    this.provider = options.provider ?? options.brainProvider ?? DEFAULT_BRAIN_PROVIDER;
    this.modelId = options.model ?? options.brainModel ?? DEFAULT_BRAIN_MODEL;
    this.baseUrl =
      options.baseUrl ??
      options.brainBaseUrl ??
      (this.provider === 'ollama' ? DEFAULT_OLLAMA_BASE_URL : '');
    this.apiKey = options.apiKey ?? options.brainApiKey ?? '';
    this.thinkingLevel = options.thinkingLevel ?? options.brainThinkingLevel ?? 'medium';
    this.cwd = options.cwd ?? process.cwd();
    this.agentDir =
      options.agentDir ?? path.join(os.homedir(), '.config', 'marchmellow', 'pi-agent');
    this.sessionsDir = options.sessionsDir;
    this.inMemory = Boolean(options.inMemory);
    this.systemPrompt = options.systemPrompt;
    this.appendSystemPrompt = options.appendSystemPrompt;
    this.tools = options.tools;
    this.noTools = options.noTools;
    this.customTools = options.customTools ?? [];
    this.mcpClients = Array.isArray(options.mcpClients) ? options.mcpClients : [];
    this.extensionFactories = options.extensionFactories ?? [];
    this.safety = options.safety ?? null;

    this.session = null;
    this.modelRuntime = null;
    this.resolvedModel = null;
    this.initialized = false;
    this.mcpStatus = [];

    this._unsubscribe = null;
    this._thinking = false;
    this._currentText = '';
    this._sentenceBuffer = '';
    this._emittedErrorForTurn = false;
    this._pendingApprovals = new Map();
  }

  async init() {
    if (this.initialized && this.session) return this;

    const authPath = path.join(this.agentDir, 'auth.json');
    const modelRuntime = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      refreshOnCreate: false,
    });

    const isCustomOpenAi = this.provider === 'ollama' || Boolean(this.baseUrl);
    if (isCustomOpenAi) {
      const resolvedBaseUrl = this.baseUrl || DEFAULT_OLLAMA_BASE_URL;
      modelRuntime.registerProvider(this.provider, {
        api: 'openai-completions',
        baseUrl: resolvedBaseUrl,
        apiKey: this.apiKey || 'ollama',
        models: [
          {
            id: this.modelId,
            name: this.modelId,
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      });
    } else if (this.apiKey) {
      await modelRuntime.setRuntimeApiKey(this.provider, this.apiKey);
    }

    const model = modelRuntime.getModel(this.provider, this.modelId);
    if (!model) {
      throw new Error(`Model not found: ${this.provider}/${this.modelId}`);
    }

    const settingsManager = this.inMemory
      ? SettingsManager.inMemory()
      : SettingsManager.create(this.cwd, this.agentDir);

    const sessionManager = this.inMemory
      ? SessionManager.inMemory(this.cwd)
      : SessionManager.create(this.cwd, this.sessionsDir);

    const loaderOptions = {
      cwd: this.cwd,
      agentDir: this.agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    };
    if (this.systemPrompt) {
      loaderOptions.systemPrompt = this.systemPrompt;
    }
    if (this.appendSystemPrompt) {
      loaderOptions.appendSystemPrompt = Array.isArray(this.appendSystemPrompt)
        ? this.appendSystemPrompt
        : [this.appendSystemPrompt];
    }
    const extensionFactories = [...this.extensionFactories];
    if (this.safety && typeof this.safety.createPiSafetyExtension === 'function') {
      extensionFactories.push(this.safety.createPiSafetyExtension(this));
    }
    if (extensionFactories.length > 0) {
      loaderOptions.extensionFactories = extensionFactories;
    }

    const resourceLoader = new DefaultResourceLoader(loaderOptions);
    await resourceLoader.reload();

    const mcpTools = [];
    if (this.mcpClients.length > 0) {
      const settled = await Promise.allSettled(
        this.mcpClients.map((client) => {
          if (!client || typeof client.connect !== 'function') {
            return Promise.resolve({ ok: false, skipped: true, error: 'Invalid MCP client' });
          }
          return client.connect();
        }),
      );

      this.mcpStatus = settled.map((result, idx) => {
        const client = this.mcpClients[idx];
        const status = typeof client?.status === 'function' ? client.status() : null;
        if (result.status === 'fulfilled') {
          const res = result.value;
          if (res?.ok) {
            const clientTools = typeof client?.asPiTools === 'function' ? client.asPiTools() : [];
            const validTools = Array.isArray(clientTools) ? clientTools : [];
            mcpTools.push(...validTools);
            return {
              ok: true,
              skipped: false,
              toolCount: validTools.length || (res.count ?? status?.toolCount ?? 0),
              error: '',
              status,
            };
          }
          return {
            ok: false,
            skipped: Boolean(res?.skipped),
            toolCount: 0,
            error: res?.error || status?.lastError || 'MCP client failed to connect',
            status,
          };
        }
        const err = result.reason;
        return {
          ok: false,
          skipped: Boolean(err?.code === 'ENOENT'),
          toolCount: 0,
          error: err instanceof Error ? err.message : String(err),
          status,
        };
      });
    } else {
      this.mcpStatus = [];
    }

    const mergedCustomTools = [];
    const seenToolNames = new Set();
    for (const tool of [...this.customTools, ...mcpTools]) {
      if (!tool?.name || seenToolNames.has(tool.name)) continue;
      seenToolNames.add(tool.name);
      mergedCustomTools.push(tool);
    }

    const sessionOptions = {
      cwd: this.cwd,
      agentDir: this.agentDir,
      modelRuntime,
      model,
      thinkingLevel: this.thinkingLevel,
      resourceLoader,
      sessionManager,
      settingsManager,
    };
    if (this.tools) sessionOptions.tools = this.tools;
    if (this.noTools) sessionOptions.noTools = this.noTools;
    if (mergedCustomTools.length > 0) sessionOptions.customTools = mergedCustomTools;

    const { session } = await createAgentSession(sessionOptions);

    this.modelRuntime = modelRuntime;
    this.session = session;
    this.resolvedModel = session.model ?? model;
    this.initialized = true;
    this._unsubscribe = this.session.subscribe((event) => this._handleSessionEvent(event));

    return this;
  }

  async prompt(text, opts) {
    if (!this.initialized || !this.session) {
      await this.init();
    }
    this._currentText = '';
    this._sentenceBuffer = '';
    this._emittedErrorForTurn = false;
    try {
      await this.session.prompt(text, opts);
      return { text: this._currentText };
    } catch (error) {
      if (!this._emittedErrorForTurn) {
        this._emittedErrorForTurn = true;
        this.emit('error', {
          message: error instanceof Error ? error.message : String(error),
          error,
        });
      }
      throw error;
    }
  }

  async abort() {
    this._cancelPendingApprovals();
    if (this.session) {
      await this.session.abort();
    }
    this._setThinking(false);
  }

  dispose() {
    this._cancelPendingApprovals();
    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
    }
    if (this.session) {
      this.session.dispose();
      this.session = null;
    }
    this.modelRuntime = null;
    this.resolvedModel = null;
    this.initialized = false;
    this.mcpStatus = [];
    this._thinking = false;
    this._currentText = '';
    this._sentenceBuffer = '';
    this._emittedErrorForTurn = false;
  }

  getState() {
    return {
      initialized: this.initialized,
      provider: this.provider,
      model: this.resolvedModel?.id ?? this.modelId,
      baseUrl: this.baseUrl,
      thinkingLevel: this.session?.thinkingLevel ?? this.thinkingLevel,
      thinking: this._thinking,
      cwd: this.cwd,
      pendingApprovals: this._pendingApprovals.size,
      allowActions: this.safety ? this.safety.getConfig().allowActions : null,
      mcp: this.mcpStatus,
    };
  }

  requestApproval({ toolName, args, reason = '', cwd = this.cwd } = {}) {
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      this._pendingApprovals.set(id, { resolve });
      this.emit('approval_required', { id, toolName, args, reason, cwd });
    });
  }

  resolveApproval(id, approved) {
    const entry = this._pendingApprovals.get(id);
    if (!entry) return false;
    this._pendingApprovals.delete(id);
    entry.resolve(Boolean(approved));
    return true;
  }

  _cancelPendingApprovals() {
    for (const [id, entry] of this._pendingApprovals.entries()) {
      this._pendingApprovals.delete(id);
      entry.resolve(false);
    }
  }

  _setThinking(active) {
    const next = Boolean(active);
    if (this._thinking === next) return;
    this._thinking = next;
    this.emit('thinking', { active: next });
  }

  _consumeSentences() {
    let match;
    while ((match = SENTENCE_BOUNDARY_RE.exec(this._sentenceBuffer)) !== null) {
      const chunk = match[1];
      this._sentenceBuffer = this._sentenceBuffer.slice(chunk.length);
      const sentence = chunk.trim();
      if (sentence) {
        this.emit('sentence', { text: sentence });
      }
    }
  }

  _flushSentenceBuffer() {
    const remaining = this._sentenceBuffer.trim();
    this._sentenceBuffer = '';
    if (remaining) {
      this.emit('sentence', { text: remaining });
    }
  }

  _handleSessionEvent(event) {
    if (!event || typeof event !== 'object') return;

    switch (event.type) {
      case 'agent_start': {
        this._currentText = '';
        this._sentenceBuffer = '';
        this._emittedErrorForTurn = false;
        this._setThinking(true);
        break;
      }

      case 'message_update': {
        const ame = event.assistantMessageEvent;
        if (!ame || typeof ame !== 'object') break;

        if (ame.type === 'thinking_start') {
          this._setThinking(true);
        } else if (ame.type === 'thinking_end') {
          this._setThinking(false);
        } else if (ame.type === 'text_delta') {
          this._setThinking(false);
          const delta = typeof ame.delta === 'string' ? ame.delta : '';
          if (delta) {
            this._currentText += delta;
            this._sentenceBuffer += delta;
            this.emit('text_delta', { delta, text: this._currentText });
            this._consumeSentences();
          }
        } else if (ame.type === 'error') {
          this._setThinking(false);
          this._emittedErrorForTurn = true;
          const message =
            ame.error?.errorMessage ||
            ame.error?.message ||
            ame.reason ||
            'Assistant stream error';
          this.emit('error', { message, error: ame.error ?? ame });
        }
        break;
      }

      case 'message_end': {
        this._flushSentenceBuffer();
        const msg = event.message;
        if (msg && (msg.stopReason === 'error' || msg.errorMessage) && !this._emittedErrorForTurn) {
          this._emittedErrorForTurn = true;
          this.emit('error', {
            message: msg.errorMessage || 'Assistant message error',
            error: msg,
          });
        }
        break;
      }

      case 'tool_execution_start': {
        this._flushSentenceBuffer();
        this.emit('tool_call', {
          phase: 'start',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        });
        break;
      }

      case 'tool_execution_update': {
        this.emit('tool_call', {
          phase: 'update',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
          partialResult: event.partialResult,
        });
        break;
      }

      case 'tool_execution_end': {
        const payload = {
          phase: 'end',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          result: event.result,
          isError: Boolean(event.isError),
        };
        if (event.durationMs !== undefined) {
          payload.durationMs = event.durationMs;
        }
        this.emit('tool_call', payload);
        break;
      }

      case 'agent_end': {
        this._flushSentenceBuffer();
        this._setThinking(false);
        this.emit('done', {
          text: this._currentText,
          messages: event.messages,
        });
        break;
      }

      case 'auto_retry_end': {
        if (!event.success && event.finalError && !this._emittedErrorForTurn) {
          this._emittedErrorForTurn = true;
          this.emit('error', { message: event.finalError, error: event });
        }
        break;
      }

      default:
        break;
    }
  }
}

export function createBrain(options = {}) {
  return new MarchmellowBrain(options);
}
