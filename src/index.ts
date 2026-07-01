import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const DEFAULT_START_URL = "https://www.mozilla.org/en-US/";
const DEFAULT_OUTPUT_PATH = "out/mozilla-links.jsonl";
const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_CONCURRENCY = 40;
const DEFAULT_TIMEOUT_MS = 8_000;
const USER_AGENT = "mozilla-link-crawler/0.1 (+https://www.mozilla.org/)";

const SKIPPED_PROTOCOLS = new Set(["mailto:", "tel:", "javascript:", "data:"]);
const SKIPPED_EXTENSIONS = new Set([
  ".7z",
  ".avi",
  ".css",
  ".csv",
  ".dmg",
  ".doc",
  ".docx",
  ".exe",
  ".gif",
  ".gz",
  ".ico",
  ".jpg",
  ".jpeg",
  ".js",
  ".json",
  ".m4a",
  ".mov",
  ".mp3",
  ".mp4",
  ".mpeg",
  ".pdf",
  ".png",
  ".ppt",
  ".pptx",
  ".rar",
  ".rss",
  ".svg",
  ".tar",
  ".tgz",
  ".tsv",
  ".txt",
  ".wav",
  ".webm",
  ".webp",
  ".xls",
  ".xlsx",
  ".xml",
  ".zip",
]);

const TRACKING_QUERY_PARAMS = new Set([
  "campaign",
  "entrypoint",
  "form",
  "ref",
  "source",
  "utm_campaign",
  "utm_content",
  "utm_medium",
  "utm_source",
  "utm_term",
]);

export interface CrawlOptions {
  startUrl?: string;
  outputPath?: string;
  maxDepth?: number;
  concurrency?: number;
  timeoutMs?: number;
  maxPages?: number;
  fetchPage?: FetchPage;
}

export interface FetchResult {
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
}

export type FetchPage = (url: string, timeoutMs: number) => Promise<FetchResult>;

export interface PageLog {
  url: string;
  depth: number;
  status: number | null;
  contentType?: string;
  elapsedMs: number;
  links: string[];
  error?: string;
}

interface ResolvedOptions {
  startUrl: string;
  outputPath: string;
  maxDepth: number;
  concurrency: number;
  timeoutMs: number;
  maxPages: number;
  fetchPage: FetchPage;
}

export interface CrawlSummary {
  startUrl: string;
  outputPath: string;
  maxDepth: number;
  pagesFetched: number;
  pagesFailed: number;
  uniquePagesScheduled: number;
  uniqueLinksFound: number;
  elapsedMs: number;
}

export function extractHrefValues(html: string): string[] {
  const hrefs: string[] = [];
  const anchorPattern = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))/gi;

  for (const match of html.matchAll(anchorPattern)) {
    const rawHref = match[1] ?? match[2] ?? match[3];
    if (rawHref) {
      hrefs.push(decodeHtmlEntities(rawHref.trim()));
    }
  }

  return hrefs;
}

export function normalizeReadableEnUsUrl(rawHref: string, baseUrl: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }

  const lowerHref = trimmed.toLowerCase();
  for (const protocol of SKIPPED_PROTOCOLS) {
    if (lowerHref.startsWith(protocol)) {
      return null;
    }
  }

  let url: URL;
  try {
    url = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }

  if (url.hostname.toLowerCase() !== "www.mozilla.org") {
    return null;
  }

  if (url.protocol === "http:") {
    url.protocol = "https:";
  }

  url.hash = "";

  if (url.pathname === "/en-US") {
    url.pathname = "/en-US/";
  }

  if (!url.pathname.startsWith("/en-US/")) {
    return null;
  }

  if (isSkippedPath(url.pathname)) {
    return null;
  }

  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_QUERY_PARAMS.has(key.toLowerCase())) {
      url.searchParams.delete(key);
    }
  }

  return url.toString();
}

export function extractReadableEnUsLinks(html: string, baseUrl: string): string[] {
  const links = new Set<string>();

  for (const href of extractHrefValues(html)) {
    const normalizedUrl = normalizeReadableEnUsUrl(href, baseUrl);
    if (normalizedUrl) {
      links.add(normalizedUrl);
    }
  }

  return [...links].sort();
}

