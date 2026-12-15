/**
 * Internal (x-internal-secret) text fixes on blog posts.
 * GET  ?projectId=&slug=      → { id, title, excerpt, seo_title, seo_description, content_html }
 * POST { projectId, slug, replacements: [{ from, to }] }
 *      → exact-string replacements in title / excerpt / seo_title / seo_description / content_html.
 *      Optional: featured_image (https URL) and status ('draft' | 'published'); a managed 301
 *      for /blog/<slug> only applies once the post is no longer published.
 * Blog pages render live from blog_posts, so the change is public at once (CDN ≤10 min).
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireInternalSecret } from '../../../../lib/api-auth'

export const runtime = 'nodejs'

const FIELDS = ['title', 'excerpt', 'seo_title', 'seo_description', 'content_html'] as const
const EXTRA = ['featured_image', 'status'] as const

function sb() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
}

async function load(projectId: string, slug: string) {
  return sb().from('blog_posts').select(`id, ${[...FIELDS, ...EXTRA].join(', ')}`).eq('project_id', projectId).eq('slug', slug).maybeSingle()
}

export async function GET(req: NextRequest) {
  const authErr = requireInternalSecret(req)
  if (authErr) return authErr
  const projectId = req.nextUrl.searchParams.get('projectId') ?? ''
  const slug = req.nextUrl.searchParams.get('slug') ?? ''
  const { data, error } = await load(projectId, slug)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: 'not found' }, { status: 404 })
  return NextResponse.json(data)
}

export async function POST(req: NextRequest) {
  const authErr = requireInternalSecret(req)
  if (authErr) return authErr
  const body = await req.json().catch(() => null)
  const projectId = String(body?.projectId ?? '')
  const slug = String(body?.slug ?? '')
  const replacements = (body?.replacements ?? []) as Array<{ from: string; to: string }>
  const extra: Record<string, string> = {}
  if (body?.featured_image !== undefined) {
    if (typeof body.featured_image !== 'string' || !/^https:\/\/\S+$/.test(body.featured_image)) return NextResponse.json({ error: 'invalid featured_image' }, { status: 400 })
    extra.featured_image = body.featured_image
  }
  if (body?.status !== undefined) {
    if (body.status !== 'draft' && body.status !== 'published') return NextResponse.json({ error: 'invalid status' }, { status: 400 })
    extra.status = body.status
  }
  if (!projectId || !slug || (!replacements.length && !Object.keys(extra).length)) return NextResponse.json({ error: 'projectId, slug and replacements, featured_image or status required' }, { status: 400 })

  const { data, error } = await load(projectId, slug)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: 'not found' }, { status: 404 })

  const row = data as unknown as Record<string, string | null> & { id: string }
  const update: Record<string, string> = { ...extra }
  const applied: Record<string, number> = {}
  for (const f of FIELDS) {
    let v = row[f]
    if (typeof v !== 'string') continue
    let changed = false
    for (const r of replacements) {
      if (!r.from || typeof r.to !== 'string') continue
      const n = v.split(r.from).length - 1
      if (n > 0) { v = v.split(r.from).join(r.to); applied[r.from] = (applied[r.from] ?? 0) + n; changed = true }
    }
    if (changed) update[f] = v
  }
  const missing = replacements.filter(r => !applied[r.from]).map(r => r.from)
  if (!Object.keys(update).length) return NextResponse.json({ message: 'no matches', missing })
  const { error: upErr } = await sb().from('blog_posts').update({ ...update, updated_at: new Date().toISOString() }).eq('id', row.id)
  if (upErr) return NextResponse.json({ error: upErr.message }, { status: 500 })
  return NextResponse.json({ message: 'updated', fields: Object.keys(update), applied, missing })
}
