import { getMedia } from './anilist.js';
import { providerFetch as fetch } from './network.js';
import { allowMediaUrl } from './media-proxy.js';
import { get as cacheGet, set as cacheSet, isFresh, SHOW_IDENTITY_TTL } from './smartcache.js';

export const ORIGIN = 'https://aniabyss.xyz';
export const CATEGORY_URL = `${ORIGIN}/category/hindi-dubbed`;
const ANIZIP = 'https://api.ani.zip/mappings';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const CATALOG_TTL = 15 * 60 * 1000;
const SHOW_TTL = 30 * 60 * 1000;

export function isHindiTag(value) {
  return /\b(hindi|hijdi)\b/i.test(String(value || ''));
}

export function unescapeNextRsc(html) {
  const chunks = [];
  const re = /self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    try { chunks.push(JSON.parse(`"${m[1]}"`)); } catch { chunks.push(m[1]); }
  }
  return chunks.join('\n');
}

export function extractJsonAt(text, startIdx) {
  if (startIdx < 0 || startIdx >= text.length) return null;
  const open = text[startIdx];
  if (open !== '[' && open !== '{') return null;
  const close = open === '[' ? ']' : '}';
  let depth = 0, inStr = false, esc = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === open) depth++;
    else if (ch === close && --depth === 0) return text.slice(startIdx, i + 1);
  }
  return null;
}

function extractNamedJson(text, key, openChar = '[') {
  const marker = `"${key}":${openChar}`;
  let pos = 0;
  while (true) {
    const idx = text.indexOf(marker, pos);
    if (idx < 0) return null;
    const raw = extractJsonAt(text, idx + marker.length - 1);
    if (raw) {
      try { return JSON.parse(raw); } catch { /* try next occurrence */ }
    }
    pos = idx + marker.length;
  }
}

function normalizeTitle(t) {
  if (!t || typeof t !== 'object') return { english: null, romaji: null, native: null, userPreferred: null };
  return {
    english: t.english || null,
    romaji: t.romaji || null,
    native: t.native || null,
    userPreferred: t.userPreferred || t.english || t.romaji || t.native || null,
  };
}

