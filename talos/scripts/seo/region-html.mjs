import { html } from './text.mjs';

export function writeRegionHead(shell, { title, description, pageUrl, imageUrl, canonicalUrl, noindex }) {
  const names = new Set(['description', 'twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'twitter:image:alt']);
  if (noindex) names.add('robots');
  const meta = (attr, key, value) => `<meta ${attr}="${key}" content="${html(value)}">`;
  const tags = [
    `<title data-region-meta>${html(title)}</title>`,
    meta('name', 'description', description),
    meta('property', 'og:title', title),
    meta('property', 'og:description', description),
    meta('property', 'og:url', pageUrl),
    meta('name', 'twitter:title', title),
    meta('name', 'twitter:description', description),
    meta('name', 'twitter:card', imageUrl ? 'summary_large_image' : 'summary'),
  ];
  if (noindex) tags.push(meta('name', 'robots', 'noindex, follow'));
  if (imageUrl) tags.push(
    meta('property', 'og:image', imageUrl),
    meta('property', 'og:image:width', '1200'),
    meta('property', 'og:image:height', '630'),
    meta('name', 'twitter:image', imageUrl),
  );
  if (canonicalUrl) tags.push(`<link rel="canonical" href="${html(canonicalUrl)}">`);

  return shell.replace(/<head\b[^>]*>[\s\S]*?<\/head>/i, (head) => {
    let updated = head.replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '');
    updated = updated.replace(/<meta\b[^>]*>/gi, (tag) => {
      const name = tag.match(/\sname=["']([^"']+)["']/i)?.[1]?.toLowerCase();
      const property = tag.match(/\sproperty=["']([^"']+)["']/i)?.[1]?.toLowerCase();
      return names.has(name) || ['og:title', 'og:description', 'og:url'].includes(property)
        || property?.startsWith('og:image') ? '' : tag;
    });
    if (canonicalUrl) updated = updated.replace(/<link\b[^>]*\srel=(["'])canonical\1[^>]*>/gi, '');
    return updated.replace(/<\/head>/i, () => `${tags.join('\n')}\n</head>`);
  });
}
