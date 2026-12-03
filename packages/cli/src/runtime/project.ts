import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Context, Effect, Layer, Schema } from 'effect';
import { findProjectRoot, type LoadedProject, loadProject } from '../project.ts';
import { attemptPromise, CliError, EXIT } from '../util/output.ts';

/**
 * A malformed name fails before anything is sent, with the API's own message. It exits as an
 * error, as it did when the typed client refused to encode the request, not as a usage error.
 */
const malformed = (error: Schema.SchemaError): CliError =>
  new CliError(error.message, { exitCode: EXIT.error });

/** An app's name as the API takes it, from the command line or plat.config.ts. */
export const appName = (name: string): Effect.Effect<AppName, CliError> =>
  Effect.mapError(Schema.decodeEffect(AppName)(name), malformed);

/** A stage's name as the API takes it, from the command line. */
export const stageName = (name: string): Effect.Effect<StageName, CliError> =>
  Effect.mapError(Schema.decodeEffect(StageName)(name), malformed);

export interface ProjectService {
  /** Where the command runs; plat.config.ts is looked for here and in its parents. */
  readonly cwd: string;
  /** The nearest plat.config.ts, loaded and validated. */
  readonly load: Effect.Effect<LoadedProject, CliError>;
  /** The app the command targets: `--app`, else the nearest plat.config.ts's name. */
  readonly app: Effect.Effect<AppName, CliError>;
  /** The stage the command targets: `--stage` (or its default); undefined when the command has none. */
  readonly stage: Effect.Effect<StageName | undefined, CliError>;
}

/** The app and stage a command works on, from `--app` or the plat.config.ts it runs in, and `--stage`. */
export class Project extends Context.Service<Project, ProjectService>()('@ericminassian/plat/Project') {
  static layer(opts: {
    readonly cwd: string;
    readonly app?: string | undefined;
    readonly stage?: string | undefined;
  }): Layer.Layer<Project> {
    const load = attemptPromise(() => loadProject(opts.cwd));
    return Layer.succeed(
      Project,
      Project.of({
        cwd: opts.cwd,
        load,
        app: Effect.suspend(() => {
          if (opts.app) return appName(opts.app);
          if (!findProjectRoot(opts.cwd))
            return Effect.fail(
              new CliError('no app given', {
                hint: 'pass --app <name> or run inside an app directory',
                exitCode: EXIT.usage,
              }),
            );
          return Effect.flatMap(load, (project) => appName(project.manifest.name));
        }),
        // An empty `--stage` names no stage, so a command that covers every stage covers them all.
        stage: opts.stage === undefined || opts.stage === '' ? Effect.undefined : stageName(opts.stage),
      }),
    );
  }
}

/** The app the command targets (`Project.app`). */
export const targetApp: Effect.Effect<AppName, CliError, Project> = Project.use((project) => project.app);

/** `--stage` when one was given, for a command that otherwise covers every stage. */
export const givenStage: Effect.Effect<StageName | undefined, CliError, Project> = Project.use(
  (project) => project.stage,
);

/** The stage the command targets (`Project.stage`); a usage error when it has none. */
export const targetStage: Effect.Effect<StageName, CliError, Project> = givenStage.pipe(
  Effect.filterOrFail(
    (stage): stage is StageName => stage !== undefined,
    () => new CliError('--stage is required', { exitCode: EXIT.usage }),
  ),
);