function cleanSlug(slug) {
  return String(slug || '').replace(/^\/anime\//, '').replace(/^\/+/, '').trim();
}

export function parseHindiCatalogHtml(html) {
  const marker = html.indexOf('initialAnimeList');
  let rawList = null;

  if (marker >= 0) {
    const pushStart = html.lastIndexOf('self.__next_f.push([1,"', marker);
    const pushEnd = html.indexOf('"])</script>', marker);
    if (pushStart >= 0 && pushEnd > pushStart) {
      try {
        const chunk = JSON.parse(html.slice(pushStart + 'self.__next_f.push([1,'.length, pushEnd + 1));
        const objIdx = chunk.indexOf('{"forcedType":"hindi-dubbed","initialAnimeList":[');
        if (objIdx >= 0 && chunk.endsWith('}]')) {
          rawList = JSON.parse(chunk.slice(objIdx, -1))?.initialAnimeList ?? null;
        }
        if (!Array.isArray(rawList)) rawList = extractNamedJson(chunk, 'initialAnimeList', '[');
      } catch { /* fall back to full RSC scan */ }
    }
  }

  if (!Array.isArray(rawList)) {
    const rsc = unescapeNextRsc(html);
    rawList = extractNamedJson(rsc, 'initialAnimeList', '[');
  }
  if (!Array.isArray(rawList)) throw new Error('Could not find initialAnimeList in AniAbyss Hindi category');

  const items = [];
  const seen = new Set();
  for (const row of rawList) {
    const anilistId = Number(row?.anilistId ?? row?.id);
    const slug = cleanSlug(row?.customSlug);
    if (!Number.isSafeInteger(anilistId) || anilistId <= 0 || !slug) continue;
    if (seen.has(anilistId)) continue;
    seen.add(anilistId);

    const dubType = String(row?.dubType || '').trim();
    const audioLanguages = String(row?.audioLanguages || '').trim();
    items.push({
      anilistId,
      slug,
      title: normalizeTitle(row.title),
      dubType: dubType || 'Hindi Dubbed',
      audioLanguages,
      format: row.format || null,
      episodes: Number(row.episodes) || null,
      status: row.status || null,
      averageScore: Number(row.averageScore) || null,
      coverImage: row.coverImage?.large || row.coverImage?.extraLarge || row.coverImage?.medium || null,
      url: `${ORIGIN}/anime/${slug}`,
    });
  }
  return items;
}

export function isHindiDownload(dl, showMeta, hasExplicitHindiInDownloads) {
  if (!dl || typeof dl !== 'object' || dl.isBatch) return false;
  if (!dl.streamUrl && !dl.directUrl) return false;

  const audio = String(dl.audio || '').trim();
  if (isHindiTag(audio)) return true;
  if (audio) return false;

  if (hasExplicitHindiInDownloads) return false;
  return Boolean(showMeta?.inHindiCategory || isHindiTag(showMeta?.dubType) || isHindiTag(showMeta?.audioLanguages));
}

function findShowMetaInRsc(rsc, fallbackAnilistId = null, fallbackSlug = null) {
  const dlIdx = rsc.indexOf('"downloads":[');
  const scope = dlIdx >= 0 ? rsc.slice(Math.max(0, dlIdx - 8000), dlIdx + 500) : rsc;
  const slugMatches = [...scope.matchAll(/"customSlug":"([^"]+)"/g)];
  const slug = cleanSlug(slugMatches.at(-1)?.[1] || fallbackSlug || '');
  const idMatches = [...scope.matchAll(/"anilistId":(\d+)/g)];
  const anilistId = Number(idMatches.at(-1)?.[1] || fallbackAnilistId || 0) || null;
  const dubType = [...scope.matchAll(/"dubType":"([^"]*)"/g)].at(-1)?.[1]?.trim() || '';
  const audioLanguages = [...scope.matchAll(/"audioLanguages":"([^"]*)"/g)].at(-1)?.[1]?.trim() || '';
  const titleObj = extractNamedJson(scope, 'title', '{');
  const title = normalizeTitle(titleObj);
  return { anilistId, slug, dubType, audioLanguages, title };
}

export function parseShowPageHtml(html, { expectedAnilistId = null, inHindiCategory = false, fallbackSlug = null } = {}) {
  const rsc = unescapeNextRsc(html);
  const downloads = extractNamedJson(rsc, 'downloads', '[');
  if (!Array.isArray(downloads)) return null;

  const meta = findShowMetaInRsc(rsc, expectedAnilistId, fallbackSlug);
  const showAnilistId = meta.anilistId || Number(downloads[0]?.anilistId) || null;
  if (expectedAnilistId && showAnilistId && Number(expectedAnilistId) !== showAnilistId) {
    throw new Error(`AniList ID mismatch on AniAbyss: expected ${expectedAnilistId}, got ${showAnilistId}`);
  }

  const nonBatch = downloads.filter(d => d && !d.isBatch);
  const hasExplicitHindi = nonBatch.some(d => isHindiTag(d.audio));
  const showIsHindi = Boolean(inHindiCategory || isHindiTag(meta.dubType) || isHindiTag(meta.audioLanguages) || hasExplicitHindi);
  if (!showIsHindi) return null;

  const hindiDownloads = nonBatch.filter(d => isHindiDownload(d, { ...meta, inHindiCategory }, hasExplicitHindi));
  return {
    anilistId: showAnilistId,
    slug: meta.slug,
    title: meta.title,
    dubType: meta.dubType,
    audioLanguages: meta.audioLanguages,
    downloads: hindiDownloads,
  };
}

export function extractWatchPageVideo(html) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  const videoMatch = html.match(/<video[^>]+src="([^"]+)"/i) || html.match(/<source[^>]+src="([^"]+)"/i);
  const videoUrl = videoMatch?.[1]?.trim() || null;
  const dlMatch = html.match(/href="(https?:\/\/dl\.aniabyss\.xyz\/dl\/[^"?]+(?:\?download=1)?)"/i);
  return { videoUrl, pageTitle, directUrl: dlMatch?.[1] || null };
}

export function titleContradictsHindi(pageTitle) {
  if (!pageTitle || isHindiTag(pageTitle)) return false;
  return /\[(english|eng|japanese|jpn|sub|subbed|tamil|telugu|malayalam|kannada)\]/i.test(pageTitle);
}

export function qualityRank(quality) {
  const q = String(quality || '').toLowerCase();
  if (q.includes('4k') || q.includes('2160')) return 4;
  if (q.includes('1080')) return 3;
  if (q.includes('720')) return 2;
  if (q.includes('480')) return 1;
  if (q.includes('360')) return 0;
  return -1;
}

