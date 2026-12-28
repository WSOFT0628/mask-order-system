import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const allowedOrigin = 'https://wsoft0628.github.io'
const headers = {
  'Access-Control-Allow-Origin': allowedOrigin,
  'Access-Control-Allow-Headers': 'apikey,content-type',
  'Access-Control-Allow-Methods': 'POST,OPTIONS',
  'Content-Type': 'application/json; charset=utf-8',
}
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers })
const validSlug = (v: string) => /^[a-z0-9][a-z0-9-]{2,47}$/.test(v)
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100
const sha256 = async (value: string) => {
  const data = new TextEncoder().encode(value)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}
const randomToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
// 訂單編號：台灣日期＋6 碼（約 8.8 億種組合），排除易混淆的 0/O、1/I/L。
const orderNumber = () => {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  const date = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(2, 10).replaceAll('-', '')
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => alphabet[b % alphabet.length]).join('')
  return `M${date}-${suffix}`
}
const MAX_LINE_QTY = 999
// 商品無法成立時整筆退回並列出原因，不可默默略過。
class ItemsRejected extends Error {
  items: any[]
  constructor(items: any[]) { super('ITEMS_UNAVAILABLE'); this.items = items }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers })
  if (req.method !== 'POST') return reply({ error: 'METHOD_NOT_ALLOWED' }, 405)
  try {
    const url = Deno.env.get('SUPABASE_URL')!
    const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    const input = await req.json()
    const action = String(input.action || '')
    const slug = String(input.slug || '').trim().toLowerCase()

    const getCampaign = async () => {
      if (!validSlug(slug)) return null
      const { data } = await db.from('mask_order_campaigns').select('*').eq('slug', slug).maybeSingle()
      return data
    }
    const campaignOpen = (campaign: any) => {
      const now = Date.now(), opens = campaign?.opens_at ? new Date(campaign.opens_at).getTime() : 0
      const closes = campaign?.closes_at ? new Date(campaign.closes_at).getTime() : Number.MAX_SAFE_INTEGER
      return !!campaign?.active && now >= opens && now <= closes
    }
    const publicCatalog = async () => {
      const { data: stateRow, error } = await db.from('mask_app_state').select('data').eq('id', 'main').maybeSingle()
      if (error || !stateRow?.data) throw new Error('CATALOG_UNAVAILABLE')
      const state = stateRow.data as any
      const products = (state.catalog || []).map((p: any) => ({
        id: String(p.id), cat: String(p.cat || ''), name: String(p.name || ''), variant: String(p.variant || ''),
        price: Number(p.price || 0), outOfStock: !!p.outOfStock, displayColor: String(p.displayColor || ''),
      }))
      const s = state.settings || {}
      // 只公開買家頁計價需要的設定；價目表檔案與其他後台設定不外傳。
      const settings = {
        enableBuyerShipping: s.enableBuyerShipping === true, enableBuyerTax: s.enableBuyerTax === true,
        freeShippingQty: Number(s.freeShippingQty || 0), shippingFee: Number(s.shippingFee || 0), taxRate: Number(s.taxRate || 0),
      }
      // 管理端設定的快捷按鈕（名稱、分類、關鍵字、顏色）同步給買家頁。
      const shortcuts = (Array.isArray(state.shortcuts) ? state.shortcuts : []).map((x: any, index: number) => ({
        id: String(x.id || `shortcut-${index}`), label: String(x.label || ''), cat: String(x.cat || '全部'),
        keywords: String(x.keywords || ''), color: /^#[0-9a-f]{6}$/i.test(String(x.color || '')) ? String(x.color) : '#0f766e',
      })).filter((x: any) => x.label)
      return { products, shortcuts, settings }
    }
    // previousItems：修改既有訂單時，原本已訂到的缺貨商品可保留或減量，但不可增加。
    const calculate = async (rawItems: any[], previousItems: any[] = []) => {
      const catalog = await publicCatalog(), map = new Map(catalog.products.map((p: any) => [p.id, p]))
      const previous = new Map((previousItems || []).map((x: any) => [String(x.id), x]))
      const items: any[] = [], rejected: any[] = []
      for (const line of Array.isArray(rawItems) ? rawItems : []) {
        const id = String(line?.id), product: any = map.get(id), before: any = previous.get(id), qty = Math.floor(Number(line?.qty))
        if (qty <= 0) continue
        const known = product || before
        const reject = (reason: string) => rejected.push({ id, name: known?.name || '', variant: known?.variant || '', reason })
        if (!product) { reject('REMOVED'); continue }
        if (!Number.isFinite(qty) || qty > MAX_LINE_QTY) { reject('QTY_LIMIT'); continue }
        if (product.outOfStock && qty > Number(before?.qty || 0)) { reject('OUT_OF_STOCK'); continue }
        items.push({ id: product.id, cat: product.cat, name: product.name, variant: product.variant, price: product.price, qty, line_total: round2(product.price * qty) })
      }
      if (rejected.length) throw new ItemsRejected(rejected)
      if (!items.length) throw new Error('EMPTY_ORDER')
      const totalQty = items.reduce((n, x) => n + x.qty, 0), subtotal = round2(items.reduce((n, x) => n + x.line_total, 0))
      // 團購預設不計運費與稅額；管理員日後可由設定個別開啟。
      const free = Number(catalog.settings.freeShippingQty || 0), shippingFee = Number(catalog.settings.shippingFee || 0)
      const shipping = catalog.settings.enableBuyerShipping === true && totalQty && totalQty < free ? shippingFee : 0
      const tax = catalog.settings.enableBuyerTax === true ? round2((subtotal + shipping) * Number(catalog.settings.taxRate || 0) / 100) : 0
      return { items, totalQty, subtotal, shipping, tax, total: round2(subtotal + shipping + tax) }
    }

    const orderStatuses = async () => {
      const { data } = await db.from('mask_app_state').select('statuses:data->settings->systemOptions->orderStatuses').eq('id', 'main').maybeSingle()
      const rows = (data as any)?.statuses
      return new Map<string, any>((Array.isArray(rows) ? rows : []).map((x: any) => [String(x.code), x]))
    }
    const statusLocked = (status: string, statuses: Map<string, any>) =>
      ['aggregated', 'completed', 'cancelled'].includes(status) || statuses.get(status)?.final === true
    const orderView = (o: any, statuses: Map<string, any>) => ({
      order_no: o.order_no, customer: o.customer, items: o.items, total_qty: o.total_qty, subtotal: o.subtotal,
      shipping: o.shipping, tax: o.tax, total: o.total, status: o.status, created_at: o.created_at,
      status_name: String(statuses.get(o.status)?.name || ''), locked: statusLocked(o.status, statuses),
    })

    // 查詢失敗次數限制：同一來源 15 分鐘 10 次；同一姓名、電話或訂單編號 15 次。
    // 先登記再計數，避免同時大量送出繞過；查詢成功時會撤銷登記，不影響正常買家。
    const guardLookup = async (targets: string[]) => {
      const source = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || ''
      const keys = targets.map((t) => ({ text: `lookup-target:${t}`, limit: 15 }))
      if (source) keys.push({ text: `lookup-source:${source}`, limit: 10 })
      const rules = await Promise.all(keys.map(async (k) => ({ hash: await sha256(k.text), limit: k.limit })))
      const { data: rows, error } = await db.from('mask_public_order_attempts').insert(rules.map((r) => ({ source_hash: r.hash }))).select('id')
      if (error) throw error
      const release = async () => { await db.from('mask_public_order_attempts').delete().in('id', (rows || []).map((r: any) => r.id)) }
      const since = new Date(Date.now() - 15 * 60 * 1000).toISOString()
      const counts = await Promise.all(rules.map(async (r) => {
        const { count, error } = await db.from('mask_public_order_attempts').select('*', { count: 'exact', head: true }).eq('source_hash', r.hash).gte('attempted_at', since)
        if (error) throw error
        return (count || 0) > r.limit
      }))
      // 順手清除兩天前的紀錄，避免資料表持續變大。
      if (Math.random() < 0.02) await db.from('mask_public_order_attempts').delete().lt('attempted_at', new Date(Date.now() - 2 * 86400000).toISOString())
      const blocked = counts.some(Boolean)
      if (blocked) await release()
      return { blocked, release }
    }

    if (action === 'active_campaign') {
      const { data: campaigns, error } = await db.from('mask_order_campaigns').select('*').eq('active', true).order('created_at', { ascending: false }).limit(20)
      if (error) throw error
      const active = (campaigns || []).find((c: any) => campaignOpen(c))
      if (!active) return reply({ error: 'NO_ACTIVE_CAMPAIGN' }, 404)
      return reply({ slug: active.slug, name: active.name })
    }

    if (action === 'campaign') {
      const campaign = await getCampaign()
      if (!campaign) return reply({ error: 'CAMPAIGN_NOT_FOUND' }, 404)
      const catalog = await publicCatalog()
      return reply({ campaign: {
        name: campaign.name, slug: campaign.slug, description: campaign.description,
        opens_at: campaign.opens_at, closes_at: campaign.closes_at, active: campaignOpen(campaign),
        allow_edit: campaign.allow_edit, fulfillment_options: campaign.fulfillment_options,
      }, ...catalog })
    }

    if (action === 'submit') {
      if (String(input.website || '')) return reply({ ok: true })
      const campaign = await getCampaign()
      if (!campaign || !campaignOpen(campaign)) return reply({ error: 'CAMPAIGN_CLOSED' }, 400)
      const source = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
      const sourceHash = await sha256(`${source}:${campaign.id}`), since = new Date(Date.now() - 60 * 60 * 1000).toISOString()
      const { count } = await db.from('mask_public_order_attempts').select('*', { count: 'exact', head: true }).eq('source_hash', sourceHash).gte('attempted_at', since)
      if ((count || 0) >= 10) return reply({ error: 'RATE_LIMITED' }, 429)
      await db.from('mask_public_order_attempts').insert({ source_hash: sourceHash })
      const customer = input.customer || {}, name = String(customer.name || '').trim(), phone = String(customer.phone || '').trim()
      const fulfillment = String(customer.fulfillment || '').trim(), options = Array.isArray(campaign.fulfillment_options) ? campaign.fulfillment_options : []
      if (!name || !phone) return reply({ error: 'CUSTOMER_REQUIRED' }, 400)
      // 精簡團購不要求取貨方式；只有買家真的傳入值時才驗證活動選項。
      if (fulfillment && options.length && !options.includes(fulfillment)) return reply({ error: 'INVALID_FULFILLMENT' }, 400)
      const totals = await calculate(input.items), editToken = randomToken(), editTokenHash = await sha256(editToken)
      let orderNo = ''
      for (let attempt = 0; ; attempt++) {
        orderNo = orderNumber()
        const { error } = await db.from('mask_buyer_orders').insert({
          campaign_id: campaign.id, order_no: orderNo, edit_token_hash: editTokenHash,
          customer: { name: name.slice(0,80), phone: phone.slice(0,40), line_name: String(customer.line_name || '').trim().slice(0,80), fulfillment, address: String(customer.address || '').trim().slice(0,300), note: String(customer.note || '').trim().slice(0,1000), consent: true },
          items: totals.items, total_qty: totals.totalQty, subtotal: totals.subtotal, shipping: totals.shipping,
          tax: totals.tax, total: totals.total,
        })
        if (!error) break
        // 23505：訂單編號重複，換一組再試。
        if (error.code !== '23505' || attempt >= 4) throw error
      }
      try {
        await db.from('mask_notifications').insert({
          event_key: `buyer-order-${orderNo}`, level: 'info', title: '收到新的買家訂單',
          body: `${name}｜${totals.totalQty} 盒｜${orderNo}`, link: 'buyerOrders', audience_role: 'admin',
        })
      } catch { /* 通知失敗不影響買家訂單 */ }
      return reply({ ok: true, order_no: orderNo, edit_token: editToken, ...totals })
    }

    if (action === 'lookup_buyer') {
      const name = String(input.name || '').trim().slice(0, 80), phone = String(input.phone || '').replace(/\D/g, '')
      if (!name || !phone) return reply({ error: 'BUYER_LOOKUP_REQUIRED' }, 400)
      const guard = await guardLookup([`name:${name}`, `phone:${phone}`])
      if (guard.blocked) return reply({ error: 'RATE_LIMITED' }, 429)
      const { data: rows, error } = await db.from('mask_buyer_orders')
        .select('order_no,customer,items,total_qty,subtotal,shipping,tax,total,status,created_at,mask_order_campaigns(name,slug,allow_edit,active,opens_at,closes_at)')
        .eq('customer->>name', name).order('created_at', { ascending: false }).limit(1000)
      if (error) throw error
      const statuses = await orderStatuses()
      const orders = (rows || []).filter((o: any) =>
        String(o.customer?.phone || '').replace(/\D/g, '') === phone
      ).slice(0, 50).map((o: any) => {
        const c = o.mask_order_campaigns
        return { order: orderView(o, statuses), campaign:{ name:c.name,slug:c.slug,allow_edit:c.allow_edit,active:campaignOpen(c) } }
      })
      if (orders.length) await guard.release()
      return reply({ orders })
    }

    if (['lookup', 'fetch', 'update', 'cancel'].includes(action)) {
      const orderNo = String(input.order_no || '').trim().toUpperCase(), editToken = String(input.edit_token || '')
      const lookupPhone = String(input.lookup_phone || '').replace(/\D/g, '')
      if (!orderNo || (!editToken && !lookupPhone)) return reply({ error: 'INVALID_ORDER_ACCESS' }, 400)
      // 持有專屬修改連結者不受限；以電話查詢者才需要防止猜測。
      const guard = editToken ? null : await guardLookup([`order:${orderNo}`, `phone:${lookupPhone}`])
      if (guard?.blocked) return reply({ error: 'RATE_LIMITED' }, 429)
      const { data: order } = await db.from('mask_buyer_orders').select('*,mask_order_campaigns(*)').eq('order_no', orderNo).maybeSingle()
      const tokenOk = !!editToken && !!order && order.edit_token_hash === await sha256(editToken)
      const phoneOk = !editToken && !!lookupPhone && !!order && String(order.customer?.phone || '').replace(/\D/g, '') === lookupPhone
      if (!order || (!tokenOk && !phoneOk)) return reply({ error: 'INVALID_ORDER_ACCESS' }, 404)
      await guard?.release()
      const campaign = order.mask_order_campaigns, statuses = await orderStatuses()
      if (action === 'fetch' || action === 'lookup') return reply({ order: orderView(order, statuses), campaign: { name: campaign.name,slug: campaign.slug,allow_edit: campaign.allow_edit,active: campaignOpen(campaign) } })
      if (!campaign.allow_edit || !campaignOpen(campaign) || statusLocked(order.status, statuses)) return reply({ error: 'ORDER_LOCKED' }, 400)
      if (action === 'cancel') {
        const cancelledAt = new Date().toISOString()
        const { error } = await db.from('mask_buyer_orders').update({ status: 'cancelled', buyer_updated_at: cancelledAt, updated_at: cancelledAt }).eq('id', order.id)
        if (error) throw error
        try {
          await db.from('mask_notifications').insert({
            event_key: `buyer-cancel-${orderNo}`, level: 'warn', title: '買家已取消訂單',
            body: `${String(order.customer?.name || '買家')}｜${Number(order.total_qty || 0)} 盒｜${orderNo}`,
            link: 'buyerOrders', audience_role: 'admin',
          })
        } catch { /* 通知失敗不影響退訂結果 */ }
        return reply({ ok: true })
      }
      const rawCustomer = input.customer || {}, name = String(rawCustomer.name || '').trim(), phone = String(rawCustomer.phone || '').trim()
      const fulfillment = String(rawCustomer.fulfillment || '').trim(), options = Array.isArray(campaign.fulfillment_options) ? campaign.fulfillment_options : []
      if (!name || !phone) return reply({ error: 'CUSTOMER_REQUIRED' }, 400)
      if (fulfillment && options.length && !options.includes(fulfillment)) return reply({ error: 'INVALID_FULFILLMENT' }, 400)
      const totals = await calculate(input.items, order.items), customer = {
        name: name.slice(0, 80), phone: phone.slice(0, 40), line_name: String(rawCustomer.line_name || '').trim().slice(0, 80),
        fulfillment, address: String(rawCustomer.address || '').trim().slice(0, 300), note: String(rawCustomer.note || '').trim().slice(0, 1000), consent: true,
      }
      const { error } = await db.from('mask_buyer_orders').update({ customer, items: totals.items,total_qty: totals.totalQty,subtotal: totals.subtotal,shipping: totals.shipping,tax: totals.tax,total: totals.total,buyer_updated_at:new Date().toISOString(),updated_at:new Date().toISOString(),status:'pending' }).eq('id', order.id)
      if (error) throw error
      return reply({ ok: true, ...totals })
    }
    return reply({ error: 'UNKNOWN_ACTION' }, 400)
  } catch (error) {
    if (error instanceof ItemsRejected) return reply({ error: error.message, items: error.items }, 409)
    console.error(error)
    return reply({ error: error?.message || 'INTERNAL_ERROR' }, 500)
  }
})
