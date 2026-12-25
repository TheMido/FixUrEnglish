export type GrammarLevel = 'perfect' | 'minor' | 'needs_fix';
export type NaturalnessLevel = 'natural' | 'okay' | 'unnatural';
export type ToneMode = 'natural' | 'casual' | 'formal';

export interface ChatContext {
  recentMessages?: string[];
  replyTo?: string;
}

export interface CheckResult {
  grammar: GrammarLevel;
  grammar_fa: string;
  naturalness: NaturalnessLevel;
  naturalness_fa: string;
  needs_change: boolean;
  improved: string;
}

export const GRAMMAR_FA: Record<GrammarLevel, string> = {
  perfect: 'عالی',
  minor: 'اصلاح جزئی',
  needs_fix: 'نیاز به اصلاح',
};

export const NATURALNESS_FA: Record<NaturalnessLevel, string> = {
  natural: 'طبیعی',
  okay: 'قابل قبول',
  unnatural: 'غیرطبیعی',
};

export function normalizeTone(value: unknown): ToneMode {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'casual' || s === 'friendly' || s === 'informal') return 'casual';
  if (s === 'formal' || s === 'professional' || s === 'polite') return 'formal';
  return 'natural';
}

export function sanitizeContext(raw: unknown): ChatContext | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;

  const replyTo =
    typeof obj.replyTo === 'string'
      ? obj.replyTo.replace(/\s+/g, ' ').trim().slice(0, 200)
      : undefined;

  const recentMessages = Array.isArray(obj.recentMessages)
    ? obj.recentMessages
        .map((m) => (typeof m === 'string' ? m.replace(/\s+/g, ' ').trim().slice(0, 160) : ''))
        .filter(Boolean)
        .slice(-4)
    : undefined;

  if (!replyTo && (!recentMessages || recentMessages.length === 0)) {
    return undefined;
  }
  return {
    ...(replyTo ? { replyTo } : {}),
    ...(recentMessages && recentMessages.length > 0 ? { recentMessages } : {}),
  };
}

const TONE_GUIDANCE: Record<ToneMode, string> = {
  natural:
    'Tone: natural native Telegram English (clear, smooth, idiomatic, matching the user\'s vibe).',
  casual:
    'Tone: relaxed, warm, everyday native texting style (contractions, natural casual phrasing, never stiff).',
  formal:
    'Tone: polite, crisp, professional English suitable for work, clients, or professors (no slang).',
};

// Compact, high-precision system prompt engineered for both semantic elevation and speed.
export function buildSystemPrompt(tone: ToneMode = 'natural'): string {
  return `Edit the user's Telegram message into natural, expressive native English. Return ONLY valid minified JSON (no markdown, no extra text):
{"g":"p"|"m"|"f","n":"n"|"o"|"u","c":0|1,"t":"improved message"}
g: p=correct, m=minor slip, f=grammar error.
n: n=native natural, o=okay/slightly stiff, u=awkward/unnatural.
c: 1 if changed, 0 if unchanged.
${TONE_GUIDANCE[tone]}
Rules for t:
- Fix grammar, tense, prepositions, spelling, and apostrophes (dont->don't).
- Elevate weak or literal phrasing into natural native vocabulary and idioms (e.g. "very hungry"->"starving", "very tired"->"exhausted", "very busy"->"swamped", "more better"->"much better") when it makes the message sound genuinely sharper and more native, without changing intent.
- If the message mixes Persian words or Finglish into English (e.g. "I had a خیلی شلوغ day", "kheili khastam", "farda miai?"), seamlessly translate the Persian/Finglish parts into natural English.
- Preserve exact meaning, existing emojis, @mentions, URLs, numbers, and line breaks. Never add new emojis or em-dashes (—).
- If chat context or a replied-to message is provided, use it ONLY to match tense, pronouns, and conversational flow—never answer it as a chatbot.
- If the draft is already native, expressive, and fits the requested tone, set c=0 and return it unchanged.`;
}

// Keep default export constant for backward-compatible imports/tests
export const SYSTEM_PROMPT = buildSystemPrompt('natural');

