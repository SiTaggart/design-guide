import type { Seed, SystemId } from "./types.ts";

const HARD_OUTS = [
  "https://spectrum.adobe.com",
  "https://spectrum.adobe.com/**",
  "https://www.spectrum.adobe.com",
  "https://www.spectrum.adobe.com/**",
  "https://carbondesignsystem.com",
  "https://carbondesignsystem.com/**",
  "https://www.carbondesignsystem.com",
  "https://www.carbondesignsystem.com/**",
];

export const SEEDS: ReadonlyArray<Seed> = [
  {
    excludePatterns: HARD_OUTS,
    id: "paste",
    source: "Paste",
    startUrl: "https://paste-dsys.com/",
  },
  {
    excludePatterns: [
      ...HARD_OUTS,
      "https://primer.style/view-components/lookbook/**",
      "https://primer.style/view-components/**/_*",
      "https://primer.style/view-components/**/_*/**",
      "https://primer.style/view-components/_*",
      "https://primer.style/view-components/_*/**",
      "https://primer.style/octicons/icon/**",
    ],
    id: "primer",
    source: "Primer",
    startUrl: "https://primer.style/",
  },
  {
    excludePatterns: HARD_OUTS,
    id: "uswds",
    includePatterns: ["https://designsystem.digital.gov/**"],
    source: "USWDS",
    startUrl: "https://designsystem.digital.gov/",
  },
  {
    excludePatterns: HARD_OUTS,
    id: "govuk",
    source: "GOV.UK Design System",
    startUrl: "https://design-system.service.gov.uk/",
  },
  {
    excludePatterns: HARD_OUTS,
    id: "nhs",
    source: "NHS service manual",
    startUrl: "https://service-manual.nhs.uk/",
  },
  {
    excludePatterns: HARD_OUTS,
    id: "antd",
    source: "Ant Design",
    startUrl: "https://ant.design/",
  },
  {
    excludePatterns: HARD_OUTS,
    fallbackStartUrl: "https://gitlab.com/gitlab-org/gitlab-services/design.gitlab.com",
    id: "gitlab-pajamas",
    source: "Pajamas",
    startUrl: "https://design.gitlab.com/",
  },
  // Archie sitemap 681.
  {
    excludePatterns: HARD_OUTS,
    id: "patternfly",
    source: "PatternFly",
    startUrl: "https://www.patternfly.org/",
  },
  // Archie sitemap 285.
  {
    excludePatterns: HARD_OUTS,
    id: "cloudscape",
    source: "Cloudscape",
    startUrl: "https://cloudscape.design/",
  },
  // No sitemap. Archie counted 114 hrefs under /docs.
  {
    excludePatterns: HARD_OUTS,
    id: "vanilla",
    source: "Vanilla Framework",
    startUrl: "https://vanillaframework.io/docs/",
  },
  // llms.txt crawl finished 1 page and 0 usable records. Browser Run did not follow the 282 markdown links. HTML overview + sitemap (383) is the working start.
  {
    excludePatterns: HARD_OUTS,
    id: "siemens-ix",
    includePatterns: ["https://ix.siemens.io/docs/**"],
    source: "Siemens iX",
    startUrl: "https://ix.siemens.io/docs/home/overview",
  },
  // Include /latest/*. Public sitemap has 393 URLs.
  {
    excludePatterns: HARD_OUTS,
    id: "backpack",
    includePatterns: ["https://www.skyscanner.design/latest/**"],
    source: "Backpack",
    startUrl: "https://www.skyscanner.design/latest/welcome-to-backpack-Mtf5OEo4",
  },
  // Sitemap is 79. A /components start finished 1 of 66 and swapped a stub. Start at / so source=all can use the sitemap. Product check is at least half the sitemap, and at least 40 when that half is under 50.
  {
    excludePatterns: HARD_OUTS,
    id: "garden",
    source: "Zendesk Garden",
    startUrl: "https://garden.zendesk.com/",
  },
  // Include */orange/docs/1.5/*. Exclude */docs/0.4/*.
  {
    excludePatterns: [...HARD_OUTS, "**/docs/0.4/**"],
    id: "ouds-web",
    includePatterns: [
      "https://web.unified-design-system.orange.com/orange/",
      "https://web.unified-design-system.orange.com/orange/**",
      "**/orange/docs/1.5/**",
    ],
    source: "OUDS Web",
    startUrl: "https://web.unified-design-system.orange.com/orange/",
  },
];

const BY_ID = new Map(SEEDS.map((seed) => [seed.id, seed]));

export function seedById(id: SystemId): Seed {
  const seed = BY_ID.get(id);

  if (!seed) {
    throw new Error(`unknown seed ${id}`);
  }

  return seed;
}
