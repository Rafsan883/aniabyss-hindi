import { Hono } from 'hono';
import { cors } from 'hono/cors';

import { getMedia } from './core/anilist.js';
import { mapAnimeIds } from './core/mapper.js';
import aniabyssHandler, { getEpisodes, getHindiCatalog } from './core/scraper.js';
import { mediaProxy, fetchMedia, readPlaylist, resolveHLS } from './core/media-proxy.js';
import { toWebVTT } from './core/subtitles.js';
import { withDeadline, withRequestBudget, providerFetch } from './core/network.js';
import { getAsync, setAsync, isFresh, mapTTL, WATCH_TTL, _CACHE_ENABLED, configureCache } from './core/smartcache.js';

const app = new Hono();
app.use('*', async (c, next) => {
  configureCache(c.env);
  const edge = typeof WebSocketPair !== 'undefined';
  await withRequestBudget(next, edge ? 40 : 150, edge ? c.executionCtx.waitUntil.bind(c.executionCtx) : undefined, c.req.raw.signal);
});

app.use('*', cors({
  origin: '*',
  allowHeaders: ['*'],
  allowMethods: ['GET', 'OPTIONS'],
}));

function json(c, data, status = 200) {
  c.header('Cache-Control', status >= 400 ? 'no-store' : 'public, max-age=300');
  return c.json(data, status);
}

const watchInflight = new Map();

async function cachedWatch(c, cacheKey, handlerFn) {
  const entry = await getAsync(cacheKey);
  if (entry && isFresh(entry)) return json(c, entry.data);

  if (watchInflight.has(cacheKey)) {
    await watchInflight.get(cacheKey).catch(() => {});
    const warm = await getAsync(cacheKey);
    if (warm && isFresh(warm)) return json(c, warm.data);
    const res = await handlerFn();
    c.header('Cache-Control', 'no-store');
    return new Response(res.body, res);
  }

  const promise = (async () => {
    const response = await handlerFn();
    if (response.status === 200) {
      try {
        const data = await response.clone().json();
        if (!data?.error) await setAsync(cacheKey, data, Math.min(WATCH_TTL, 5 * 60 * 1000));
      } catch {}
    }
    return response;
  })();

  watchInflight.set(cacheKey, promise);
  try {
    const res = await promise;
    c.header('Cache-Control', 'no-store');
    return new Response(res.body, res);
  } finally {
    watchInflight.delete(cacheKey);
  }
}

app.get('/catalog', async c => {
  try {
    return json(c, await getHindiCatalog({ query: c.req.query('q') || '', signal: c.req.raw.signal }));
  } catch (e) {
    return json(c, { error: e.message || 'Hindi catalog is unavailable' }, 502);
  }
});

app.get('/hindi', async c => {
  try {
    return json(c, await getHindiCatalog({ query: c.req.query('q') || '', signal: c.req.raw.signal }));
  } catch (e) {
    return json(c, { error: e.message || 'Hindi catalog is unavailable' }, 502);
  }
});

app.get('/metadata/:id{[0-9]+}', async c => {
  const id = Number(c.req.param('id'));
  const source = c.req.query('source') || 'anilist';
  if (!Number.isSafeInteger(id) || id <= 0 || !['anilist', 'mal'].includes(source)) return json(c, { error: 'Invalid metadata parameters' }, 400);
  try {
    const data = await withDeadline(async () => {
      let anilistId = id;
      if (source === 'mal') {
        const response = await providerFetch(`https://api.ani.zip/mappings?mal_id=${id}`);
        if (!response.ok) throw new Error('ID mapping unavailable');
        const mapping = await response.json();
        if (Number(mapping.mappings?.mal_id) !== id) throw new Error('ID mapping mismatch');
        anilistId = Number(mapping.mappings?.anilist_id);
        if (!Number.isSafeInteger(anilistId) || anilistId <= 0) throw new Error('AniList mapping unavailable');
      }
      const media = await getMedia(anilistId);
      if (source === 'mal' && Number(media.idMal) !== id) throw new Error('ID mapping mismatch');
      return {
        ...media, anilistId, isMAL: false, type: 'ANIME',
        genres: media.genres || [], tags: media.tags || [],
        coverImage: media.coverImage || { extraLarge: null, large: null, medium: null },
        characters: media.characters || { edges: [] },
        studios: media.studios || { nodes: [] },
        recommendations: media.recommendations || { nodes: [] },
        relations: media.relations || { edges: [] },
      };
    }, 6000);
    return json(c, data);
  } catch {
    return json(c, { error: 'Anime metadata is unavailable' }, 502);
  }
});

