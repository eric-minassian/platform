/** What the header's version pill says: the last release, and how far the built commit is past it. */
import { commitsBetween, headCommit, releaseTags } from '../lib/repo.ts';
import type { Site } from '../lib/site.ts';

export function generateMeta(site: Site): void {
  const tag = releaseTags()[0];
  const commit = headCommit();
  site.addJson('site', {
    tag: tag?.name ?? 'unreleased',
    ahead: tag ? commitsBetween(tag.name) : 0,
    commit: commit.slice(0, 7),
    builtAt: new Date().toISOString().slice(0, 10),
  });
}
