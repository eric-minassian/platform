/**
 * `platform-compile-cache`: compiles each server and worker bundle a deploy
 * ships, on the runtime their functions run, into the V8 code cache the
 * bundle's entry reads. The logic is the engine's (`compile-cache/build.ts`).
 */
// The subpath, not the engine's root: the root carries every deploy driver.
export { handler } from '@ericminassian/platform-engine/compile-cache';