app.get('/map/:anilistId', async (c) => {
  const anilistId = c.req.param('anilistId');
  const cacheKey = `map:${anilistId}`;
  const entry = await getAsync(cacheKey);
  if (entry && isFresh(entry)) return json(c, entry.data);

  try {
    const [data, media] = await Promise.all([
      mapAnimeIds(anilistId),
      getMedia(anilistId).catch(() => null),
    ]);
    await setAsync(cacheKey, data, mapTTL(media?.status ?? 'RELEASING'));
    return json(c, data);
  } catch (e) {
    if (entry) return json(c, entry.data);
    return json(c, { error: e.message }, 500);
  }
});

async function handleEpisodesRoute(c) {
  const anilistId = c.req.param('anilistId');
  try {
    return json(c, await getEpisodes(parseInt(anilistId, 10), { signal: c.req.raw.signal }));
  } catch (e) {
    const msg = e?.message || 'Failed to load Hindi episodes';
    return json(c, { error: msg }, /No Hindi dubbing found/i.test(msg) ? 404 : 502);
  }
}

app.get('/episodes/:anilistId{[0-9]+}', handleEpisodesRoute);
app.get('/episodes/aniabyss/:anilistId{[0-9]+}', handleEpisodesRoute);

app.get('/watch/aniabyss/:id/:audio/:ep{aniabyss-[0-9]+}', async (c) => {
  const { id, audio, ep } = c.req.param();
  if (!['dub', 'hindi', 'hi'].includes(audio.toLowerCase())) {
    return json(c, { error: 'Only Hindi dubbing is supported (use dub or hindi)' }, 400);
  }
  const variant = c.req.query('fast') === 'true' ? ':fast' : '';
  return cachedWatch(c, `watch:aniabyss:${id}:hindi:${ep}${variant}`, () => aniabyssHandler.fetch(c.req.raw));
});

function normalizeAniabyss(rawRes) {
  const streams = [];
  if (Array.isArray(rawRes?.streams)) {
    for (const s of rawRes.streams) {
      if (!s?.url) continue;
      const isHls = s.type === 'hls' || s.url.includes('.m3u8');
      const isEmbed = s.type === 'embed';
      // Direct MKV/MP4 files are served to HTML5 <video> (type:'mp4') so Chromium/Android
      // solo playback and Watch2Gather native sync work cleanly; container format stays in s.format.
      const type = isHls ? 'hls' : isEmbed ? 'embed' : 'mp4';
      streams.push({ ...s, type, format: s.format || (isHls ? 'HLS' : 'MKV') });
    }
  }
  if (!streams.length) return null;
  const subtitles = Array.isArray(rawRes.subtitles)
    ? rawRes.subtitles
        .filter(s => s?.url || s?.file)
        .map(s => {
          const label = s.label || s.lang || 'English';
          const srclang = s.srclang || (/hindi/i.test(label) ? 'hi' : /english/i.test(label) ? 'en' : 'und');
          return { ...s, label, lang: label, srclang, url: s.url || s.file };
        })
    : [];
  return {
    streams,
    subtitles,
    intro: { start: 0, end: 0 },
    outro: { start: 0, end: 0 },
  };
}

async function tryProvider(provider, origin, signal) {
  const fakeReq = new Request(new URL(provider.path, origin), { method: 'GET', signal });
  const res = await provider.handler.fetch(fakeReq);
  if (!res.ok) { await res.body?.cancel(); return null; }
  const data = await res.json();
  return data?.error ? null : provider.normalize(data);
}

function playbackProviders(anilistId, ep, fast = false) {
  return [
    {
      name: 'aniabyss',
      handler: aniabyssHandler,
      path: `/watch/aniabyss/${anilistId}/hindi/aniabyss-${ep}${fast ? '?fast=true' : ''}`,
      normalize: normalizeAniabyss,
    },
  ];
}

