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
