import fs from 'node:fs/promises';
import path from 'node:path';
import { hashSignature } from './state.mjs';
import {
  SEO_STATE_VERSION, buildTarget, defaultLocale, langKey, htmlLang, IMAGE_WIDTH, IMAGE_HEIGHT,
  SITE_NAME, siteUrl, workerPreviewFile, workerPreviewFormat,
} from './config.mjs';
import { writeRegionHead } from './region-html.mjs';

// Format qualifiers in prose only. Official names, artwork and the image
// cache keys retain the original game punctuation.
const descriptionFor = (point) => point.description.replace(/·([^·。》]+)/g, '（$1）');

export async function buildHtmlSignature(point, shellDigest) {
  return hashSignature({
    version: SEO_STATE_VERSION,
    kind: 'html',
    target: buildTarget,
    locale: defaultLocale,
    langKey,
    htmlLang,
    title: point.documentTitle,
    description: descriptionFor(point),
    canonicalUrl: point.canonicalUrl,
    ogImageUrl: point.ogImageUrl,
    shellDigest,
    robots: 'noindex, follow',
  });
}

export function buildPointHtml(point, shell) {
  const description = descriptionFor(point);
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: point.documentTitle,
    description,
    url: point.canonicalUrl,
    image: {
      '@type': 'ImageObject',
      url: point.ogImageUrl,
      width: IMAGE_WIDTH,
      height: IMAGE_HEIGHT,
    },
    isPartOf: {
      '@type': 'WebSite',
      name: SITE_NAME,
      url: siteUrl,
    },
  };
  // The router consumes the token from the original path, including comment
  // and image parameters. Start the same app here without another navigation.
  const page = writeRegionHead(shell, {
    title: point.documentTitle, description,
    pageUrl: point.canonicalUrl, canonicalUrl: point.canonicalUrl,
    imageUrl: point.ogImageUrl, noindex: true,
  });
  const structured = JSON.stringify(jsonLd).replace(/</g, '\\u003c');
  return page.replace(/<\/head>/i, () => `<script type="application/ld+json">${structured}</script></head>`);
}

function previewData(points) {
  return Object.fromEntries(points.map((point) => [point.token, {
    title: point.documentTitle,
    description: descriptionFor(point),
  }]));
}

function previewTs(points) {
  const mapObject = previewData(points);
  return `export type SeoPointPreview = {
  title: string;
  description: string;
};

export const SEO_POINT_PREVIEWS: Record<string, SeoPointPreview> = ${JSON.stringify(mapObject, null, 2)} as const;
`;
}

export async function writePreviewFile(points) {
  await fs.mkdir(path.dirname(workerPreviewFile), { recursive: true });
  if (workerPreviewFormat === 'json') {
    await fs.writeFile(workerPreviewFile, `${JSON.stringify(previewData(points), null, 2)}\n`);
    return;
  }
  await fs.writeFile(workerPreviewFile, previewTs(points));
}
