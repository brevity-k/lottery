/**
 * Shared blog generation module used by generate-blog-post.ts and backfill-blog.ts.
 *
 * Provides:
 * - Category loading from content/categories/*.md (YAML frontmatter via gray-matter)
 * - Topic selection (queue-first, category rotation fallback)
 * - Multi-pass generation (outline -> draft -> fact-check)
 * - Blog JSON parsing / validation
 */
import Anthropic from '@anthropic-ai/sdk';
import fs from 'fs';
import path from 'path';
import matter from 'gray-matter';
import { withRetry } from './retry';
import { buildGameFacts } from './game-facts';
import {
  CLAUDE_MODEL,
  BLOG_QUEUE,
  BLOG_MIN_WORDS,
  BLOG_FORBIDDEN_TERMS,
  KNOWN_DATASETS,
  isGameRetired,
  RETRY_PRESETS,
  NEAR_DUPLICATE_THRESHOLD,
} from './constants';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CategoryConfig {
  name: string;
  slug: string;
  minWords: number;
  maxWords: number;
  voice: string;
  requiredSections: string[];
  forbiddenTerms: string[];
  systemPrompt: string;
}

export interface BlogPost {
  slug: string;
  title: string;
  description: string;
  date: string;
  category: string;
  content: string;
  /** Optional; new posts omit it and are indexed by default. */
  noindex?: boolean;
}

interface Outline {
  title: string;
  angle: string;
  outline: string;
  keyDataPoints: string[];
}

// ---------------------------------------------------------------------------
// Self-contained types (no @/ imports so tsx can run standalone)
// ---------------------------------------------------------------------------

interface DrawResult {
  date: string;
  numbers: number[];
  bonusNumber: number | null;
  multiplier?: number;
  drawTime?: 'midday' | 'evening';
}

interface LotteryData {
  lottery: string;
  lastUpdated: string;
  draws: DrawResult[];
}

interface NumberStat {
  number: number;
  count: number;
}

interface OverdueStat {
  number: number;
  drawsSince: number;
}

// ---------------------------------------------------------------------------
// Game configs
// ---------------------------------------------------------------------------

const GAMES = [
  { slug: 'powerball', name: 'Powerball', maxMain: 69, hasBonus: true, bonusLabel: 'PB' },
  { slug: 'mega-millions', name: 'Mega Millions', maxMain: 70, hasBonus: true, bonusLabel: 'MB' },
  { slug: 'cash4life', name: 'Cash4Life', maxMain: 60, hasBonus: true, bonusLabel: 'CB' },
  { slug: 'ny-lotto', name: 'NY Lotto', maxMain: 59, hasBonus: true, bonusLabel: 'Bonus' },
  { slug: 'take5', name: 'Take 5', maxMain: 39, hasBonus: false, bonusLabel: '' },
  { slug: 'millionaire-for-life', name: 'Millionaire for Life', maxMain: 58, hasBonus: true, bonusLabel: 'ML' },
];

// ---------------------------------------------------------------------------
// Valid internal link routes (used in fact-check pass)
// ---------------------------------------------------------------------------

const VALID_ROUTES = [
  '/powerball', '/mega-millions', '/cash4life', '/ny-lotto', '/take5', '/millionaire-for-life',
  '/powerball/statistics', '/mega-millions/statistics', '/cash4life/statistics',
  '/ny-lotto/statistics', '/take5/statistics', '/millionaire-for-life/statistics',
  '/powerball/numbers', '/mega-millions/numbers', '/cash4life/numbers',
  '/ny-lotto/numbers', '/take5/numbers', '/millionaire-for-life/numbers',
  '/powerball/results', '/mega-millions/results', '/cash4life/results',
  '/ny-lotto/results', '/take5/results', '/millionaire-for-life/results',
  '/tools/tax-calculator', '/tools/odds-calculator', '/tools/number-generator', '/tools/ticket-checker',
  '/simulator', '/states', '/methodology', '/about', '/responsible-gaming',
];

// State routes are valid as /states/*
const VALID_ROUTE_PREFIXES = ['/states/', '/blog/'];

// ---------------------------------------------------------------------------
// Category Loading
// ---------------------------------------------------------------------------

