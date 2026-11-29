/**
 * Data for the concept pages' pieces: each system-map part's code on GitHub
 * at the built commit with its last five commits, each stepped piece's code at
 * the line it starts on (the deploy's steps, a request's hops, a job's steps),
 * and the platform settings the pieces show. A path that's gone, a line whose
 * text is, or a concept page a part links to that isn't written, is a gap.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ANALYTICS_RETENTION_DAYS } from '@ericminassian/platform-core';
import platformConfig from '../../../platform.config.ts';
import { LIFECYCLE } from '../../src/components/architecture/lifecycle.ts';
import {
  ALL_NODES,
  type ArchitectureData,
  type CodeLink,
  type CommitRow,
  type NodeData,
} from '../../src/components/architecture/model.ts';
import { type CodeRef, JOB_REFS, REQUEST_REFS } from '../../src/components/architecture/refs.ts';
import {
  commits,
  contentRoot,
  GITHUB_REPO_URL,
  githubUrl,
  headCommit,
  readRepoFile,
  repoFileExists,
} from '../lib/repo.ts';
import type { Site } from '../lib/site.ts';
import { parseCommit } from './changelog.ts';

/** `feat(core,cli): the console's look` → `the console's look`. */

export function generateArchitecture(site: Site): void {
  const ref = headCommit();

  const link = (where: string, { path, find }: CodeRef): CodeLink | undefined => {
    if (!repoFileExists(path)) {
      site.gap(`${where}: ${path}`, "architecture: a code path that isn't in the repo");
      return undefined;
    }
    if (!find) return { path, url: githubUrl(path, undefined, ref) };
    const index = readRepoFile(path)
      .split('\n')
      .findIndex((l) => l.includes(find));
    if (index === -1) {
      site.gap(`${where}: ${path} "${find}"`, 'architecture: a code line that is no longer in its file');
      return undefined;
    }
    return { path, line: index + 1, url: githubUrl(path, index + 1, ref) };
  };

  const seen = new Set<string>();
  const nodes: Record<string, NodeData> = {};
  for (const node of ALL_NODES) {
    if (seen.has(node.id)) site.gap(`map part ${node.id}`, 'architecture: two map parts with one id');
    seen.add(node.id);
    for (const slug of node.concepts) {
      if (!existsSync(join(contentRoot, `concepts/${slug}.mdx`)))
        site.gap(
          `map part ${node.id}: concepts/${slug}.mdx`,
          "architecture: a concept page that isn't written",
        );
    }
    const code = node.code.flatMap((path) => link(`map part ${node.id}`, { path }) ?? []);
    const recent = commits({ paths: code.map((c) => c.path), limit: 5 }).map((c): CommitRow => ({
      date: c.date,
      hash: c.hash.slice(0, 7),
      // As the changelog writes it.
      subject: parseCommit(c).subject,
      url: `${GITHUB_REPO_URL}/commit/${c.hash}`,
    }));
    nodes[node.id] = { code, commits: recent };
  }

  const pieces: Record<string, Readonly<Record<string, readonly CodeRef[]>>> = {
    deploy: Object.fromEntries(LIFECYCLE.map((step) => [step.id, step.code])),
    request: REQUEST_REFS,
    jobs: JOB_REFS,
  };
  const refs: Record<string, CodeLink[]> = {};
  for (const [piece, steps] of Object.entries(pieces)) {
    for (const [step, code] of Object.entries(steps)) {
      refs[`${piece}:${step}`] = code.flatMap((c) => link(`${piece} step ${step}`, c) ?? []);
    }
  }

  const data: ArchitectureData = {
    commit: ref,
    nodes,
    refs,
    platform: {
      domain: platformConfig.domain,
      zone: platformConfig.zone,
      region: platformConfig.region,
      reservedAppNames: platformConfig.reservedAppNames ?? [],
      hosts: platformConfig.hosts ?? {},
      logRetentionDays: platformConfig.telemetry.logRetentionDays,
      analyticsRetentionDays: platformConfig.telemetry.analyticsRetentionDays ?? ANALYTICS_RETENTION_DAYS,
    },
  };
  site.addJson('architecture', data);
}
