/**
 * What the ingest keeps of a user agent: device class and browser and OS
 * families, never the string itself. Deliberately small: the families cover
 * nearly all real traffic, and anything else is `Other`.
 */

export type DeviceClass = 'desktop' | 'mobile' | 'tablet';

export interface UserAgentInfo {
  dev: DeviceClass;
  br: string;
  os: string;
}

// Crawlers, monitors, previews, headless browsers and HTTP libraries. `cubot` is a phone brand.
const BOT =
  /(?<!cu)bot\b|crawl|spider|slurp|scrape|mediapartners|bingpreview|facebookexternalhit|embedly|quora link preview|outbrain|vkshare|w3c_validator|headlesschrome|lighthouse|pagespeed|gtmetrix|pingdom|uptime|statuscake|datadog|newrelic|phantomjs|selenium|puppeteer|playwright|python-|curl\/|wget\/|go-http-client|okhttp|java\/|axios\/|node-fetch|undici|httpclient|libwww|ahrefs|semrush|bytespider|gptbot|claude-web|ccbot|perplexity|ia_archiver/i;

/** Known bots, and anything that sends no user agent. */
export function isBot(ua: string): boolean {
  return ua.trim().length < 8 || BOT.test(ua);
}

const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\bOPR\/|\bOpera\b|OPiOS\//, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/YaBrowser\//, 'Yandex'],
  [/\bFBA[NV]\/|FB_IAB/, 'Facebook'],
  [/Instagram /, 'Instagram'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\/|Chromium\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];

const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/CrOS/, 'ChromeOS'],
  [/Macintosh|Mac OS X/, 'macOS'],
  [/Linux|X11/, 'Linux'],
];

const first = (ua: string, list: ReadonlyArray<readonly [RegExp, string]>) =>
  list.find(([re]) => re.test(ua))?.[1] ?? 'Other';

export function parseUserAgent(ua: string): UserAgentInfo {
  const os = first(ua, SYSTEMS);
  // Android tablets leave `Mobile` out of their user agent; iPads in desktop mode say Macintosh.
  const dev: DeviceClass =
    /iPad|Tablet|PlayBook|Silk\/|Kindle/.test(ua) || (os === 'Android' && !/Mobile/.test(ua))
      ? 'tablet'
      : /Mobi|iPhone|iPod|Windows Phone|Opera Mini/.test(ua)
        ? 'mobile'
        : 'desktop';
  return { dev, br: first(ua, BROWSERS), os };
}
