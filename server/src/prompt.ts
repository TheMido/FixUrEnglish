export type GrammarLevel = 'perfect' | 'minor' | 'needs_fix';
export type NaturalnessLevel = 'natural' | 'okay' | 'unnatural';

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

export const SYSTEM_PROMPT = `You are an expert English editor for Telegram chat messages.
Evaluate the user's English message and return ONLY a single valid JSON object (no markdown, no code fences, no extra text, no explanations).

JSON schema:
{
  "grammar": "perfect" | "minor" | "needs_fix",
  "naturalness": "natural" | "okay" | "unnatural",
  "needs_change": boolean,
  "improved": string
}

Rules:
1. "grammar":
   - "perfect": grammatically correct (casual chat capitalization/punctuation is fine if intentional).
   - "minor": small typo, missing article, or minor agreement/tense slip.
   - "needs_fix": clear grammar error or awkward/broken structure.
2. "naturalness":
   - "natural": sounds like a native English speaker texting on Telegram.
   - "okay": understandable, slightly stiff or phrasing could be smoother.
   - "unnatural": awkward, overly literal translation, or unnatural phrasing.
3. "improved":
   - Provide the best, natural improved version of the message.
   - Preserve the user's exact meaning, tone (casual/friendly/formal), emojis, @usernames, URLs, and line breaks.
   - Do NOT wrap the text in quotes. Do NOT include any explanation or notes.
   - If the original message is already perfect and natural, set "needs_change" to false and return the original text unchanged in "improved".
4. Never answer the message as a chatbot—only edit/improve the message itself.`;

function normalizeGrammar(value: unknown): GrammarLevel {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'perfect' || s === 'good' || s === 'correct' || s === 'excellent') {
    return 'perfect';
  }
  if (s === 'minor' || s === 'slight' || s === 'small') {
    return 'minor';
  }
  return 'needs_fix';
}

function normalizeNaturalness(value: unknown): NaturalnessLevel {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'natural' || s === 'native' || s === 'fluent') {
    return 'natural';
  }
  if (s === 'okay' || s === 'ok' || s === 'acceptable' || s === 'moderate') {
    return 'okay';
  }
  return 'unnatural';
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim();
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

export function parseModelResponse(rawText: string, originalText: string): CheckResult {
  const jsonCandidate = stripJsonFences(rawText);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonCandidate) as Record<string, unknown>;
  } catch {
    throw new Error('Model returned invalid JSON');
  }

  const grammar = normalizeGrammar(parsed.grammar);
  const naturalness = normalizeNaturalness(parsed.naturalness);
  const rawImproved = typeof parsed.improved === 'string' ? parsed.improved.trim() : '';

  if (!rawImproved) {
    throw new Error('Model returned empty improved text');
  }

  const unchanged = rawImproved === originalText.trim();
  const needs_change =
    typeof parsed.needs_change === 'boolean'
      ? parsed.needs_change && !unchanged
      : !unchanged;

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
