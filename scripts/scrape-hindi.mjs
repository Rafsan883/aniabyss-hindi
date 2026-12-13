import { writeFile } from 'node:fs/promises';
import { getHindiCatalog } from '../src/core/scraper.js';

const query = process.argv[2] || '';
const outPath = new URL('../hindi-dubbed-catalog.json', import.meta.url);
const result = await getHindiCatalog({ query });
const payload = {
  scrapedAt: new Date().toISOString(),
  ...result,
};
await writeFile(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
console.log(`Scraped ${payload.total} Hindi-dubbed anime from ${payload.categoryUrl} -> ${outPath.pathname}`);
