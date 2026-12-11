import { xml } from './text.mjs';
import { regionPagePath } from '../../src/services/routing/regionRoutes.js';

export function buildCoreSitemap(siteUrl, includeIntel = true, regions = []) {
  const paths = ['/', ...(includeIntel ? ['/intel/'] : []), ...regions.map(({ code }) => regionPagePath(code))];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paths.map((path) => `  <url><loc>${xml(siteUrl + path)}</loc></url>`).join('\n')}
</urlset>
`;
}

export function buildRobots(siteUrl) {
  const rules = 'User-agent: *\nAllow: /\n';
  return siteUrl ? `${rules}\nSitemap: ${siteUrl}/sitemap.xml\n` : rules;
}

export function buildLlms(siteUrl, includeIntel = true, regions = []) {
  const intel = includeIntel
    ? `- [Intel Archive](${siteUrl}/intel/): archive collection progress, how archives are obtained, and links to their map locations.\n`
    : '';
  const regionLinks = regions.map(({ code, name }) =>
    `- [${name}](${siteUrl}${regionPagePath(code)}): the interactive map for this region.\n`).join('');
  return `# Open Endfield Map

> Open Endfield Map is an open-source interactive map for Arknights: Endfield.

The site is ${siteUrl}/.

## Indexable pages

- [Home](${siteUrl}/): the interactive map.
${intel}${regionLinks}
## Not indexed

- ${siteUrl}/layer/ is the 3D diorama preview. It is marked noindex.
- ${siteUrl}/me/ is the user center. It is marked noindex.
- ${siteUrl}/satellite/ is another view of the same map. It is marked noindex.
- Point share links are marked noindex. They are not listed here.
${regions.length ? '- Region and subregion share links are omitted. Subregion share cards canonicalize to their region page.\n' : ''}
`;
}
