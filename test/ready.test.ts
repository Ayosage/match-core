import { env, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { createRoom, Seat } from './ws'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const lobby = async (code: string) => (await env.MATCH.getByName(code).lobby())!

async function table(code: string, names: string[]) {
  await createRoom(code, 4, 0, { roundMs: 60_000 })
  const out: { s: Seat; token: string }[] = []
  for (const displayName of names) {
    const s = await Seat.open(code, { displayName })
    out.push({ s, token: (await s.next('welcome')).token })
  }
  await wait(10)
  return out
}
/** The newest word on who is ready. */
const people = (s: Seat) => s.inbox.filter((m) => m.t === 'people').at(-1)!.people
const id = (p: { token: string }) => p.token.slice(0, 8)

describe('ready', () => {
  it('holds Start until everyone but the host is ready, and says who is not', async () => {
    const [a, b, c] = await table('RDY1', ['Ana', 'Theo', 'Bea'])
    a!.s.send({ t: 'start' })
    expect(await a!.s.next('error')).toMatchObject({ code: 'NOT_READY', message: '2 people are not ready yet. Wait for them, or remove them.' })
    b!.s.send({ t: 'ready', ready: true })
    await wait(10)
    expect(people(c!.s).map((p) => p.ready)).toEqual([false, true, false])
    a!.s.send({ t: 'start' })
    expect((await a!.s.next('error')).message).toBe('Bea is not ready yet. Wait for them, or remove them.')
    c!.s.send({ t: 'ready', ready: true })
    c!.s.send({ t: 'ready', ready: false })
    await wait(10)
    a!.s.send({ t: 'start' })
    expect((await a!.s.next('error')).code).toBe('NOT_READY')
    c!.s.send({ t: 'ready', ready: true })
    await wait(10)
    a!.s.send({ t: 'start' })
    await a!.s.next('snapshot')
  })

  it('does not wait for somebody who is away, and keeps Ready through a refresh', async () => {
    const [a, b, c] = await table('RDY2', ['Ana', 'Theo', 'Bea'])
    b!.s.send({ t: 'ready', ready: true })
    await wait(10)
    b!.s.drop()
    c!.s.drop()
    await wait(30)
    const back = await Seat.open('RDY2', { token: b!.token })
    await back.next('welcome')
    await wait(10)
    expect(people(back)[1]!.ready).toBe(true)
    a!.s.send({ t: 'start' })
    await a!.s.next('snapshot')
  })

  it('stays with the person when seats move, and the new host needs none', async () => {
    const [a, b, c] = await table('RDY3', ['Ana', 'Theo', 'Bea'])
    c!.s.send({ t: 'ready', ready: true })
    await wait(10)
    a!.s.close()
    await wait(20)
    expect(people(b!.s)).toEqual([{ id: id(b!), ready: false }, { id: id(c!), ready: true }])
    b!.s.send({ t: 'start' })
    await b!.s.next('snapshot')
  })

  it('is forgotten once a game starts', async () => {
    const [a, b] = await table('RDY4', ['Ana', 'Theo'])
    b!.s.send({ t: 'ready', ready: true })
    await wait(10)
    a!.s.send({ t: 'start' })
    await a!.s.next('snapshot')
    b!.s.send({ t: 'ready', ready: true }) // late, and not for this phase
    await wait(10)
    const count = await runInDurableObject(env.MATCH.getByName('RDY4'), (_o, ctx) => ctx.storage.sql.exec("SELECT 1 FROM meta WHERE k LIKE 'ready:%'").toArray().length)
    expect(count).toBe(0)
  })
})

describe('remove', () => {
  it('the host sends one person away; they are told, and their socket can do nothing more', async () => {
    const [a, b, c] = await table('RMV1', ['Ana', 'Theo', 'Bea'])
    c!.s.send({ t: 'ready', ready: true })
    await wait(10)
    a!.s.send({ t: 'remove', id: id(b!) })
    expect((await b!.s.next('error')).code).toBe('REMOVED')
    await wait(20)
    expect(b!.s.closed).toBe(true)
    expect((await lobby('RMV1')).seatNames).toEqual(['Ana', 'Bea'])
    const old = await Seat.open('RMV1', { token: b!.token })
    expect((await old.next('error')).code).toBe('BAD_TOKEN')
    a!.s.send({ t: 'start' })
    await c!.s.next('snapshot')
  })

  it('removes the person meant, even when somebody in front of them left first', async () => {
    const [a, b, c] = await table('RMV2', ['Ana', 'Theo', 'Bea'])
    b!.s.close()
    await wait(20)
    a!.s.send({ t: 'remove', id: id(b!) })
    await wait(20)
    expect((await lobby('RMV2')).seatNames).toEqual(['Ana', 'Bea'])
    a!.s.send({ t: 'remove', id: id(c!) })
    await wait(20)
    expect((await lobby('RMV2')).seatNames).toEqual(['Ana'])
  })

  it('is refused from a guest, for the host themselves, and in a match', async () => {
    const [a, b] = await table('RMV3', ['Ana', 'Theo'])
    b!.s.send({ t: 'remove', id: id(a!) })
    expect((await b!.s.next('error')).code).toBe('NOT_HOST')
    a!.s.send({ t: 'remove', id: id(a!) })
    b!.s.send({ t: 'ready', ready: true })
    await wait(10)
    a!.s.send({ t: 'start' })
    await a!.s.next('snapshot')
    a!.s.send({ t: 'remove', id: id(b!) })
    expect((await a!.s.next('error')).code).toBe('NOT_WAITING')
    expect((await lobby('RMV3')).seats.slice(0, 2)).toEqual(['seat-0', 'seat-1'])
  })

  it('clears out a seat held for somebody who is away', async () => {
    const [a, b] = await table('RMV4', ['Ana', 'Theo'])
    b!.s.drop()
    await wait(30)
    a!.s.send({ t: 'remove', id: id(b!) })
    await wait(10)
    expect((await lobby('RMV4')).seats).toHaveLength(1)
  })
})
