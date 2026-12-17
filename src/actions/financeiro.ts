'use server'

import { syncOrderCardFee } from '@/lib/order-card-fee'
import { after } from 'next/server'
import { requireAuth } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getTenantId } from '@/lib/tenant'
import { revalidatePath } from 'next/cache'
import { resolveActiveStoreId } from '@/lib/active-store'
import type { MetaAttribution } from '@/actions/meta-ads'
import { sendPurchaseConversion } from '@/actions/meta-ads'

// ── Helper: busca cost_cents atual dos produtos/peças pra snapshot em sale_items
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchCostMap(supabase: any, productIds: (string | null)[]): Promise<Map<string, number>> {
  const ids = productIds.filter((id): id is string => !!id)
  const costMap = new Map<string, number>()
  if (ids.length === 0) return costMap

  const [prodRes, partRes] = await Promise.all([
    supabase.from('products').select('id, cost_cents').in('id', ids),
    supabase.from('parts_catalog').select('id, cost_cents').in('id', ids),
  ])
  for (const p of (prodRes.data ?? []) as { id: string; cost_cents: number }[]) costMap.set(p.id, p.cost_cents ?? 0)
  for (const p of (partRes.data ?? []) as { id: string; cost_cents: number }[]) costMap.set(p.id, p.cost_cents ?? 0)
  return costMap
}

// ── Recalcular snapshot de custo de uma venda específica ────────────────────
// Atualiza sale_items.cost_snapshot_cents pegando o cost_cents ATUAL do produto.
// Usado quando o lojista cadastra/corrige o custo DEPOIS da venda — sem isso,
// o lucro fica congelado no valor errado de quando a venda foi feita.
//
// Bonus: se o item NÃO tem product_id (foi cadastrado como "Manual" no PDV),
// tenta vincular automaticamente pelo nome (match exato case-insensitive).
// Se só 1 produto bater, vincula + atualiza snapshot. Se 0 ou múltiplos,
// pula esse item e retorna no campo `unlinked`.
export async function recalcSaleCost(saleId: string): Promise<{ updated: number; linked: number; unlinked: number }> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any

  // 1) Pega TODOS os items da venda (com e sem product_id)
  const { data: items, error: itemsErr } = await sb
    .from('sale_items')
    .select('id, product_id, name, sales!inner(tenant_id)')
    .eq('sale_id', saleId)
    .eq('sales.tenant_id', tenantId)

  if (itemsErr) throw new Error(itemsErr.message)
  type ItemRow = { id: string; product_id: string | null; name: string }
  const rows = (items ?? []) as ItemRow[]
  if (rows.length === 0) return { updated: 0, linked: 0, unlinked: 0 }

  // 2) Pra items sem product_id, tenta achar pelo nome (1 match exato).
  const orphanRows = rows.filter(r => !r.product_id)
  const linkedIds = new Map<string, string>()  // sale_item.id → product.id
  if (orphanRows.length > 0) {
    const orphanNames = Array.from(new Set(orphanRows.map(r => r.name.trim())))
    // Busca por igualdade exata (case-insensitive) usando ilike sem wildcard
    const matches = await Promise.all(
      orphanNames.map(async n => {
        const { data } = await sb
          .from('products')
          .select('id, name')
          .eq('tenant_id', tenantId)
          .ilike('name', n)
          .limit(2)
        return { name: n, products: (data ?? []) as { id: string; name: string }[] }
      }),
    )
    const nameToProduct = new Map<string, string>()
    for (const m of matches) {
      if (m.products.length === 1) nameToProduct.set(m.name.toLowerCase(), m.products[0].id)
    }
    for (const r of orphanRows) {
      const pid = nameToProduct.get(r.name.trim().toLowerCase())
      if (pid) linkedIds.set(r.id, pid)
    }
  }

  // 3) Pega cost_cents atual dos produtos envolvidos (já vinculados + recém-linkados).
  const productIds = Array.from(new Set([
    ...rows.filter(r => r.product_id).map(r => r.product_id as string),
    ...Array.from(linkedIds.values()),
  ]))
  const costMap = await fetchCostMap(supabase, productIds)

  // 4) Atualiza cada item.
  let updated = 0
  let linked  = 0
  let unlinked = 0
  for (const r of rows) {
    let pid = r.product_id
    const newPid = linkedIds.get(r.id)
    const patch: { cost_snapshot_cents?: number; product_id?: string } = {}
    if (newPid && !pid) {
      patch.product_id = newPid
      pid = newPid
      linked++
    } else if (!pid) {
      unlinked++
      continue
    }
    const cost = costMap.get(pid as string) ?? 0
    patch.cost_snapshot_cents = cost
    const { error } = await sb
      .from('sale_items')
      .update(patch)
      .eq('id', r.id)
    if (!error) updated++
  }

  revalidatePath('/financeiro')
  revalidatePath('/relatorios')
  revalidatePath('/erp-clientes')
  revalidatePath('/erp-clientes/diagnostico-lucro')

  return { updated, linked, unlinked }
}