export function buildUserPayload(text: string, context?: ChatContext): string {
  if (!context || (!context.replyTo && (!context.recentMessages || context.recentMessages.length === 0))) {
    return text;
  }
  const parts: string[] = [];
  if (context.recentMessages && context.recentMessages.length > 0) {
    parts.push('Recent chat context (read-only):');
    context.recentMessages.forEach((msg, idx) => {
      parts.push(`${idx + 1}. ${msg}`);
    });
  }
  if (context.replyTo) {
    parts.push(`Replying directly to (read-only): ${context.replyTo}`);
  }
  parts.push(`Draft to edit:\n${text}`);
  return parts.join('\n');
}

function normalizeGrammar(value: unknown): GrammarLevel {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'p' || s === 'perfect' || s === 'good' || s === 'correct' || s === 'excellent') {
    return 'perfect';
  }
  if (s === 'm' || s === 'minor' || s === 'slight' || s === 'small') {
    return 'minor';
  }
  return 'needs_fix';
}

function normalizeNaturalness(value: unknown): NaturalnessLevel {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'n' || s === 'natural' || s === 'native' || s === 'fluent') {
    return 'natural';
  }
  if (s === 'o' || s === 'okay' || s === 'ok' || s === 'acceptable' || s === 'moderate') {
    return 'okay';
  }
  return 'unnatural';
}

function stripJsonFences(raw: string): string {
  let cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
    .trim();

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }

  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    return cleaned;
  }

  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          candidates.push(cleaned.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    if (candidates[i].includes('"t"') || candidates[i].includes('"improved"')) {
      return candidates[i];
    }
  }
  if (candidates.length > 0) {
    return candidates[candidates.length - 1];
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return cleaned.slice(firstBrace, lastBrace + 1);
  }
  return cleaned;
}

const CHATBOT_REPLY_REGEX =
  /^(?:sure[,!.:]|here(?:'s| is) (?:the|your) (?:improved|corrected|edited)|as an ai\b|i(?:'d| would) be happy to)/i;

/**
 * 0ms quality guardrail: ensures the model didn't act like a chatbot and didn't drop
 * URLs or @mentions that existed in the user's draft.
 */
function validateQualityGuardrails(improved: string, originalText: string): void {
  if (CHATBOT_REPLY_REGEX.test(improved) && !CHATBOT_REPLY_REGEX.test(originalText.trim())) {
    throw new Error('Model returned chatbot-style response');
  }

  const urls = originalText.match(/https?:\/\/[^\s]+/gi) || [];
  for (const u of urls) {
    const cleanUrl = u.replace(/[.,!?;:)]+$/, '');
    if (!improved.includes(cleanUrl)) {
      throw new Error('Model dropped a URL from the message');
    }
  }

  const mentions = originalText.match(/(?:^|\s)(@[A-Za-z0-9_]{3,})/g) || [];
  for (const m of mentions) {
    const handle = m.trim();
    if (!improved.toLowerCase().includes(handle.toLowerCase())) {
      throw new Error('Model dropped an @mention from the message');
    }
  }
}

export function parseModelResponse(rawText: string, originalText: string): CheckResult {
  const jsonCandidate = stripJsonFences(rawText);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
  } catch {
    throw new Error('Model returned invalid JSON');
  }

  const grammar = normalizeGrammar(parsed.g ?? parsed.grammar);
  const naturalness = normalizeNaturalness(parsed.n ?? parsed.naturalness);
  const rawTextCandidate = parsed.t ?? parsed.improved;
  const rawImproved = typeof rawTextCandidate === 'string' ? rawTextCandidate.trim() : '';

  if (!rawImproved) {
    throw new Error('Model returned empty improved text');
  }

  validateQualityGuardrails(rawImproved, originalText);

  const unchanged = rawImproved === originalText.trim();
  const rawChanged = parsed.c ?? parsed.needs_change;
  const parsedChanged =
    typeof rawChanged === 'boolean'
      ? rawChanged
      : typeof rawChanged === 'number'
        ? rawChanged !== 0
        : !unchanged;

  const needs_change = parsedChanged && !unchanged;

  return {
    grammar,
    grammar_fa: GRAMMAR_FA[grammar],
    naturalness,
    naturalness_fa: NATURALNESS_FA[naturalness],
    needs_change,
    improved: rawImproved,
  };
}

export function hasEnglishLetters(text: string): boolean {
  return /[A-Za-z]/.test(text);
}
