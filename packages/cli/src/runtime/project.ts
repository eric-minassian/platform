import { Context, Effect, Layer } from 'effect';
import { findProjectRoot, type LoadedProject, loadProject } from '../project.ts';
import { attemptPromise, CliError, EXIT } from '../util/output.ts';

export interface ProjectService {
  /** Where the command runs; plat.config.ts is looked for here and in its parents. */
  readonly cwd: string;
  /** The nearest plat.config.ts, loaded and validated. */
  readonly load: Effect.Effect<LoadedProject, CliError>;
  /** The app the command targets: `--app`, else the nearest plat.config.ts's name. */
  readonly app: Effect.Effect<string, CliError>;
}

/** The app a command works on, from `--app` or the plat.config.ts it runs in. */
export class Project extends Context.Service<Project, ProjectService>()('@ericminassian/plat/Project') {
  static layer(opts: { readonly cwd: string; readonly app?: string | undefined }): Layer.Layer<Project> {
    const load = attemptPromise(() => loadProject(opts.cwd));
    return Layer.succeed(
      Project,
      Project.of({
        cwd: opts.cwd,
        load,
        app: Effect.suspend(() => {
          if (opts.app) return Effect.succeed(opts.app);
          if (!findProjectRoot(opts.cwd))
            return Effect.fail(
              new CliError('no app given', {
                hint: 'pass --app <name> or run inside an app directory',
                exitCode: EXIT.usage,
              }),
            );
          return Effect.map(load, (project) => project.manifest.name);
        }),
      }),
    );
  }
}

/** The app the command targets (`Project.app`). */
export const targetApp: Effect.Effect<string, CliError, Project> = Project.use((project) => project.app);
