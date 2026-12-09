/** The platform's domain and host aliases, from platform.config.ts at build time (vite.config.ts). */
declare module 'virtual:platform' {
  import type { Hosts } from '@ericminassian/platform-core';
  export const domain: string;
  export const hosts: Hosts;
}
