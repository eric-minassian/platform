/**
 * How the console writes a shortcut's modifier: ⌘ on Apple's systems, Ctrl
 * elsewhere. The shortcuts themselves answer to either (`HtmlKeyboard`'s
 * `mod: true`); only what they read as differs. Every hint, tooltip and key
 * list spells it from here.
 */

/** The system the browser runs on, as it reports it (`macOS`, `Windows`, `MacIntel`, `Linux x86_64`). */
const reported = (): string | undefined => {
  // Outside a browser (tests run on Node, whose `navigator` reports the machine they run on), there's
  // nothing to go by: the Apple spelling, the same on every machine.
  if (typeof document === 'undefined' || typeof navigator === 'undefined') return undefined;
  const agent = (navigator as Navigator & { readonly userAgentData?: { readonly platform: string } })
    .userAgentData;
  return agent?.platform || navigator.platform;
};

const platform = reported();

/** An iPad reports itself as a Mac; an iPhone or iPad with a keyboard takes ⌘ too. */
export const isApple: boolean = platform === undefined || /mac|iphone|ipad|ipod|ios/i.test(platform);

/** The modifier key, alone: `⌘` or `Ctrl`, as a key list writes it beside the key. */
export const MOD: string = isApple ? '⌘' : 'Ctrl';

/** The modifier with `key`, as a hint or a tooltip writes it: `⌘K`, `Ctrl+K`. */
export const withMod = (key: string): string => (isApple ? `⌘${key}` : `Ctrl+${key}`);
