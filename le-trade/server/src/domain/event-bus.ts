// Lightweight in-memory Server-Sent Events pub/sub bus for real-time alerts
// (Live Search whoops, Craft Orders, Wanted Buy Orders, Bulk Liquidations, Merchant Tab sales).
export type EventKind = 'live_match' | 'craft_order' | 'wanted_order' | 'liquidation' | 'merchant_sale'

export interface LiveMatchEvent {
  searchId: string
  searchName: string
  offerId: string
  itemName: string
  baseType: string
  price: { amount: number; currency: string }
  priceChaos: number
  seller: string
  hideoutToken: string
  indexedAt: number
  sound: boolean
  inGameToast: boolean
}

export interface CraftOrderEvent {
  orderId: string
  status: string
  base: string
  resultName?: string
  message: string
}

export interface WantedOrderEvent {
  orderId: string
  kind: 'item' | 'bulk'
  status: string
  summary: string
  message: string
}

export interface LiquidationEvent {
  id: string
  tier: string
  status: string
  netChaos: number
  payoutText: string
  message: string
}

export interface MerchantSaleEvent {
  itemName: string
  priceText: string
  buyer: string
}

export type EventPayloadMap = {
  live_match: LiveMatchEvent
  craft_order: CraftOrderEvent
  wanted_order: WantedOrderEvent
  liquidation: LiquidationEvent
  merchant_sale: MerchantSaleEvent
}

export interface BusEnvelope<K extends EventKind = EventKind> {
  id: number
  type: K
  target: string | null // profile/account lowercased, or null for broadcast
  at: number
  data: EventPayloadMap[K]
}

export type EventListener = (event: BusEnvelope) => void

export class EventBus {
  private seq = 0
  private listeners = new Set<{ target: string | null; fn: EventListener }>()

  subscribe(target: string | null, fn: EventListener): () => void {
    const entry = { target: target ? target.toLowerCase() : null, fn }
    this.listeners.add(entry)
    return () => { this.listeners.delete(entry) }
  }

  emit<K extends EventKind>(type: K, data: EventPayloadMap[K], target?: string | null): BusEnvelope<K> {
    const normalizedTarget = target ? target.toLowerCase() : null
    const env: BusEnvelope<K> = { id: ++this.seq, type, target: normalizedTarget, at: Date.now(), data }
    for (const l of this.listeners) {
      // Deliver if listener subscribes to everything (no target), event is broadcast, or targets match.
      if (!l.target || !normalizedTarget || l.target === normalizedTarget) {
        try { l.fn(env) } catch { /* listener error must not break publisher */ }
      }
    }
    return env
  }

  get listenerCount(): number { return this.listeners.size }
}