// ── Cancel ERP sale + restore stock ──────────────────────────────────────────

export async function cancelSale(saleId: string): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  // Fetch sale items with product_id to restore stock
  const { data: items } = await supabase
    .from('sale_items')
    .select('product_id, quantity')
    .eq('sale_id', saleId)

  const { error } = await supabase
    .from('sales')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', saleId)
    .eq('tenant_id', tenantId)

  if (error) throw new Error(error.message)

  // Restaura estoque via stock_movement 'entrada' (a trigger incrementa stock_qty)
  const entries = (items ?? []).filter(i => i.product_id).map(item => ({
    tenant_id:  tenantId,
    product_id: item.product_id as string,
    type:       'entrada',
    quantity:   item.quantity,
    origin:     `sale-cancel:${saleId}`,
    notes:      `Cancelamento da venda #${saleId.slice(0, 8)}`,
  }))
  if (entries.length > 0) {
    await supabase.from('stock_movements').insert(entries)
  }

  revalidatePath('/financeiro')
  revalidatePath('/estoque')
}

// ── Reactivate ERP sale + decrement stock ─────────────────────────────────────

export async function reactivateSale(saleId: string): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  const { data: items } = await supabase
    .from('sale_items')
    .select('product_id, quantity')
    .eq('sale_id', saleId)

  const { error } = await supabase
    .from('sales')
    .update({ status: 'completed', updated_at: new Date().toISOString() })
    .eq('id', saleId)
    .eq('tenant_id', tenantId)

  if (error) throw new Error(error.message)

  // Reativação → saída de estoque via stock_movement
  const exits = (items ?? []).filter(i => i.product_id).map(item => ({
    tenant_id:  tenantId,
    product_id: item.product_id as string,
    type:       'saida',
    quantity:   item.quantity,
    origin:     `sale-reactivate:${saleId}`,
    notes:      `Reativação da venda #${saleId.slice(0, 8)}`,
  }))
  if (exits.length > 0) {
    await supabase.from('stock_movements').insert(exits)
  }

  revalidatePath('/financeiro')
  revalidatePath('/estoque')
}

// ── Update CheckSmart OS payment method ──────────────────────────────────────

