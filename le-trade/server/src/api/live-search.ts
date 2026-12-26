// Live Search ("Whoop") API:
//   GET    /api/le/profiles/:profile/live-searches
//   POST   /api/le/profiles/:profile/live-searches
//   PATCH  /api/le/profiles/:profile/live-searches/:id
//   DELETE /api/le/profiles/:profile/live-searches/:id
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { LiveSearchEngine } from '../domain/live-search.ts'
import type { SearchBody } from './trade.ts'
import { isProfileName } from '../domain/profile-name.ts'

export function registerLiveSearchApi(app: FastifyInstance, engine: LiveSearchEngine): void {
  const check = (p: string, reply: FastifyReply) => {
    if (!isProfileName(p)) { void reply.code(400).send({ error: 'invalid profile name' }); return false }
    return true
  }

  app.get<{ Params: { profile: string } }>('/api/le/profiles/:profile/live-searches', { logLevel: 'warn' }, async (req, reply) => {
    if (!check(req.params.profile, reply)) return
    return { searches: engine.list(req.params.profile), recent: engine.recentMatches(req.params.profile) }
  })

  app.post<{ Params: { profile: string }; Body: { name?: string; query?: SearchBody; sound?: boolean; inGameToast?: boolean } }>(
    '/api/le/profiles/:profile/live-searches', async (req, reply) => {
      if (!check(req.params.profile, reply)) return
      if (!req.body?.query || typeof req.body.query !== 'object') return reply.code(400).send({ error: 'query is required' })
      try {
        const row = engine.create(req.params.profile, req.body.name ?? 'Live Search', req.body.query, {
          sound: req.body.sound, inGameToast: req.body.inGameToast,
        })
        return { search: row }
      } catch (e) {
        return reply.code(409).send({ error: (e as Error).message })
      }
    },
  )

  app.patch<{ Params: { profile: string; id: string }; Body: { name?: string; enabled?: boolean; sound?: boolean; inGameToast?: boolean } }>(
    '/api/le/profiles/:profile/live-searches/:id', async (req, reply) => {
      if (!check(req.params.profile, reply)) return
      const row = engine.update(req.params.profile, req.params.id, req.body ?? {})
      if (!row) return reply.code(404).send({ error: 'live search not found' })
      return { search: row }
    },
  )

  app.delete<{ Params: { profile: string; id: string } }>('/api/le/profiles/:profile/live-searches/:id', async (req, reply) => {
    if (!check(req.params.profile, reply)) return
    return { ok: engine.remove(req.params.profile, req.params.id) }
  })
}
