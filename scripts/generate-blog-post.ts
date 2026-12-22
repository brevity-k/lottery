/**
 * Auto-generates a daily blog post using Claude API + lottery data.
 * Uses a multi-pass approach: outline -> draft -> fact-check.
 *
 * Usage:
 *   ANTHROPIC_API_KEY=sk-... npx tsx scripts/generate-blog-post.ts
 *
 * Skips gracefully if:
 *   - ANTHROPIC_API_KEY is not set
 *   - A post for today already exists
 *
 * Exits 1 without publishing if every attempt fails, is rejected by the
 * fact-check, or duplicates an existing post, so the workflow opens an issue
 * instead of passing with nothing published.
 */

import Anthropic from '@anthropic-ai/sdk';
import fs from 'fs';
import path from 'path';
import {
  selectTopic,
  buildAllGameAnalysis,
  generateOutline,
  generateDraft,
  factCheck,
  parseBlogJson,
  validatePost,
  getExistingSlugs,
  getExistingTitles,
  ensureKeywordInSlug,
  findNearDuplicate,
  generateFreshTopic,
  BlogPost,
} from './lib/blog-generator';

/** Every attempt was used up without a publishable post. */
class NoPostError extends Error {
  constructor(reason: string) {
    super(`No post published: ${reason}`);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  // Guard: API key required
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log('ANTHROPIC_API_KEY not set – skipping blog generation.');
    return;
  }

  const today = new Date().toISOString().split('T')[0];
  const outputDir = path.join(process.cwd(), 'content', 'blog');
  fs.mkdirSync(outputDir, { recursive: true });

  // Guard: skip if we already generated a post today
  const existing = fs.readdirSync(outputDir).filter((f) => f.endsWith('.json'));
  if (existing.some((f) => f.includes(today))) {
    console.log(`Post for ${today} already exists – skipping.`);
    return;
  }

  // Build analysis sections for all active games
  const gameSections = buildAllGameAnalysis();
  if (!gameSections) {
    console.log('No lottery data available – skipping blog generation.');
    return;
  }

  const existingSlugs = getExistingSlugs();
  const existingTitles = getExistingTitles();
  const selection = selectTopic(existingSlugs);
  const { category } = selection;

  const client = new Anthropic();
  let post: BlogPost | null = null;
  let targetKeyword = '';
  let retries = 0;
  const maxRetries = 2;
  // Titles to steer away from; rejected near-duplicates are appended so a
  // retry doesn't regenerate the same topic.
  const avoidTitles = [...existingTitles];

  while (retries <= maxRetries) {
    try {
      let topic: string;
      if (selection.source === 'queue') {
        ({ topic, targetKeyword } = selection);
      } else {
        console.log('Pass 0: Choosing a fresh topic...');
        ({ topic, targetKeyword } = await generateFreshTopic(client, category, avoidTitles));
      }
      console.log(`Generating: category="${category.name}", topic="${topic.slice(0, 60)}..."`);

      // Pass 1: Outline
      console.log('Pass 1: Research & Angle...');
      const outline = await generateOutline(
        client,
        category,
        topic,
        targetKeyword,
        gameSections,
        existingTitles,
      );
      console.log(`  Title: "${outline.title}"`);

      // Reject rewrites of an existing post before spending tokens on a draft
      const outlineDup = findNearDuplicate(outline.title, existingTitles);
      if (outlineDup) {
        avoidTitles.push(outline.title);
        throw new Error(`Near-duplicate of existing post "${outlineDup}"`);
      }

      // Pass 2: Draft
      console.log('Pass 2: Drafting...');
      const draftContent = await generateDraft(
        client,
        category,
        outline,
        targetKeyword,
        gameSections,
      );
      const draft = parseBlogJson(draftContent);
      draft.date = today;

      // Validate before fact-check
      validatePost(draft, category);

      // The draft may retitle the outline; re-check the final title
      const draftDup = findNearDuplicate(draft.title, existingTitles);
      if (draftDup) {
        avoidTitles.push(draft.title);
        throw new Error(`Near-duplicate of existing post "${draftDup}"`);
      }

      // Pass 3: Fact-check
      console.log('Pass 3: Fact-checking...');
      const result = await factCheck(client, draft, gameSections, category);

      if (result.approved) {
        console.log('  -> Approved');
        post = draft;
        break;
      } else {
        console.log(`  -> Rejected (${result.corrections.join('; ')})`);
        retries++;
        if (retries > maxRetries) {
          throw new NoPostError('every attempt was used, the last one rejected by the fact-check');
        }
        console.log(`  Retrying (attempt ${retries + 1}/${maxRetries + 1})...`);
      }
    } catch (err) {
      if (err instanceof NoPostError) throw err;
      console.error('Generation error:', err instanceof Error ? err.message : err);
      retries++;
      if (retries > maxRetries) {
        throw new NoPostError('every attempt was used, the last one failed with the error above');
      }
      console.log(`  Retrying (attempt ${retries + 1}/${maxRetries + 1})...`);
    }
  }

  if (!post) throw new NoPostError('no attempt produced a post');

  post.slug = ensureKeywordInSlug(post.slug, targetKeyword);

  // Ensure slug contains date for uniqueness
  if (!post.slug.includes(today)) {
    post.slug = `${post.slug}-${today}`;
  }

  // Check for slug collisions against existing posts (reuse `existing` read above)
  const existingFiles = existing.map((f) => f.replace('.json', ''));
  if (existingFiles.includes(post.slug)) {
    console.log(`Slug collision detected: ${post.slug} — appending timestamp`);
    post.slug = `${post.slug}-${Date.now()}`;
  }

  const outputPath = path.join(outputDir, `${post.slug}.json`);
  fs.writeFileSync(outputPath, JSON.stringify(post, null, 2));
  console.log(`Generated: "${post.title}"`);
  console.log(`  Slug: ${post.slug}`);
  console.log(`  Category: ${post.category}`);
  console.log(`  Saved to: ${outputPath}`);
}

main().catch((err) => {
  console.error('Blog generation failed:', err);
  process.exit(1);
});
