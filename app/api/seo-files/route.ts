import { NextRequest } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { generateSitemap, generateRobots, generateLlmsTxt, generateLlmsFullTxt } from '../../../lib/seo-files'
import { fetchSiteConfigLite } from '../../../lib/site-config-fetch'

export const runtime = 'nodejs'

function getProjectPublicBaseUrl(projectSlug: string, customDomain?: string | null): string {
  const rootDomain = process.env.NEXT_PUBLIC_ROOT_DOMAIN ?? 'factulista.com'
  const rootProject = process.env.ROOT_DOMAIN_PROJECT ?? process.env.NEXT_PUBLIC_ROOT_DOMAIN_PROJECT ?? ''
  if (customDomain) return `https://${customDomain}`
  if (rootProject && projectSlug === rootProject) return `https://www.${rootDomain}`
  return `https://myweb.${rootDomain}/${projectSlug}`
}

// Handles myweb.factulista.com/{slug}/sitemap.xml and /robots.txt (staging)
// Also handles www.factulista.com/sitemap.xml and /robots.txt (root project via middleware rewrite)
export async function GET(req: NextRequest) {
  const slug = req.nextUrl.searchParams.get('slug')
  const file = req.nextUrl.searchParams.get('file')
  // Optional host override: when the real request came from www.factulista.com, the middleware
  // passes ?host=www.factulista.com so we can build the correct canonical base URL.
  const hostOverride = req.nextUrl.searchParams.get('host')

  if (!slug || (file !== 'sitemap.xml' && file !== 'robots.txt' && file !== 'llms.txt' && file !== 'llms-full.txt' && file !== 'favicon.ico')) {
    return new Response('Not found', { status: 404 })
  }

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )

  // Lite fetch (see lib/site-config-fetch.ts): favicon/robots/sitemap only need page
  // metadata; llms*.txt read each page's html (descriptions, H1s, body text). Never the
  // full ~13MB site_config — this route is hit by every browser/crawler (/favicon.ico).
  const needsHtml = file === 'llms.txt' || file === 'llms-full.txt'
  const project = await fetchSiteConfigLite(supabase, slug, needsHtml ? '*' : null)

  if (!project) return new Response('Not found', { status: 404 })

  const siteConfig = (project.site_config ?? {}) as Record<string, unknown>

  // Root-domain /favicon.ico: give Google (and browsers) a same-domain favicon location.
  // We 302-redirect to the project's configured favicon so it stays per-tenant and always current.
  if (file === 'favicon.ico') {
    const faviconUrl = typeof siteConfig.favicon_url === 'string' ? siteConfig.favicon_url : ''
    if (!faviconUrl) return new Response('Not found', { status: 404 })
    return new Response(null, {
      status: 302,
      headers: {
        Location: faviconUrl,
        'Cache-Control': 'public, max-age=3600, s-maxage=86400',
      },
    })
  }

  const pages = (siteConfig.pages as { slug: string; name: string; html?: string }[]) ?? []
  // Support both full {keyword} and compact {k} format
  const seoKeywords = ((siteConfig.keywords as Array<any>) ?? []).map((k: any) => k.keyword ?? k.k ?? '').filter(Boolean)

  // If the middleware passed a host override (e.g. www.factulista.com), use that directly;
  // otherwise derive the correct URL from domain config and env vars.
  const baseUrl = hostOverride
    ? `https://${hostOverride}`
    : getProjectPublicBaseUrl(slug, project.custom_domain as string | null)

  if (file === 'sitemap.xml') {
    // Fetch published blog posts + support articles to include in sitemap
    const { data: blogPosts } = await supabase
      .from('blog_posts')
      .select('slug, published_at, updated_at')
      .eq('project_id', project.id)
      .eq('status', 'published')
      .order('published_at', { ascending: false })
    const { data: supportArticles } = await supabase
      .from('support_articles')
      .select('slug, category, published_at')
      .eq('project_id', project.id)
      .eq('status', 'published')
      .order('published_at', { ascending: false })
    const xml = generateSitemap(pages, baseUrl, slug, blogPosts ?? [], supportArticles ?? [])
    return new Response(xml, {
      headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400' },
    })
  }

  if (file === 'llms.txt' || file === 'llms-full.txt') {
    const isFull = file === 'llms-full.txt'
    const { data: blogPosts } = await supabase
      .from('blog_posts')
      .select(isFull ? 'slug, title, published_at, seo_description, content_html' : 'slug, title, published_at, seo_description')
      .eq('project_id', project.id)
      .eq('status', 'published')
      .order('published_at', { ascending: false })
      .limit(isFull ? 30 : 20)
    const { data: supportArticles } = await supabase
      .from('support_articles')
      .select(isFull ? 'slug, title, category, published_at, seo_description, excerpt, content_html' : 'slug, title, category, published_at, seo_description, excerpt')
      .eq('project_id', project.id)
      .eq('status', 'published')
      .order('published_at', { ascending: false })
      .limit(isFull ? 30 : 20)
    const siteName = (siteConfig.siteName as string) || slug
    const siteDesc = (siteConfig.siteDescription as string) || undefined
    const llmsIntro = (siteConfig.llmsIntroduction as string) || undefined
    const llms = isFull
      ? generateLlmsFullTxt(pages, baseUrl, siteName, siteDesc, (blogPosts as any[]) ?? [], llmsIntro, (supportArticles as any[]) ?? [])
      : generateLlmsTxt(pages, baseUrl, siteName, siteDesc, (blogPosts as any[]) ?? [], llmsIntro, (supportArticles as any[]) ?? [])
    return new Response(llms, {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400' },
    })
  }

  const robots = generateRobots(baseUrl, pages)
  return new Response(robots, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400' },
  })
}
