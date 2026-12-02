/**
 * @ericminassian/plat — programmatic API of the CLI. The foundation deploy
 * and tests import `buildApp`; everything else is for the `plat` binary.
 */
export { Api, ApiFailure, apiBaseUrl, authorization, platformClient } from './api.ts';
export {
  type BuildOptions,
  type BuildPart,
  type BuildResult,
  buildApp,
  bundleWorker,
  validateForBuild,
} from './build.ts';
export { type CliRuntime, liveRuntime } from './commands/common.ts';
export {
  configDir,
  Credentials,
  credentialsPath,
  loadCredentials,
  StoredCredentials,
} from './credentials.ts';
export {
  type DeployOptions,
  type DeployResult,
  deploy,
  presignedPostForm,
  waitForDeployment,
} from './deploy.ts';
export { type LocalStage, localEnv, startLocalStage } from './dev/local-stage.ts';
export { deriveStage, fetchOidcToken, gitInfo, isGitHubActions } from './github.ts';
export { type InitOptions, type InitResult, initApp, TEMPLATE_APP_NAME } from './init.ts';
export { createProgram, main } from './main.ts';
export { findProjectRoot, type LoadedProject, loadProject } from './project.ts';
export { Env } from './runtime/env.ts';
export { Project } from './runtime/project.ts';
export { Stdio } from './runtime/stdio.ts';
export { CliError, EXIT, Output } from './util/output.ts';