export async function updateServiceOrderPayment(orderId: string, paymentMethod: string, installments?: number | null): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  if (paymentMethod === 'credit_card' && !(installments && installments >= 1)) {
    throw new Error('Cartão de crédito: informe em quantas parcelas o cliente pagou.')
  }

  const { error } = await supabase
    .from('service_orders')
    .update({
      payment_method: paymentMethod,
      payment_installments: paymentMethod === 'credit_card' ? Math.min(24, Math.floor(installments!)) : null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', orderId)
    .eq('tenant_id', tenantId)

  if (error) throw new Error(error.message)
  await syncOrderCardFee(supabase, tenantId, orderId)
  revalidatePath('/financeiro')
}

// ── Editar OS (versão "Opção B") ────────────────────────────────────────────
// Permite alterar cliente, data, valor de serviço, desconto, pagamento.
// NÃO mexe em peças (order_parts) — pra isso o usuário deve usar o CheckSmart.
// Espelha as Server Actions updateOrder + updateOrderFinancials do CheckSmart.

export type EditServiceOrderInput = {
  customer_id?:         string | null
  received_at?:         string         // ISO string da data de recebimento
  delivered_at?:        string         // ISO string da data de entrega (só OS entregue)
  service_price_cents?: number
  discount_cents?:      number
  payment_method?:      string | null
  payment_installments?: number | null
  paid_at?:             string | null  // ISO ou null pra "não pago"
}

export async function updateServiceOrder(orderId: string, input: EditServiceOrderInput): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  // Confirma posse + status (não permite editar OS cancelada — igual CheckSmart)
  const { data: order, error: fetchErr } = await supabase
    .from('service_orders')
    .select('id, status')
    .eq('id', orderId)
    .eq('tenant_id', tenantId)
    .single()

  if (fetchErr || !order) throw new Error('Ordem de serviço não encontrada.')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const patch: Record<string, any> = { updated_at: new Date().toISOString() }
  // service_orders.customer_id é NOT NULL — só atualiza se veio um valor real
  if (input.customer_id          !== undefined && input.customer_id !== null) {
    patch.customer_id = input.customer_id
  }
  if (input.received_at          !== undefined) patch.received_at          = input.received_at
  if (input.delivered_at !== undefined && order.status === 'delivered') patch.delivered_at = input.delivered_at
  if (input.service_price_cents  !== undefined) patch.service_price_cents  = Math.max(0, Math.round(input.service_price_cents))
  if (input.discount_cents       !== undefined) patch.discount_cents       = Math.max(0, Math.round(input.discount_cents))
  if (input.payment_method       !== undefined) patch.payment_method       = input.payment_method
  if (input.payment_method === 'credit_card' && !(input.payment_installments && input.payment_installments >= 1)) {
    throw new Error('Cartão de crédito: informe em quantas parcelas o cliente pagou.')
  }
  if (input.payment_method !== undefined && input.payment_method !== 'credit_card' && input.payment_method !== 'mixed') {
    patch.payment_installments = null
  } else if (input.payment_installments !== undefined) {
    patch.payment_installments = input.payment_installments
  }
  if (input.paid_at              !== undefined) patch.paid_at              = input.paid_at

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const { error } = await sb
    .from('service_orders')
    .update(patch)
    .eq('id', orderId)
    .eq('tenant_id', tenantId)

  if (error) throw new Error(error.message)
  await syncOrderCardFee(supabase, tenantId, orderId)
  revalidatePath('/financeiro')
  revalidatePath('/analytics/canais')
  revalidatePath('/erp-clientes')
}

// ── Listar peças de uma OS (read-only — pra exibir no modal) ─────────────────

export type OrderPartView = {
  id:                     string
  name:                   string
  quantity:               number
  unitCostCents:          number
  unitSalePriceCents:     number
  totalSaleCents:         number   // qty × unitSalePrice
  supplier:               string | null
}

export async function getServiceOrderParts(orderId: string): Promise<OrderPartView[]> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  // Confirma posse via join com service_orders.tenant_id (RLS seguro)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const { data, error } = await sb
    .from('order_parts')
    .select('id, name, quantity, unit_cost_cents, unit_sale_price_cents, supplier, service_orders!inner(tenant_id)')
    .eq('order_id', orderId)
    .eq('service_orders.tenant_id', tenantId)
    .order('created_at', { ascending: true })

  if (error) throw new Error(error.message)

  type Row = { id: string; name: string; quantity: number; unit_cost_cents: number | null; unit_sale_price_cents: number | null; supplier: string | null }
  return ((data ?? []) as Row[]).map(r => ({
    id:                 r.id,
    name:               r.name,
    quantity:           r.quantity,
    unitCostCents:      r.unit_cost_cents ?? 0,
    unitSalePriceCents: r.unit_sale_price_cents ?? 0,
    totalSaleCents:     (r.unit_sale_price_cents ?? 0) * r.quantity,
    supplier:           r.supplier,
  }))
}

// ── Delete ERP sale (only when already cancelled) ────────────────────────────

export async function deleteSale(saleId: string): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  const { data: sale } = await supabase
    .from('sales')
    .select('status')
    .eq('id', saleId)
    .eq('tenant_id', tenantId)
    .single()

  if (!sale) throw new Error('Venda não encontrada.')
  if (sale.status !== 'cancelled') throw new Error('Cancele a venda antes de excluí-la.')

  await supabase.from('sale_items').delete().eq('sale_id', saleId)

  const { error } = await supabase
    .from('sales')
    .delete()
    .eq('id', saleId)
    .eq('tenant_id', tenantId)

  if (error) throw new Error(error.message)
  revalidatePath('/financeiro')
}

// ── Update cancelled ERP sale (full edit) ────────────────────────────────────

export type EditSaleInput = {
  customerId:    string | null
  items:         { productId: string | null; name: string; quantity: number; unitPriceCents: number }[]
  discountCents: number
  shippingCents?: number
  paymentMethod: string
  saleDate:      string
  saleChannel?:  string | null
  deliveryType?: string | null
  customerOrigin?: string | null  // só aplicado quando cliente é Consumidor Final
}