async function fetchHtml(url, { headers = {}, signal, timeout = 12000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timeout fetching ${url}`)), timeout);
  try {
    const mergedSignal = AbortSignal.any([controller.signal, signal].filter(Boolean));
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*', Referer: `${ORIGIN}/`, ...headers },
      signal: mergedSignal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    return { html: await res.text(), url: res.url };
  } finally {
    clearTimeout(timer);
  }
}

async function getExternalJSON(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json,*/*' }, signal: AbortSignal.timeout(6000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.json();
}

export async function getHindiCatalog({ query = '', signal } = {}) {
  const cacheKey = 'aniabyss:hindi-catalog';
  let items = cacheGet(cacheKey)?.data;
  if (!items) {
    const { html } = await fetchHtml(CATEGORY_URL, { signal, timeout: 15000 });
    items = parseHindiCatalogHtml(html);
    cacheSet(cacheKey, items, CATALOG_TTL);
  }

  const q = String(query || '').trim().toLowerCase();
  const filtered = q
    ? items.filter(it => [it.title.english, it.title.romaji, it.title.native, it.slug].some(v => v && v.toLowerCase().includes(q)))
    : items;

  return {
    total: filtered.length,
    source: 'aniabyss',
    language: 'hindi',
    categoryUrl: CATEGORY_URL,
    items: filtered,
  };
}

async function fetchShowData(anilistId, ctx = {}) {
  const id = Number(anilistId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Invalid AniList ID: ${anilistId}`);

  const cacheKey = `aniabyss:show:${id}`;
  const cached = cacheGet(cacheKey);
  if (isFresh(cached)) return cached.data;

  // Use an already-warm catalog cache if available, without forcing a 1.9 MB category fetch on cold Worker requests
  const warmCatalog = cacheGet('aniabyss:hindi-catalog')?.data;
  const catalogMatch = Array.isArray(warmCatalog) ? warmCatalog.find(it => it.anilistId === id) : null;
  const targetUrl = catalogMatch ? `${ORIGIN}/anime/${catalogMatch.slug}` : `${ORIGIN}/anime/${id}`;

  const { html, url: finalUrl } = await fetchHtml(targetUrl, { signal: ctx.signal, timeout: 15000 });
  const slugFromUrl = cleanSlug(new URL(finalUrl).pathname);
  const parsed = parseShowPageHtml(html, {
    expectedAnilistId: id,
    inHindiCategory: Boolean(catalogMatch),
    fallbackSlug: catalogMatch?.slug || slugFromUrl,
  });

  if (!parsed || !parsed.downloads.length) {
    throw new Error(`No Hindi dubbing found on AniAbyss for AniList ID: ${id}`);
  }

  cacheSet(cacheKey, parsed, SHOW_TTL);
  return parsed;
}

export async function getEpisodes(anilistId, ctx = {}) {
  const id = Number(anilistId);
  const [show, media, anizipRes] = await Promise.all([
    fetchShowData(id, ctx),
    ctx.media ? Promise.resolve(ctx.media) : getMedia(id).catch(() => null),
    ctx.anizip ? Promise.resolve(ctx.anizip) : getExternalJSON(`${ANIZIP}?anilist_id=${id}`).catch(() => null),
  ]);

  const byEpisode = new Map();
  for (const dl of show.downloads) {
    const num = Number(dl.episodeNumber);
    if (!Number.isFinite(num) || num <= 0) continue;
    if (!byEpisode.has(num)) byEpisode.set(num, []);
    byEpisode.get(num).push(dl);
  }

  const dub = [];
  for (const [num, items] of [...byEpisode.entries()].sort((a, b) => a[0] - b[0])) {
    const sorted = [...items].sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));
    const azEp = anizipRes?.episodes?.[String(num)] ?? {};
    dub.push({
      id: `watch/aniabyss/${id}/dub/aniabyss-${num}`,
      number: num,
      title: azEp.title?.en || (show.title?.english && items.length && sorted[0]?.seasonNumber && byEpisode.size === 1 ? show.title.english : `Episode ${num}`),
      duration: null,
      filler: false,
      uncensored: false,
      description: azEp.overview || azEp.summary || null,
      image: azEp.image || null,
      airDate: azEp.airDate || azEp.airdate || null,
      audio: 'hindi',
      audioLabel: sorted[0]?.audio || show.audioLanguages || show.dubType || 'Hindi Dubbed',
      qualities: [...new Set(sorted.map(d => d.quality).filter(Boolean))],
    });
  }

  if (!dub.length) throw new Error(`No Hindi dubbed episodes found for AniList ID: ${id}`);

  return {
    meta: {
      title: show.title?.english || show.title?.romaji || media?.title?.english || media?.title?.romaji || show.slug,
      slug: show.slug,
      anilistId: id,
      malId: media?.idMal || null,
      dubType: show.dubType || 'Hindi Dubbed',
      audioLanguages: show.audioLanguages || 'Hindi',
      source: 'aniabyss',
      language: 'hindi',
    },
    episodes: { sub: [], dub },
  };
}

