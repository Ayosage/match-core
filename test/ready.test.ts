import { env, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { createRoom, Seat } from './ws'

const lobby = async (code: string) => (await env.MATCH.getByName(code).lobby())!

async function table(code: string, names: string[]) {
  await createRoom(code, 4, 0, { roundMs: 60_000 })
  const out: { s: Seat; token: string }[] = []
  for (const displayName of names) {
    const s = await Seat.open(code, { displayName })
    out.push({ s, token: (await s.next('welcome')).token })
  }
  return out
}
/** Everything this socket has sent has been dealt with: a second hello is answered with the seat it already has. */
async function done(...all: { s: Seat }[]) {
  for (const { s } of all) {
    s.inbox.splice(0, s.inbox.length, ...s.inbox.filter((m) => m.t !== 'welcome'))
    s.send({ t: 'hello' })
    await s.next('welcome')
  }
}
const until = (check: () => unknown) => vi.waitFor(check, 5_000)
/** The newest word on who is ready. */
const people = (s: Seat) => s.inbox.filter((m) => m.t === 'people').at(-1)!.people
const id = (p: { token: string }) => p.token.slice(0, 8)

describe('ready', () => {
  it('holds Start until everyone but the host is ready, and says who is not', async () => {
    const [a, b, c] = await table('RDY1', ['Ana', 'Theo', 'Bea'])
    a!.s.send({ t: 'start' })
    expect(await a!.s.next('error')).toMatchObject({ code: 'NOT_READY', message: '2 people are not ready yet. Wait for them, or remove them.' })
    b!.s.send({ t: 'ready', ready: true })
    await done(a!, b!)
    await until(() => expect(people(c!.s).map((p) => p.ready)).toEqual([false, true, false]))
    a!.s.send({ t: 'start' })
    expect((await a!.s.next('error')).message).toBe('Bea is not ready yet. Wait for them, or remove them.')
    c!.s.send({ t: 'ready', ready: true })
    c!.s.send({ t: 'ready', ready: false })
    await done(a!, c!)
    a!.s.send({ t: 'start' })
    expect((await a!.s.next('error')).code).toBe('NOT_READY')
    c!.s.send({ t: 'ready', ready: true })
    await done(a!, c!)
    a!.s.send({ t: 'start' })
    await a!.s.next('snapshot')
  })

  it('does not wait for somebody who is away, and keeps Ready through a refresh', async () => {
    const [a, b, c] = await table('RDY2', ['Ana', 'Theo', 'Bea'])
    b!.s.send({ t: 'ready', ready: true })
    await done(b!)
    b!.s.drop()
    c!.s.drop()
    await until(async () => expect((await lobby('RDY2')).connected).toEqual([true, false, false]))
    const back = await Seat.open('RDY2', { token: b!.token })
    await back.next('welcome')
    await until(() => expect(people(back)[1]!.ready).toBe(true))
    a!.s.send({ t: 'start' })
    await a!.s.next('snapshot')
  })

  it('stays with the person when seats move, and the new host needs none', async () => {
    const [a, b, c] = await table('RDY3', ['Ana', 'Theo', 'Bea'])
    c!.s.send({ t: 'ready', ready: true })
    await done(c!)
    a!.s.close()
    await until(() => expect(people(b!.s)).toEqual([{ id: id(b!), ready: false }, { id: id(c!), ready: true }]))
    b!.s.send({ t: 'start' })
    await b!.s.next('snapshot')
  })

  it('is forgotten once a game starts', async () => {
    const [a, b] = await table('RDY4', ['Ana', 'Theo'])
    b!.s.send({ t: 'ready', ready: true })
    await done(b!)
    a!.s.send({ t: 'start' })
    await a!.s.next('snapshot')
    b!.s.send({ t: 'ready', ready: true }) // late, and not for this phase
    await done(a!, b!)
    const count = await runInDurableObject(env.MATCH.getByName('RDY4'), (_o, ctx) => ctx.storage.sql.exec("SELECT 1 FROM meta WHERE k LIKE 'ready:%'").toArray().length)
    expect(count).toBe(0)
  })
})

describe('seats nobody is in', () => {
  it('do not hold up Start when a restart lost the close, and rows do not pile up', async () => {
    const [a, b] = await table('RDY5', ['Ana', 'Theo'])
    b!.s.send({ t: 'ready', ready: true })
    await done(b!)
    b!.s.close()
    await until(async () => expect((await lobby('RDY5')).seats).toHaveLength(1))
    await runInDurableObject(env.MATCH.getByName('RDY5'), (_o, ctx) => {
      expect(ctx.storage.sql.exec("SELECT 1 FROM meta WHERE k LIKE 'ready:%'").toArray()).toHaveLength(0)
      ctx.storage.sql.exec("INSERT INTO seats (seat, kind, token, connected) VALUES (1, 'human', 'ghost', 1)")
    })
    a!.s.send({ t: 'start' })
    await a!.s.next('snapshot')
  })
})

describe('remove', () => {
  it('the host sends one person away; they are told, and their socket can do nothing more', async () => {
    const [a, b, c] = await table('RMV1', ['Ana', 'Theo', 'Bea'])
    c!.s.send({ t: 'ready', ready: true })
    await done(c!)
    a!.s.send({ t: 'remove', id: id(b!) })
    expect((await b!.s.next('error')).code).toBe('REMOVED')
    await until(() => expect(b!.s.closed).toBe(true))
    expect((await lobby('RMV1')).seatNames).toEqual(['Ana', 'Bea'])
    const old = await Seat.open('RMV1', { token: b!.token })
    expect((await old.next('error')).code).toBe('BAD_TOKEN')
    a!.s.send({ t: 'start' })
    await c!.s.next('snapshot')
  })

  it('removes the person meant, even when somebody in front of them left first', async () => {
    const [a, b, c] = await table('RMV2', ['Ana', 'Theo', 'Bea'])
    b!.s.close()
    await until(async () => expect((await lobby('RMV2')).seats).toHaveLength(2))
    a!.s.send({ t: 'remove', id: id(b!) })
    await done(a!)
    expect((await lobby('RMV2')).seatNames).toEqual(['Ana', 'Bea'])
    a!.s.send({ t: 'remove', id: id(c!) })
    await done(a!)
    expect((await lobby('RMV2')).seatNames).toEqual(['Ana'])
  })

  it('is refused from a guest, for the host themselves, and in a match', async () => {
    const [a, b] = await table('RMV3', ['Ana', 'Theo'])
    b!.s.send({ t: 'remove', id: id(a!) })
    expect((await b!.s.next('error')).code).toBe('NOT_HOST')
    a!.s.send({ t: 'remove', id: id(a!) })
    b!.s.send({ t: 'ready', ready: true })
    await done(a!, b!)
    a!.s.send({ t: 'start' })
    await a!.s.next('snapshot')
    a!.s.send({ t: 'remove', id: id(b!) })
    expect((await a!.s.next('error')).code).toBe('NOT_WAITING')
    expect((await lobby('RMV3')).seats.slice(0, 2)).toEqual(['seat-0', 'seat-1'])
  })

  it('clears out a seat held for somebody who is away', async () => {
    const [a, b] = await table('RMV4', ['Ana', 'Theo'])
    b!.s.drop()
    await until(async () => expect((await lobby('RMV4')).connected).toEqual([true, false]))
    a!.s.send({ t: 'remove', id: id(b!) })
    await done(a!)
    expect((await lobby('RMV4')).seats).toHaveLength(1)
  })
})
