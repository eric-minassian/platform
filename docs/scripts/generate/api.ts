/**
 * The HTTP API reference: the OpenAPI document of `PlatformApi`, the same
 * `HttpApi` the control plane serves and the console's client is generated
 * from. The site renders it under /reference/api/, and it is
 * published as /openapi.json.
 */
import { PLATFORM_DEFAULTS } from '@ericminassian/platform-core';
import { Authenticated, CSRF_HEADER, PlatformApi } from '@ericminassian/platform-core/platform-api';
import { HttpApi, OpenApi } from 'effect/http-api';
import { slug } from 'github-slugger';
import { readRepoFile } from '../lib/repo.ts';
import type { Site } from '../lib/site.ts';

export interface ApiOperation {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly summary: string;
  readonly tag: string;
  /** Its page on the site. */
  readonly url: string;
}

export interface ApiModel {
  readonly operations: readonly ApiOperation[];
  readonly byId: ReadonlyMap<string, ApiOperation>;
}

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'] as const;
/** The console's session cookie (`CONSOLE_COOKIE` in the control plane). */
const CONSOLE_COOKIE = '__plat_console';

/** An operation's page (`src/pages/reference/api/operations/[slug].astro`). */
const operationUrl = (operationId: string) => `/reference/api/operations/${slug(operationId)}/`;

/** Which operations sit behind `Authenticated`, by operation id (`<group>.<endpoint>`). */
function authenticatedOperations(): Set<string> {
  const out = new Set<string>();
  HttpApi.reflect(PlatformApi, {
    onGroup: () => {},
    onEndpoint: ({ group, endpoint, middleware }) => {
      // By key: the set holds the middleware's service tags, typed more loosely than the class.
      if ([...middleware].some((m) => m.key === Authenticated.key)) {
        out.add(`${group.identifier}.${endpoint.identifier}`);
      }
    },
  });
  return out;
}

export function buildApi(site: Site): ApiModel {
  const spec = OpenApi.fromApi(PlatformApi) as unknown as {
    info: Record<string, unknown>;
    servers?: unknown[];
    paths: Record<
      string,
      Record<string, { operationId: string; summary?: string; tags?: string[]; security?: unknown[] }>
    >;
    components: { securitySchemes: Record<string, unknown> };
  };
  const version = (JSON.parse(readRepoFile('packages/core/package.json')) as { version: string }).version;

  spec.info = {
    ...spec.info,
    title: 'Platform API',
    version,
    description: [
      "The control plane's API: what `plat` and the console use to register apps, deploy, and read telemetry and data.",
      'Errors are `{ "error": { "code", "message" } }` with the status of their class: 400 `bad_request`, 401 `unauthenticated`, 403, 404 `not_found`, 409, 422 `invalid_manifest`, 429 `limit`.',
    ].join('\n\n'),
  };
  spec.servers = [{ url: PLATFORM_DEFAULTS.apiUrl }];
  spec.components.securitySchemes = {
    platformToken: {
      type: 'http',
      scheme: 'bearer',
      description: "A member's platform token, from `plat login` (which trades `gh auth token` for one).",
    },
    githubOidc: {
      type: 'http',
      scheme: 'bearer',
      description:
        "A GitHub Actions OIDC token, for deploys from an app's registered repo only (`plat deploy` in CI).",
    },
    consoleSession: {
      type: 'apiKey',
      in: 'cookie',
      name: CONSOLE_COOKIE,
      description: `The console's session cookie; writes also need the \`${CSRF_HEADER}: 1\` header.`,
    },
  };

  const authenticated = authenticatedOperations();
  const operations: ApiOperation[] = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      if (authenticated.has(op.operationId)) {
        op.security = [{ platformToken: [] }, { githubOidc: [] }, { consoleSession: [] }];
      }
      const summary = op.summary?.trim() ?? '';
      if (!summary) {
        site.gap(
          `${method.toUpperCase()} ${path} (${op.operationId})`,
          'the endpoint has no OpenAPI summary',
        );
      }
      operations.push({
        operationId: op.operationId,
        method: method.toUpperCase(),
        path,
        summary,
        tag: op.tags?.[0] ?? '',
        url: operationUrl(op.operationId),
      });
    }
  }

  // Published minified: a fifth of the indented size.
  const json = `${JSON.stringify(spec)}\n`;
  site.addJson('openapi', spec);
  site.publicFiles.set('openapi.json', json);
  return { operations, byId: new Map(operations.map((o) => [o.operationId, o])) };
}
