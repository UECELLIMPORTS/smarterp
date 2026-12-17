'use server'

import { requireAuth } from '@/lib/supabase/server'
import { getTenantId } from '@/lib/tenant'
import { saveMarketingChoice } from '@/lib/marketing-consent'

/** unset = nunca foi perguntado */
export type MarketingPreference = 'unset' | 'in' | 'out'

export async function getMarketingPreference(customerId: string): Promise<{ value: MarketingPreference; at: string | null }> {
  const { supabase, user } = await requireAuth()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('customers')
    .select('marketing_opt_in_at, marketing_opt_out_at')
    .eq('id', customerId)
    .eq('tenant_id', getTenantId(user))
    .maybeSingle()
  if (data?.marketing_opt_out_at) return { value: 'out', at: data.marketing_opt_out_at }
  if (data?.marketing_opt_in_at)  return { value: 'in',  at: data.marketing_opt_in_at }
  return { value: 'unset', at: null }
}

export async function setMarketingPreference(customerId: string, value: 'in' | 'out'): Promise<{ ok: boolean }> {
  const { supabase, user } = await requireAuth()
  const ok = await saveMarketingChoice(supabase, {
    tenantId: getTenantId(user), customerId, optIn: value === 'in', source: 'cadastro_gestao_smart',
  })
  return { ok }
}
