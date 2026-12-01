import { DEFAULT_EXTRACTOR_MODEL } from './config.mjs';

const EXTRACT_PROMPT = `You extract durable personal facts from a conversation snippet for a personal AI assistant's long-term memory.
Return ONLY a JSON array of objects: [{"text": "...", "category": "fact|preference|project|person|workflow"}].
Rules:
- Keep ONLY stable, reusable facts about the user (preferences, tools, projects, people, habits, goals, OS/setup).
- Ignore temporary chit-chat, one-off commands, greetings, or facts already listed in Existing Memories.
- Keep each fact under 180 characters, clear and standalone.
- If there are NO new durable facts, return [].`;

export function parseExtractedFacts(raw) {
  const s = String(raw ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = s.indexOf('[');
  const end = s.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  try {
    const arr = JSON.parse(s.slice(start, end + 1));
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((x) => x && typeof x.text === 'string' && x.text.trim().length >= 5)
      .map((x) => ({
        text: x.text.trim().slice(0, 220),
        category: ['fact', 'preference', 'project', 'person', 'workflow'].includes(x.category) ? x.category : 'fact',
      }));
  } catch {
    return [];
  }
}

export function createAutoExtractor({
  getApiKey,
  getModel = () => DEFAULT_EXTRACTOR_MODEL,
  memory,
  secondBrain = null,
  researchFile = 'session-notes.md',
  generateImpl,
} = {}) {
  let busy = false;

  async function defaultGenerate(prompt) {
    const apiKey = getApiKey?.();
    if (!apiKey) return '[]';
    const { GoogleGenAI } = await import('@google/genai');
    const ai = new GoogleGenAI({ apiKey });
    const res = await ai.models.generateContent({
      model: getModel() || DEFAULT_EXTRACTOR_MODEL,
      contents: prompt,
    });
    return res?.text ?? '[]';
  }

  return {
    async extractFromTurn({ userText, assistantText }) {
      const u = String(userText ?? '').trim();
      if (busy || u.length < 12) return { saved: [] };
      busy = true;
      try {
        const existing = memory
          .listFacts({ limit: 30 })
          .map((f) => `- ${f.text}`)
          .join('\n');
        const prompt = `${EXTRACT_PROMPT}\n\nExisting Memories:\n${existing || '(none)'}\n\nConversation:\nUser: ${u}\nAssistant: ${String(assistantText ?? '').trim()}`;
        const raw = await (generateImpl ?? defaultGenerate)(prompt);
        const candidates = parseExtractedFacts(raw);
        const saved = [];
        for (const c of candidates) {
          const out = memory.addFact(c.text, { category: c.category, source: 'auto' });
          if (out.saved && !out.updated) saved.push(out.fact);
        }
        if (saved.length > 0 && secondBrain && typeof secondBrain.writeResearch === 'function') {
          const date = new Date().toISOString().slice(0, 10);
          const bullets = saved.map((f) => `- [${f.category}] ${f.text}`).join('\n');
          const entry = `### Session Notes (${date})\n${bullets}`;
          try {
            secondBrain.writeResearch(researchFile, entry, { append: true });
          } catch {
            // Non-fatal: facts are already persisted in memory.json.
          }
        }
        return { saved };
      } catch {
        return { saved: [] };
      } finally {
        busy = false;
      }
    },
  };
}
