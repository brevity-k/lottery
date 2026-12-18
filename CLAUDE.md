# My Lotto Stats (mylottostats.com)

Public repo (brevity-k/lottery). Only the `brevity-k` identity may appear in code, commits, PRs or docs. CI's `scripts/sync-claude-md.ts` reads and rewrites this file, so it must stay tracked; it only updates the "N state hub pages" phrase.

US lottery statistics site: Next.js 16 SSG + Recharts. Draw data is JSON in `src/data/`, refreshed by GitHub Actions from NY Open Data SODA (no key). No database. Contact form is the root-level Vercel function `api/contact.ts` (Resend).

## Commands

```bash
npm run dev | build | lint
npx tsx scripts/update-data.ts            # fetch all games from SODA
npx tsx scripts/generate-blog-post.ts     # Claude API
npx tsx scripts/onboard-new-game.ts <id>  # add a game from a SODA dataset ID
npx tsx scripts/validate-build.ts         # run after build
```

Other one-off scripts are in `scripts/`; shared retry/thresholds in `scripts/lib/`. False-positive datasets go in `IGNORED_DATASET_IDS` in `scripts/lib/constants.ts`.

## Game data quirks

- Take 5 has no bonus ball (`bonusNumber.count === 0`) and two draws a day (`drawTime: 'midday' | 'evening'`).
- Cash4Life retired 2026-02-21 (historical only, staleness checks skipped); Millionaire for Life (`a4w9-a3tp`) replaced it.
- Expected validation warnings: Powerball bonus was 1-35 before Oct 2015; Mega Millions bonus was 1-25 before Apr 2025.

## Content rules (AdSense + YMYL)

- Results and analysis pages carry the disclaimers: unofficial, official numbers control, verify with the state lottery, entertainment only, no prediction claims, source data.ny.gov; NCPG helpline 1-800-522-4700 in the footer.
- Say "statistical analysis", "frequency trends"; never "prediction", "guaranteed", "winning strategy". Never link to ticket sellers.
- State tax rates are TypeScript in `src/data/state-tax-rates.ts`; the quarterly Claude update rejects >15% or >3pp changes.
