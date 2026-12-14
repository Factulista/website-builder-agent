/**
 * POST /api/internal/set-software-info  (x-internal-secret)
 * Body: { projectId, description?: string, featureList?: string[] }
 * Stored in site_config.software → SoftwareApplication JSON-LD (description, featureList).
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
  if (!projectId) return NextResponse.json({ error: 'projectId required' }, { status: 400 })
  const patches: Array<{ path: string[]; value: unknown }> = []
  if (typeof body?.description === 'string' && body.description.trim()) {
    patches.push({ path: ['software', 'description'], value: body.description.trim().slice(0, 500) })
  }
  if (Array.isArray(body?.featureList)) {
    const list = (body.featureList as unknown[]).map(v => String(v).trim()).filter(Boolean).slice(0, 30).map(v => v.slice(0, 120))
    patches.push({ path: ['software', 'featureList'], value: list })
  }
  if (patches.length === 0) return NextResponse.json({ error: 'description or featureList required' }, { status: 400 })
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!)
  const { error } = await patchSiteConfig(supabase, projectId, patches)
  if (error) return NextResponse.json({ error }, { status: 500 })
  return NextResponse.json({ message: 'software info updated', fields: patches.map(p => p.path[1]) })
}

// Re-render published snapshots so the new JSON-LD goes live.
export const POST = withSnapshotRegen(handlePOST)
