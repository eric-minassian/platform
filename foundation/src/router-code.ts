import { buildRouterFunctionCode } from '@ericminassian/platform-core/cloudfront-function';
import { transformSync } from 'esbuild';

/**
 * Most bytes the deployed router may take, under CloudFront Functions' 10 KB
 * (10,240, not adjustable): a real store's id and the console's host fit
 * with room for the stand-in the function's name is hashed with. Past it, the
 * next feature needs the code made smaller first.
 */
export const ROUTER_CODE_BUDGET = 9_800;

/**
 * The router as deployed: core's code with esbuild's whitespace minification,
 * which leaves every name and expression as written. Minifying syntax could
 * move an `await` into a call's arguments, which the runtime refuses, and
 * renaming would leave CloudFront's errors naming nothing in the source.
 * Strings keep their contents, so a CDK token for the store's id still
 * resolves.
 */
export function routerFunctionCode(opts: Parameters<typeof buildRouterFunctionCode>[0]): string {
  return transformSync(buildRouterFunctionCode(opts), {
    loader: 'js',
    format: 'esm',
    target: 'esnext',
    minifyWhitespace: true,
    legalComments: 'none',
  }).code;
}
