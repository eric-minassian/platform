/**
 * Typed client for the control plane API (`/v1`). Route shapes follow the
 * design in docs/DESIGN.md; list endpoints return `{ <plural>: [...] }`.
 *
 * Auth, in order: an explicit token, GitHub Actions OIDC (CI), the token
 * stored by `plat login`.
 */
import {
  type AlertHistoryResponse,
  type AnalyticsDimension,
  type AnalyticsFilters,
  type AnalyticsResponse,
  type AnalyticsStep,
  type BreakdownResponse,
  type EventPropsResponse,
  type EventsResponse,
  type Experiment,
  type ExperimentResults,
  type ExperimentsResponse,
  type FlagSummary,
  type FlagsResponse,
  type FunnelRequest,
  type FunnelResponse,
  type ReplayResponse,
  type RetentionPeriod,
  type RetentionResponse,
  type SessionFilters,
  type SessionResponse,
  type SessionsResponse,
  type StartExperimentRequest,
  type StopExperimentRequest,
  type UpdateFlagRequest,
  type VitalElementsResponse,
  type VitalsResponse,
  type AlertRule,
  type AlertRuleInput,
  type AppAccess,
  type AppRecord,
  type AppSummary,
  type CliLoginRequest,
  type CliLoginResponse,
  type CreateAppRequest,
  type CreateDeploymentRequest,
  type CreateOrgRequest,
  type CreateDeploymentResponse,
  type CustomMetricsResponse,
  type DeadLetterActionResponse,
  type InvokeJobResponse,
  type DeadLettersResponse,
  type DataCollections,
  type DataPage,
  type DeploymentRecord,
  type EmailSending,
  type EmailStatsResponse,
  type ErrorGroup,
  type ErrorOccurrencesResponse,
  type InsightsRequest,
  type InsightsResponse,
  type JobStats,
  type LimitsResponse,
  type LogContextResponse,
  type LogFilters,
  type LogLine,
  type LogsResponse,
  type LogStatsResponse,
  type MeResponse,
  type MetricsResponse,
  type OrgRecord,
  PLATFORM_DEFAULTS,
  type PlatformMember,
  type QueryResolution,
  type QueueStats,
  type RealtimeStatsResponse,
  type Resolution,
  type RollbackRequest,
  type RollbackResponse,
  type RouteStats,
  type SecretInfo,
  type SeriesQuery,
  type SeriesResponse,
  type SetAppAccessRequest,
  type SetOrgMemberRequest,
  type StageRecord,
  type StoredObjectInfo,
  type SuppressedResponse,
  type TraceFilters,
  type TraceResponse,
  type TracesResponse,
  type UpdateAppRequest,
  type UpdateOrgRequest,
} from './api-types.ts';
import { isExpired, loadCredentials } from './credentials.ts';
import { canUseOidc, fetchOidcToken } from './github.ts';
import { CliError, EXIT } from './util/output.ts';

export function apiBaseUrl(env = process.env): string {
  return (env.PLATFORM_API_URL || PLATFORM_DEFAULTS.apiUrl).replace(/\/$/, '');
}

export class ApiError extends CliError {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message, {
      hint: hintFor(status),
      exitCode: status === 401 || status === 403 ? EXIT.auth : status === 404 ? EXIT.notFound : EXIT.error,
    });
    this.status = status;
    this.code = code;
  }
}

function hintFor(status: number): string | undefined {
  if (status === 401) return 'run `plat login` (or check the CI workflow has `id-token: write`)';
  if (status === 403) return 'you are not allowed to do this; ask a platform admin';
  if (status === 404) return 'check the app/stage name with `plat apps list` / `plat stages`';
  return undefined;
}

export type AuthMode = 'auto' | 'token' | 'oidc' | 'none';

export interface ApiClientOptions {
  baseUrl?: string;
  token?: string;
  auth?: AuthMode;
  fetch?: typeof fetch;
}

type Query = Record<string, string | number | boolean | undefined>;

