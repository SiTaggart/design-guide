import { isLlmsIndexFile, isStaticAsset } from "../crawl/links.ts";

export function sitemapLocs(xml: string): Array<string> {
  const locs: Array<string> = [];

  for (const match of xml.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi)) {
    const loc = match[1]?.trim();

    if (loc) {
      locs.push(loc);
    }
  }

  return locs;
}

export function robotsSitemaps(text: string): Array<string> {
  const urls: Array<string> = [];

  for (const line of text.split("\n")) {
    const match = /^\s*sitemap:\s*(\S+)/i.exec(line);
    const url = match?.[1];

    if (url) {
      urls.push(url);
    }
  }

  return urls;
}

export function isSitemapIndex(xml: string): boolean {
  return /<sitemapindex[\s>]/i.test(xml);
}

export function isSitemapFile(url: string): boolean {
  try {
    const path = new URL(url).pathname.toLowerCase();

    return path.endsWith(".xml") && path.includes("sitemap");
  } catch {
    return false;
  }
}

export function urlsToSeed(input: {
  admit: (url: string) => string | null;
  pageLinks: ReadonlyArray<string>;
  sitemapLocs: ReadonlyArray<string>;
  startUrl: string;
}): Array<string> {
  const seen = new Set<string>();
  const urls: Array<string> = [];

  const add = (value: string) => {
    const admitted = input.admit(value);

    if (
      !admitted ||
      seen.has(admitted) ||
      isSitemapFile(admitted) ||
      isLlmsIndexFile(admitted) ||
      isStaticAsset(admitted)
    ) {
      return;
    }

    seen.add(admitted);
    urls.push(admitted);
  };

  add(input.startUrl);

  for (const url of input.sitemapLocs) {
    add(url);
  }

  for (const url of input.pageLinks) {
    add(url);
  }

  return urls;
}

export type SitemapExpansion = {
  pages: Array<string>;
  sitemaps: Array<string>;
};

export function expandSitemap(
  body: string,
  admit: (url: string) => string | null,
): SitemapExpansion {
  if (isSitemapIndex(body)) {
    return { pages: [], sitemaps: sitemapLocs(body) };
  }

  const locs = sitemapLocs(body);

  if (locs.length === 0) {
    return { pages: [], sitemaps: robotsSitemaps(body) };
  }

  const sitemaps: Array<string> = [];
  const pages: Array<string> = [];

  for (const loc of locs) {
    if (isSitemapFile(loc)) {
      sitemaps.push(loc);
      continue;
    }

    const admitted = admit(loc);

    if (admitted) {
      pages.push(admitted);
    }
  }

  return { pages, sitemaps };
}