export async function updateCancelledSale(saleId: string, input: EditSaleInput): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  const { data: sale } = await supabase
    .from('sales')
    .select('status')
    .eq('id', saleId)
    .eq('tenant_id', tenantId)
    .single()

  if (!sale) throw new Error('Venda não encontrada.')
  // NOTA: removida a trava de 'só cancelada' — agora dá pra editar qualquer venda (inclusive pra só
  // reclassificar canal/entrega sem precisar cancelar + reativar).
  // NOTA: items vazios são permitidos — útil pra reclassificar canal/entrega de vendas legadas
  // que não têm sale_items no banco. Nesse caso, só os fields da venda são atualizados.

  const shippingCents = input.shippingCents ?? 0
  const subtotal      = input.items.reduce((s, i) => s + i.unitPriceCents * i.quantity, 0)
  const total         = Math.max(0, subtotal + shippingCents - input.discountCents)
  const newCreatedAt  = new Date(input.saleDate + 'T12:00:00').toISOString()

  const { error } = await supabase
    .from('sales')
    .update({
      customer_id:    input.customerId,
      total_cents:    total,
      subtotal_cents: subtotal,
      discount_cents: input.discountCents,
      shipping_cents: shippingCents,
      payment_method: input.paymentMethod,
      created_at:     newCreatedAt,
      updated_at:     new Date().toISOString(),
      sale_channel:   input.saleChannel  ?? null,
      delivery_type:  input.deliveryType ?? null,
      customer_origin: input.customerOrigin ?? null,
    })
    .eq('id', saleId)
    .eq('tenant_id', tenantId)

  if (error) throw new Error(error.message)

  // Só refaz sale_items se foram informados — preserva items existentes em
  // edições só pra reclassificação (canal/entrega).
  if (input.items.length > 0) {
    await supabase.from('sale_items').delete().eq('sale_id', saleId)
    const costMapEdit = await fetchCostMap(supabase, input.items.map(i => i.productId))
    await supabase.from('sale_items').insert(
      input.items.map(i => ({
        sale_id:             saleId,
        product_id:          i.productId,
        name:                i.name,
        quantity:            i.quantity,
        unit_price_cents:    i.unitPriceCents,
        subtotal_cents:      i.unitPriceCents * i.quantity,
        cost_snapshot_cents: i.productId ? (costMapEdit.get(i.productId) ?? null) : null,
      })),
    )
  }

  revalidatePath('/financeiro')
}

// ── Update sale date (cancel → update date → reactivate) ─────────────────────

export async function updateSaleDate(saleId: string, newDate: string): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  const { data: items } = await supabase
    .from('sale_items')
    .select('product_id, quantity')
    .eq('sale_id', saleId)

  // Restaura estoque (entrada) para depois decrementar com a nova data
  const restores = (items ?? []).filter(i => i.product_id).map(item => ({
    tenant_id:  tenantId,
    product_id: item.product_id as string,
    type:       'entrada',
    quantity:   item.quantity,
    origin:     `sale-date-revert:${saleId}`,
    notes:      `Revertendo venda #${saleId.slice(0, 8)} para alterar data`,
  }))
  if (restores.length > 0) {
    await supabase.from('stock_movements').insert(restores)
  }

  const newCreatedAt = new Date(newDate + 'T12:00:00').toISOString()
  const { error } = await supabase
    .from('sales')
    .update({ created_at: newCreatedAt, status: 'completed', updated_at: new Date().toISOString() })
    .eq('id', saleId)
    .eq('tenant_id', tenantId)

  if (error) throw new Error(error.message)

  const exits = (items ?? []).filter(i => i.product_id).map(item => ({
    tenant_id:  tenantId,
    product_id: item.product_id as string,
    type:       'saida',
    quantity:   item.quantity,
    origin:     `sale-date-redo:${saleId}`,
    notes:      `Venda #${saleId.slice(0, 8)} com nova data`,
  }))
  if (exits.length > 0) {
    await supabase.from('stock_movements').insert(exits)
  }

  revalidatePath('/financeiro')
  revalidatePath('/estoque')
}

// ── Cancel CheckSmart OS ──────────────────────────────────────────────────────

export async function cancelServiceOrder(orderId: string): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  const { data: current } = await supabase
    .from('service_orders')
    .select('status')
    .eq('id', orderId)
    .eq('tenant_id', tenantId)
    .single()

  const { error } = await supabase
    .from('service_orders')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', orderId)
    .eq('tenant_id', tenantId)

  if (error) throw new Error(error.message)

  await supabase.from('order_status_logs').insert({
    tenant_id:   tenantId,
    order_id:    orderId,
    from_status: current?.status ?? null,
    to_status:   'cancelled',
    notes:       'Cancelado pelo SmartERP',
  })

  revalidatePath('/financeiro')
}

