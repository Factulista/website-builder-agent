/**
 * POST /api/internal/signed-upload  (x-internal-secret required)
 * Body: { projectId, filename }
 * Returns a one-time signed upload URL for {bucket}/{userId}/{projectId}/{filename}
 * (videos → public bucket project-videos, mp4/webm only, 20 MB; images → project-assets),
 * so large files (e.g. product videos) can be PUT straight to Supabase Storage,
 * bypassing Vercel's 4.5 MB request body limit. Also returns the public URL.
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireInternalSecret } from '../../../../lib/api-auth'

export const runtime = 'nodejs'

export async function POST(req: NextRequest) {
  const authErr = requireInternalSecret(req)
  if (authErr) return authErr

  const body = await req.json().catch(() => null)
  const projectId = body?.projectId as string | undefined
  const filename = String(body?.filename ?? '')
  if (!projectId) return NextResponse.json({ error: 'projectId required' }, { status: 400 })
  if (!/^[a-z0-9][a-z0-9._-]{0,80}\.(mp4|webm|jpg|jpeg|png|webp)$/i.test(filename)) {
    return NextResponse.json({ error: 'invalid filename' }, { status: 400 })
  }

  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
  const { data: project } = await supabase.from('projects').select('user_id').eq('id', projectId).single()
  if (!project) return NextResponse.json({ error: 'project not found' }, { status: 404 })

  // Videos live in their own public bucket (project-assets only accepts images).
  const isVideo = /\.(mp4|webm)$/i.test(filename)
  const bucket = isVideo ? 'project-videos' : 'project-assets'
  if (isVideo) {
    const { data: existing } = await supabase.storage.getBucket(bucket)
    if (!existing) {
      const { error: bErr } = await supabase.storage.createBucket(bucket, {
        public: true, allowedMimeTypes: ['video/mp4', 'video/webm'], fileSizeLimit: '20MB',
      })
      if (bErr) return NextResponse.json({ error: `bucket: ${bErr.message}` }, { status: 500 })
    }
  }
  const path = `${project.user_id}/${projectId}/${filename}`
  const { data, error } = await supabase.storage.from(bucket).createSignedUploadUrl(path, { upsert: true })
  if (error || !data) return NextResponse.json({ error: error?.message ?? 'sign failed' }, { status: 500 })
  const { data: pub } = supabase.storage.from(bucket).getPublicUrl(path)
  return NextResponse.json({ signedUrl: data.signedUrl, publicUrl: pub.publicUrl })
}
