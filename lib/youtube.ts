/**
 * YouTube "click-to-play" embeds for blog posts.
 *
 * Stored in content_html as a plain <figure> (thumbnail + link to YouTube + caption) —
 * no iframe, no YouTube JS. The page loads only a lazy thumbnail; the real player
 * (youtube-nocookie) is swapped in on click by YT_FACADE_SCRIPT. Without JS the
 * thumbnail stays a normal link to the video.
 */

export type YouTubeVideoMeta = {
  ytId: string
  title?: string
  caption?: string
  description?: string
  uploadDate?: string // ISO date, for VideoObject structured data
  isShort?: boolean
}

const ID_RE = /^[A-Za-z0-9_-]{11}$/

/** Extracts the 11-char video id from any common YouTube URL (watch, youtu.be, shorts, embed, live). */
export function parseYouTubeId(input: string): string | null {
  const s = (input || '').trim()
  if (ID_RE.test(s)) return s
  let u: URL
  try { u = new URL(s.startsWith('http') ? s : `https://${s}`) } catch { return null }
  const host = u.hostname.replace(/^www\.|^m\./, '')
  let id: string | null = null
  if (host === 'youtu.be') id = u.pathname.split('/')[1] || null
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host === 'music.youtube.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v')
    else {
      const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/)
      id = m ? m[1] : null
    }
  }
  return id && ID_RE.test(id) ? id : null
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function youTubeThumb(id: string): string {
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
}

/** HTML inserted into the article. Inline styles keep it right in the editor iframe too. */
export function buildYouTubeEmbedHtml(v: YouTubeVideoMeta): string {
  const id = v.ytId
  const title = (v.title || 'Vídeo').trim()
  const ratio = v.isShort ? '9 / 16' : '16 / 9'
  const maxW = v.isShort ? 'max-width:360px;' : ''
  const data = [
    `data-yt-id="${id}"`,
    `data-yt-title="${esc(title)}"`,
    v.description ? `data-yt-desc="${esc(v.description.slice(0, 500))}"` : '',
    v.uploadDate ? `data-yt-upload="${esc(v.uploadDate)}"` : '',
    v.isShort ? 'data-yt-short="1"' : '',
  ].filter(Boolean).join(' ')
  const caption = v.caption?.trim()
    ? `<figcaption style="font-size:0.85rem;color:#666;margin-top:6px;text-align:center">${esc(v.caption.trim())}</figcaption>`
    : ''
  return `<figure class="yt-video" ${data} style="margin:1.5rem auto;${maxW}">` +
    `<a class="yt-video-link" href="https://www.youtube.com/watch?v=${id}" target="_blank" rel="noopener" aria-label="Reproducir vídeo: ${esc(title)}" ` +
    `style="display:block;position:relative;aspect-ratio:${ratio};border-radius:10px;overflow:hidden;background:#000">` +
    `<img src="${youTubeThumb(id)}" alt="${esc(title)}" loading="lazy" decoding="async" width="480" height="360" style="position:absolute;top:0;left:0;width:100% !important;height:100% !important;max-width:none !important;object-fit:cover;display:block;margin:0 !important;border-radius:0 !important">` +
    `<span class="yt-play" aria-hidden="true" style="position:absolute;left:50%;top:50%;width:68px;height:48px;margin:-24px 0 0 -34px;border-radius:14px;background:rgba(220,0,0,.92);display:flex;align-items:center;justify-content:center">` +
    `<span style="width:0;height:0;border-left:18px solid #fff;border-top:11px solid transparent;border-bottom:11px solid transparent;margin-left:4px"></span></span>` +
    `</a>${caption}</figure>`
}

/** Tiny click handler (event delegation). Skipped inside the builder editor (contenteditable). */
export const YT_FACADE_SCRIPT = `<script>(function(){document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a.yt-video-link');if(!a)return;if(a.closest('[contenteditable="true"],[contenteditable=""]'))return;var f=a.closest('figure.yt-video');var id=f&&f.getAttribute('data-yt-id');if(!id||!/^[A-Za-z0-9_-]{11}$/.test(id))return;e.preventDefault();var i=document.createElement('iframe');i.src='https://www.youtube-nocookie.com/embed/'+id+'?autoplay=1&rel=0&playsinline=1';i.title=f.getAttribute('data-yt-title')||'YouTube';i.allow='accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';i.allowFullscreen=true;i.setAttribute('style','position:absolute;inset:0;width:100%;height:100%;border:0');a.removeAttribute('href');a.innerHTML='';a.appendChild(i);},false);})();</script>`

/** VideoObject JSON-LD for every embed in the content (Google video rich results). */
export function buildVideoJsonLd(contentHtml: string, pageUrl: string): string {
  const out: Record<string, unknown>[] = []
  const seen = new Set<string>()
  const re = /<figure\b[^>]*\bdata-yt-id="([A-Za-z0-9_-]{11})"[^>]*>/gi
  const attr = (tag: string, name: string) => {
    const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`, 'i'))
    return m ? m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : ''
  }
  let m: RegExpExecArray | null
  while ((m = re.exec(contentHtml))) {
    const id = m[1]
    if (seen.has(id)) continue
    seen.add(id)
    const tag = m[0]
    const name = attr(tag, 'data-yt-title') || 'Vídeo'
    const upload = attr(tag, 'data-yt-upload')
    out.push({
      '@context': 'https://schema.org',
      '@type': 'VideoObject',
      name,
      description: attr(tag, 'data-yt-desc') || name,
      thumbnailUrl: [youTubeThumb(id)],
      ...(upload ? { uploadDate: upload } : {}),
      embedUrl: `https://www.youtube.com/embed/${id}`,
      url: pageUrl,
    })
  }
  return out.map(o => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`).join('\n')
}