// ── Reactivate CheckSmart OS ──────────────────────────────────────────────────

export async function reactivateServiceOrder(orderId: string): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  const { error } = await supabase
    .from('service_orders')
    .update({ status: 'received', updated_at: new Date().toISOString() })
    .eq('id', orderId)
    .eq('tenant_id', tenantId)

  if (error) throw new Error(error.message)
  revalidatePath('/financeiro')
}

// ── Create manual sale (with custom date + items) ────────────────────────────

export type ManualSaleItem = {
  productId:      string | null
  source?:        'products' | 'parts_catalog'
  name:           string
  quantity:       number
  unitPriceCents: number
}

export type ManualSaleInput = {
  saleDate:         string
  customerId:       string | null
  items:            ManualSaleItem[]
  discountCents:    number
  shippingCents?:   number
  paymentMethod:    'cash' | 'pix' | 'card' | 'mixed'
  saleChannel?:     string | null
  deliveryType?:    string | null
  metaAttribution?: MetaAttribution | null
}

export async function createManualSale(input: ManualSaleInput): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  if (!input.items.length) throw new Error('Adicione ao menos um item.')

  const shippingCents = input.shippingCents ?? 0
  const subtotal      = input.items.reduce((s, i) => s + i.unitPriceCents * i.quantity, 0)
  const total         = Math.max(0, subtotal + shippingCents - input.discountCents)

  const saleDate = new Date(input.saleDate + 'T12:00:00')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const storeId = await resolveActiveStoreId(supabase as any, tenantId)

  const { data: sale, error: saleErr } = await supabase
    .from('sales')
    .insert({
      tenant_id:      tenantId,
      store_id:       storeId,
      user_id:        user.id,
      customer_id:    input.customerId,
      subtotal_cents: subtotal,
      discount_cents: input.discountCents,
      shipping_cents: shippingCents,
      total_cents:    total,
      payment_method: input.paymentMethod,
      status:         'completed',
      created_at:     saleDate.toISOString(),
      sale_channel:       input.saleChannel  ?? null,
      delivery_type:      input.deliveryType ?? null,
      meta_campaign_id:   input.metaAttribution?.campaignId   ?? null,
      meta_campaign_name: input.metaAttribution?.campaignName ?? null,
      meta_adset_id:      input.metaAttribution?.adsetId      ?? null,
      meta_adset_name:    input.metaAttribution?.adsetName    ?? null,
      meta_ad_id:         input.metaAttribution?.adId         ?? null,
      meta_ad_name:       input.metaAttribution?.adName       ?? null,
    })
    .select('id')
    .single()

  if (saleErr) throw new Error(saleErr.message)

  const costMapManual = await fetchCostMap(supabase, input.items.map(i => i.productId))
  await supabase.from('sale_items').insert(
    input.items.map(i => ({
      sale_id:             sale.id,
      product_id:          i.productId,
      name:                i.name,
      quantity:            i.quantity,
      unit_price_cents:    i.unitPriceCents,
      subtotal_cents:      i.unitPriceCents * i.quantity,
      cost_snapshot_cents: i.productId ? (costMapManual.get(i.productId) ?? null) : null,
    })),
  )

  // Saída de estoque via stock_movement
  const manualExits = input.items
    .filter(i => i.productId && i.source === 'products')
    .map(item => ({
      tenant_id:        tenantId,
      store_id:         storeId,
      product_id:       item.productId as string,
      type:             'saida',
      quantity:         item.quantity,
      sale_price_cents: item.unitPriceCents,
      origin:           `sale:${sale.id}`,
      notes:            `Venda manual #${sale.id.slice(0, 8)}`,
    }))
  if (manualExits.length > 0) {
    await supabase.from('stock_movements').insert(manualExits)
  }

  revalidatePath('/financeiro')
  revalidatePath('/estoque')

  // Meta CAPI — envia Purchase se cliente de origem Meta ou venda com atribuição Meta
  after(async () => {
    if (!input.customerId) return

    // Service client: o client da sessão dentro do after() não é confiável (21/11/2026).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sbAny = createAdminClient() as any
    const [custResult, capiResult] = await Promise.all([
      sbAny.from('customers').select('email, whatsapp, origin').eq('id', input.customerId).eq('tenant_id', tenantId).maybeSingle(),
      sbAny.from('meta_ads_credentials').select('capi_dataset_id, capi_token').eq('tenant_id', tenantId).maybeSingle(),
    ])
    if (custResult.error || capiResult.error) {
      console.error('[financeiro][CAPI] leitura falhou:', custResult.error?.message, capiResult.error?.message)
    }

    const cust      = custResult.data
    const capiCreds = capiResult.data

    const isMetaOrigin  = cust?.origin === 'instagram_pago' || cust?.origin === 'facebook'
    const hasMetaAttrib = !!input.metaAttribution?.campaignId
    if (!isMetaOrigin && !hasMetaAttrib) return

    await sendPurchaseConversion({
      totalCents:  total,
      email:       cust?.email    ?? null,
      phone:       cust?.whatsapp ?? null,
      saleId:      sale.id,
      customerId:  input.customerId ?? null,
      occurredAt:  saleDate,
      datasetId:   capiCreds?.capi_dataset_id ?? process.env.META_DATASET_ID ?? null,
      token:       capiCreds?.capi_token      ?? process.env.META_CONVERSIONS_TOKEN ?? null,
    }).catch(() => null)
  })
}

