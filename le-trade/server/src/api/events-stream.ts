// GET /api/le/events/stream?profile=<name> — native Fastify SSE endpoint (zero new dependencies).
// Streams live_match, craft_order, wanted_order, liquidation, and merchant_sale events.
import type { FastifyInstance } from 'fastify'
import type { BusEnvelope, EventBus } from '../domain/event-bus.ts'

const HEARTBEAT_MS = 20_000

export function registerEventsStreamApi(app: FastifyInstance, bus: EventBus): void {
  app.get<{ Querystring: { profile?: string; account?: string } }>('/api/le/events/stream', { logLevel: 'warn' }, async (req, reply) => {
    const target = (req.query.profile ?? req.query.account ?? '').trim() || null
    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': req.headers.origin ?? '*',
    })
    raw.flushHeaders?.()
    raw.write(': connected\n\n')

    const send = (env: BusEnvelope) => {
      if (raw.destroyed || raw.writableEnded) return
      raw.write(`id: ${env.id}\nevent: ${env.type}\ndata: ${JSON.stringify(env)}\n\n`)
    }
    const unsub = bus.subscribe(target, send)
    const heartbeat = setInterval(() => {
      if (raw.destroyed || raw.writableEnded) { cleanup(); return }
      raw.write(': ping\n\n')
    }, HEARTBEAT_MS)
    heartbeat.unref()

    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearInterval(heartbeat)
      unsub()
    }
    req.raw.on('close', cleanup)
    raw.on('error', cleanup)
  })
}