async function resolveDownloadStream(dl, signal) {
  const watchUrl = dl.streamUrl;
  const directUrl = dl.directUrl || null;
  let videoUrl = null;
  let pageTitle = '';

  if (watchUrl) {
    const { html } = await fetchHtml(watchUrl, { headers: { Referer: `${ORIGIN}/` }, signal, timeout: 10000 });
    const parsed = extractWatchPageVideo(html);
    videoUrl = parsed.videoUrl;
    pageTitle = parsed.pageTitle;
    if (!dl.audio && titleContradictsHindi(pageTitle)) return null;
  }

  if (!videoUrl && watchUrl) {
    const m = watchUrl.match(/\/watch\/([a-zA-Z0-9_-]+)/);
    if (m) videoUrl = `${new URL(watchUrl).origin}/stream/${m[1]}`;
  }
  if (!videoUrl) return null;

  allowMediaUrl(videoUrl);
  const fmt = String(dl.format || 'MKV').toUpperCase();
  const type = fmt === 'MP4' ? 'mp4' : fmt === 'HLS' || videoUrl.includes('.m3u8') ? 'hls' : 'mkv';
  const watchOrigin = watchUrl ? new URL(watchUrl).origin : 'https://dl.aniabyss.xyz';

  return {
    stream: {
      url: videoUrl,
      type,
      server: dl.mirrorName ? `${dl.mirrorName}${dl.quality ? ` (${dl.quality})` : ''}` : (dl.quality || 'AniAbyss'),
      quality: dl.quality || null,
      format: fmt,
      fileSize: dl.fileSize || null,
      audio: dl.audio || 'Hindi Dubbed',
      embedUrl: watchUrl || null,
      directUrl,
      referer: `${watchOrigin}/`,
      priority: Math.max(1, qualityRank(dl.quality) + 2),
      isActive: false,
    },
    download: directUrl ? { url: directUrl, label: [dl.mirrorName, dl.quality, dl.fileSize, dl.audio || 'Hindi'].filter(Boolean).join(' • ') } : null,
  };
}

export async function handleWatch(anilistId, audio, epNum, ctx = {}) {
  const lang = String(audio || '').toLowerCase();
  if (!['dub', 'hindi', 'hi'].includes(lang)) {
    return jsonResponse({ error: 'Only Hindi dubbing is supported (use dub or hindi)' }, 400);
  }

  const id = Number(anilistId);
  const [show, media] = await Promise.all([
    fetchShowData(id, ctx),
    ctx.media ? Promise.resolve(ctx.media) : getMedia(id).catch(() => null),
  ]);

  const matching = show.downloads
    .filter(d => Number(d.episodeNumber) === epNum)
    .sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));

  if (!matching.length) {
    return jsonResponse({ error: `Episode ${epNum} (Hindi) not found for AniList ID: ${id}` }, 404);
  }

  const targets = ctx.fast ? matching.slice(0, 1) : matching.slice(0, 6);
  const resolved = await Promise.allSettled(targets.map(dl => resolveDownloadStream(dl, ctx.signal)));

  const streams = [];
  const downloads = [];
  const seenUrls = new Set();
  for (const r of resolved) {
    if (r.status !== 'fulfilled' || !r.value) continue;
    if (!seenUrls.has(r.value.stream.url)) {
      seenUrls.add(r.value.stream.url);
      streams.push(r.value.stream);
    }
    if (r.value.download) downloads.push(r.value.download);
  }

  if (!streams.length) {
    return jsonResponse({ error: `No playable Hindi stream resolved for episode ${epNum}` }, 404);
  }
  streams[0].isActive = true;

  return jsonResponse({
    anilistId: id,
    malId: media?.idMal || null,
    episode: epNum,
    audio: 'hindi',
    dubType: show.dubType || 'Hindi Dubbed',
    audioLanguages: show.audioLanguages || 'Hindi',
    streams,
    subtitles: [],
    downloads,
    headers: { 'User-Agent': UA, Referer: streams[0].referer },
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,OPTIONS', 'Access-Control-Allow-Headers': '*' } });
    }
    try {
      if (path === '/catalog' || path === '/hindi') {
        return jsonResponse(await getHindiCatalog({ query: url.searchParams.get('q') || '', signal: request.signal }));
      }
      let m = path.match(/^\/watch\/aniabyss\/(\d+)\/(sub|dub|hindi|hi)\/aniabyss-(\d+)\/?$/i);
      if (m) return await handleWatch(m[1], m[2], parseInt(m[3], 10), { fast: url.searchParams.get('fast') === 'true', signal: request.signal });
      m = path.match(/^\/episodes\/aniabyss\/(\d+)\/?$/i);
      if (m) return jsonResponse(await getEpisodes(parseInt(m[1], 10), { signal: request.signal }));
      return jsonResponse({ error: 'Not found' }, 404);
    } catch (e) {
      const msg = e?.message || 'Provider request failed';
      return jsonResponse({ error: msg }, /No Hindi dubbing found|Invalid AniList ID/i.test(msg) ? 404 : 502);
    }
  },
};
