/**
 * Check state lottery tax rates against current sources and report differences.
 *
 * Run: ANTHROPIC_API_KEY=sk-... npx tsx scripts/check-tax-rates.ts
 *
 * Claude looks the rates up with web search and must give a source for every
 * suggested change. Nothing is edited: suggestions go into a GitHub issue for a
 * person to verify. Without GITHUB_TOKEN the report is printed instead.
 *
 * Designed to run quarterly via GitHub Actions.
 */

import Anthropic from '@anthropic-ai/sdk';
import { stateTaxData } from '../src/data/state-tax-rates';
import { withRetry } from './lib/retry';
import { CLAUDE_MODEL, RETRY_PRESETS } from './lib/constants';

interface TaxRateReport {
  updates: { abbreviation: string; suggestedRate: number; reason: string; sourceUrl: string }[];
  unverified: string[];
}

/** No state taxes lottery winnings above this, so a higher rate is a mistake. */
const MAX_RATE = 0.15;
/** Ignore differences too small to be a real rate change. */
const MIN_DIFFERENCE = 0.00005;
const MAX_SEARCHES = 15;
/** Long searches pause; each continuation is one more request. */
const MAX_REQUESTS = 6;

const ISSUE_TITLE = '[Auto] State tax rates need review';
const ISSUE_LABEL = 'tax-rates';

const REPORT_TOOL: Anthropic.Tool = {
  name: 'report_tax_rates',
  description: 'Report the result of the tax rate check. Call this exactly once, after searching.',
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      updates: {
        type: 'array',
        description: 'States whose listed rate differs from a source you found. Empty if none.',
        items: {
          type: 'object',
          properties: {
            abbreviation: { type: 'string' },
            suggestedRate: { type: 'number', description: 'Decimal fraction, e.g. 0.05 for 5%' },
            reason: { type: 'string', description: 'One sentence: what changed and when it took effect' },
            sourceUrl: { type: 'string', description: 'https URL of the page that states the rate' },
          },
          required: ['abbreviation', 'suggestedRate', 'reason', 'sourceUrl'],
          additionalProperties: false,
        },
      },
      unverified: {
        type: 'array',
        description: 'Abbreviations of states whose current rate you could not find in a source.',
        items: { type: 'string' },
      },
    },
    required: ['updates', 'unverified'],
    additionalProperties: false,
  },
};

const states = stateTaxData.filter(s => s.hasLottery);
const pct = (rate: number) => `${parseFloat((rate * 100).toFixed(3))}%`;

async function queryRates(): Promise<TaxRateReport> {
  const prompt = `Check our state tax rates on lottery winnings against current sources. Today is ${new Date().toISOString().slice(0, 10)}.

Each rate is the top state rate a resident pays on a very large lottery prize this year, including surcharges on high income. Local taxes are not included. California exempts its lottery prizes.

Our rates:
${states.map(s => `${s.name} (${s.abbreviation}): ${pct(s.taxRate)}${s.notes ? ` - ${s.notes}` : ''}`).join('\n')}

Start with a current-year table covering all states, such as the Tax Foundation's. Then search for mid-year or retroactive changes, and check any difference against the state's own revenue department where you can.

Rely only on pages you found in this search, never on memory. Report a difference only when a source states the rate for this year, and list a state as unverified when you found no current source for it. Then call report_tax_rates.`;

  const client = new Anthropic();
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: prompt }];

  for (let request = 1; request <= MAX_REQUESTS; request++) {
    const message = await withRetry(
      () => client.messages.create({
        model: CLAUDE_MODEL,
        max_tokens: 8192,
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: MAX_SEARCHES }, REPORT_TOOL],
        messages,
      }),
      { ...RETRY_PRESETS.CLAUDE_API, label: 'Claude tax rate check' }
    );

    if (message.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: message.content });
      continue;
    }

    const report = message.content.find(b => b.type === 'tool_use' && b.name === REPORT_TOOL.name);
    if (message.stop_reason !== 'tool_use' || report?.type !== 'tool_use') {
      throw new Error(`Claude did not report any result (stop_reason: ${message.stop_reason})`);
    }
    // Failed searches come back as result blocks, not errors, so count the ones that worked.
    const turns = [...messages.filter(m => m.role === 'assistant').map(m => m.content), message.content];
    const searched = turns.some(content => Array.isArray(content) &&
      content.some(b => b.type === 'web_search_tool_result' && Array.isArray(b.content) && b.content.length > 0));
    if (!searched) throw new Error('Claude reported rates without a successful web search');

    return report.input as TaxRateReport;
  }
  throw new Error(`Claude did not finish within ${MAX_REQUESTS} requests`);
}

