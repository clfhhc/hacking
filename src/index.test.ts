import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";

import {
  crawlMozillaLinks,
  extractHrefValues,
  extractReadableEnUsLinks,
  type FetchPage,
  normalizeReadableEnUsUrl,
  runLlmHomepageCanary,
} from "./index.ts";

describe("extractHrefValues", () => {
  it("extracts quoted, single-quoted, bare, and entity-encoded hrefs", () => {
    expect(
      extractHrefValues(`
        <a href="/en-US/firefox/">Firefox</a>
        <a href='/en-US/about/'>About</a>
        <a class="link" href=/en-US/privacy/>Privacy</a>
        <a href="/en-US/?utm_source=home&amp;ref=nav">Home</a>
      `),
    ).toEqual([
      "/en-US/firefox/",
      "/en-US/about/",
      "/en-US/privacy/",
      "/en-US/?utm_source=home&ref=nav",
    ]);
  });
});

describe("normalizeReadableEnUsUrl", () => {
  const baseUrl = "https://www.mozilla.org/en-US/";

  it("keeps readable en-US pages on www.mozilla.org", () => {
    expect(normalizeReadableEnUsUrl("/en-US/firefox/#compare", baseUrl)).toBe(
      "https://www.mozilla.org/en-US/firefox/",
    );
    expect(normalizeReadableEnUsUrl("http://www.mozilla.org/en-US/about/", baseUrl)).toBe(
      "https://www.mozilla.org/en-US/about/",
    );
  });

  it("drops non-en-US, offsite, asset, download, and non-web links", () => {
    expect(normalizeReadableEnUsUrl("/fr/firefox/", baseUrl)).toBeNull();
    expect(normalizeReadableEnUsUrl("https://developer.mozilla.org/en-US/", baseUrl)).toBeNull();
    expect(normalizeReadableEnUsUrl("/en-US/firefox/new/download/", baseUrl)).toBeNull();
    expect(normalizeReadableEnUsUrl("/en-US/report.pdf", baseUrl)).toBeNull();
    expect(normalizeReadableEnUsUrl("mailto:press@mozilla.com", baseUrl)).toBeNull();
  });

  it("strips tracking query parameters but preserves meaningful query parameters", () => {
    expect(
      normalizeReadableEnUsUrl("/en-US/search/?q=firefox&utm_source=home&entrypoint=nav", baseUrl),
    ).toBe("https://www.mozilla.org/en-US/search/?q=firefox");
  });
});

describe("extractReadableEnUsLinks", () => {
  it("returns sorted unique crawlable links", () => {
    expect(
      extractReadableEnUsLinks(
        `
          <a href="/en-US/b/">B</a>
          <a href="/en-US/a/">A</a>
          <a href="/en-US/a/#fragment">A duplicate</a>
          <a href="/media/logo.svg">Asset</a>
        `,
        "https://www.mozilla.org/en-US/",
      ),
    ).toEqual(["https://www.mozilla.org/en-US/a/", "https://www.mozilla.org/en-US/b/"]);
  });
});

