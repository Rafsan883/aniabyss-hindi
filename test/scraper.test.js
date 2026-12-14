import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isHindiTag,
  parseHindiCatalogHtml,
  parseShowPageHtml,
  extractWatchPageVideo,
  titleContradictsHindi,
  qualityRank,
} from '../src/core/scraper.js';
import { validateMediaURL } from '../src/core/media-proxy.js';
import app from '../src/index.js';

function wrapRsc(payload) {
  return `<script>self.__next_f.push([1,${JSON.stringify(payload)}])</script>`;
}

test('isHindiTag recognizes Hindi variants and AniAbyss Hijdi typo while rejecting non-Hindi', () => {
  assert.equal(isHindiTag('Hindi Dubbed'), true);
  assert.equal(isHindiTag('Hindi, Japanese'), true);
  assert.equal(isHindiTag('Japanese, Hijdi'), true);
  assert.equal(isHindiTag('English Dub'), false);
  assert.equal(isHindiTag('Japanese'), false);
});

test('parseHindiCatalogHtml extracts Hindi catalog entries with AniList IDs', () => {
  const html = wrapRsc('5:["$","$L16",null,' + JSON.stringify({
    forcedType: 'hindi-dubbed',
    initialAnimeList: [
      {
        anilistId: 113415,
        customSlug: 'jujutsu-kaisen',
        title: { english: 'JUJUTSU KAISEN', romaji: 'Jujutsu Kaisen' },
        dubType: 'Hindi Dubbed',
        audioLanguages: 'Hindi, Japanese',
        format: 'TV',
        episodes: 24,
        coverImage: { large: 'https://example.com/jjk.jpg' },
      },
      {
        anilistId: 113415,
        customSlug: 'jujutsu-kaisen',
        title: { english: 'Duplicate' },
      },
      {
        anilistId: 0,
        customSlug: 'invalid',
      },
    ],
  }) + ']');

  const items = parseHindiCatalogHtml(html);
  assert.equal(items.length, 1);
  assert.equal(items[0].anilistId, 113415);
  assert.equal(items[0].slug, 'jujutsu-kaisen');
  assert.equal(items[0].url, 'https://aniabyss.xyz/anime/jujutsu-kaisen');
});

test('parseShowPageHtml keeps only non-batch Hindi downloads and rejects non-Hindi shows', () => {
  const mixedShowHtml = wrapRsc(JSON.stringify({
    anilistId: 113415,
    customSlug: 'jujutsu-kaisen',
    dubType: 'Hindi Dubbed',
    audioLanguages: 'Hindi, Japanese',
    title: { english: 'JUJUTSU KAISEN' },
    downloads: [
      { episodeNumber: 1, audio: 'Hindi Dub', quality: '1080p FHD', isBatch: false, streamUrl: 'https://dl.aniabyss.xyz/watch/a1' },
      { episodeNumber: 1, audio: 'English Dub', quality: '1080p FHD', isBatch: false, streamUrl: 'https://dl.aniabyss.xyz/watch/a2' },
      { episodeNumber: 1, audio: 'Hindi Dub', quality: '1080p FHD', isBatch: true, streamUrl: 'https://dl.aniabyss.xyz/watch/batch' },
    ],
  }));

  const parsed = parseShowPageHtml(mixedShowHtml, { expectedAnilistId: 113415 });
  assert.equal(parsed.downloads.length, 1);
  assert.equal(parsed.downloads[0].streamUrl, 'https://dl.aniabyss.xyz/watch/a1');

  const nonHindiHtml = wrapRsc(JSON.stringify({
    anilistId: 1,
    customSlug: 'cowboy-bebop',
    dubType: '',
    audioLanguages: 'Japanese',
    title: { english: 'Cowboy Bebop' },
    downloads: [
      { episodeNumber: 1, audio: 'Japanese', quality: '1080p', isBatch: false, streamUrl: 'https://dl.aniabyss.xyz/watch/cb1' },
    ],
  }));
  assert.equal(parseShowPageHtml(nonHindiHtml, { expectedAnilistId: 1 }), null);
});

test('parseShowPageHtml accepts empty download audio only when show metadata is Hindi-dubbed and no explicit Hindi label exists', () => {
  const movieHtml = wrapRsc(JSON.stringify({
    anilistId: 171627,
    customSlug: 'chainsaw-man-the-movie-reze-arc',
    dubType: 'Hindi Dubbed',
    audioLanguages: 'Hindi, Japanese',
    title: { english: 'Chainsaw Man – The Movie: Reze Arc' },
    downloads: [
      { episodeNumber: 1, audio: '', quality: '1080p FHD', isBatch: false, streamUrl: 'https://dl.aniabyss.xyz/watch/cm1' },
    ],
  }));
  const parsed = parseShowPageHtml(movieHtml, { expectedAnilistId: 171627 });
  assert.equal(parsed.downloads.length, 1);
});

test('extractWatchPageVideo and titleContradictsHindi validate watch page media and language', () => {
  const watchHtml = `
    <html><head><title>[AniAbyss] JUJUTSU KAISEN [Ep 01] [Hindi] [2160p].mkv — AniAbyss Player</title></head>
    <body><video id="mainVideo" src="https://dl.aniabyss.xyz/stream/abc123"></video></body></html>
  `;
  const extracted = extractWatchPageVideo(watchHtml);
  assert.equal(extracted.videoUrl, 'https://dl.aniabyss.xyz/stream/abc123');
  assert.equal(titleContradictsHindi(extracted.pageTitle), false);
  assert.equal(titleContradictsHindi('[AniAbyss] Show [Ep 01] [English] [1080p].mkv'), true);
  assert.ok(qualityRank('4K UHD') > qualityRank('1080p FHD'));
  assert.ok(qualityRank('1080p FHD') > qualityRank('720p HD'));
});

test('validateMediaURL blocks private addresses even when PROXY_ALLOWED_HOSTS is empty and allows public CDNs', () => {
  assert.throws(() => validateMediaURL('http://127.0.0.1/video.mp4', ''), /Only public HTTP/);
  assert.throws(() => validateMediaURL('http://192.168.1.5/video.mp4', ''), /Only public HTTP/);
  assert.equal(validateMediaURL('https://dl.aniabyss.xyz/stream/abc', '').hostname, 'dl.aniabyss.xyz');
});

test('/api/proxy rejects private network URLs with 400 and supports CORS', async () => {
  const res = await app.fetch(new Request('http://localhost/api/proxy?url=http://127.0.0.1/test.mkv'), {
    PROXY_ALLOWED_HOSTS: '',
  });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});