/** Keep model text on one line and stop it from mentioning GitHub users. */
const plain = (text: string) => text.replace(/\s+/g, ' ').replace(/@/g, '@\u200b').trim();

function buildIssueBody(report: TaxRateReport): string | null {
  const changes: string[] = [];
  const unverifiedCodes = new Set(report.unverified);
  for (const update of report.updates) {
    const state = states.find(s => s.abbreviation === update.abbreviation);
    const problem = !state ? 'unknown state'
      : !(update.suggestedRate >= 0 && update.suggestedRate <= MAX_RATE) ? 'rate out of range'
      : Math.abs(update.suggestedRate - state.taxRate) < MIN_DIFFERENCE ? 'same as the current rate'
      : !/^https:\/\/[^\s<>()]+$/.test(update.sourceUrl) ? 'no usable source'
      : null;
    if (!state || problem) {
      console.log(`  Ignored ${update.abbreviation} ${update.suggestedRate}: ${problem}`);
      if (problem !== 'same as the current rate') unverifiedCodes.add(update.abbreviation);
      continue;
    }
    changes.push(`- [ ] **${state.name}**: ${pct(state.taxRate)} → ${pct(update.suggestedRate)}. ${plain(update.reason)} Source: <${update.sourceUrl}>`);
  }
  const unverified = states.filter(s => unverifiedCodes.has(s.abbreviation)).map(s => s.name);
  if (changes.length === 0 && unverified.length === 0) return null;

  return [
    'The quarterly check compared our state tax rates with current web sources. Nothing has been changed.',
    changes.length ? `## Suggested changes\n\nClaude found these by web search. Open each source before using its rate.\n\n${changes.join('\n')}` : '',
    unverified.length ? `## Not verified\n\nNo current source was found for: ${unverified.join(', ')}.` : '',
    '## To apply a change\n\nUpdate `taxRate` and any quoted rate in **both** `src/data/state-tax-rates.ts` and `src/lib/states/config.ts`, then check for blog posts that quote the old rate.',
  ].filter(Boolean).join('\n\n');
}

async function reportIssue(body: string): Promise<void> {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: api = 'https://api.github.com' } = process.env;
  if (!token || !repo) {
    console.log(`GITHUB_TOKEN or GITHUB_REPOSITORY not set. Printing instead of creating an issue.\n\n${body}`);
    return;
  }

  const call = (path: string, payload?: object) => withRetry(async () => {
    const res = await fetch(`${api}/repos/${repo}/issues${path}`, {
      method: payload ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: payload && JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`GitHub API returned HTTP ${res.status}`);
    return res.json();
  }, { ...RETRY_PRESETS.GITHUB_API, label: 'GitHub issue' });

  const open: { number: number; title: string }[] = await call(`?state=open&labels=${ISSUE_LABEL}`);
  const existing = open.find(i => i.title === ISSUE_TITLE);
  if (existing) {
    await call(`/${existing.number}/comments`, { body });
    console.log(`Commented on issue #${existing.number}`);
  } else {
    const issue: { number: number } = await call('', { title: ISSUE_TITLE, body, labels: [ISSUE_LABEL] });
    console.log(`Created issue #${issue.number}`);
  }
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log('ANTHROPIC_API_KEY not set – skipping tax rate check.');
    return;
  }

  console.log(`Checking ${states.length} state tax rates...`);
  const body = buildIssueBody(await queryRates());
  if (!body) {
    console.log('Every rate matches a current source.');
    return;
  }
  await reportIssue(body);
}

main().catch((err) => {
  console.error('check-tax-rates failed:', err);
  process.exit(1);
});