export function loadCategory(slug: string): CategoryConfig {
  const filePath = path.join(process.cwd(), 'content', 'categories', `${slug}.md`);
  const raw = fs.readFileSync(filePath, 'utf-8');
  const { data, content } = matter(raw);

  return {
    name: data.name,
    slug: data.slug,
    minWords: data.minWords ?? BLOG_MIN_WORDS,
    maxWords: data.maxWords ?? 1200,
    voice: data.voice ?? '',
    requiredSections: data.requiredSections ?? [],
    forbiddenTerms: data.forbiddenTerms ?? BLOG_FORBIDDEN_TERMS,
    systemPrompt: content.trim(),
  };
}

function loadAllCategories(): CategoryConfig[] {
  const dir = path.join(process.cwd(), 'content', 'categories');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => loadCategory(f.replace('.md', '')));
}

// ---------------------------------------------------------------------------
// Data Loading & Analysis Helpers
// ---------------------------------------------------------------------------

function loadLotteryData(slug: string): LotteryData | null {
  const filePath = path.join(process.cwd(), 'src', 'data', `${slug}.json`);
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function getHotNumbers(draws: DrawResult[], max: number, count: number): NumberStat[] {
  const freq = new Map<number, number>();
  for (let i = 1; i <= max; i++) freq.set(i, 0);
  const recent = draws.slice(0, 100);
  for (const d of recent) {
    for (const n of d.numbers) freq.set(n, (freq.get(n) || 0) + 1);
  }
  return Array.from(freq.entries())
    .map(([number, count]) => ({ number, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, count);
}

function getColdNumbers(draws: DrawResult[], max: number, count: number): NumberStat[] {
  const freq = new Map<number, number>();
  for (let i = 1; i <= max; i++) freq.set(i, 0);
  const recent = draws.slice(0, 100);
  for (const d of recent) {
    for (const n of d.numbers) freq.set(n, (freq.get(n) || 0) + 1);
  }
  return Array.from(freq.entries())
    .map(([number, count]) => ({ number, count }))
    .sort((a, b) => a.count - b.count)
    .slice(0, count);
}

/**
 * Numbers above `max` are ignored: older draws can contain balls the game has
 * since retired (Mega Millions #71-#75, dropped in October 2017), and those
 * would otherwise always top the overdue list.
 */
export function getOverdueNumbers(draws: DrawResult[], max: number, count: number): OverdueStat[] {
  const lastSeen = new Map<number, number>();
  for (let i = 1; i <= max; i++) lastSeen.set(i, draws.length);
  for (let i = 0; i < draws.length; i++) {
    for (const n of draws[i].numbers) {
      if (lastSeen.get(n) === draws.length) {
        lastSeen.set(n, i);
      }
    }
  }
  return Array.from(lastSeen.entries())
    .map(([number, idx]) => ({ number, drawsSince: idx }))
    .sort((a, b) => b.drawsSince - a.drawsSince)
    .slice(0, count);
}

function getTopPairs(draws: DrawResult[], count: number): { pair: string; count: number }[] {
  const pairMap = new Map<string, number>();
  const recent = draws.slice(0, 200);
  for (const d of recent) {
    const nums = [...d.numbers].sort((a, b) => a - b);
    for (let i = 0; i < nums.length; i++) {
      for (let j = i + 1; j < nums.length; j++) {
        const key = `${nums[i]}-${nums[j]}`;
        pairMap.set(key, (pairMap.get(key) || 0) + 1);
      }
    }
  }
  return Array.from(pairMap.entries())
    .map(([pair, count]) => ({ pair, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, count);
}

function buildGameAnalysis(
  slug: string,
  name: string,
  maxMain: number,
  hasBonus: boolean,
  bonusLabel: string,
): string | null {
  const data = loadLotteryData(slug);
  if (!data || data.draws.length === 0) return null;

  const latest = data.draws[0];
  const last5 = data.draws.slice(0, 5);
  const hot = getHotNumbers(data.draws, maxMain, 10);
  const cold = getColdNumbers(data.draws, maxMain, 10);
  const overdue = getOverdueNumbers(data.draws, maxMain, 10);
  const pairs = getTopPairs(data.draws, 5);

  const bonusSuffix = hasBonus ? ` + ${bonusLabel} ${latest.bonusNumber}` : '';

  return `=== ${name.toUpperCase()} DATA ===
Latest draw (${latest.date}): ${latest.numbers.join(', ')}${bonusSuffix}
Last 5 draws:
${last5.map((d) => `  ${d.date}: ${d.numbers.join(', ')}${hasBonus ? ` + ${bonusLabel} ${d.bonusNumber}` : ''}`).join('\n')}
Hot numbers (last 100 draws): ${hot.map((n) => `#${n.number}(${n.count}x)`).join(', ')}
Cold numbers (last 100 draws): ${cold.map((n) => `#${n.number}(${n.count}x)`).join(', ')}
Most overdue: ${overdue.map((n) => `#${n.number}(${n.drawsSince} draws)`).join(', ')}
Top pairs (last 200 draws): ${pairs.map((p) => `[${p.pair}](${p.count}x)`).join(', ')}
Total draws in database: ${data.draws.length}`;
}

/**
 * Build the current rules plus analysis sections for all active games (skips retired games).
 * Returns a combined string, or empty string if no data is available.
 */
export function buildAllGameAnalysis(): string {
  const activeGames = GAMES.filter((g) => {
    if (isGameRetired(g.slug)) {
      console.log(`Skipping ${g.name} (retired ${KNOWN_DATASETS[g.slug]?.retiredDate})`);
      return false;
    }
    return true;
  });

  const analysis = activeGames
    .map((g) => buildGameAnalysis(g.slug, g.name, g.maxMain, g.hasBonus, g.bonusLabel))
    .filter(Boolean);

  return analysis.length === 0 ? '' : [buildGameFacts(), ...analysis].join('\n\n');
}

// ---------------------------------------------------------------------------
// Topic Selection
// ---------------------------------------------------------------------------

function getDayOfYear(date: Date): number {
  const startOfYear = Date.UTC(date.getUTCFullYear(), 0, 1);
  return Math.floor((date.getTime() - startOfYear) / 86400000) + 1;
}

// ---------------------------------------------------------------------------
// Structured replies
// ---------------------------------------------------------------------------

/** `notes` comes first so the model can check its work before it answers. */
const FACT_CHECK_SCHEMA = {
  type: 'object',
  properties: {
    notes: { type: 'string', description: 'Brief check of the claims against the data' },
    approved: { type: 'boolean' },
    corrections: { type: 'array', items: { type: 'string' } },
  },
  required: ['notes', 'approved', 'corrections'],
  additionalProperties: false,
};

const FRESH_TOPIC_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    targetKeyword: { type: 'string' },
  },
  required: ['topic', 'targetKeyword'],
  additionalProperties: false,
};

/**
 * Parse a structured-output reply. A reply that stopped early (for example at
 * max_tokens) can be cut-off JSON, so report that instead of a parse error.
 */
export function parseStructuredReply<T>(message: Anthropic.Message): T {
  if (message.stop_reason !== 'end_turn') {
    throw new Error(`Claude reply is incomplete (stop_reason: ${message.stop_reason})`);
  }
  const textBlock = message.content.find((b) => b.type === 'text');
  if (!textBlock || textBlock.type !== 'text') {
    throw new Error('Claude response contains no text block');
  }
  return JSON.parse(textBlock.text) as T;
}

// ---------------------------------------------------------------------------
// Near-duplicate detection
// ---------------------------------------------------------------------------

/** Words too common across this site's titles to signal topic identity. */
const TITLE_STOPWORDS = new Set(
  ('a an the and or of in on for to is are was were it its your you what how why when who which with from ' +
    'by at as do does did vs this that these those than then after before into about real really every all ' +
    'lottery lotto numbers number').split(' '),
);

function titleTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((w) => w.length > 2 && !TITLE_STOPWORDS.has(w)),
  );
}

/**
 * Return the first existing title whose topic-word overlap (Jaccard) with
 * `title` meets NEAR_DUPLICATE_THRESHOLD, or null if the title is novel.
 * Catches rewordings like "Same Lottery Numbers Every Draw: 338 Wednesdays
 * Exposed" vs "...: The 338-Week Truth" that exact-slug checks miss.
 */
export function findNearDuplicate(title: string, existingTitles: string[]): string | null {
  const a = titleTokens(title);
  if (a.size === 0) return null;
  for (const existing of existingTitles) {
    const b = titleTokens(existing);
    let shared = 0;
    a.forEach((w) => { if (b.has(w)) shared++; });
    const union = a.size + b.size - shared;
    if (union > 0 && shared / union >= NEAR_DUPLICATE_THRESHOLD) return existing;
  }
  return null;
}

/**
 * Normalize a target keyword into slug form so we can match against post slugs.
 * "How to Claim Lottery Prizes" → "how-to-claim-lottery-prizes"
 */
function keywordToSlugPrefix(keyword: string): string {
  return keyword
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** A BLOG_QUEUE item is consumed once an existing slug contains its keyword. */
export function isQueueItemConsumed(targetKeyword: string, existingSlugs: string[]): boolean {
  const keywordSlug = keywordToSlugPrefix(targetKeyword);
  return keywordSlug.length > 0 && existingSlugs.some((s) => s.toLowerCase().includes(keywordSlug));
}

/**
 * Make sure a generated slug contains the normalized target keyword.
 * selectTopic() treats a BLOG_QUEUE item as consumed only when some slug
 * contains its keyword, so a slug without it makes the same topic get
 * picked again on every run.
 */
export function ensureKeywordInSlug(slug: string, targetKeyword: string): string {
  const keywordSlug = keywordToSlugPrefix(targetKeyword);
  if (!keywordSlug || slug.toLowerCase().includes(keywordSlug)) return slug;
  return keywordSlug;
}

export type TopicSelection =
  | { source: 'queue'; category: CategoryConfig; topic: string; targetKeyword: string }
  | { source: 'generated'; category: CategoryConfig };

/**
 * Select the next blog topic. Priority:
 * 1. First unconsumed item from BLOG_QUEUE (dedup by targetKeyword slug prefix)
 * 2. Once the queue is exhausted: rotate the category daily and let the caller
 *    generate a fresh topic with generateFreshTopic().
 *
 * A queue item is considered consumed when an existing slug contains the
 * normalized targetKeyword — this prevents repeatedly picking the same
 * topic just because Claude generated different phrasing each time.
 *
 * The fallback used to be a fixed topic per category chosen by week-of-year,
 * which republished the same post for 7 days straight and cycled the same
 * 8 topics forever.
 */
export function selectTopic(existingSlugs: string[], now: Date = new Date()): TopicSelection {
  // 1. Check BLOG_QUEUE for unconsumed topics
  for (const item of BLOG_QUEUE) {
    if (!isQueueItemConsumed(item.targetKeyword, existingSlugs)) {
      try {
        const category = loadCategory(item.category);
        return { source: 'queue', category, topic: item.topic, targetKeyword: item.targetKeyword };
      } catch (err) {
        console.warn(`Failed to load category "${item.category}" for queue item, skipping:`, err);
        continue;
      }
    }
  }

  // 2. Fallback: daily category rotation + generated topic
  console.log('BLOG_QUEUE exhausted — rotating category daily with a generated topic.');
  const allCategories = loadAllCategories();
  if (allCategories.length === 0) {
    throw new Error('No category templates found in content/categories/');
  }

  const category = allCategories[getDayOfYear(now) % allCategories.length];
  return { source: 'generated', category };
}

/**
 * Ask Claude for a new topic in `category` that doesn't overlap any title in
 * `avoidTitles`. Used once BLOG_QUEUE is exhausted so the site keeps
 * publishing distinct posts without manual queue curation.
 */
export async function generateFreshTopic(
  client: Anthropic,
  category: CategoryConfig,
  avoidTitles: string[],
): Promise<{ topic: string; targetKeyword: string }> {
  const prompt = `You are choosing the next blog post topic for MyLottoStats.com, a US lottery statistics site (Powerball, Mega Millions, NY Lotto, Take 5, Millionaire for Life, Cash4Life history, state lottery taxes).

CATEGORY: ${category.name}
CATEGORY VOICE: ${category.voice}

Every title below is already published. Pick a topic on a clearly DIFFERENT subject — not a rewording, new angle on, or update of any of them:
${avoidTitles.map((t) => `- ${t}`).join('\n') || '(none yet)'}

Rules:
- Must be answerable from historical draw data, published odds, or state tax rules
- No predictions, "winning strategies", or guarantees
- targetKeyword: a 3-6 word search phrase a real person would type, lowercase
- topic: a one-sentence description of the post`;

  return withRetry(
    async () => {
      const message = await client.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 1024,
        output_config: { format: { type: 'json_schema', schema: FRESH_TOPIC_SCHEMA } },
        messages: [{ role: 'user', content: prompt }],
      });
      const parsed = parseStructuredReply<{ topic: string; targetKeyword: string }>(message);
      if (!parsed.topic?.trim() || !parsed.targetKeyword?.trim()) {
        throw new Error('Fresh topic response missing topic or targetKeyword');
      }
      return { topic: parsed.topic.trim(), targetKeyword: parsed.targetKeyword.trim().toLowerCase() };
    },
    { ...RETRY_PRESETS.CLAUDE_API, label: 'Fresh topic' },
  );
}

// ---------------------------------------------------------------------------
// Multi-Pass Generation
// ---------------------------------------------------------------------------

/**
 * Pass 1: Research & Angle — produces a structured outline.
 */
export async function generateOutline(
  client: Anthropic,
  category: CategoryConfig,
  topic: string,
  targetKeyword: string,
  gameSections: string,
  existingTitles: string[],
): Promise<Outline> {
  const prompt = `You are planning a blog post for MyLottoStats.com in the "${category.name}" category.

Given the topic, target keyword, and lottery data below, create a detailed outline for the post.

TOPIC: ${topic}
TARGET KEYWORD: ${targetKeyword}
CATEGORY VOICE: ${category.voice}
REQUIRED SECTIONS: ${category.requiredSections.join('; ')}
WORD RANGE: ${category.minWords}-${category.maxWords} words

=== LOTTERY DATA ===
${gameSections}

=== EXISTING TITLES (avoid duplicating) ===
${existingTitles.slice(-30).map((t) => `- ${t}`).join('\n') || '(none yet)'}

Respond with ONLY valid JSON (no markdown fences, no extra text). Keep the outline concise — section titles only, no bullets:
{"title": "SEO title under 60 chars", "angle": "Unique hook in 1 sentence", "outline": "Section 1: topic | Section 2: topic | Section 3: topic", "keyDataPoints": ["data point 1", "data point 2", "data point 3"]}`;

  const result = await withRetry(
    async () => {
      const message = await client.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 2048,
        messages: [{ role: 'user', content: prompt }],
      });

      const textBlock = message.content.find((b) => b.type === 'text');
      if (!textBlock || textBlock.type !== 'text') {
        throw new Error('Claude response contains no text block');
      }

      // Check for truncation (stop_reason !== 'end_turn' means content was cut off)
      if (message.stop_reason !== 'end_turn') {
        throw new Error(`Outline response truncated (stop_reason: ${message.stop_reason})`);
      }

      return parseJsonResponse<Outline>(textBlock.text);
    },
    { ...RETRY_PRESETS.CLAUDE_API, label: 'Pass 1: Outline' },
  );

  return result;
}

/**
 * Pass 2: Drafting — uses category system prompt + outline to produce full blog post.
 */
export async function generateDraft(
  client: Anthropic,
  category: CategoryConfig,
  outline: Outline,
  targetKeyword: string,
  gameSections: string,
): Promise<string> {
  const today = new Date().toISOString().split('T')[0];

  // Build the system prompt from the category template, substituting placeholders
  const systemPrompt = category.systemPrompt
    .replace(/\{\{topic\}\}/g, outline.outline)
    .replace(/\{\{targetKeyword\}\}/g, targetKeyword)
    .replace(/\{\{date\}\}/g, today)
    .replace(/\{\{lotteryData\}\}/g, gameSections)
    .replace(/\{\{existingTitles\}\}/g, '(handled in outline pass)');

  const userPrompt = `Write the complete blog post based on this approved outline.

APPROVED TITLE: ${outline.title}
ANGLE: ${outline.angle}
OUTLINE:
${outline.outline}

KEY DATA POINTS TO CITE:
${outline.keyDataPoints.map((dp) => `- ${dp}`).join('\n')}

TARGET KEYWORD (include naturally 1-2 times): ${targetKeyword}
TODAY'S DATE: ${today}

=== LOTTERY DATA (use these exact numbers) ===
${gameSections}

IMPORTANT:
- Follow the category voice: ${category.voice}
- Hit the word range: ${category.minWords}-${category.maxWords} words
- Use the approved title exactly as given
- Use the key data points from the outline — cite specific numbers from the lottery data
- Take odds, prices, formats and draw schedules only from CURRENT GAME RULES, never from memory
- Double-check any arithmetic you include, and leave out figures you can't derive from the data
- Output ONLY valid JSON with: slug, title, description, category, content`;

  // Estimate max_tokens from maxWords (roughly 4x words = tokens, plus overhead for JSON)
  const maxTokens = Math.min(category.maxWords * 5 + 500, 8192);

  const result = await withRetry(
    async () => {
      const message = await client.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
      });

      const textBlock = message.content.find((b) => b.type === 'text');
      if (!textBlock || textBlock.type !== 'text') {
        throw new Error('Claude response contains no text block');
      }

      return textBlock.text;
    },
    { ...RETRY_PRESETS.CLAUDE_API, label: 'Pass 2: Draft' },
  );

  return result;
}

/**
 * Pass 3: Fact-check — verifies the draft against the raw data and category rules.
 */
export async function factCheck(
  client: Anthropic,
  draft: BlogPost,
  gameSections: string,
  category: CategoryConfig,
): Promise<{ approved: boolean; corrections: string[] }> {
  const prompt = `You are a fact-checker for MyLottoStats.com. Review the blog post below against the raw lottery data and category rules.

=== BLOG POST TO CHECK ===
Title: ${draft.title}
Category: ${draft.category}
Content:
${draft.content}

=== GAME RULES AND RAW LOTTERY DATA (source of truth) ===
${gameSections}

=== CATEGORY RULES ===
Voice: ${category.voice}
Min words: ${category.minWords}
Forbidden terms: ${category.forbiddenTerms.join(', ')}
Required sections: ${category.requiredSections.join('; ')}

=== VALID INTERNAL LINK ROUTES ===
${VALID_ROUTES.join(', ')}
Plus any route starting with: ${VALID_ROUTE_PREFIXES.join(', ')}

CHECK ONLY THESE — reject ONLY for serious errors:
1. Are any specific numbers WRONG? (e.g., says "#28 appeared 200 times" but data shows 173). Minor rounding or omitting tied numbers is OK.
2. Does any statement contradict CURRENT GAME RULES (odds, price, format, multiplier, draw days, rule history)? Old rules are fine when clearly described as past.
3. Is any calculation wrong? Redo the arithmetic for every derived figure (cost per chance, probabilities, number of tickets).
4. Does the content contain forbidden terms: ${category.forbiddenTerms.join(', ')}?
5. Does it claim patterns can PREDICT future outcomes?

APPROVE if the post is factually reasonable, even with minor imprecisions. Do NOT reject for: rounding differences, incomplete lists, missing links, stylistic issues, or missing source citations.

Put your checking in "notes" (under 400 words). List only serious errors in "corrections", and leave it empty when you approve.`;

  const result = await withRetry(
    async () => {
      const message = await client.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 8192,
        output_config: { format: { type: 'json_schema', schema: FACT_CHECK_SCHEMA } },
        messages: [{ role: 'user', content: prompt }],
      });

      return parseStructuredReply<{ approved: boolean; corrections: string[] }>(message);
    },
    { ...RETRY_PRESETS.CLAUDE_API, label: 'Pass 3: Fact-check' },
  );

  return { approved: result.approved, corrections: result.corrections };
}

// ---------------------------------------------------------------------------
// JSON Parsing Helpers
// ---------------------------------------------------------------------------

/**
 * Parse a JSON response from Claude, handling markdown fences and malformed output.
 */
function parseJsonResponse<T>(text: string): T {
  // Helper: fix literal newlines inside JSON string values
  function fixNewlinesInStrings(json: string): string {
    // Replace literal newlines inside quoted strings with \\n
    let result = '';
    let inString = false;
    let escape = false;
    for (let i = 0; i < json.length; i++) {
      const ch = json[i];
      if (escape) { result += ch; escape = false; continue; }
      if (ch === '\\') { result += ch; escape = true; continue; }
      if (ch === '"') { result += ch; inString = !inString; continue; }
      if (inString && ch === '\n') { result += '\\n'; continue; }
      if (inString && ch === '\r') { result += '\\r'; continue; }
      if (inString && ch === '\t') { result += '\\t'; continue; }
      result += ch;
    }
    return result;
  }

  function tryParse(raw: string): T | null {
    // Try as-is first
    try { return JSON.parse(raw); } catch { /* fall through */ }
    // Try with newline fix
    try { return JSON.parse(fixNewlinesInStrings(raw)); } catch { /* fall through */ }
    return null;
  }

  // 1. Try direct parse
  const direct = tryParse(text);
  if (direct) return direct;

  // 2. Strip markdown fences and try again
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    const result = tryParse(fenced[1].trim());
    if (result) return result;
  }

  // 3. Extract the outermost JSON object
  const braceMatch = text.match(/\{[\s\S]*\}/);
  if (!braceMatch) {
    throw new Error(`No JSON object found in response: ${text.slice(0, 200)}`);
  }

  const result = tryParse(braceMatch[0]);
  if (result) return result;

  throw new Error(`Failed to parse JSON from response: ${braceMatch[0].slice(0, 300)}`);
}

/**
 * Parse a blog post JSON from Claude output, with robust repair for unescaped HTML content.
 */
export function parseBlogJson(text: string): BlogPost {
  const post = extractBlogJson(text);
  return {
    ...post,
    slug: stripStrayEscapes(post.slug),
    title: stripStrayEscapes(post.title),
    description: stripStrayEscapes(post.description),
    content: stripStrayEscapes(post.content),
  };
}

/** Claude sometimes double-escapes the HTML, leaving href=\"...\", which breaks links. */
function stripStrayEscapes(value: string): string {
  return value?.replace(/\\n/g, '\n').replace(/\\(["'/])/g, '$1');
}

function extractBlogJson(text: string): BlogPost {
  // 1. Try the generic parser first
  try {
    const result = parseJsonResponse<BlogPost>(text);
    if (result.slug && result.title && result.content) return result;
  } catch { /* fall through to repair */ }

  // 2. Extract the outermost JSON object for field-level repair
  const braceMatch = text.match(/\{[\s\S]*\}/);
  if (!braceMatch) {
    throw new Error(`No JSON object found in response: ${text.slice(0, 200)}`);
  }
  const raw = braceMatch[0];

  // 3. Attempt to repair: extract fields individually
  // Claude commonly produces unescaped quotes inside the HTML content field
  const extractField = (name: string): string => {
    const re = new RegExp(`"${name}"\\s*:\\s*"`, 'g');
    const m = re.exec(raw);
    if (!m) return '';
    const start = re.lastIndex;
    let i = start;
    while (i < raw.length) {
      if (raw[i] === '\\') { i += 2; continue; }
      if (raw[i] === '"') {
        const rest = raw.slice(i + 1).trimStart();
        if (rest.startsWith(',') || rest.startsWith('}')) {
          return raw.slice(start, i);
        }
      }
      i++;
    }
    return raw.slice(start);
  };

  const slug = extractField('slug');
  const title = extractField('title');
  const description = extractField('description');
  const category = extractField('category');
  const content = extractField('content');

  if (!slug || !title || !content) {
    throw new Error(`Failed to parse blog JSON after all attempts: ${raw.slice(0, 300)}`);
  }

  return { slug, title, description, category, content, date: '' };
}

// ---------------------------------------------------------------------------
// Existing Post Helpers
// ---------------------------------------------------------------------------

export function getExistingSlugs(): string[] {
  const blogDir = path.join(process.cwd(), 'content', 'blog');
  try {
    return fs
      .readdirSync(blogDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.replace('.json', ''));
  } catch {
    return [];
  }
}

/**
 * Unique post titles, oldest → newest by post date, so `.slice(-n)` yields
 * the most recent. (Previously returned in filename order, which made the
 * "recent titles" list alphabetical and full of one topic's rewordings.)
 */
export function getExistingTitles(): string[] {
  const blogDir = path.join(process.cwd(), 'content', 'blog');
  try {
    const posts = fs
      .readdirSync(blogDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(blogDir, f), 'utf-8')) as BlogPost)
      .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
    return [...new Set(posts.map((p) => p.title))];
  } catch {
    return [];
  }
}

/**
 * Validate a blog post against content quality rules.
 * Throws on violations so the caller can retry.
 */
export function validatePost(post: BlogPost, category: CategoryConfig): void {
  // Required fields
  const requiredFields = ['slug', 'title', 'description', 'category', 'content'] as const;
  for (const field of requiredFields) {
    if (!post[field] || typeof post[field] !== 'string' || post[field].trim() === '') {
      throw new Error(`Blog post missing or empty required field: ${field}`);
    }
  }

  // Word count
  const wordCount = post.content.split(/\s+/).filter(Boolean).length;
  if (wordCount < category.minWords) {
    throw new Error(`Blog post too short: ${wordCount} words (minimum: ${category.minWords})`);
  }

  // Forbidden terms
  const contentLower = post.content.toLowerCase();
  for (const term of category.forbiddenTerms) {
    if (contentLower.includes(term)) {
      throw new Error(`Blog post contains forbidden term: "${term}"`);
    }
  }

  // Title length
  if (post.title.length > 60) {
    throw new Error(`Blog post title too long: ${post.title.length} chars (max 60)`);
  }
}
