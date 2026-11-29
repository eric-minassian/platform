/**
 * The browser analytics ingest, shared by the foundation's `platform-analytics`
 * function and `plat dev`. Its own entry point, so the function's bundle
 * doesn't carry the engine's deploy code.
 */
export {
  cloudWatchLogSink,
  dynamoIngestStore,
  EXPIRED_TOKEN_GRACE_SECONDS,
  type FunctionUrlEvent,
  type FunctionUrlResult,
  functionUrlHandler,
  INGEST_ENV,
  ingestFromEnvironment,
  jwksTokenVerifier,
  parseFlagsDocument,
  parseRetentionDays,
  s3MapSource,
  s3ReplaySink,
} from './aws.ts';
export {
  createIngest,
  sessionListUpdate,
  type Ingest,
  type IngestOptions,
  type IngestRequest,
  type IngestResponse,
} from './ingest.ts';
export type {
  IngestStore,
  LogSink,
  ReplaySink,
  SessionKey,
  SessionListFirst,
  SessionListKey,
  SessionListUpdate,
  SessionRow,
  TokenVerifier,
} from './ports.ts';
export { browserFingerprint, formatStack, type MapSource, parseStack, StackMapper } from './stack.ts';
export { isBot, parseUserAgent, type UserAgentInfo } from './ua.ts';
export { clientNetwork } from './network.ts';
