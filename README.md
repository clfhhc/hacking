# hacking

Small TypeScript project scaffolded for a fast TDD loop.

## Setup

```sh
mise trust
mise install
corepack enable
pnpm install
```

## Commands

```sh
pnpm crawl
pnpm canary:llm-homepage
pnpm test
pnpm test:watch
pnpm coverage
pnpm lint
pnpm format
pnpm check
```

## Mozilla link crawler

The crawler starts at `https://www.mozilla.org/en-US/`, treats that homepage as
depth 1, and writes one JSON object per fetched page to
`out/mozilla-links.jsonl`.

It keeps readable `https://www.mozilla.org/en-US/...` page links and skips
external domains, non-`en-US` pages, downloads, assets, PDFs, `mailto:`, `tel:`,
`javascript:`, and fragments.

```sh
pnpm crawl --depth 3 --output out/mozilla-links.jsonl
```

Useful options:

```sh
pnpm crawl --concurrency 60 --timeout-ms 5000
pnpm crawl --max-pages 25
```

## Canary flow

Run the first canary before deeper crawls:

```sh
pnpm canary:llm-homepage
```

This compares a chat-side LLM baseline in
`canaries/mozilla-homepage-llm-baseline.json` with a mechanical homepage fetch.
The canary fails if the crawler misses any comparable readable
`www.mozilla.org/en-US/` link from the baseline. Extra mechanical links are
reported but do not fail the gate, because the baseline is a lower-bound sanity
check.

Suggested step-up sequence:

```sh
pnpm canary:llm-homepage
pnpm crawl --depth 1 --max-pages 1 --output out/level1.jsonl
pnpm crawl --depth 2 --max-pages 100 --concurrency 5 --output out/level2-canary.jsonl
pnpm crawl --depth 3 --max-pages 3000 --concurrency 10 --output out/links.jsonl
```
