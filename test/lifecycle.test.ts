import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { describe, expect, it, vi } from 'vitest'
import { intentRng } from '../src/rng'
import { createRoom, Seat } from './ws'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const stub = (code: string) => env.MATCH.getByName(code)

/** Everyone at the table has pressed Ready: these tests are about what comes after. */
async function table(code: string, n: number, extra: Record<string, unknown> = {}) {
  await createRoom(code, 4, 0, { roundMs: 60_000, ...extra })
  const seats: { s: Seat; seat: number; token: string }[] = []
  for (let i = 0; i < n; i++) {
    const s = await Seat.open(code)
    const w = await s.next('welcome')
    s.send({ t: 'ready', ready: true })
    seats.push({ s, seat: w.seat, token: w.token })
  }
  await wait(20)
  return seats
}

describe('the waiting room', () => {
  it('tells everyone behind a leaver their new seat, so a new host can start', async () => {
    const [a, b, c] = await table('LIF1', 3)
    a!.s.close()
    expect(await b!.s.next('welcome')).toMatchObject({ seat: 0, token: b!.token })
    expect(await c!.s.next('welcome')).toMatchObject({ seat: 1, token: c!.token })
    b!.s.send({ t: 'start' })
    const snap = await c!.s.next('snapshot')
    expect((snap.view as { you: number }).you).toBe(1)
  })

  it('holds the seat of someone who refreshed, and gives it back', async () => {
    const [a, b] = await table('LIF2', 2)
    a!.s.drop()
    await wait(30)
    expect((await stub('LIF2').lobby())!.connected).toEqual([false, true])
    const again = await Seat.open('LIF2', { token: a!.token })
    expect((await again.next('welcome')).seat).toBe(0)
    expect((await stub('LIF2').lobby())!.connected).toEqual([true, true])
    b!.s.close()
  })

  it('frees a held seat once the hold runs out', async () => {
    const [a, b] = await table('LIF3', 2, { seatHoldMs: 20 })
    a!.s.drop()
    await wait(60)
    await runDurableObjectAlarm(stub('LIF3'))
    expect((await b!.s.next('welcome')).seat).toBe(0)
    expect((await stub('LIF3').lobby())!.seats).toHaveLength(1)
  })

  it('a room with someone in it outlives its expiry timer', async () => {
    const [a] = await table('LIF4', 1, { openExpireMs: 400 })
    await wait(450)
    await runDurableObjectAlarm(stub('LIF4'))
    expect((await stub('LIF4').lobby())!.connected).toEqual([true])
    expect((await stub('LIF4').deadlinesForTest())!.expiry).not.toBeNull()
    a!.s.close()
  })

  it('a seat whose socket vanished without a close is found when the next player arrives', async () => {
    const [a] = await table('LIFG', 1)
    // what a restarted object can be left with: a seat marked connected, and no socket behind it
    await runInDurableObject(stub('LIFG'), (_o, ctx) => {
      ctx.storage.sql.exec("INSERT INTO seats (seat, kind, token, connected) VALUES (1, 'human', 'ghost', 1)")
    })
    const b = await Seat.open('LIFG')
    expect((await b.next('welcome')).seat).toBe(2)
    expect((await stub('LIFG').lobby())!.connected).toEqual([true, false, true])
    expect((await stub('LIFG').deadlinesForTest())!.hold).not.toBeNull()
    a!.s.close()
  })

  it('one flapping player does not keep another dead seat alive', async () => {
    const [a, b, c] = await table('LIFH', 3, { seatHoldMs: 150 })
    a!.s.drop()
    await wait(100)
    b!.s.drop()
    await wait(80)
    await runDurableObjectAlarm(stub('LIFH'))
    expect((await stub('LIFH').lobby())!.seats).toHaveLength(2)
    c!.s.close()
  })

  it('a room emptied by a lost connection waits longer than one people left', async () => {
    const [a] = await table('LIFI', 1, { seatHoldMs: 10 })
    a!.s.drop()
    await wait(40)
    await runDurableObjectAlarm(stub('LIFI'))
    expect((await stub('LIFI').deadlinesForTest())!.expiry! - Date.now()).toBeGreaterThan(5 * 60_000)
  })

  it('a room nobody joins expires', async () => {
    await createRoom('LIF5', 2, 0)
    expect((await stub('LIF5').deadlinesForTest())!.expiry).not.toBeNull()
  })

  it('a personal seat token resumes its seat, even after the match started', async () => {
    await createRoom('LIF6', 2, 0, { roundMs: 60_000 })
    const a = await Seat.open('LIF6', { seatToken: 'one' })
    const token = (await a.next('welcome')).token
    const b = await Seat.open('LIF6', { seatToken: 'two' })
    await b.next('welcome')
    b.send({ t: 'ready', ready: true })
    await wait(20)
    a.send({ t: 'start' })
    await a.next('snapshot')
    a.drop()
    const again = await Seat.open('LIF6', { seatToken: 'one' })
    expect(await again.next('welcome')).toMatchObject({ seat: 0, token })
    await again.next('snapshot')
  })
})

