import { createClient } from '@supabase/supabase-js'
import { filterMegaPagesForLive } from '../../../../../lib/live-mega-pages'
import { buildBlogPostPage, pickRelatedPosts, type Post, type InjectPoints } from '../../../../../lib/blog-serve'
import { buildBlogDsBlock, stripDesignSystemBlocks, type DesignSystem } from '../../../../../lib/design-system'
import { fetchSiteConfigLite } from '../../../../../lib/site-config-fetch'
import { resolvePublishedRedirect } from '../../../../../lib/preview'

export const runtime = 'nodejs'
// No 'force-dynamic': route is dynamic (params + DB) but the explicit Cache-Control
// (s-maxage + SWR) on the Response must be honored by the CDN for fast TTFB.

function getSupabase() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

function extractNav(html: string) { return html.match(/<nav[\s\S]*?<\/nav>/i)?.[0] ?? '' }
function extractFooter(html: string) {
  const m = [...html.matchAll(/<footer[\s\S]*?<\/footer>/gi)]
  return m.length > 0 ? m[m.length - 1][0] : ''
}
function extractStyles(html: string) { return (html.match(/<style[\s\S]*?<\/style>/gi) ?? []).join('\n') }

/**
 * Split a CSS string into critical (above-fold) and non-critical parts.
 * Critical = :root vars, resets, nav/footer/header rules.
 * Non-critical = everything else (hero, pricing, cards, sections…)
 * Returns { critical, deferred } where deferred is loaded async via JS.
 */
