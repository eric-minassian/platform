/**
 * Data for the architecture map and the deploy lifecycle: each part's code on
 * GitHub at the built commit with its last five commits, each lifecycle step's
 * code at the line it starts on, and the platform settings the names explorer
 * validates against. A path that's gone, or a line whose text is, is a gap.
 */
import platformConfig from '../../../platform.config.ts';
import { LIFECYCLE } from '../../src/components/architecture/lifecycle.ts';
import {
  type ArchitectureData,
  type CodeLink,
  type CommitRow,
  NODES,
  type NodeData,
  type NodeId,
} from '../../src/components/architecture/model.ts';
import {
  commits,
  GITHUB_REPO_URL,
  githubUrl,
  headCommit,
  readRepoFile,
  repoFileExists,
} from '../lib/repo.ts';
import type { Site } from '../lib/site.ts';

/** `feat(core,cli): the console's look` → `the console's look`. */
const CONVENTIONAL_PREFIX = /^[a-z]+(?:\([^)]*\))?!?:\s*/i;

export function generateArchitecture(site: Site): void {
  const ref = headCommit();

  const link = (where: string, path: string, find?: string): CodeLink | undefined => {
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

  const nodes = Object.fromEntries(
    NODES.map((node): [NodeId, NodeData] => {
      const code = node.code.flatMap((path) => link(`node ${node.id}`, path) ?? []);
      const recent = commits({ paths: code.map((c) => c.path), limit: 5 }).map((c): CommitRow => ({
        date: c.date,
        hash: c.hash.slice(0, 7),
        subject: c.subject.replace(CONVENTIONAL_PREFIX, ''),
        url: `${GITHUB_REPO_URL}/commit/${c.hash}`,
      }));
      return [node.id, { code, commits: recent }];
    }),
  ) as Record<NodeId, NodeData>;

  const lifecycle = Object.fromEntries(
    LIFECYCLE.map((step) => [
      step.id,
      step.code.flatMap((c) => link(`deploy step ${step.id}`, c.path, c.find) ?? []),
    ]),
  );

  const data: ArchitectureData = {
    commit: ref,
    nodes,
    lifecycle,
    platform: {
      domain: platformConfig.domain,
      zone: platformConfig.zone,
      region: platformConfig.region,
      reservedAppNames: platformConfig.reservedAppNames ?? [],
      hosts: platformConfig.hosts ?? {},
    },
  };
  site.addJson('architecture', data);
}