app.get('/api/watch/:anilistId/:lang/:ep', async (c) => {
  const { anilistId, lang, ep } = c.req.param();
  const normalizedLang = lang.toLowerCase();
  if (!['sub', 'dub', 'hindi', 'hi'].includes(normalizedLang)) {
    return json(c, { error: 'Unsupported audio parameter', anilistId, episode: ep, audio: normalizedLang }, 404);
  }

  const origin = new URL(c.req.url).origin;
  const mode = c.req.query('mode');
  const fast = c.req.query('fast') === 'true';
  c.header('Cache-Control', 'no-store');
  c.header('X-Playback-Mode', mode === 'embed' ? 'embed' : 'native');
  c.header('X-Audio-Language', 'hindi');

  for (const provider of playbackProviders(anilistId, ep, fast)) {
    try {
      const normalized = await withDeadline(signal => tryProvider(provider, origin, signal), 20000, c.req.raw.signal);
      if (normalized?.streams.length) {
        if (mode === 'hls' && !normalized.streams.some(s => ['hls', 'mp4'].includes(s.type))) continue;
        for (const stream of normalized.streams) stream.url = new URL(stream.url, c.req.url).href;
        c.header('X-Provider', provider.name);
        return c.json({ [`ep_${ep}`]: normalized });
      }
    } catch { /* try next */ }
  }

  return c.json({ error: 'No Hindi dubbed streams found', anilistId, episode: ep, audio: 'hindi' }, 404);
});

app.get('/api/hls/:anilistId/:lang/:ep', async (c) => {
  const { anilistId, lang, ep } = c.req.param();
  if (!['dub', 'hindi', 'hi'].includes(lang.toLowerCase())) {
    return json(c, { error: 'Only Hindi dubbing is supported on aniabyss-hindi' }, 404);
  }
  const origin = new URL(c.req.url).origin;

  for (const provider of playbackProviders(anilistId, ep)) {
    try {
      const normalized = await tryProvider(provider, origin, c.req.raw.signal);
      if (!normalized?.streams.length) continue;
      for (const stream of normalized.streams.filter(s => s.type === 'hls' || s.url?.includes('.m3u8'))) {
        c.req.raw.signal.throwIfAborted();
        try {
          const result = await resolveHLS(new URL(stream.url, c.req.url).href, `${origin}/api/proxy`, stream.referer || '', c.env);
          result.headers.set('X-Provider', provider.name);
          return result;
        } catch { /* try next */ }
      }
    } catch { /* try next */ }
  }

  return json(c, { error: 'AniAbyss serves direct MKV/MP4 streams via /api/watch and /api/proxy rather than HLS playlists' }, 502);
});

app.get('/api/subtitles', async c => {
  try {
    const targetUrl = c.req.query('url');
    const explicitRef = c.req.query('referer');
    let targetRef;
    try { targetRef = `${new URL(targetUrl).origin}/`; } catch {}
    const candidateRefs = explicitRef ? [explicitRef] : [undefined, 'https://dl.aniabyss.xyz/', 'https://aniabyss.xyz/', ...(targetRef ? [targetRef] : [])];
    let response = null;
    for (const ref of candidateRefs) {
      const headers = { Accept: '*/*', 'User-Agent': 'Mozilla/5.0' };
      if (ref) {
        headers.Referer = ref;
        try { headers.Origin = new URL(ref).origin; } catch {}
      }
      const res = await fetchMedia(targetUrl, { headers }, c.env);
      if (res.ok) { response = res; break; }
      await res.body?.cancel();
      if (res.status !== 403 && res.status !== 401) break;
    }
    if (!response) return json(c, { error: 'Subtitles are unavailable' }, 502);
    return new Response(toWebVTT(await readPlaylist(response)), {
      headers: { 'Content-Type': 'text/vtt; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' },
    });
  } catch {
    return json(c, { error: 'Could not load subtitles' }, 502);
  }
});

app.get('/api/proxy', async (c) => {
  try {
    return await mediaProxy(c.req.raw, c.env);
  } catch (e) {
    return c.json({ error: e.message }, e instanceof TypeError || /allowed|blocked|Private/.test(e.message) ? 400 : 502);
  }
});

app.get('/', (c) => {
  return json(c, {
    name: 'aniabyss-hindi API (Hono Edition)',
    cache: _CACHE_ENABLED,
    providers: ['aniabyss'],
    language: 'hindi',
    routes: [
      '/catalog?q=',
      '/hindi?q=',
      '/metadata/:id?source=anilist|mal',
      '/map/:anilistId',
      '/episodes/:anilistId',
      '/episodes/aniabyss/:anilistId',
      '/watch/aniabyss/:id/dub|hindi/aniabyss-:ep',
      '/api/watch/:anilistId/dub|hindi/:ep',
      '/api/hls/:anilistId/dub|hindi/:ep',
      '/api/subtitles?url=',
      '/api/proxy?url=&referer=',
    ],
  });
});

export default app;