function splitCriticalCss(css: string): { critical: string; deferred: string } {
  // Parse CSS into rule blocks (simple split on closing brace)
  // Strategy: keep a rule if its selector mentions :root, *, html, body,
  // nav, footer, header, or CSS custom properties.
  // Use a two-pass approach on raw lines.
  const CRITICAL_PATTERNS = [
    /^:root\s*\{/, /^\*\s*[\{,]/, /^html\s*[\{,]/, /^body\s*[\{,]/,
    /nav/i, /footer/i, /\.header/i, /^header/i,
    /--[a-z]/, // CSS variables
    /^@/, // @keyframes, @media etc — keep them all (may contain nav rules)
    // Mobile drawer + its trigger — deferring these to window.load meant the
    // base (closed-state) rules landed AFTER the @media block that opens them
    // on narrow screens, silently overriding it and locking the hamburger to
    // display:none / the drawer to unopenable on every blog category page.
    /\.hamburger/i, /\.mobile-menu/i, /\.comp-nfd/i,
  ]

  // Collect contiguous rule blocks
  const lines = css.split('\n')
  const critical: string[] = []
  const deferred: string[] = []
  let depth = 0
  let blockLines: string[] = []
  let isCritical = false

  for (const line of lines) {
    const opens = (line.match(/\{/g) ?? []).length
    const closes = (line.match(/\}/g) ?? []).length

    if (depth === 0 && opens > 0) {
      // Start of a new rule block — classify it
      isCritical = CRITICAL_PATTERNS.some(p => p.test(line.trim()))
      blockLines = []
    }

    blockLines.push(line)
    depth += opens - closes

    if (depth <= 0) {
      depth = 0
      // Block complete
      ;(isCritical ? critical : deferred).push(...blockLines)
      blockLines = []
    }
  }
  // Leftover (malformed CSS)
  if (blockLines.length) critical.push(...blockLines)

  return { critical: critical.join('\n'), deferred: deferred.join('\n') }
}
function detectLang(context: Record<string, unknown>, homeHtml: string): string {
  if (typeof context.language === 'string' && context.language) return context.language
  const m = homeHtml.match(/<html[^>]+lang=["']([^"']+)["']/i)
  return m?.[1]?.slice(0, 2) ?? 'it'
}

// NOTE: this route handles `/preview/{slug}/blog/{X}` where X is treated as the POST slug.
// The param is named `category` to share the dynamic segment with the deeper
// `[category]/[postSlug]/route.ts` (Next.js requires identical param names at the same level).
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string; category: string }> }) {
  const { slug, category: postSlug } = await params
  const supabase = getSupabase()

  // Lite fetch: only the home page keeps its html (nav/footer/font fallbacks) — never
  // the full ~13MB site_config (see lib/site-config-fetch.ts).
  const project = await fetchSiteConfigLite(supabase, slug, 'home')

  if (!project) return new Response('Not found', { status: 404 })

  const config = (project.site_config ?? {}) as Record<string, unknown>
  const pages = (config.pages as Array<Record<string, unknown> & { slug: string; html: string }> | undefined) ?? []
  const context = (config.context ?? {}) as Record<string, unknown>
  const homePage = pages.find(p => p.slug === 'home')
  const lang = detectLang(context, homePage?.html ?? '')
  const siteNav = (typeof config.shared_nav_html === 'string' && config.shared_nav_html)
    ? config.shared_nav_html
    : (homePage ? extractNav(homePage.html) : '')
  const siteFooter = (typeof config.shared_footer_html === 'string' && config.shared_footer_html)
    ? config.shared_footer_html
    : (homePage ? extractFooter(homePage.html) : '')
  const sharedCss = typeof config.shared_css === 'string' ? config.shared_css : null
  const fontLinks = (homePage?.html ?? '').match(/<link[^>]*(googleapis\.com|gstatic\.com)[^>]*>/gi)?.join('\n') ?? ''

  // ── Design System: site_config.designSystem is the AUTHORITATIVE source ──
  // Generate the blog DS block DIRECTLY from designSystem (not by parsing the
  // shared_css cache) so the blog always matches the DS panel — no divergence.
  // Always strip the DS block out of baseCss so it isn't duplicated/conflicting.
  // Strip ALL DS blocks from baseCss (global) — shared_css may have accumulated
  // multiple stale blocks; if any leak into deferred CSS they override the
  // authoritative block by source order. baseCss must contain ZERO DS rules.
  const baseCss = sharedCss ? stripDesignSystemBlocks(sharedCss) : ''
  // Authoritative DS block: built directly from the designSystem object.
  const designSystem = config.designSystem as DesignSystem | undefined
  let dsBlock = ''
  if (designSystem) {
    dsBlock = buildBlogDsBlock(designSystem)
  } else if (sharedCss) {
    // Legacy fallback: no designSystem field — extract the FIRST block from shared_css
    const DS_START = '/* fact-design-system:start */'
    const DS_END   = '/* fact-design-system:end */'
    const dsStartIdx = sharedCss.indexOf(DS_START)
    const dsEndIdx   = sharedCss.indexOf(DS_END)
    if (dsStartIdx !== -1 && dsEndIdx !== -1) {
      const dsContent = sharedCss.slice(dsStartIdx, dsEndIdx + DS_END.length)
      const scopedOnly = dsContent.split('\n').filter(l => !l.trim().startsWith(':where(')).join('\n')
      dsBlock = `<style>${scopedOnly}</style>`
    }
  }
  // Split siteStyle into critical (nav/footer/:root) + deferred (rest)
  // Critical CSS is inlined → first paint shows styled nav+footer immediately
  // Deferred CSS is loaded async via JS → doesn't block Speed Index
  const rawSiteCss = baseCss || (homePage
    ? (homePage.html.match(/<style[\s\S]*?<\/style>/gi) ?? []).map((s: string) => s.replace(/<\/?style[^>]*>/gi, '')).join('\n')
    : '')
  const { critical: criticalCss, deferred: deferredCss } = splitCriticalCss(rawSiteCss)
  const deferredBlock = deferredCss.trim()
    ? `<script>window.addEventListener('load',function(){var s=document.createElement('style');s.textContent=${JSON.stringify(deferredCss)};document.head.appendChild(s)});</script>`
    : ''
  const siteStyle = `${fontLinks}\n<style>${criticalCss}</style>${deferredBlock}`

  const { data: post } = await supabase
    .from('blog_posts')
    .select('id, title, slug, excerpt, featured_image, published_at, updated_at, categories, tags, content_html, seo_title, seo_description, author')
    .eq('project_id', project.id)
    .eq('slug', postSlug)
    .eq('status', 'published')
    .single()

  if (!post) {
    // Renamed/removed posts: honour the user-managed 301s (SEO Optimizer → Strumenti)
    // so old /blog/<slug> URLs Google still knows don't end in a 404.
    const host = _req.headers.get('x-original-host')
    const target = host ? resolvePublishedRedirect([], config.redirects as Array<{ from: string; to: string }> | undefined, `blog/${postSlug}`, host) : null
    if (target) return Response.redirect(target, 301)
    return new Response('Post not found', { status: 404 })
  }

  // Related posts: manual picks (post.related_post_ids) → fallback by category. Up to 6.
  const { data: relCandidates } = await supabase
    .from('blog_posts')
    .select('id, title, slug, excerpt, featured_image, published_at, categories, tags')
    .eq('project_id', project.id)
    .eq('status', 'published')
    .order('published_at', { ascending: false })
    .limit(40)
  const relatedPosts = pickRelatedPosts(
    (relCandidates ?? []) as Post[],
    { id: post.id as string, categories: post.categories as string[] | undefined },
    (post as { related_post_ids?: string[] }).related_post_ids,
    3,
  )

  const sidebarBanner = (config.blog_sidebar_banner as { url: string; link: string } | undefined) ?? null
  const injectPoints = (config.inject_points as InjectPoints | undefined)
  const faviconUrl = typeof config.favicon_url === 'string' ? config.favicon_url : undefined
  const originalHost = _req.headers.get('x-original-host')
  const baseUrl = originalHost ? `https://${originalHost}` : `/preview/${slug}`
  const megaPages = await filterMegaPagesForLive(supabase, slug, _req, pages.filter(p => !!p.megaMenu).map(p => ({ slug: p.slug as string, name: p.name as string, menuLabel: p.menuLabel as string | undefined, megaMenuLabel: p.megaMenuLabel as string | undefined, megaMenuIcon: p.megaMenuIcon as string | undefined, megaMenu: p.megaMenu as string | undefined })))
  const html = buildBlogPostPage(post as Post, baseUrl, siteNav, siteFooter, siteStyle, lang, sidebarBanner, faviconUrl, injectPoints, dsBlock, megaPages, relatedPosts)
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, s-maxage=600, stale-while-revalidate=86400' } })
}
