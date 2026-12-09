/**
 * `window.__platform`: how `@ericminassian/platform/client` and the replay
 * recorder talk to the analytics agent, which loads `async` and may come
 * before or after either of them.
 *
 * Before the agent runs, `__platform` is an array: callers push calls onto it
 * (`(window.__platform ??= []).push(call)`). The agent replaces it with an
 * object whose `push` runs each call at once, and runs the queued ones first,
 * so a `track()` or `captureError()` made before it loaded keeps its place and
 * its time. `flag` calls carry the function that receives the value.
 */
/** Receives a flag's value: the ingest's, or the tag's default when it can't be reached. */
export type FlagAnswer = (value: boolean | string | undefined) => void;

/** How the recorder records: what the agent read from its tag. */
export interface RecorderOptions {
  /** `data-mask="text"` (an `e2ee` stage): no text, only the page's structure. */
  readonly maskText?: boolean;
}

/**
 * The recorder's entry: start recording session `sid`, numbering chunks from
 * `seq` (`REPLAY_PATH`). Returns the function that stops it (and sends what's left).
 */
export type RecorderStart = (sid: string, seq: number, options?: RecorderOptions) => () => void;

export type AgentCall =
  // Props as the page passed them: the agent keeps only what the ingest takes.
  | readonly ['track', name: string, props: unknown, ts: number]
  | readonly ['error', error: unknown, ts: number]
  | readonly ['flag', name: string, answer: FlagAnswer]
  | readonly ['recorder', start: RecorderStart];

/** `window.__platform` once the agent runs. */
export interface AgentHandle {
  push(call: AgentCall): void;
}

/** `window.__platform`: the queue before the agent runs, its handle after. */
export type PlatformGlobal = AgentCall[] | AgentHandle;

/** Calls kept for an agent that hasn't loaded: past this, the page likely blocks it. */
export const MAX_QUEUED_CALLS = 100;

/** `flag()` answers with the tag's default when the agent hasn't answered by then. */
export const FLAG_TIMEOUT_MS = 3_000;
