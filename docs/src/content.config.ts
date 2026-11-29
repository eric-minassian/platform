import { glob } from 'astro/loaders';
import { z } from 'astro/zod';
import { defineCollection } from 'astro:content';

/**
 * Every page: the hand-written ones (Home, Quickstart, the concepts) and what
 * `scripts/generate.ts` writes beside them.
 */
export const collections = {
  docs: defineCollection({
    loader: glob({ pattern: '**/*.{md,mdx}', base: './src/content/docs' }),
    schema: z.object({
      title: z.string(),
      description: z.string().optional(),
      /** Its place and name in the sidebar's group, when not its title. */
      sidebar: z.object({ order: z.number().optional(), label: z.string().optional() }).optional(),
      /** Where to edit what the page is made from; `false` for a page generated from code. */
      editUrl: z.union([z.string(), z.literal(false)]).optional(),
      /** Whether the page lists its headings beside it. */
      toc: z.boolean().optional(),
    }),
  }),
};
