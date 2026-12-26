// The sitemap and robots.txt of a page published on its own domain. The page is one document (the tabs are #anchors),
// so the sitemap holds its front page only.
//   node scripts/sitemap.mjs <host> <out dir>
import { writeFileSync } from "node:fs";

const [host, out] = process.argv.slice(2);
const site = `https://${new URL(`https://${host}`).host}/`;
writeFileSync(`${out}/sitemap.xml`, `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${site}</loc></url>
</urlset>
`);
writeFileSync(`${out}/robots.txt`, `User-agent: *\nAllow: /\n\nSitemap: ${site}sitemap.xml\n`);
