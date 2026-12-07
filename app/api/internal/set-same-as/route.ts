/**
 * POST /api/internal/set-same-as  (x-internal-secret)
 * Body: { projectId, sameAs: string[] }  — official profile URLs (https only).
 * Stored in site_config.software.sameAs → Organization JSON-LD "sameAs" on every page.
 */
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { patchSiteConfig } from '../../../../lib/site-config-patch'
import { requireInternalSecret } from '../../../../lib/api-auth'
import { withSnapshotRegen } from '../../../../lib/published-snapshots'
export const runtime = 'nodejs'

async function handlePOST(req: NextRequest) {
  const authErr = requireInternalSecret(req)
  if (authErr) return authErr
  const body = await req.json().catch(() => null)
  const projectId = body?.projectId as string | undefined
  const sameAs = Array.isArray(body?.sameAs) ? (body.sameAs as unknown[]).map(String).filter(u => /^https:\/\/[^\s"<>]+$/.test(u)).slice(0, 20) : null
  if (!projectId || !sameAs) return NextResponse.json({ error: 'projectId and sameAs[] required' }, { status: 400 })
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
  const { error } = await patchSiteConfig(supabase, projectId, [{ path: ['software', 'sameAs'], value: sameAs }])
  if (error) return NextResponse.json({ error }, { status: 500 })
  return NextResponse.json({ message: `sameAs set (${sameAs.length})`, sameAs })
}

// Re-render published snapshots so the new JSON-LD goes live.
export const POST = withSnapshotRegen(handlePOST)
