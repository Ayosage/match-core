import { env, runInDurableObject, SELF } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { createRoom, Seat } from './ws'

const stub = (code: string) => env.MATCH.getByName(code)
const lobby = async (code: string) => (await stub(code).lobby())!
const until = (check: () => unknown) => vi.waitFor(check, 5_000)
async function sit(code: string, hello: Record<string, unknown>) {
  const s = await Seat.open(code, hello)
  return { s, token: (await s.next('welcome')).token }
}
const launch = (code: string, players: number) =>
  stub(code).create({ players, bots: 0, launched: true, clientOrigin: 'http://localhost:5173', host: { seatToken: 'st_host', displayName: 'Ana' } })

describe('a socket the server closed', () => {
  it('can do nothing more, whoever has its seat number now', async () => {
    await createRoom('HRD1', 4, 0)
    const a = await sit('HRD1', { displayName: 'Ana' })
    const b = await sit('HRD1', { displayName: 'Theo' })
    await runInDurableObject(stub('HRD1'), async (o, ctx) => {
      const first = ctx.getWebSockets().find((ws) => (ws.deserializeAttachment() as { token?: string }).token === a.token)!
      // the other end never answers the close, and goes on talking
      first.close(1008, 'too many messages')
      await o.webSocketMessage(first, JSON.stringify({ t: 'configure', players: 3, bots: 0 }))
      await o.webSocketMessage(first, JSON.stringify({ t: 'hello', displayName: 'Again' }))
    })
    expect(await lobby('HRD1')).toMatchObject({ targetPlayers: 4 })
    b.s.close()
  })

  it('loses its seat number with its seat, even while still open', async () => {
    await createRoom('HRD2', 4, 0)
    const a = await sit('HRD2', { displayName: 'Ana' })
    await sit('HRD2', { displayName: 'Theo' })
    await runInDurableObject(stub('HRD2'), async (o, ctx) => {
      const inner = o as unknown as { freeSeats(gone: number[]): void }
      const first = ctx.getWebSockets().find((ws) => (ws.deserializeAttachment() as { token?: string }).token === a.token)!
      inner.freeSeats([0])
      expect((first.deserializeAttachment() as { seat?: number }).seat).toBeUndefined()
      // seat 0, and so the table, is Theo's now
      await o.webSocketMessage(first, JSON.stringify({ t: 'configure', players: 3, bots: 0 }))
    })
    expect(await lobby('HRD2')).toMatchObject({ targetPlayers: 4, seatNames: ['Theo'] })
  })

  it('acts for its person by token when a stale seat number says otherwise', async () => {
    await createRoom('HRD3', 4, 0)
    await sit('HRD3', { displayName: 'Ana' })
    const b = await sit('HRD3', { displayName: 'Theo' })
    await runInDurableObject(stub('HRD3'), async (o, ctx) => {
      const theirs = ctx.getWebSockets().find((ws) => (ws.deserializeAttachment() as { token?: string }).token === b.token)!
      theirs.serializeAttachment({ seat: 0, token: b.token })
      await o.webSocketMessage(theirs, JSON.stringify({ t: 'configure', players: 3, bots: 0 }))
    })
    expect(await lobby('HRD3')).toMatchObject({ targetPlayers: 4 })
  })
})

describe('somebody the host removed', () => {
  it('is not brought back by their page, but can come back on purpose', async () => {
    await createRoom('HRD4', 4, 0)
    const a = await sit('HRD4', { displayName: 'Ana' })
    const b = await sit('HRD4', { displayName: 'Theo', seatToken: 'st_theo' })
    a.s.send({ t: 'remove', id: b.token.slice(0, 8) })
    expect((await b.s.next('error')).code).toBe('REMOVED')
    expect((await (await Seat.open('HRD4', { token: b.token })).next('error')).code).toBe('REMOVED')
    expect((await lobby('HRD4')).seatNames).toEqual(['Ana'])
    await sit('HRD4', { displayName: 'Theo', seatToken: 'st_theo' })
    expect((await lobby('HRD4')).seatNames).toEqual(['Ana', 'Theo'])
  })
})