// ── Bulk cancel (ERP sales + CheckSmart OS) ───────────────────────────────────

export async function bulkCancel(
  saleIds: string[],
  orderIds: string[],
): Promise<void> {
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  for (const saleId of saleIds) {
    const { data: items } = await supabase
      .from('sale_items')
      .select('product_id, quantity')
      .eq('sale_id', saleId)

    await supabase
      .from('sales')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', saleId)
      .eq('tenant_id', tenantId)

    const bulkEntries = (items ?? []).filter(i => i.product_id).map(item => ({
      tenant_id:  tenantId,
      product_id: item.product_id as string,
      type:       'entrada',
      quantity:   item.quantity,
      origin:     `sale-cancel:${saleId}`,
      notes:      `Cancelamento em massa da venda #${saleId.slice(0, 8)}`,
    }))
    if (bulkEntries.length > 0) {
      await supabase.from('stock_movements').insert(bulkEntries)
    }
  }

  if (orderIds.length > 0) {
    const { data: currentOrders } = await supabase
      .from('service_orders')
      .select('id, status')
      .in('id', orderIds)
      .eq('tenant_id', tenantId)

    await supabase
      .from('service_orders')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .in('id', orderIds)
      .eq('tenant_id', tenantId)

    const logs = (currentOrders ?? []).map(o => ({
      tenant_id:   tenantId,
      order_id:    o.id,
      from_status: o.status,
      to_status:   'cancelled',
      notes:       'Cancelado pelo SmartERP',
    }))
    if (logs.length > 0) await supabase.from('order_status_logs').insert(logs)
  }

  revalidatePath('/financeiro')
  revalidatePath('/estoque')
}

// ── Bulk delete cancelled ERP sales ──────────────────────────────────────────

export async function bulkDeleteSales(saleIds: string[]): Promise<void> {
  if (saleIds.length === 0) return
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  const { data: sales } = await supabase
    .from('sales')
    .select('id, status')
    .in('id', saleIds)
    .eq('tenant_id', tenantId)

  const notCancelled = (sales ?? []).filter(s => s.status !== 'cancelled')
  if (notCancelled.length > 0) throw new Error('Cancele todas as vendas selecionadas antes de excluir.')

  for (const saleId of saleIds) {
    await supabase.from('sale_items').delete().eq('sale_id', saleId)
    await supabase.from('sales').delete().eq('id', saleId).eq('tenant_id', tenantId)
  }

  revalidatePath('/financeiro')
}

// ── Bulk delete cancelled CheckSmart OS ───────────────────────────────────────

export async function bulkDeleteServiceOrders(orderIds: string[]): Promise<void> {
  if (orderIds.length === 0) return
  const { supabase, user } = await requireAuth()
  const tenantId = getTenantId(user)

  const { data: orders } = await supabase
    .from('service_orders')
    .select('id, status')
    .in('id', orderIds)
    .eq('tenant_id', tenantId)

  const notCancelled = (orders ?? []).filter(o => o.status !== 'cancelled')
  if (notCancelled.length > 0) throw new Error('Apenas OS canceladas podem ser excluídas.')

  const { error } = await supabase
    .from('service_orders')
    .delete()
    .in('id', orderIds)
    .eq('tenant_id', tenantId)

  if (error) throw new Error(error.message)
  revalidatePath('/financeiro')
}
