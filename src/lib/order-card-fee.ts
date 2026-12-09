// Taxa da maquininha descontada do lucro da OS (service_orders.card_fee_cents).
//
// PIX, dinheiro e transferência não têm taxa. Débito usa a taxa do débito e
// crédito a taxa da quantidade de parcelas (tenant_settings.card_fees).
// No pagamento misto, a taxa incide só sobre a parte paga no cartão.
//
// Vale a partir de 08/12/2026 (decisão do Felipe): OS mais antigas não mudam.
// profit_cents é coluna GENERATED que já subtrai card_fee_cents (migration 039).

import { cardFee, loadCardFees, type CardFees } from './card-fees'

/** 08/12/2026 00:00 em Aracaju (UTC-3). */
export const CARD_FEE_START = '2026-12-08T03:00:00.000Z'

/** Divisão do pagamento misto. Valores em centavos. */
export type PaymentDetails = {
  cash?:         number
  pix?:          number
  card?:         number
  transfer?:     number
  card_type?:    'credit' | 'debit'
  installments?: number
}

export const MIXED_PARTS = ['cash', 'pix', 'card', 'transfer'] as const

export function parsePaymentDetails(raw: unknown): PaymentDetails | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const cents = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined)
  const d: PaymentDetails = {
    cash: cents(r.cash), pix: cents(r.pix), card: cents(r.card), transfer: cents(r.transfer),
    card_type: r.card_type === 'credit' || r.card_type === 'debit' ? r.card_type : undefined,
    installments: typeof r.installments === 'number' && r.installments >= 1 ? Math.round(r.installments) : undefined,
  }
  return d
}

export const mixedSum = (d: PaymentDetails | null) =>
  d ? (d.cash ?? 0) + (d.pix ?? 0) + (d.card ?? 0) + (d.transfer ?? 0) : 0

type FeeOrder = {
  total_price_cents:    number | null
  payment_method:       string | null
  payment_installments: number | null
  payment_details?:     unknown
  paid_at?:             string | null
  received_at?:         string | null
  is_return?:           boolean | null
}

/** Taxa em centavos para a OS (0 = sem taxa ou antes de 08/12/2026). */
export function computeOrderCardFee(fees: CardFees | null, o: FeeOrder): number {
  if (!fees) return 0
  const ref = o.paid_at || o.received_at
  if (!ref || ref < CARD_FEE_START) return 0
  const total = o.total_price_cents ?? 0
  if (total <= 0 || o.is_return) return 0

  let kind: 'credit' | 'debit' | null = null
  let base = 0
  let inst: number | null = null
  if (o.payment_method === 'credit_card') { kind = 'credit'; base = total; inst = o.payment_installments }
  else if (o.payment_method === 'debit_card') { kind = 'debit'; base = total }
  else if (o.payment_method === 'mixed') {
    const d = parsePaymentDetails(o.payment_details)
    if (d?.card && d.card_type) { kind = d.card_type; base = Math.min(d.card, total); inst = d.installments ?? 1 }
  }
  if (!kind || base <= 0) return 0
  const f = cardFee(fees, kind, inst)
  return f ? Math.round((base * f.pct) / 100) : 0
}

/**
 * Recalcula e grava card_fee_cents da OS. Chamar depois de qualquer mudança
 * em valor, peças, forma de pagamento ou parcelas. Não falha se a coluna
 * ainda não existir (migration 039 pendente).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function syncOrderCardFee(sb: any, tenantId: string, orderId: string): Promise<number | null> {
  const { data: o, error } = await sb.from('service_orders').select('*').eq('id', orderId).eq('tenant_id', tenantId).maybeSingle()
  if (error || !o || !('card_fee_cents' in o)) return null
  const fee = computeOrderCardFee(await loadCardFees(sb, tenantId), o)
  if (fee !== (o.card_fee_cents ?? 0)) {
    const { error: upErr } = await sb.from('service_orders').update({ card_fee_cents: fee }).eq('id', orderId).eq('tenant_id', tenantId)
    if (upErr) { console.error('[syncOrderCardFee]', upErr.message); return null }
  }
  return fee
}