describe('a launched room', () => {
  it('keeps a chair for its host until they arrive, and not after they leave', async () => {
    await launch('HRD5', 2)
    const theo = await sit('HRD5', { displayName: 'Theo' })
    expect((await (await Seat.open('HRD5', { displayName: 'Stranger' })).next('error')).code).toBe('FULL')
    const host = await sit('HRD5', { seatToken: 'st_host' })
    expect((await lobby('HRD5')).seatNames).toEqual(['Ana', 'Theo'])
    host.s.close()
    await until(async () => expect((await lobby('HRD5')).seats).toHaveLength(1))
    await sit('HRD5', { displayName: 'Bea' })
    theo.s.close()
  })

  it('does not keep one for a host who sat down before the server knew to write it, nor let it be configured away', async () => {
    await launch('HRDA', 4)
    const theo = await sit('HRDA', { displayName: 'Theo' })
    await sit('HRDA', { displayName: 'Bea' })
    theo.s.send({ t: 'configure', players: 2, bots: 0 })
    expect((await theo.s.next('error')).code).toBe('BAD_CONFIG')
    await sit('HRDA', { seatToken: 'st_host' })
    await runInDurableObject(stub('HRDA'), (_o, ctx) => { ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'hostCame'") })
    await sit('HRDA', { displayName: 'Kit' })
    expect((await lobby('HRDA')).seats).toHaveLength(4)
  })
})

describe('who is host', () => {
  const launchFor = (code: string, launchExpireMs: number) =>
    stub(code).create({ players: 4, bots: 0, launched: true, clientOrigin: 'http://localhost:5173', host: { seatToken: 'st_host', displayName: 'Ana' }, knobs: { launchExpireMs } })

  it('is the next person once the launcher has not come in time, and stays them', async () => {
    await launchFor('HST1', 200)
    const all = []
    for (const displayName of ['Theo', 'Bea', 'Kit']) all.push(await sit('HST1', { displayName }))
    expect((await (await Seat.open('HST1', { displayName: 'Lou' })).next('error')).code).toBe('FULL')
    await new Promise((r) => setTimeout(r, 250))
    all[2]!.s.close()
    await until(async () => expect((await lobby('HST1')).seats).toHaveLength(2))
    await sit('HST1', { displayName: 'Lou' })
    await sit('HST1', { seatToken: 'st_host' })
    expect((await lobby('HST1')).seatNames).toEqual(['Theo', 'Bea', 'Lou', 'Ana'])
  })

  it('passes to the next person when the host leaves, or drops and does not come back', async () => {
    await createRoom('HST2', 4, 0, { seatHoldMs: 100 })
    const a = await sit('HST2', { displayName: 'Ana' })
    const b = await sit('HST2', { displayName: 'Theo' })
    const c = await sit('HST2', { displayName: 'Bea' })
    a.s.drop()
    await until(async () => expect((await lobby('HST2')).seatNames).toEqual(['Theo', 'Bea']))
    b.s.close()
    await until(async () => expect((await lobby('HST2')).seatNames).toEqual(['Bea']))
    c.s.send({ t: 'configure', players: 3, bots: 0 })
    await until(async () => expect((await lobby('HST2')).targetPlayers).toBe(3))
  })
})

describe('a launched room', () => {
  it('is not started by a stranger while its host is on the way', async () => {
    await launch('WAY1', 3)
    const theo = await sit('WAY1', { displayName: 'Theo' })
    theo.s.send({ t: 'start' })
    expect(await theo.s.next('error')).toMatchObject({ code: 'HOST_AWAY', message: 'Ana opened this game and is not here yet. If they do not come within five minutes, you can start it.' })
    const ana = await sit('WAY1', { seatToken: 'st_host' })
    theo.s.send({ t: 'ready', ready: true })
    await until(async () => { ana.s.send({ t: 'start' }); expect((await lobby('WAY1')).phase).toBe('playing') })
  })

  it('is the next person\'s to start once the host has not come', async () => {
    await stub('WAY2').create({ players: 2, bots: 0, launched: true, clientOrigin: 'x', host: { seatToken: 'st_host', displayName: 'Ana' }, knobs: { launchExpireMs: 50 } })
    const theo = await sit('WAY2', { displayName: 'Theo' })
    await new Promise((r) => setTimeout(r, 80))
    theo.s.send({ t: 'start' })
    await until(async () => expect((await lobby('WAY2')).phase).toBe('playing'))
  })
})

describe('a result', () => {
  it('is sent as it was when the match ended, and a later one does not replace it', async () => {
    await stub('RPT1').create({ players: 2, bots: 0, clientOrigin: 'x', callback: { url: 'http://localhost:1/results', token: 'cb' } })
    await sit('RPT1', { displayName: 'Ana', seatToken: 'st_ana' })
    const sent: string[] = []
    let answer = 500
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => { sent.push(String(init.body)); return new Response(null, { status: answer }) })
    try {
      await runInDurableObject(stub('RPT1'), async (o, ctx) => {
        const inner = o as unknown as { setMeta(v: Record<string, unknown>): void; queueReport(status: string): void; fireWebhook(): Promise<void>; deadlines(): { webhook: number | null } }
        inner.setMeta({ resultJson: JSON.stringify([{ seat: 0, placement: 1, winner: true, stats: { points: 12 } }]) })
        inner.queueReport('completed')
        await inner.fireWebhook()
        // the room opens again while Steward is down, and another match ends
        ctx.storage.sql.exec("DELETE FROM meta WHERE k = 'resultJson'")
        inner.queueReport('abandoned')
        answer = 200
        await inner.fireWebhook()
        expect(inner.deadlines().webhook).toBeNull()
      })
    } finally { vi.unstubAllGlobals() }
    expect(sent).toHaveLength(2)
    expect(sent[1]).toBe(sent[0])
    expect(JSON.parse(sent[0]!)).toEqual({ code: 'RPT1', status: 'completed', seats: [{ seatToken: 'st_ana', displayName: 'Ana', placement: 1, winner: true, stats: { points: 12 } }] })
  })
})

describe('a room whose last result is still being sent', () => {
  it('stays until it has gone', async () => {
    await stub('RPT2').create({ players: 2, bots: 0, clientOrigin: 'x', callback: { url: 'http://localhost:1/results', token: 'cb' } })
    await runInDurableObject(stub('RPT2'), async (o) => {
      const inner = o as unknown as { setDeadline(k: string, at: number | null): void; fireExpiry(): Promise<void>; lobby(): unknown }
      inner.setDeadline('webhook', Date.now() + 60_000)
      await inner.fireExpiry()
      expect(inner.lobby()).not.toBeNull()
      inner.setDeadline('webhook', null)
      await inner.fireExpiry()
      expect(inner.lobby()).toBeNull()
    })
  })
})

describe('which personal links are seated', () => {
  it('is told to the launcher and to nobody else', async () => {
    await createRoom('HRD9', 4, 0)
    const look = async (authorization?: string) => (await SELF.fetch('https://x/matches/HRD9', { headers: authorization ? { authorization } : {} })).json() as Promise<Record<string, unknown>>
    expect((await look(`Bearer ${env.LAUNCH_TOKEN}`)).seatTokens).toEqual([])
    const a = await sit('HRD9', { seatToken: 'st_ana' })
    await sit('HRD9', { displayName: 'Theo' })
    expect((await look(`Bearer ${env.LAUNCH_TOKEN}`)).seatTokens).toEqual(['st_ana'])
    for (const other of [undefined, 'Bearer ', 'Bearer wrong']) expect(await look(other)).not.toHaveProperty('seatTokens')
    expect(JSON.stringify(a.s.inbox)).not.toContain('st_ana')
  })
})

describe('people a restart lost mid-match', () => {
  it('are found by the regular look, and the match can be abandoned', async () => {
    await createRoom('HRD6', 2, 0, { ghostCheckMs: 100, roundMs: 60_000 })
    const a = await sit('HRD6', { displayName: 'Ana' })
    const b = await sit('HRD6', { displayName: 'Theo' })
    b.s.send({ t: 'ready', ready: true })
    await until(() => expect(a.s.inbox.filter((m) => m.t === 'people').at(-1)!.people[1]?.ready).toBe(true))
    a.s.send({ t: 'start' })
    await a.s.next('snapshot')
    // forget both sockets the way a restart does: no close is ever reported
    await runInDurableObject(stub('HRD6'), (_o, ctx) => { for (const ws of ctx.getWebSockets()) ws.serializeAttachment({ since: Date.now() }) })
    await until(async () => expect((await lobby('HRD6')).connected).toEqual([false, false]))
    expect((await stub('HRD6').deadlinesForTest())!.abandon).not.toBeNull()
  })
})

describe('limits', () => {
  it('closes the oldest tabs of one person past six, and nobody else', async () => {
    await createRoom('HRD7', 4, 0)
    const a = await sit('HRD7', { displayName: 'Ana' })
    const b = await sit('HRD7', { displayName: 'Theo' })
    for (let i = 0; i < 6; i++) await sit('HRD7', { token: b.token })
    await until(() => expect(b.s.closed).toBe(true))
    expect(a.s.closed).toBe(false)
    expect((await lobby('HRD7')).connected).toEqual([true, true])
  })

  it('refuses more once closed sockets have piled up, however few are open', async () => {
    await createRoom('HRDB', 4, 0)
    await sit('HRDB', { displayName: 'Ana' })
    const status = await runInDurableObject(stub('HRDB'), async (o, ctx) => {
      const lingering = Array.from({ length: 128 }, () => ({ readyState: 2, deserializeAttachment: () => null }) as unknown as WebSocket)
      const spy = vi.spyOn(ctx, 'getWebSockets').mockReturnValue(lingering)
      const res = await o.fetch(new Request('https://x/ws', { headers: { Upgrade: 'websocket' } }))
      spy.mockRestore()
      return res.status
    })
    expect(status).toBe(429)
  })

  it('takes control characters out of a name, and leaves emoji alone', async () => {
    await createRoom('HRD8', 4, 0)
    await sit('HRD8', { displayName: 'A\u0000na\u0007 👩‍🚀' })
    await sit('HRD8', { displayName: '\u0000' })
    expect((await lobby('HRD8')).seatNames).toEqual(['Ana 👩‍🚀', ''])
  })

  it('opens a room only for a JSON request, which another website cannot send', async () => {
    const res = await SELF.fetch('https://x/matches/open', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ players: 2, bots: 0 }) })
    expect(res.status).toBe(415)
  })
})
