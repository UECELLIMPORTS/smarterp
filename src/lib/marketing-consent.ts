/**
 * Preferência de marketing do cliente (LGPD).
 *
 * Só vale para mensagens promocionais (aniversário e reativação). Avisos do
 * serviço e da compra continuam saindo.
 * Colunas em customers: marketing_opt_in_at, marketing_opt_out_at, marketing_consent_source.
 */

export const PROMO_TYPES = ['birthday_month', 'birthday_day', 'inactive_customer'] as const

export const WHATSAPP_OPT_OUT_LINE = '_Não quer receber ofertas? Responda SAIR._'

export function isPromoType(type: string): boolean {
  return (PROMO_TYPES as readonly string[]).includes(type)
}

/** true = o cliente pediu para não receber ofertas. */
export async function hasMarketingOptOut(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  customerId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('customers')
    .select('marketing_opt_out_at')
    .eq('id', customerId)
    .maybeSingle()
  if (error) {
    // Coluna ainda não criada (migration 060): ninguém tem recusa registrada
    if (error.code === '42703') return false
    console.error('[hasMarketingOptOut]', error.message)
    return true // na dúvida, não envia promoção
  }
  return !!data?.marketing_opt_out_at
}

/** Grava a última escolha do cliente. Devolve false se não conseguiu gravar. */
export async function saveMarketingChoice(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  p: { tenantId: string; customerId: string; optIn: boolean; source: string },
): Promise<boolean> {
  const at = new Date().toISOString()
  const { error } = await db
    .from('customers')
    .update(p.optIn
      ? { marketing_opt_in_at: at, marketing_opt_out_at: null, marketing_consent_source: p.source }
      : { marketing_opt_out_at: at, marketing_consent_source: p.source })
    .eq('id', p.customerId)
    .eq('tenant_id', p.tenantId)
  if (error) console.error('[saveMarketingChoice]', error.message)
  return !error
}