export async function fetchHtmlPage(url: string, timeoutMs: number): Promise<FetchResult> {
  const response = await fetch(url, {
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) {
    return {
      finalUrl: response.url,
      status: response.status,
      contentType,
      body: "",
    };
  }

  return {
    finalUrl: response.url,
    status: response.status,
    contentType,
    body: await response.text(),
  };
}

export async function crawlMozillaLinks(options: CrawlOptions = {}): Promise<CrawlSummary> {
  const resolvedOptions = resolveOptions(options);
  const startedAt = performance.now();
  await mkdir(dirname(resolve(resolvedOptions.outputPath)), { recursive: true });

  const writer = createWriteStream(resolvedOptions.outputPath, { encoding: "utf8" });
  const seenPages = new Set<string>([resolvedOptions.startUrl]);
  const uniqueLinks = new Set<string>();
  let pagesFetched = 0;
  let pagesFailed = 0;

  let currentDepthUrls = [resolvedOptions.startUrl];

  try {
    for (let depth = 1; depth <= resolvedOptions.maxDepth; depth += 1) {
      if (currentDepthUrls.length === 0 || pagesFetched >= resolvedOptions.maxPages) {
        break;
      }

      const remainingCapacity = resolvedOptions.maxPages - pagesFetched;
      const urlsForDepth = currentDepthUrls.slice(0, remainingCapacity);

      const pageLogs = await crawlDepth(urlsForDepth, depth, resolvedOptions);
      const nextDepthUrls = new Set<string>();

      for (const pageLog of pageLogs) {
        pagesFetched += 1;
        if (pageLog.error) {
          pagesFailed += 1;
        }

        for (const link of pageLog.links) {
          uniqueLinks.add(link);
          if (depth < resolvedOptions.maxDepth && !seenPages.has(link)) {
            seenPages.add(link);
            nextDepthUrls.add(link);
          }
        }

        await writeJsonLine(writer, pageLog);
      }

      currentDepthUrls = [...nextDepthUrls].sort();
    }
  } finally {
    writer.end();
    await once(writer, "finish");
  }

  return {
    startUrl: resolvedOptions.startUrl,
    outputPath: resolvedOptions.outputPath,
    maxDepth: resolvedOptions.maxDepth,
    pagesFetched,
    pagesFailed,
    uniquePagesScheduled: seenPages.size,
    uniqueLinksFound: uniqueLinks.size,
    elapsedMs: Math.round(performance.now() - startedAt),
  };
}

async function crawlDepth(
  urls: string[],
  depth: number,
  options: ResolvedOptions,
): Promise<PageLog[]> {
  const logs = new Array<PageLog>(urls.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < urls.length) {
      const index = nextIndex;
      nextIndex += 1;
      const url = urls[index];
      if (!url) {
        continue;
      }

      logs[index] = await crawlOnePage(url, depth, options);
    }
  }

  const workerCount = Math.min(options.concurrency, urls.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return logs.filter((log): log is PageLog => Boolean(log));
}

async function crawlOnePage(
  url: string,
  depth: number,
  options: ResolvedOptions,
): Promise<PageLog> {
  const startedAt = performance.now();

  try {
    const response = await options.fetchPage(url, options.timeoutMs);
    const baseUrl = normalizeReadableEnUsUrl(response.finalUrl, url) ?? url;
    const isHtml = response.contentType.toLowerCase().includes("text/html");
    const links = isHtml ? extractReadableEnUsLinks(response.body, baseUrl) : [];

    return {
      url,
      depth,
      status: response.status,
      contentType: response.contentType,
      elapsedMs: Math.round(performance.now() - startedAt),
      links,
    };
  } catch (error) {
    return {
      url,
      depth,
      status: null,
      elapsedMs: Math.round(performance.now() - startedAt),
      links: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function writeJsonLine(writer: NodeJS.WritableStream, value: PageLog): Promise<void> {
  if (!writer.write(`${JSON.stringify(value)}\n`)) {
    await once(writer, "drain");
  }
}

function resolveOptions(options: CrawlOptions): ResolvedOptions {
  const startUrl = normalizeReadableEnUsUrl(
    options.startUrl ?? DEFAULT_START_URL,
    DEFAULT_START_URL,
  );
  if (!startUrl) {
    throw new Error("startUrl must be on https://www.mozilla.org/en-US/");
  }

  return {
    startUrl,
    outputPath: options.outputPath ?? DEFAULT_OUTPUT_PATH,
    maxDepth: clampInteger(options.maxDepth ?? DEFAULT_MAX_DEPTH, 1, 20),
    concurrency: clampInteger(options.concurrency ?? DEFAULT_CONCURRENCY, 1, 200),
    timeoutMs: clampInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 500, 60_000),
    maxPages: clampInteger(options.maxPages ?? Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER),
    fetchPage: options.fetchPage ?? fetchHtmlPage,
  };
}

function isSkippedPath(pathname: string): boolean {
  const lowerPath = pathname.toLowerCase();
  for (const extension of SKIPPED_EXTENSIONS) {
    if (lowerPath.endsWith(extension)) {
      return true;
    }
  }

  return lowerPath.includes("/download/") || lowerPath.includes("/downloads/");
}

function decodeHtmlEntities(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replace(/&#(\d+);/g, (_, codePoint: string) => String.fromCodePoint(Number(codePoint)))
    .replace(/&#x([a-f\d]+);/gi, (_, codePoint: string) =>
      String.fromCodePoint(Number.parseInt(codePoint, 16)),
    );
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return max;
  }

  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function parseCliArgs(argv: string[]): CrawlOptions {
  const options: CrawlOptions = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];

    if (arg === "--start-url" && next) {
      options.startUrl = next;
      index += 1;
    } else if (arg === "--output" && next) {
      options.outputPath = next;
      index += 1;
    } else if (arg === "--depth" && next) {
      options.maxDepth = Number(next);
      index += 1;
    } else if (arg === "--concurrency" && next) {
      options.concurrency = Number(next);
      index += 1;
    } else if (arg === "--timeout-ms" && next) {
      options.timeoutMs = Number(next);
      index += 1;
    } else if (arg === "--max-pages" && next) {
      options.maxPages = Number(next);
      index += 1;
    } else if (arg === "--help") {
      printHelp();
      process.exit(0);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`Usage: pnpm crawl [options]

Options:
  --start-url <url>       Start URL. Defaults to ${DEFAULT_START_URL}
  --output <path>         JSONL output path. Defaults to ${DEFAULT_OUTPUT_PATH}
  --depth <number>        Crawl depth. Homepage is depth 1. Defaults to ${DEFAULT_MAX_DEPTH}
  --concurrency <number>  Concurrent fetches. Defaults to ${DEFAULT_CONCURRENCY}
  --timeout-ms <number>   Per-request timeout. Defaults to ${DEFAULT_TIMEOUT_MS}
  --max-pages <number>    Optional safety cap for local testing
`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  crawlMozillaLinks(parseCliArgs(process.argv.slice(2)))
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
