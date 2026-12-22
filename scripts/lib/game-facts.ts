/**
 * Current game rules for the blog prompts, built from the site's own lottery
 * config so posts can't drift from what the rest of the site shows.
 */
import { getActiveLotteries } from '../../src/lib/lotteries/config';
import type { LotteryConfig } from '../../src/lib/lotteries/types';

/** Rules and history that the lottery config has no field for. */
const EXTRA_FACTS: Record<string, string[]> = {
  powerball: [
    'Overall odds of winning any prize: 1 in 24.87',
    'Power Play is an optional $1 add-on. It raises the Match 5 prize from $1 million to $2 million and never applies to the jackpot',
    'Current 5/69 + 1/26 format began in October 2015',
  ],
  'mega-millions': [
    'Overall odds of winning any prize: 1 in 23.07',
    'Every ticket includes a random 2X, 3X, 4X, 5X or 10X multiplier on non-jackpot prizes at no extra cost. The Megaplier add-on was retired in April 2025',
    'Jackpots start at $50 million',
    'April 2025 changes: price $2 to $5, Mega Ball pool 1-25 to 1-24, jackpot odds 1 in 302,575,350 to 1 in 290,472,336. The main pool stayed 1-70',
    'October 2017 changes: main pool cut from 1-75 to 1-70. Numbers 71-75 were REMOVED and can no longer be drawn, so they are not overdue',
    'Jackpot odds are slightly better than Powerball\'s, but the ticket costs more',
  ],
  'millionaire-for-life': [
    'Overall odds of winning any prize: 1 in 8.46',
    'Top prize $1 million a year for life; second prize $100,000 a year for life',
    'Launched February 22, 2026, replacing Cash4Life, which was retired February 21, 2026',
  ],
  'ny-lotto': [
    '$1 buys two plays; the jackpot odds are per play. The bonus number does not affect the jackpot odds',
  ],
  take5: ['Overall odds of winning any prize: 1 in 8.77'],
};

function describeGame(game: LotteryConfig): string {
  const { mainNumbers: main, bonusNumber: bonus } = game;
  // NY Lotto's bonus ball comes from the same pool, so players don't pick it
  const picksBonus = bonus.count > 0 && game.id !== 'ny-lotto';
  const format = `pick ${main.count} from 1-${main.max}${picksBonus ? ` + 1 ${bonus.label} from 1-${bonus.max}` : ''}`;
  const days = game.drawDays.length === 7 ? 'every day' : game.drawDays.join(', ');
  const perWeek = game.drawDays.length * (game.drawsPerDay ?? 1);

  return [
    `${game.name}:`,
    `Format: ${format}`,
    `Price: $${game.ticketPrice}`,
    `Jackpot/top prize odds: ${game.jackpotOdds}`,
    `Draws: ${days} at ${game.drawTime} (${perWeek} per week)`,
    ...(EXTRA_FACTS[game.id] ?? []),
  ].join('\n- ');
}

export function buildGameFacts(): string {
  return `=== CURRENT GAME RULES (source of truth for odds, prices, formats and schedules) ===
${getActiveLotteries().map(describeGame).join('\n')}`;
}
