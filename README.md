# aniabyss-hindi

Cloudflare Workers anime streaming API scraper for **Hindi-dubbed** anime from AniAbyss.

## Source
- Category: `https://aniabyss.xyz/category/hindi-dubbed`
- Show pages: `https://aniabyss.xyz/anime/<anilistId>` / `/anime/<slug>`
- Stream host: `https://dl.aniabyss.xyz/stream/<id>` (direct MKV/MP4 video)

## Endpoints
| Route | Description |
|-------|-------------|
| `GET /` | API info & routes |
| `GET /catalog?q=` | Hindi-dubbed catalog from `/category/hindi-dubbed` |
| `GET /hindi?q=` | Alias for `/catalog` |
| `GET /metadata/:id?source=anilist\|mal` | Anime metadata |
| `GET /map/:anilistId` | Cross-platform ID mappings |
| `GET /episodes/:anilistId` | Hindi-dubbed episode list (`episodes.sub` is always `[]`) |
| `GET /watch/aniabyss/:id/dub\|hindi/aniabyss-:ep` | Direct Hindi stream extraction (`sub` returns 400) |
| `GET /api/watch/:anilistId/dub\|hindi/:ep` | Unified playback endpoint (Hindi only; `sub` returns 404) |
| `GET /api/hls/:anilistId/dub\|hindi/:ep` | HLS playlist endpoint (returns 502 for direct MKV/MP4 sources) |
| `GET /api/subtitles?url=` | Subtitle converter (ASS/SRT→WebVTT) |
| `GET /api/proxy?url=&referer=` | Media CORS proxy with Range support |

## Setup & Usage
```bash
npm install
npm run lint     # syntax check
npm test         # unit tests
npm run scrape   # scrape category -> hindi-dubbed-catalog.json
npm run dev      # local Cloudflare Worker dev
npm run deploy   # deploy to Cloudflare Workers
```
