/**
 * Where things are: the repo, the site, GitHub, and what git says about them.
 * The generators read the repo as it is checked out, so the docs always
 * describe the commit they were built from.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SITE_URL = 'https://docs.ericminassian.com';
export const GITHUB_REPO = 'eric-minassian/platform';
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO}`;

/** The docs package (`docs/`). */
export const docsRoot = fileURLToPath(new URL('../..', import.meta.url));
/** The monorepo's root. */
export const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
/** Markdown and MDX pages the generators write. */
export const contentRoot = join(docsRoot, 'src/content/docs');
/** JSON the site's components import. */
export const generatedRoot = join(docsRoot, 'src/generated');

/** `path` relative to the repo root, with forward slashes. */
export const repoPath = (path: string) => relative(repoRoot, path).split('\\').join('/');

export const readRepoFile = (path: string) => readFileSync(join(repoRoot, path), 'utf8');
export const repoFileExists = (path: string) => existsSync(join(repoRoot, path));

function git(args: readonly string[]): string {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

/** The commit being built; GitHub links point at it so they show the code the docs describe. */
export const headCommit = (): string => git(['rev-parse', 'HEAD']);

/** A file or directory at the built commit on GitHub, optionally at a line. */
export function githubUrl(path: string, line?: number, ref = headCommit()): string {
  const kind = existsSync(join(repoRoot, path)) && !/\.[a-z0-9]+$/i.test(path) ? 'tree' : 'blob';
  return `${GITHUB_REPO_URL}/${kind}/${ref}/${path}${line ? `#L${line}` : ''}`;
}

/** The edit page of a file on main, for Starlight's "Edit page" link. */
export const githubEditUrl = (path: string) => `${GITHUB_REPO_URL}/edit/main/${path}`;

export interface Commit {
  readonly hash: string;
  readonly date: string;
  readonly subject: string;
  readonly body: string;
}

const FIELD = '\x1f';
const RECORD = '\x1e';

/**
 * Commits newest first, optionally only those touching `paths`. A shallow
 * clone (CI's default) has no history, so the changelog's workflow fetches
 * all of it; here a shallow clone just yields fewer commits.
 */
export function commits(
  options: { paths?: readonly string[]; range?: string; limit?: number } = {},
): Commit[] {
  const args = ['log', `--format=%H${FIELD}%ad${FIELD}%s${FIELD}%b${RECORD}`, '--date=short'];
  if (options.limit) args.push(`-n${options.limit}`);
  if (options.range) args.push(options.range);
  if (options.paths?.length) args.push('--', ...options.paths);
  return git(args)
    .split(RECORD)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const [hash = '', date = '', subject = '', body = ''] = r.split(FIELD);
      return { hash, date, subject, body: body.trim() };
    });
}

export interface Tag {
  readonly name: string;
  readonly date: string;
  readonly commit: string;
}

/** Release tags (`v<semver>`), newest first. */
export function releaseTags(): Tag[] {
  const out = git([
    'for-each-ref',
    '--sort=-creatordate',
    `--format=%(refname:short)${FIELD}%(creatordate:short)${FIELD}%(objectname)${FIELD}%(*objectname)`,
    'refs/tags/v*',
  ]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name = '', date = '', object = '', peeled = ''] = line.split(FIELD);
      return { name, date, commit: peeled || object };
    })
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t.name));
}

/** How many commits `ref` is ahead of `base`. */
export const commitsBetween = (base: string, ref = 'HEAD'): number =>
  Number(git(['rev-list', '--count', `${base}..${ref}`]));