describe('driving', () => {
  it('waits out a short disconnect before the pilot takes over', async () => {
    const [a, b] = await table('LIF7', 2, { pilotDelayMs: undefined })
    a!.s.send({ t: 'start' })
    await b!.s.next('snapshot')
    b!.s.drop()
    await wait(30)
    const at = (await stub('LIF7').deadlinesForTest())!.pilot!
    expect(at - Date.now()).toBeGreaterThan(10_000)
  })

  it('gives someone who was away at the start the same grace', async () => {
    const [a, b] = await table('LIFJ', 2, { pilotDelayMs: undefined })
    b!.s.drop()
    await wait(30)
    a!.s.send({ t: 'start' })
    await a!.s.next('snapshot')
    expect((await stub('LIFJ').deadlinesForTest())!.pilot! - Date.now()).toBeGreaterThan(10_000)
  })

  it('other players acting does not push a pending bot move back', async () => {
    await createRoom('LIF8', 2, 1, { roundMs: 60_000, botDelayMs: 5_000 })
    const a = await Seat.open('LIF8')
    await a.next('welcome')
    a.send({ t: 'start' })
    await a.next('snapshot')
    const before = (await stub('LIF8').deadlinesForTest())!.pilot
    await wait(20)
    a.send({ t: 'intent', intent: { type: 'tap' } })
    await a.next('snapshot')
    expect((await stub('LIF8').deadlinesForTest())!.pilot).toBe(before)
  })
})

describe('expiry', () => {
  it('does not delete a room while a seat in it is still held', async () => {
    const [a] = await table('LIFL', 1)
    a!.s.drop()
    await wait(30)
    await runInDurableObject(stub('LIFL'), async (o, ctx) => {
      ctx.storage.sql.exec("INSERT OR REPLACE INTO timers (k, at) VALUES ('expiry', 1)")
      await o.alarm()
    })
    const back = await Seat.open('LIFL', { token: a!.token })
    expect((await back.next('welcome')).seat).toBe(0)
  })

  it('a timer that was moved on by another in the same alarm does not fire', async () => {
    const [a, b] = await table('LIFM', 2)
    a!.s.send({ t: 'start' })
    await b!.s.next('snapshot')
    await runInDurableObject(stub('LIFM'), async (o, ctx) => {
      // the abandon timer ends the match and clears the game timer that came due with it
      ctx.storage.sql.exec("INSERT OR REPLACE INTO timers (k, at) VALUES ('abandon', 1), ('game', 2)")
      const fired: string[] = []
      const game = o as unknown as { fireGame(): void }
      const real = game.fireGame.bind(o)
      game.fireGame = () => { fired.push('game'); real() }
      await o.alarm()
      expect(fired).toEqual([])
    })
  })

  it('leaves nothing behind when another timer is overdue in the same alarm', async () => {
    await createRoom('LIFK', 2, 0)
    await runInDurableObject(stub('LIFK'), async (o, ctx) => {
      ctx.storage.sql.exec("INSERT OR REPLACE INTO timers (k, at) VALUES ('expiry', 1), ('hello', 2)")
      await o.alarm()
    })
    const tables = await runInDurableObject(stub('LIFK'), (_o, ctx) =>
      ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'timers'").toArray().length)
    expect(tables).toBe(0)
  })
})

describe('closing', () => {
  it('answers a close, so the client can start reconnecting at once', async () => {
    const [a] = await table('LIFE', 1)
    a!.s.drop()
    await wait(50)
    expect(a!.s.closed).toBe(true)
  })
})

describe('abuse', () => {
  it('closes a socket that floods', async () => {
    const [a] = await table('LIF9', 1)
    for (let i = 0; i < 200; i++) a!.s.send({ t: 'intent', intent: {} })
    // the close is a round trip: wait for it, however busy the machine is
    await vi.waitFor(() => expect(a!.s.closed).toBe(true), 5_000)
    expect(a!.s.inbox.filter((m) => m.t === 'error').length).toBeLessThan(80)
  })

  it('closes a socket that sends an oversized frame', async () => {
    const [a] = await table('LIFA', 1)
    a!.s.sendRaw(JSON.stringify({ t: 'intent', intent: 'x'.repeat(10_000) }))
    await wait(50)
    expect(a!.s.closed).toBe(true)
  })

  it('closes a socket that never says hello', async () => {
    await createRoom('LIFB', 2, 0, { helloMs: 10 })
    const silent = await Seat.open('LIFB', null)
    await wait(40)
    await runDurableObjectAlarm(stub('LIFB'))
    await wait(20)
    expect(silent.closed).toBe(true)
  })
})

describe('randomness', () => {
  it('replays from the seed only in a seeded test room', async () => {
    const seeded = await createRoom('LIFC', 2, 0)
    expect(await seeded.rollForTest()).toBe(intentRng(7, 0).next())
    const open = stub('LIFD')
    await open.create({ players: 2, bots: 0, clientOrigin: 'http://localhost:5173' })
    expect(await open.rollForTest()).not.toBe(await open.rollForTest())
  })
})