export class ApiClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly authMode: AuthMode;
  private token?: string;

  constructor(opts: ApiClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? apiBaseUrl()).replace(/\/$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
    this.authMode = opts.auth ?? 'auto';
    this.token = opts.token;
  }

  /** The bearer token this client will send (resolved lazily). */
  async authorization(): Promise<string | undefined> {
    if (this.token) return this.token;
    if (this.authMode === 'none') return undefined;
    if (this.authMode !== 'token' && canUseOidc()) {
      this.token = await fetchOidcToken(PLATFORM_DEFAULTS.oidcAudience);
      return this.token;
    }
    if (this.authMode === 'oidc') {
      throw new CliError('GitHub Actions OIDC is not available here', { exitCode: EXIT.auth });
    }
    const creds = loadCredentials();
    if (!creds) throw new CliError('not logged in', { hint: 'run `plat login`', exitCode: EXIT.auth });
    if (isExpired(creds))
      throw new CliError('your platform login has expired', {
        hint: 'run `plat login`',
        exitCode: EXIT.auth,
      });
    if (creds.apiUrl.replace(/\/$/, '') !== this.baseUrl) {
      throw new CliError(`stored login is for ${creds.apiUrl}, not ${this.baseUrl}`, {
        hint: 'run `plat login` again',
        exitCode: EXIT.auth,
      });
    }
    this.token = creds.token;
    return this.token;
  }

  url(path: string, query?: Query): string {
    const u = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query ?? {}))
      if (v !== undefined && v !== '') u.searchParams.set(k, String(v));
    return u.toString();
  }

  async request<T>(method: string, path: string, opts: { query?: Query; body?: unknown } = {}): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const auth = await this.authorization();
    if (auth) headers.authorization = `Bearer ${auth}`;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path, opts.query), {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
    } catch (err) {
      throw new CliError(`can't reach the platform API at ${this.baseUrl}: ${(err as Error).message}`, {
        hint: 'set PLATFORM_API_URL if the API lives elsewhere',
      });
    }
    const text = await res.text();
    const body = text ? safeJson(text) : undefined;
    if (!res.ok) {
      const e = (body as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new ApiError(
        res.status,
        e?.code ?? `http_${res.status}`,
        e?.message ?? `${method} ${path} failed (HTTP ${res.status})`,
      );
    }
    return body as T;
  }

  /** Server-sent events stream; yields parsed `data:` payloads. */
  async *stream<T>(path: string, query?: Query, signal?: AbortSignal): AsyncGenerator<T> {
    const headers: Record<string, string> = { accept: 'text/event-stream' };
    const auth = await this.authorization();
    if (auth) headers.authorization = `Bearer ${auth}`;
    const res = await this.fetchImpl(this.url(path, query), { headers, signal });
    if (!res.ok || !res.body)
      throw new ApiError(res.status, `http_${res.status}`, `stream ${path} failed (HTTP ${res.status})`);
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let idx = buf.indexOf('\n\n');
      while (idx !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = frame
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (data) yield safeJson(data) as T;
        idx = buf.indexOf('\n\n');
      }
    }
  }

  // ------------------------------------------------------------- auth
  login(req: CliLoginRequest) {
    return this.request<CliLoginResponse>('POST', '/v1/auth/cli', { body: req });
  }
  me() {
    return this.request<MeResponse>('GET', '/v1/me');
  }

  // ------------------------------------------------------------- apps
  async listApps(): Promise<AppSummary[]> {
    return list(await this.request('GET', '/v1/apps'), 'apps');
  }
  getApp(app: string) {
    return this.request<AppSummary>('GET', `/v1/apps/${enc(app)}`);
  }
  createApp(req: CreateAppRequest) {
    return this.request<AppRecord>('POST', '/v1/apps', { body: req });
  }
  /** Changes an app's description or repo, or moves it to another org (`org`). */
  updateApp(app: string, req: UpdateAppRequest) {
    return this.request<AppRecord>('PATCH', `/v1/apps/${enc(app)}`, { body: req });
  }
  /**
   * Replaces who may open the app's stages (read it from `getApp`'s `app.access`). Every change
   * signs everyone out of its protected stages until they sign in again.
   */
  setAccess(app: string, req: SetAppAccessRequest) {
    return this.request<AppAccess>('PUT', `/v1/apps/${enc(app)}/access`, { body: req });
  }
  /** Unregister an app. The API refuses while any stage is still live. */
  deleteApp(app: string) {
    return this.request<unknown>('DELETE', `/v1/apps/${enc(app)}`);
  }

  // ------------------------------------------------------------- orgs
  /** The platform's members: who can be added to an org. */
  async members(): Promise<PlatformMember[]> {
    return list(await this.request('GET', '/v1/members'), 'members');
  }
  /** The orgs the caller belongs to (an admin: every org), by name. */
  async listOrgs(): Promise<OrgRecord[]> {
    return list(await this.request('GET', '/v1/orgs'), 'orgs');
  }
  /** The caller becomes its owner. */
  createOrg(req: CreateOrgRequest) {
    return this.request<OrgRecord>('POST', '/v1/orgs', { body: req });
  }
  getOrg(org: string) {
    return this.request<OrgRecord>('GET', `/v1/orgs/${enc(org)}`);
  }
  /** Changes the description, or links (`github: null` unlinks) the GitHub account CI may deploy from. */
  updateOrg(org: string, req: UpdateOrgRequest) {
    return this.request<OrgRecord>('PATCH', `/v1/orgs/${enc(org)}`, { body: req });
  }
  /** The API refuses while any app belongs to it. */
  deleteOrg(org: string) {
    return this.request<unknown>('DELETE', `/v1/orgs/${enc(org)}`);
  }
  /** Adds a platform member to the org, or changes their role. */
  setOrgMember(org: string, github: string, req: SetOrgMemberRequest) {
    return this.request<OrgRecord>('PUT', `/v1/orgs/${enc(org)}/members/${enc(github)}`, { body: req });
  }
  /** Removes a member; members may remove themselves (leave). */
  removeOrgMember(org: string, github: string) {
    return this.request<unknown>('DELETE', `/v1/orgs/${enc(org)}/members/${enc(github)}`);
  }

  // ------------------------------------------------------------- stages & deployments
  async listStages(app: string): Promise<StageRecord[]> {
    return list(await this.request('GET', `/v1/apps/${enc(app)}/stages`), 'stages');
  }
  destroyStage(app: string, stage: string) {
    // The API requires an explicit confirmation to destroy prod.
    return this.request<unknown>('DELETE', `/v1/apps/${enc(app)}/stages/${enc(stage)}`, {
      query: stage === 'prod' ? { confirm: app } : {},
    });
  }
  rollback(app: string, stage: string, toDeployment?: string) {
    const body: RollbackRequest = toDeployment ? { deploymentId: toDeployment } : {};
    return this.request<RollbackResponse>('POST', `/v1/apps/${enc(app)}/stages/${enc(stage)}/rollback`, {
      body,
    });
  }
  createDeployment(app: string, req: CreateDeploymentRequest) {
    return this.request<CreateDeploymentResponse>('POST', `/v1/apps/${enc(app)}/deployments`, { body: req });
  }
  startDeployment(id: string) {
    return this.request<DeploymentRecord>('POST', `/v1/deployments/${enc(id)}/start`, { body: {} });
  }
  getDeployment(id: string) {
    return this.request<DeploymentRecord>('GET', `/v1/deployments/${enc(id)}`);
  }
  async listDeployments(app: string, stage?: string): Promise<DeploymentRecord[]> {
    return list(
      await this.request('GET', `/v1/apps/${enc(app)}/deployments`, { query: { stage } }),
      'deployments',
    );
  }

  // ------------------------------------------------------------- observability
  metrics(app: string, q: { stage: string; from: number; to: number; res: Resolution }) {
    return this.request<MetricsResponse>('GET', `/v1/apps/${enc(app)}/metrics`, { query: q });
  }
  /** The explorer's query over the range; without `res`, the API picks about 150 buckets. */
  series(
    app: string,
    q: { stage: string; query: SeriesQuery; from: number; to: number; res?: QueryResolution },
  ) {
    const { query, ...rest } = q;
    return this.request<SeriesResponse>('GET', `/v1/apps/${enc(app)}/series`, {
      query: { ...rest, q: JSON.stringify(query) },
    });
  }
  /** Alert rules of every stage, or of `stage`. */
  async alertRules(app: string, q: { stage?: string } = {}): Promise<AlertRule[]> {
    return list(await this.request('GET', `/v1/apps/${enc(app)}/alerts`, { query: q }), 'rules');
  }
  createAlertRule(app: string, input: AlertRuleInput) {
    return this.request<AlertRule>('POST', `/v1/apps/${enc(app)}/alerts`, { body: input });
  }
  /** Replaces a rule's settings; a changed stage, query or condition starts it over in `no_data`. */
  updateAlertRule(app: string, id: string, input: AlertRuleInput) {
    return this.request<AlertRule>('PUT', `/v1/apps/${enc(app)}/alerts/${enc(id)}`, { body: input });
  }
  deleteAlertRule(app: string, id: string) {
    return this.request<unknown>('DELETE', `/v1/apps/${enc(app)}/alerts/${enc(id)}`);
  }
  /** State changes of the app's rules (or `stage`'s), newest first. */
  alertHistory(app: string, q: { stage?: string; from: number; to: number }) {
    return this.request<AlertHistoryResponse>('GET', `/v1/apps/${enc(app)}/alerts/history`, { query: q });
  }
  async routes(app: string, q: { stage: string; from: number; to: number }): Promise<RouteStats[]> {
    return list(await this.request('GET', `/v1/apps/${enc(app)}/routes`, { query: q }), 'routes');
  }
  async jobs(
    app: string,
    q: { stage: string; from: number; to: number },
  ): Promise<{ jobs: JobStats[]; queues: QueueStats[] }> {
    const [body, queues] = await Promise.all([
      this.request<{ jobs?: JobStats[] }>('GET', `/v1/apps/${enc(app)}/jobs`, { query: q }),
      this.request<QueueStats[]>('GET', `/v1/apps/${enc(app)}/queues`, { query: { stage: q.stage } }),
    ]);
    return { jobs: body?.jobs ?? [], queues: Array.isArray(queues) ? queues : [] };
  }
  realtime(app: string, q: { stage: string; from: number; to: number; res: Resolution }) {
    return this.request<RealtimeStatsResponse>('GET', `/v1/apps/${enc(app)}/realtime`, { query: q });
  }
  customMetrics(app: string, q: { stage: string; from: number; to: number }) {
    return this.request<CustomMetricsResponse>('GET', `/v1/apps/${enc(app)}/custom-metrics`, { query: q });
  }
  limits(app: string, q: { stage: string; from: number; to: number }) {
    return this.request<LimitsResponse>('GET', `/v1/apps/${enc(app)}/limits`, { query: q });
  }
  async errors(app: string, q: { stage: string }): Promise<ErrorGroup[]> {
    return list(await this.request('GET', `/v1/apps/${enc(app)}/errors`, { query: q }), 'errors');
  }
  /**
   * `stream`: `web` or `worker`. Structured `filters` run the search on Logs
   * Insights, where `filter` is plain text.
   */
  logs(
    app: string,
    q: {
      stage: string;
      from: number;
      to?: number;
      filter?: string;
      stream?: string;
      filters?: LogFilters;
      nextToken?: string;
      limit?: number;
    },
  ) {
    const { filter, filters, nextToken, ...rest } = q;
    return this.request<LogsResponse>('GET', `/v1/apps/${enc(app)}/logs`, {
      query: {
        ...rest,
        ...(filter ? { q: filter } : {}),
        ...json('f', filters),
        ...(nextToken ? { next: nextToken } : {}),
      },
    });
  }
  /** Live lines; `filter` is Live Tail's filter pattern and `filters` apply to the lines. */
  tailLogs(
    app: string,
    q: { stage: string; filter?: string; stream?: string; filters?: LogFilters },
    signal?: AbortSignal,
  ) {
    return this.stream<LogLine>(
      `/v1/apps/${enc(app)}/logs/tail`,
      {
        stage: q.stage,
        ...(q.filter ? { q: q.filter } : {}),
        ...(q.stream ? { stream: q.stream } : {}),
        ...json('f', q.filters),
      },
      signal,
    );
  }
  trace(app: string, trace: string, q: { stage: string }) {
    return this.request<TraceResponse>('GET', `/v1/apps/${enc(app)}/traces/${enc(trace)}`, { query: q });
  }
  /** Requests and jobs that started traces, newest first. */
  traces(
    app: string,
    q: { stage: string; from: number; to: number; filters?: TraceFilters; limit?: number },
  ) {
    const { filters, ...rest } = q;
    return this.request<TracesResponse>('GET', `/v1/apps/${enc(app)}/traces`, {
      query: { ...rest, ...json('f', filters) },
    });
  }
  /** Lines per bucket by level and the commonest field values, for the same search as `logs`. */
  logStats(
    app: string,
    q: { stage: string; from: number; to: number; filter?: string; stream?: string; filters?: LogFilters },
  ) {
    const { filter, filters, ...rest } = q;
    return this.request<LogStatsResponse>('GET', `/v1/apps/${enc(app)}/logs/stats`, {
      query: { ...rest, ...(filter ? { q: filter } : {}), ...json('f', filters) },
    });
  }
  /** The lines around the one at `ts` (epoch ms) on one stream. */
  logContext(app: string, q: { stage: string; stream: string; ts: number; before?: number; after?: number }) {
    return this.request<LogContextResponse>('GET', `/v1/apps/${enc(app)}/logs/context`, { query: q });
  }
  /** A Logs Insights query on the stage's log groups. */
  insights(app: string, req: InsightsRequest) {
    return this.request<InsightsResponse>('POST', `/v1/apps/${enc(app)}/insights`, { body: req });
  }
  errorOccurrences(app: string, fingerprint: string, q: { stage: string; from: number; to: number }) {
    return this.request<ErrorOccurrencesResponse>(
      'GET',
      `/v1/apps/${enc(app)}/errors/${enc(fingerprint)}/occurrences`,
      { query: q },
    );
  }

  // ------------------------------------------------------------- data
  collections(app: string, q: { stage: string }) {
    return this.request<DataCollections>('GET', `/v1/apps/${enc(app)}/data/collections`, { query: q });
  }
  items(
    app: string,
    q: { stage: string; collection: string; partition?: string; cursor?: string; limit?: number },
  ) {
    return this.request<DataPage>('GET', `/v1/apps/${enc(app)}/data/items`, { query: q });
  }
  async files(app: string, q: { stage: string; store: string; prefix?: string; cursor?: string }) {
    return this.request<{ objects: StoredObjectInfo[]; cursor?: string }>(
      'GET',
      `/v1/apps/${enc(app)}/storage`,
      { query: q },
    );
  }

  // ------------------------------------------------------------- secrets & jobs
  async listSecrets(app: string, q: { stage: string }): Promise<SecretInfo[]> {
    return list(await this.request('GET', `/v1/apps/${enc(app)}/secrets`, { query: q }), 'secrets');
  }
  setSecret(app: string, name: string, body: { value: string; stage?: string; shared?: boolean }) {
    return this.request<SecretInfo>('PUT', `/v1/apps/${enc(app)}/secrets/${enc(name)}`, {
      body: { value: body.value },
      query: secretScope(body),
    });
  }
  deleteSecret(app: string, name: string, q: { stage?: string; shared?: boolean }) {
    return this.request<unknown>('DELETE', `/v1/apps/${enc(app)}/secrets/${enc(name)}`, {
      query: secretScope(q),
    });
  }
  runCron(app: string, name: string, stage: string) {
    return this.request<unknown>('POST', `/v1/apps/${enc(app)}/crons/${enc(name)}/run`, {
      body: {},
      query: { stage },
    });
  }
  /** Runs the stage worker's `invoke[name]` handler with `payload` (absent: none), as `Jobs.invoke` does. */
  invokeJob(app: string, name: string, stage: string, payload: unknown) {
    return this.request<InvokeJobResponse>('POST', `/v1/apps/${enc(app)}/jobs/${enc(name)}/invoke`, {
      body: payload === undefined ? {} : { payload },
      query: { stage },
    });
  }
  deadLetters(app: string, stage: string) {
    return this.request<DeadLettersResponse>('GET', `/v1/apps/${enc(app)}/dead-letters`, {
      query: { stage },
    });
  }
  /** Redrive or discard dead letters: `ids`, or all of them when absent. */
  deadLetterAction(app: string, stage: string, action: 'redrive' | 'discard', ids?: readonly string[]) {
    return this.request<DeadLetterActionResponse>('POST', `/v1/apps/${enc(app)}/dead-letters/${action}`, {
      query: { stage },
      body: ids ? { ids } : {},
    });
  }

  // ------------------------------------------------------------- browser analytics
  /** Totals against the previous period, a series and the live count; filters move it to Logs Insights. */
  analytics(app: string, q: StageWindow & { filters?: AnalyticsFilters }) {
    const { filters, ...rest } = q;
    return this.request<AnalyticsResponse>('GET', `/v1/apps/${enc(app)}/analytics`, {
      query: { ...rest, ...jsonList('f', filters) },
    });
  }
  breakdown(
    app: string,
    q: StageWindow & { by: AnalyticsDimension; filters?: AnalyticsFilters; limit?: number },
  ) {
    const { filters, ...rest } = q;
    return this.request<BreakdownResponse>('GET', `/v1/apps/${enc(app)}/analytics/breakdown`, {
      query: { ...rest, ...jsonList('f', filters) },
    });
  }
  vitals(app: string, q: StageWindow & { filters?: AnalyticsFilters }) {
    const { filters, ...rest } = q;
    return this.request<VitalsResponse>('GET', `/v1/apps/${enc(app)}/vitals`, {
      query: { ...rest, ...jsonList('f', filters) },
    });
  }
  /** The elements and interactions behind a vital's poor values. */
  vitalElements(app: string, q: StageWindow & { vital: 'lcp' | 'inp' | 'cls'; limit?: number }) {
    return this.request<VitalElementsResponse>('GET', `/v1/apps/${enc(app)}/vitals/elements`, { query: q });
  }
  events(app: string, q: StageWindow) {
    return this.request<EventsResponse>('GET', `/v1/apps/${enc(app)}/events`, { query: q });
  }
  /** One event's counts by the values of one of its props. */
  eventProps(app: string, name: string, q: StageWindow & { prop: string; limit?: number }) {
    return this.request<EventPropsResponse>('GET', `/v1/apps/${enc(app)}/events/${enc(name)}/props`, {
      query: q,
    });
  }
  funnel(app: string, req: FunnelRequest) {
    return this.request<FunnelResponse>('POST', `/v1/apps/${enc(app)}/funnel`, { body: req });
  }
  /** Signed-in users' cohorts; without a window, the API's (eight periods). */
  retention(
    app: string,
    q: Partial<StageWindow> & {
      stage: string;
      period?: RetentionPeriod;
      start?: AnalyticsStep;
      return?: AnalyticsStep;
    },
  ) {
    const { start, return: back, ...rest } = q;
    return this.request<RetentionResponse>('GET', `/v1/apps/${enc(app)}/retention`, {
      query: {
        ...rest,
        ...(start ? { start: JSON.stringify(start) } : {}),
        ...(back ? { return: JSON.stringify(back) } : {}),
      },
    });
  }
  sessions(app: string, q: StageWindow & { filters?: SessionFilters; limit?: number }) {
    const { filters, ...rest } = q;
    return this.request<SessionsResponse>('GET', `/v1/apps/${enc(app)}/sessions`, {
      query: { ...rest, ...json('f', filters) },
    });
  }
  /** A session's timeline; the window must cover it. */
  session(app: string, sid: string, q: StageWindow) {
    return this.request<SessionResponse>('GET', `/v1/apps/${enc(app)}/sessions/${enc(sid)}`, { query: q });
  }
  /** A recorded session's replay chunks, as presigned links. */
  replay(app: string, sid: string, q: StageWindow) {
    return this.request<ReplayResponse>('GET', `/v1/apps/${enc(app)}/sessions/${enc(sid)}/replay`, {
      query: q,
    });
  }

  // ------------------------------------------------------------- flags & experiments
  flags(app: string, q: { stage: string }) {
    return this.request<FlagsResponse>('GET', `/v1/apps/${enc(app)}/flags`, { query: q });
  }
  /** Changes a flag's rules; fields left out keep their value, `users` replaces the overrides. */
  updateFlag(app: string, flag: string, q: { stage: string }, change: UpdateFlagRequest) {
    return this.request<FlagSummary>('PATCH', `/v1/apps/${enc(app)}/flags/${enc(flag)}`, {
      query: q,
      body: change,
    });
  }
  /** Deletes the rules of a flag the live deployment no longer declares. */
  removeFlag(app: string, flag: string, q: { stage: string }) {
    return this.request<unknown>('DELETE', `/v1/apps/${enc(app)}/flags/${enc(flag)}`, { query: q });
  }
  experiments(app: string, q: { stage: string }) {
    return this.request<ExperimentsResponse>('GET', `/v1/apps/${enc(app)}/experiments`, { query: q });
  }
  startExperiment(app: string, flag: string, q: { stage: string }, req: StartExperimentRequest) {
    return this.request<Experiment>('POST', `/v1/apps/${enc(app)}/flags/${enc(flag)}/experiment`, {
      query: q,
      body: req,
    });
  }
  stopExperiment(app: string, id: string, q: { stage: string }, req: StopExperimentRequest) {
    return this.request<Experiment>('POST', `/v1/apps/${enc(app)}/experiments/${enc(id)}/stop`, {
      query: q,
      body: req,
    });
  }
  experiment(app: string, id: string, q: { stage: string }) {
    return this.request<ExperimentResults>('GET', `/v1/apps/${enc(app)}/experiments/${enc(id)}`, {
      query: q,
    });
  }

  // ------------------------------------------------------------- email
  email(app: string, q: { stage: string; from: number; to: number; res: Resolution }) {
    return this.request<EmailStatsResponse>('GET', `/v1/apps/${enc(app)}/email`, { query: q });
  }
  suppressed(app: string, q: { stage: string; next?: string }) {
    return this.request<SuppressedResponse>('GET', `/v1/apps/${enc(app)}/email/suppressed`, { query: q });
  }
  unsuppress(app: string, address: string, q: { stage: string }) {
    return this.request<unknown>('DELETE', `/v1/apps/${enc(app)}/email/suppressed/${enc(address)}`, {
      query: q,
    });
  }
  resumeEmail(app: string, q: { stage: string }) {
    return this.request<EmailSending>('POST', `/v1/apps/${enc(app)}/email/resume`, { query: q });
  }
}