describe("crawlMozillaLinks", () => {
  it("treats the homepage as depth 1 and writes one JSONL record per fetched page", async () => {
    const outputPath = "tmp/test-links.jsonl";
    await mkdir(dirname(outputPath), { recursive: true });
    await rm(outputPath, { force: true });

    const pages = new Map<string, string>([
      [
        "https://www.mozilla.org/en-US/",
        `<a href="/en-US/firefox/">Firefox</a><a href="/en-US/about/">About</a>`,
      ],
      ["https://www.mozilla.org/en-US/about/", `<a href="/en-US/privacy/">Privacy</a>`],
      ["https://www.mozilla.org/en-US/firefox/", `<a href="/en-US/privacy/">Privacy</a>`],
      ["https://www.mozilla.org/en-US/privacy/", `<a href="/en-US/">Home</a>`],
    ]);

    const fetchPage: FetchPage = async (url) => ({
      finalUrl: url,
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: pages.get(url) ?? "",
    });

    const summary = await crawlMozillaLinks({
      outputPath,
      fetchPage,
      maxDepth: 3,
      concurrency: 2,
    });

    const records: Array<{ url: string; depth: number; links: string[] }> = (
      await readFile(outputPath, "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { url: string; depth: number; links: string[] });

    expect(summary.pagesFetched).toBe(4);
    expect(records.map((record) => [record.depth, record.url])).toEqual([
      [1, "https://www.mozilla.org/en-US/"],
      [2, "https://www.mozilla.org/en-US/about/"],
      [2, "https://www.mozilla.org/en-US/firefox/"],
      [3, "https://www.mozilla.org/en-US/privacy/"],
    ]);
    expect(records[0]?.links).toEqual([
      "https://www.mozilla.org/en-US/about/",
      "https://www.mozilla.org/en-US/firefox/",
    ]);
  });
});

describe("runLlmHomepageCanary", () => {
  it("passes when mechanical extraction covers every comparable LLM baseline link", async () => {
    const baselinePath = "tmp/llm-baseline-pass.json";
    const reportPath = "tmp/llm-canary-pass.json";
    await mkdir(dirname(baselinePath), { recursive: true });
    await rm(baselinePath, { force: true });
    await rm(reportPath, { force: true });

    await writeFile(
      baselinePath,
      JSON.stringify({
        source: "llm-chat",
        startUrl: "https://www.mozilla.org/en-US/",
        links: [
          "/en-US/about/",
          "https://www.mozilla.org/en-US/products/vpn/",
          "https://developer.mozilla.org/en-US/",
        ],
      }),
    );

    const fetchPage: FetchPage = async (url) => ({
      finalUrl: url,
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: `
        <a href="/en-US/about/">About</a>
        <a href="/en-US/products/vpn/">VPN</a>
        <a href="/en-US/careers/">Careers</a>
      `,
    });

    const report = await runLlmHomepageCanary({
      baselinePath,
      reportPath,
      fetchPage,
    });

    const persistedReport = JSON.parse(await readFile(reportPath, "utf8")) as typeof report;

    expect(report.passed).toBe(true);
    expect(report.missingFromMechanical).toEqual([]);
    expect(report.matchedLinks).toEqual([
      "https://www.mozilla.org/en-US/about/",
      "https://www.mozilla.org/en-US/products/vpn/",
    ]);
    expect(report.extraFromMechanical).toEqual(["https://www.mozilla.org/en-US/careers/"]);
    expect(report.baseline.ignoredLinks).toEqual(["https://developer.mozilla.org/en-US/"]);
    expect(persistedReport.passed).toBe(true);
  });

  it("fails when mechanical extraction misses a comparable LLM baseline link", async () => {
    const baselinePath = "tmp/llm-baseline-fail.json";
    const reportPath = "tmp/llm-canary-fail.json";
    await mkdir(dirname(baselinePath), { recursive: true });
    await rm(baselinePath, { force: true });
    await rm(reportPath, { force: true });

    await writeFile(
      baselinePath,
      JSON.stringify({
        source: "llm-chat",
        startUrl: "https://www.mozilla.org/en-US/",
        links: ["/en-US/about/", "/en-US/contact/"],
      }),
    );

    const fetchPage: FetchPage = async (url) => ({
      finalUrl: url,
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: `<a href="/en-US/about/">About</a>`,
    });

    const report = await runLlmHomepageCanary({
      baselinePath,
      reportPath,
      fetchPage,
    });

    expect(report.passed).toBe(false);
    expect(report.missingFromMechanical).toEqual(["https://www.mozilla.org/en-US/contact/"]);
    expect(report.failures).toContain(
      "Mechanical extraction missed 1 link(s) from the LLM baseline.",
    );
  });
});
