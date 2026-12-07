/**
 * GET /api/youtube-meta?url=<youtube url or id>
 * Returns { ytId, title, description, uploadDate, isShort } for the Media library.
 * Only ever fetches youtube.com for a validated 11-char id (not an open proxy).
 * oEmbed gives the title; the watch page gives description + uploadDate (no API key).
 */
import { NextRequest, NextResponse } from 'next/server'
import { parseYouTubeId } from '../../../lib/youtube'

export const runtime = 'nodejs'

const decode = (s: string) => s
  .replace(/\\u0026/g, '&').replace(/\\n/g, '\n').replace(/\\"/g, '"')
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')

export async function GET(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get('url') || ''
  const ytId = parseYouTubeId(raw)
  if (!ytId) return NextResponse.json({ error: 'Link YouTube non valido' }, { status: 400 })
  const isShort = /\/shorts\//i.test(raw)

  let title = ''
  let description = ''
  let uploadDate = ''
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${ytId}`)}`, { cache: 'no-store' })
    if (r.status === 404 || r.status === 401) return NextResponse.json({ error: 'Video non trovato o privato' }, { status: 404 })
    if (r.ok) title = String((await r.json()).title || '')
  } catch { /* keep going */ }
  try {
    const r = await fetch(`https://www.youtube.com/watch?v=${ytId}&hl=es`, {
      cache: 'no-store',
      // EU servers get YouTube's cookie-consent interstitial without these cookies
      headers: { 'Accept-Language': 'es-ES,es;q=0.9', 'User-Agent': 'Mozilla/5.0 (compatible; FactulistaBuilder/1.0)', Cookie: 'CONSENT=YES+cb; SOCS=CAI' },
    })
    if (r.ok) {
      const html = (await r.text()).slice(0, 1_500_000)
      uploadDate = html.match(/<meta itemprop="uploadDate" content="([^"]+)"/)?.[1]
        || html.match(/"uploadDate":"([^"]+)"/)?.[1]
        || html.match(/"publishDate":"([^"]+)"/)?.[1] || ''
      description = decode(html.match(/<meta name="description" content="([^"]*)"/)?.[1]
        || html.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/)?.[1] || '')
      if (!title) title = decode(html.match(/<meta name="title" content="([^"]*)"/)?.[1] || '')
    }
  } catch { /* optional data */ }

  return NextResponse.json({ ytId, title, description: description.slice(0, 500), uploadDate, isShort })
}