const enc = encodeURIComponent;

/** A stage and the window to read (epoch ms); a type alias, so it passes as `Query`. */
type StageWindow = {
  stage: string;
  from: number;
  to: number;
};

/** A query parameter carrying JSON (`f`), left out when there is nothing in it. */
function json(name: string, value: object | undefined): Record<string, string> {
  return value && Object.keys(value).length ? { [name]: JSON.stringify(value) } : {};
}

/** A query parameter carrying a JSON list (`f`), left out when it is empty. */
function jsonList(name: string, value: readonly unknown[] | undefined): Record<string, string> {
  return value?.length ? { [name]: JSON.stringify(value) } : {};
}

/** The API scopes secrets with `?scope=shared` (app-wide) or `?stage=`. */
function secretScope(o: { stage?: string; shared?: boolean }): Record<string, string> {
  return o.shared ? { scope: 'shared' } : o.stage ? { stage: o.stage } : {};
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Accept `[...]` or `{ key: [...] }` / `{ items: [...] }`. */
function list<T>(body: unknown, key: string): T[] {
  if (Array.isArray(body)) return body as T[];
  const obj = (body ?? {}) as Record<string, unknown>;
  const v = obj[key] ?? obj.items;
  return Array.isArray(v) ? (v as T[]) : [];
}
