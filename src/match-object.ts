import { DurableObject } from 'cloudflare:workers'
import { clientEnvelopeSchema, type LobbyPayload, type ServerEnvelope } from './envelope'
import { isRuleError, type DriveKind, type GameAdapter, type Rng } from './adapter'
import { intentRng, secureRng } from './rng'
import { EMPTY_ROOM_MS, NO_DEADLINES, dueKeys, earliest, type Deadlines } from './timers'

export interface CreateOptions {
  players: number
  bots: number
  seed?: number
  launched?: boolean
  seatNames?: string[]
  callback?: { url: string; token: string }
  /** The launcher's host: whoever arrives with this seat token takes seat 0, even if others came first. */
  host?: { seatToken: string; displayName?: string }
  clientOrigin: string
  /** Test-only knobs (delays, targetVp, layout); ignored unless env.TEST_KNOBS === '1'. */
  knobs?: Record<string, unknown>
}

/** Validation problems come back as values, not throws: a throw inside the object is logged as an uncaught exception by the runtime. */
export type CreateResult = { status: 'created' } | { status: 'conflict' } | { status: 'invalid'; message: string }

export interface MatchEnv {
  TEST_KNOBS?: string
}

/**
 * The object's public surface: RPC methods the Worker calls, the socket and
 * alarm handlers the runtime calls, and the test-only hooks. Declared here so
 * createMatchObject can carry an explicit return type (declaration emit cannot
 * describe an anonymous class with inherited protected members).
 */
export interface MatchObjectApi<S> {
  create(opts: CreateOptions): Promise<CreateResult>
  lobby(): LobbyPayload | null
  /** The personal links whose people hold a seat. For the launcher only: a token takes its seat. */
  seatTokens(): string[]
  fetch(request: Request): Promise<Response>
  webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void>
  webSocketClose(ws: WebSocket, code?: number): Promise<void>
  webSocketError(ws: WebSocket): Promise<void>
  alarm(): Promise<void>
  /** A seated player's Start and table changes, after the size and flood limits: override these to add a house rule. */
  handleStart(seat: number): void
  handleConfigure(seat: number, players: number, bots: number): void
  handleReady(seat: number, ready: boolean): void
  handleRemove(seat: number, id: string): void
  /** Whose Start it is. They never need to press Ready. */
  hostSeat(): number
  /** How many open tabs one person may have. The oldest closes to make room. */
  socketsPerSeat(): number
  /** Tells the host why the game cannot start yet and returns true. Call it first in a handleStart that changes anything before super's. */
  refuseUnready(): boolean
  /** The part of refuseUnready about a launched room whose host has not arrived. A game that starts some other way calls it itself. */
  refuseHostless(): boolean
  /** What whoever launched it hears about a finished match. `abandoned` closes it with no winner, and null says nothing. */
  reportAs(state: S): 'completed' | 'abandoned' | null
  sendToSeat(seat: number, msg: ServerEnvelope): void
  deadlinesForTest(): Deadlines | null
  stateForTest(): S | null
  loadStateForTest(state: S): void
  rollForTest(): number | null
}

export type MatchObjectClass<S> = new (ctx: DurableObjectState, env: MatchEnv) => MatchObjectApi<S> & DurableObject<MatchEnv>

interface Meta {
  phase: 'waiting' | 'playing' | 'ended'
  targetPlayers: number
  botCount: number
  seed: number
  seq: number
  launched: number
  clientOrigin: string
  callbackUrl: string | null
  callbackToken: string | null
  knobs: string
  createdAt: number
}

/** A `seats` row. A type alias (not an interface) so it satisfies SqlStorage's Record constraint. */
type SeatRow = {
  seat: number
  kind: 'human' | 'bot'
  token: string | null
  seatToken: string | null
  displayName: string | null
  connected: number
}

/** Attached to each hibernating socket so a wake-up knows who is who. */
interface Attachment {
  seat: number
  token: string
  /** Order of arrival: the runtime lists sockets in no promised order. */
  at: number
}

/** A waiting seat survives a refresh or a phone switching apps for this long. */
const SEAT_HOLD_MS = 60_000
const PILOT_GRACE_MS = 15_000
/** A connected socket has this long to say who it is. */
const HELLO_MS = 15_000
const MAX_SOCKETS = 64
/** Counting the ones we closed too: a client that never answers the close must not pile them up. */
const MAX_LINGERING = 2 * MAX_SOCKETS
/** One person's tabs. Past this the oldest closes, so nobody can fill the room's sockets alone. */
const MAX_SOCKETS_PER_SEAT = 6
/** While playing: how often to look for people a restart lost without a close. */
const GHOST_CHECK_MS = 5 * 60_000
/** Every client message is a few hundred bytes at most. */
const MAX_FRAME = 4096
/** Per socket: a burst, then a steady rate no human reaches. */
const BURST = 40
const REFILL_PER_SECOND = 10

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS seats (seat INTEGER PRIMARY KEY, kind TEXT NOT NULL, token TEXT, seatToken TEXT, displayName TEXT, connected INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS timers (k TEXT PRIMARY KEY, at INTEGER);
CREATE TABLE IF NOT EXISTS memory (seat INTEGER PRIMARY KEY, json TEXT NOT NULL);
`

const REMOVED: ServerEnvelope = { t: 'error', code: 'REMOVED', message: 'The host removed you from the room.' }

export function createMatchObject<S, I, V, E>(adapter: GameAdapter<S, I, V, E>): MatchObjectClass<S> {
  return class MatchObject extends DurableObject<MatchEnv> implements MatchObjectApi<S> {
    /**
     * Whether this object has ever been written to, memoised for the instance.
     * A code is named before anyone knows the room exists, so a lookup for a
     * code nobody created reaches a constructor: creating the tables here
     * would let a caller walking the code space mint an object per guess.
     * `null` means not yet asked.
     */
    private schema: boolean | null = null

    private hasSchema(): boolean {
      if (this.schema === null) {
        this.schema =
          this.ctx.storage.sql
            .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
            .toArray().length > 0
      }
      return this.schema
    }

    /** Before any write. Creating the tables is the moment the object starts costing storage. */
    private ensureSchema(): void {
      if (this.hasSchema()) return
      this.ctx.storage.sql.exec(SCHEMA)
      this.schema = true
    }

    /** Message allowance per socket. In memory only: an object that slept had no flood to remember. */
    private buckets = new WeakMap<WebSocket, { left: number; at: number }>()

    private allow(ws: WebSocket): boolean {
      const now = Date.now()
      const b = this.buckets.get(ws) ?? { left: BURST, at: now }
      const left = Math.min(BURST, b.left + ((now - b.at) / 1000) * REFILL_PER_SECOND) - 1
      this.buckets.set(ws, { left, at: now })
      return left >= 0
    }

    /** Seeded test rooms replay; every other room draws from the platform's secure source. */
    private rngFor(meta: Meta, seq: number): Rng {
      return this.metaValue('seeded') === '1' ? intentRng(meta.seed, seq) : secureRng
    }

    private knobMs(name: string, fallback: number): number {
      const v = this.knobs()[name]
      return typeof v === 'number' ? v : fallback
    }

    // ---- storage helpers ---------------------------------------------------

    getMeta(): Meta | null {
      if (!this.hasSchema()) return null
      const rows = this.ctx.storage.sql.exec<{ k: string; v: string }>('SELECT k, v FROM meta').toArray()
      if (rows.length === 0) return null
      const m: Record<string, string> = {}
      for (const r of rows) m[r.k] = r.v
      return {
        phase: m.phase as Meta['phase'],
        targetPlayers: Number(m.targetPlayers),
        botCount: Number(m.botCount),
        seed: Number(m.seed),
        seq: Number(m.seq),
        launched: Number(m.launched),
        clientOrigin: m.clientOrigin ?? '',
        callbackUrl: m.callbackUrl || null,
        callbackToken: m.callbackToken || null,
        knobs: m.knobs ?? '{}',
        createdAt: Number(m.createdAt),
      }
    }

    /** Upsert meta keys. Extra keys beyond `Meta` (seatNames, result, webhook bookkeeping) are allowed. */
    setMeta(patch: Record<string, string | number | null | undefined>): void {
      this.ensureSchema()
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) continue
        this.ctx.storage.sql.exec(
          'INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
          k,
          v === null ? '' : String(v),
        )
      }
    }

    metaValue(k: string): string | null {
      if (!this.hasSchema()) return null
      const row = this.ctx.storage.sql.exec<{ v: string }>('SELECT v FROM meta WHERE k = ?', k).toArray()[0]
      return row ? row.v : null
    }

    seats(): SeatRow[] {
      if (!this.hasSchema()) return []
      return this.ctx.storage.sql
        .exec<SeatRow>('SELECT seat, kind, token, seatToken, displayName, connected FROM seats ORDER BY seat')
        .toArray()
    }

    deadlines(): Deadlines {
      const d: Deadlines = { ...NO_DEADLINES }
      if (!this.hasSchema()) return d
      for (const r of this.ctx.storage.sql
        .exec<{ k: keyof Deadlines; at: number | null }>('SELECT k, at FROM timers')
        .toArray())
        d[r.k] = r.at
      return d
    }

    setDeadline(k: keyof Deadlines, at: number | null): void {
      this.ensureSchema()
      this.ctx.storage.sql.exec('INSERT INTO timers (k, at) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET at = excluded.at', k, at)
    }

    /** One alarm per object: always the earliest stored deadline. */
    armAlarm(): void {
      const at = earliest(this.deadlines())
      if (at === null) void this.ctx.storage.deleteAlarm()
      else void this.ctx.storage.setAlarm(at)
    }

    // ---- RPC ---------------------------------------------------------------

    async create(opts: CreateOptions): Promise<CreateResult> {
      if (this.getMeta() !== null) return { status: 'conflict' }
      if (
        !Number.isInteger(opts.players) ||
        opts.players < adapter.players.min ||
        opts.players > adapter.players.max
      )
        return { status: 'invalid', message: `players must be ${adapter.players.min}..${adapter.players.max}` }
      if (!Number.isInteger(opts.bots) || opts.bots < 0 || opts.bots > opts.players - 1)
        return { status: 'invalid', message: 'bots must be an integer in 0..players-1' }
      const testing = this.env.TEST_KNOBS === '1'
      const knobs = testing ? (opts.knobs ?? {}) : {}
      const wanted = typeof opts.seed === 'number' ? opts.seed : knobs.seed
      const seed = testing && typeof wanted === 'number' ? wanted : Math.floor(Math.random() * 2 ** 31)
      const now = Date.now()
      this.setMeta({
        phase: 'waiting',
        targetPlayers: opts.players,
        botCount: opts.bots,
        seed,
        seeded: testing && typeof wanted === 'number' ? 1 : 0,
        seq: 0,
        launched: opts.launched ? 1 : 0,
        clientOrigin: opts.clientOrigin,
        callbackUrl: opts.callback?.url ?? null,
        callbackToken: opts.callback?.token ?? null,
        knobs: JSON.stringify(knobs),
        createdAt: now,
        // seatNames from a launch pre-label seats in order as humans arrive
        seatNames: JSON.stringify(opts.seatNames ?? []),
        hostSeatToken: opts.host?.seatToken ?? null,
        hostDisplayName: opts.host?.displayName ?? null,
      })
      this.setDeadline('expiry', now + this.knobMs(opts.launched ? 'launchExpireMs' : 'openExpireMs', EMPTY_ROOM_MS))
      this.armAlarm()
      return { status: 'created' }
    }

    lobby(): LobbyPayload | null {
      const meta = this.getMeta()
      if (!meta) return null
      const seats = this.seats()
      const names = JSON.parse(this.metaValue('seatNames') ?? '[]') as string[]
      return {
        phase: meta.phase,
        seats: seats.map((s) => (s.kind === 'bot' ? `bot-${s.seat}` : `seat-${s.seat}`)),
        connected: seats.map((s) => s.connected === 1),
        targetPlayers: meta.targetPlayers,
        botCount: meta.botCount,
        // Positional: seat i reads seatNames[i]; '' means unnamed (the client falls back to Player N).
        seatNames: seats.map((s, i) => s.displayName ?? names[i] ?? ''),
      }
    }

    seatTokens(): string[] {
      return this.seats().flatMap((s) => (s.kind === 'human' && s.seatToken ? [s.seatToken] : []))
    }

    // ---- sockets -----------------------------------------------------------

    async fetch(request: Request): Promise<Response> {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 })
      if (this.getMeta() === null) return new Response('no such match', { status: 404 })
      if (this.openSockets().length >= MAX_SOCKETS || this.ctx.getWebSockets().length >= MAX_LINGERING) return new Response('too many connections', { status: 429 })
      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket]
      // Not yet a seat: hello assigns one and writes the attachment.
      this.ctx.acceptWebSocket(server)
      server.serializeAttachment({ since: Date.now() })
      if (this.deadlines().hello === null) {
        this.setDeadline('hello', Date.now() + this.knobMs('helloMs', HELLO_MS))
        this.armAlarm()
      }
      return new Response(null, { status: 101, webSocket: client })
    }

    /** The runtime can still list a socket we closed, until the other side agrees. */
    openSockets(): WebSocket[] {
      return this.ctx.getWebSockets().filter((o) => o.readyState === WebSocket.OPEN)
    }

    send(ws: WebSocket, msg: ServerEnvelope): void {
      try {
        ws.send(JSON.stringify(msg))
      } catch {
        // closed between wake and send; webSocketClose will follow
      }
    }

    attachment(ws: WebSocket): Attachment | null {
      const a = ws.deserializeAttachment() as Partial<Attachment> | null | undefined
      return typeof a?.seat === 'number' && typeof a.token === 'string' ? { seat: a.seat, token: a.token, at: a.at ?? 0 } : null
    }

    sendToSeat(seat: number, msg: ServerEnvelope): void {
      for (const ws of this.openSockets()) {
        if (this.attachment(ws)?.seat === seat) this.send(ws, msg)
      }
    }

    broadcastLobby(): void {
      const lobby = this.lobby()
      if (!lobby) return
      const people = lobby.phase === 'waiting' ? this.people() : null
      for (const ws of this.openSockets()) {
        this.send(ws, { t: 'lobby', ...lobby })
        if (people) this.send(ws, { t: 'people', people })
      }
    }

    // ---- ready ---------------------------------------------------------------

    /** Seat by seat. The id is a sliver of the token: stable for the person, and no use for taking their seat. */
    people(): { id: string; ready: boolean }[] {
      return this.seats().map((s) => ({ id: s.token?.slice(0, 8) ?? `bot-${s.seat}`, ready: this.isReady(s) }))
    }

    isReady(s: SeatRow): boolean {
      return s.kind === 'bot' || this.metaValue(`ready:${s.token}`) === '1'
    }

    hostSeat(): number {
      return 0
    }

    socketsPerSeat(): number {
      return MAX_SOCKETS_PER_SEAT
    }

    /** Kept by token, so it survives a refresh and a change of seat. */
    handleReady(seat: number, ready: boolean): void {
      if (this.getMeta()?.phase !== 'waiting') return
      const row = this.seats().find((s) => s.seat === seat)
      if (!row?.token || this.isReady(row) === ready) return
      this.setMeta({ [`ready:${row.token}`]: ready ? 1 : 0 })
      this.broadcastLobby()
    }

    refuseHostless(): boolean {
      if (this.hostChair() === 0) return false
      const name = this.metaValue('hostDisplayName') || 'The person who opened this game'
      this.sendToSeat(this.hostSeat(), { t: 'error', code: 'HOST_AWAY', message: `${name} opened this game and is not here yet. If they do not come within five minutes, you can start it.` })
      return true
    }

    refuseUnready(): boolean {
      // a restart can lose a close, and nobody should wait for a seat with no one in it
      const before = this.seats().filter((s) => s.connected === 1).length
      this.reconcileSeats()
      if (this.seats().filter((s) => s.connected === 1).length !== before) this.broadcastLobby()
      if (this.refuseHostless()) return true
      const host = this.hostSeat()
      // somebody who is away cannot press it, and must not hold up the rest
      const slow = this.seats().filter((s) => s.connected === 1 && s.seat !== host && !this.isReady(s))
      if (slow.length === 0) return false
      const first = slow[0]!.seat
      const who = slow.length > 1 ? `${slow.length} people are` : `${this.lobby()!.seatNames[first] || `Player ${first + 1}`} is`
      this.sendToSeat(host, { t: 'error', code: 'NOT_READY', message: `${who} not ready yet. Wait for them, or remove them.` })
      return true
    }

    handleRemove(seat: number, id: string): void {
      if (seat !== this.hostSeat())
        return this.sendToSeat(seat, { t: 'error', code: 'NOT_HOST', message: 'Only the host can remove someone.' })
      if (this.getMeta()?.phase !== 'waiting')
        return this.sendToSeat(seat, { t: 'error', code: 'NOT_WAITING', message: 'The match has already started.' })
      const at = this.people().findIndex((p) => p.id === id)
      const row = this.seats()[at]
      if (!row?.token || row.seat === seat) return // they left first
      const theirs = this.ctx.getWebSockets().filter((ws) => this.attachment(ws)?.token === row.token)
      // Unseat the sockets first: anything still on its way from them must not act for whoever gets the number next.
      for (const ws of theirs) ws.serializeAttachment({ since: Date.now() })
      // their page would walk straight back in by itself. Coming back on purpose, by code or link, stays possible.
      this.setMeta({ [`removed:${row.token}`]: 1 })
      this.freeSeats([row.seat])
      for (const ws of theirs) {
        this.send(ws, REMOVED)
        void this.drop(ws, 4001, 'removed')
      }
    }

    async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
      // closed from our side: whatever the other end still sends must not be acted on
      if (ws.readyState !== WebSocket.OPEN) return
      if ((typeof raw === 'string' ? raw.length : raw.byteLength) > MAX_FRAME) return this.drop(ws, 1009, 'message too large')
      if (!this.allow(ws)) return this.drop(ws, 1008, 'too many messages')
      let parsed: unknown
      try {
        parsed = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw))
      } catch {
        return this.send(ws, { t: 'error', code: 'BAD_MESSAGE', message: 'malformed message' })
      }
      const env = clientEnvelopeSchema.safeParse(parsed)
      if (!env.success) return this.send(ws, { t: 'error', code: 'BAD_MESSAGE', message: 'malformed message' })
      if (env.data.t === 'hello') return this.handleHello(ws, env.data)
      // by token: seat numbers move, and one that was given up belongs to somebody else
      const token = this.attachment(ws)?.token
      const seat = token ? this.seats().find((s) => s.token === token)?.seat : undefined
      if (seat === undefined) return
      switch (env.data.t) {
        case 'start':
          return this.handleStart(seat)
        case 'configure':
          return this.handleConfigure(seat, env.data.players, env.data.bots)
        case 'ready':
          return this.handleReady(seat, env.data.ready)
        case 'remove':
          return this.handleRemove(seat, env.data.id)
        case 'intent':
          return this.handleIntent(seat, env.data.intent)
      }
    }

    /** Close from our side, and settle the seat now: the runtime may not report a close we made. */
    private drop(ws: WebSocket, code: number, reason: string): Promise<void> | void {
      if (ws.readyState !== WebSocket.OPEN) return
      try {
        ws.close(code, reason)
      } catch {
        // already closed
      }
      return this.webSocketClose(ws, code)
    }

    handleHello(ws: WebSocket, hello: { token?: string; seatToken?: string; displayName?: string }): void {
      if (ws.readyState !== WebSocket.OPEN) return // on its way out: it must not take a seat
      const meta = this.getMeta()
      if (!meta) return this.send(ws, { t: 'error', code: 'NOT_FOUND', message: 'no such match' })
      const already = this.attachment(ws)
      if (already) return this.send(ws, { t: 'welcome', seat: already.seat, token: already.token })
      if (hello.token && this.metaValue(`removed:${hello.token}`) === '1') return this.send(ws, REMOVED)
      // Reconnect: token matches a human seat.
      if (hello.token) {
        const row = this.seats().find((s) => s.kind === 'human' && s.token === hello.token)
        if (!row) return this.send(ws, { t: 'error', code: 'BAD_TOKEN', message: 'token invalid or expired' })
        return this.seatSocket(ws, row.seat, row.token!, true)
      }
      this.reconcileSeats()
      const seats = this.seats()
      // A personal link names its player, so it brings them back to their seat from any browser, at any point.
      const own = hello.seatToken ? seats.find((s) => s.kind === 'human' && s.seatToken === hello.seatToken) : undefined
      if (own) return this.seatSocket(ws, own.seat, own.token!, true)
      if (meta.phase !== 'waiting')
        return this.send(ws, { t: 'error', code: 'NOT_WAITING', message: 'match already started' })
      const humansWanted = meta.targetPlayers - meta.botCount
      const hostToken = this.metaValue('hostSeatToken')
      const isHost = !!hostToken && hello.seatToken === hostToken
      // once somebody else has become host, arriving late or coming back does not take it from them
      const chair = this.hostChair()
      const kept = isHost ? 0 : chair
      if (seats.filter((s) => s.kind === 'human').length + kept >= humansWanted)
        return this.send(ws, { t: 'error', code: 'FULL', message: 'match is full' })
      if (isHost) this.setMeta({ hostCame: 1 })
      // control characters would break whoever stores the name after us
      const named = hello.displayName?.replace(/[\p{Cc}\p{Cs}]/gu, '').trim()
      const displayName = named || (isHost ? this.metaValue('hostDisplayName') : null)
      let seat = seats.length
      const token = crypto.randomUUID()
      this.ctx.storage.sql.exec(
        'INSERT INTO seats (seat, kind, token, seatToken, displayName, connected) VALUES (?, ?, ?, ?, ?, 1)',
        seat,
        'human',
        token,
        hello.seatToken ?? null,
        displayName,
      )
      if (isHost && chair === 1 && seat !== 0) {
        // The launcher's host owns seat 0: swap with whoever sat there and tell them their new seat.
        this.ctx.storage.sql.exec('UPDATE seats SET seat = -1 WHERE seat = 0')
        this.ctx.storage.sql.exec('UPDATE seats SET seat = 0 WHERE seat = ?', seat)
        this.ctx.storage.sql.exec('UPDATE seats SET seat = ? WHERE seat = -1', seat)
        for (const o of this.ctx.getWebSockets()) {
          const a = this.attachment(o)
          if (a?.seat === 0) {
            o.serializeAttachment({ ...a, seat })
            this.send(o, { t: 'welcome', seat, token: a.token })
          }
        }
        seat = 0
      }
      // Nothing starts on its own: the host presses Start when the table is ready.
      this.seatSocket(ws, seat, token, false)
    }

    /** 1 while a launcher's host has yet to arrive for the first time: their chair is kept, however many strangers come first. */
    hostChair(): number {
      const token = this.metaValue('hostSeatToken')
      if (!token || this.metaValue('hostCame') === '1') return 0
      if (!this.seats().some((s) => s.seatToken === token)) return Date.now() < this.getMeta()!.createdAt + this.knobMs('launchExpireMs', EMPTY_ROOM_MS) ? 1 : 0
      this.setMeta({ hostCame: 1 }) // sat down before this was being written
      return 0
    }

    /** Host only, while waiting: resize the table. Never starts it; that is the host's Start. */
    handleConfigure(seat: number, players: number, bots: number): void {
      const meta = this.getMeta()!
      if (seat !== 0)
        return this.sendToSeat(seat, { t: 'error', code: 'NOT_HOST', message: 'Only the host can change the table.' })
      if (meta.phase !== 'waiting')
        return this.sendToSeat(seat, { t: 'error', code: 'NOT_WAITING', message: 'The match has already started.' })
      const { min, max } = adapter.players
      if (!Number.isInteger(players) || players < min || players > max)
        return this.sendToSeat(seat, { t: 'error', code: 'BAD_CONFIG', message: `Players must be ${min} to ${max}.` })
      if (!Number.isInteger(bots) || bots < 0 || bots > players - 1)
        return this.sendToSeat(seat, { t: 'error', code: 'BAD_CONFIG', message: `Bots must be 0 to ${players - 1}.` })
      const humans = this.seats().filter((s) => s.kind === 'human').length + this.hostChair()
      if (humans > players - bots)
        return this.sendToSeat(seat, {
          t: 'error',
          code: 'BAD_CONFIG',
          message: `${humans} players are already seated, so that table needs at least ${humans} human seats.`,
        })
      this.setMeta({ targetPlayers: players, botCount: bots })
      this.broadcastLobby()
    }

    /** Bind the socket to a seat, welcome it, and tell everyone the lobby changed. */
    seatSocket(ws: WebSocket, seat: number, token: string, rejoin: boolean): void {
      const mine = this.openSockets()
        .map((o) => ({ o, a: this.attachment(o) }))
        .filter(({ o, a }) => o !== ws && a?.token === token)
        .sort((x, y) => x.a!.at - y.a!.at)
      ws.serializeAttachment({ seat, token, at: Math.max(Date.now(), (mine.at(-1)?.a!.at ?? 0) + 1) } satisfies Attachment)
      for (const { o } of mine.slice(0, Math.max(0, mine.length + 1 - this.socketsPerSeat()))) void this.drop(o, 4000, 'opened elsewhere')
      this.ctx.storage.sql.exec('UPDATE seats SET connected = 1 WHERE seat = ?', seat)
      this.setMeta({ [`droppedAt:${seat}`]: null })
      // Somebody is here: push the empty-room timer out, but keep one, since a restart can lose a
      // socket without a close event. fireExpiry looks again (an ended match keeps its own timer).
      if (this.getMeta()?.phase === 'waiting') {
        this.setDeadline('expiry', Date.now() + this.knobMs('openExpireMs', EMPTY_ROOM_MS))
        this.armAlarm()
      }
      this.send(ws, { t: 'welcome', seat, token })
      this.broadcastLobby()
      if (rejoin) this.onRejoin(seat)
    }

    // ---- state -------------------------------------------------------------

    loadState(): S | null {
      if (!this.hasSchema()) return null
      const row = this.ctx.storage.sql.exec<{ json: string }>('SELECT json FROM state WHERE id = 1').toArray()[0]
      return row ? (JSON.parse(row.json) as S) : null
    }

    saveState(state: S, seq: number): void {
      this.ensureSchema()
      // Two writes, no await between them: coalesced into one transaction.
      this.ctx.storage.sql.exec(
        'INSERT INTO state (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json',
        JSON.stringify(state),
      )
      this.setMeta({ seq })
    }

    knobs(): Record<string, unknown> {
      return JSON.parse(this.metaValue('knobs') ?? '{}') as Record<string, unknown>
    }

    /** Seat the bots after the humans present, create the game for the seated count, and go. */
    startGame(): void {
      const meta = this.getMeta()!
      const humans = this.seats().length
      // Create first: if the game refuses, nothing has been written and Start can be pressed again.
      const knobs = this.knobs()
      const now = Date.now()
      const state = adapter.create({ ...knobs, playerCount: humans + meta.botCount, seed: meta.seed, now }, this.rngFor(meta, 0))
      for (let i = 0; i < meta.botCount; i++) {
        this.ctx.storage.sql.exec(
          'INSERT INTO seats (seat, kind, token, seatToken, displayName, connected) VALUES (?, ?, NULL, NULL, ?, 1)',
          humans + i,
          'bot',
          `Bot ${i + 1}`,
        )
      }
      this.saveState(state, 0)
      this.syncGameDeadline(state)
      this.setMeta({ phase: 'playing' })
      // a room that opens again asks again
      this.ctx.storage.sql.exec("DELETE FROM meta WHERE k LIKE 'ready:%'")
      // whoever is away right now gets the same grace as someone who drops mid-match
      for (const s of this.seats()) if (s.connected === 0) this.setMeta({ [`droppedAt:${s.seat}`]: now })
      this.setDeadline('expiry', now + this.knobMs('ghostCheckMs', GHOST_CHECK_MS))
      this.setDeadline('hold', null)
      this.broadcastLobby()
      this.broadcastViews()
      this.scheduleDriving()
    }

    /** Host only, while waiting: start with the people present; bots take every empty seat. */
    handleStart(seat: number): void {
      const meta = this.getMeta()!
      if (seat !== 0)
        return this.sendToSeat(seat, { t: 'error', code: 'NOT_HOST', message: 'Only the host can start the match.' })
      if (meta.phase !== 'waiting')
        return this.sendToSeat(seat, { t: 'error', code: 'NOT_WAITING', message: 'The match has already started.' })
      if (this.refuseUnready()) return
      const humans = this.seats().length
      this.setMeta({ botCount: meta.targetPlayers - humans })
      try {
        this.startGame()
      } catch (e) {
        console.error('could not create the game', e)
        this.setMeta({ botCount: meta.botCount })
        this.sendToSeat(seat, { t: 'error', code: 'START_FAILED', message: 'The match could not start. Press Start again.' })
      }
    }

    handleIntent(seat: number, raw: unknown): void {
      const parsed = adapter.intentSchema.safeParse(raw)
      if (!parsed.success)
        return this.sendToSeat(seat, { t: 'error', code: 'BAD_MESSAGE', message: 'Malformed intent.' })
      const meta = this.getMeta()!
      if (meta.phase !== 'playing')
        return this.sendToSeat(seat, { t: 'error', code: 'NOT_PLAYING', message: 'The match is not in progress.' })
      this.applyAndBroadcast({ ...(parsed.data as object), player: seat } as I & { player: number }, seat)
    }

    /** Single choke point: every state change flows through here. The SQLite write lands before any send. */
    applyAndBroadcast(intent: I & { player: number }, errorTo?: number): void {
      const meta = this.getMeta()!
      const state = this.loadState()
      if (!state || meta.phase !== 'playing') return
      const result = adapter.apply(state, intent, this.rngFor(meta, meta.seq + 1), Date.now())
      if (isRuleError(result)) {
        if (errorTo !== undefined)
          return this.sendToSeat(errorTo, { t: 'error', code: result.code, message: result.message })
        // A driven seat has no client to correct it; re-arm and shout, since the brains should never reach this.
        console.warn(
          `[match ${this.ctx.id.name ?? this.ctx.id.toString().slice(0, 8)}] driven seat ${intent.player} rejected: ${result.code} ${result.message}`,
        )
        this.scheduleDriving()
        return
      }
      const seq = meta.seq + 1
      this.saveState(result, seq)
      this.syncGameDeadline(result)
      const events = adapter.events(state, intent, result)
      this.broadcastViews(events)
      if (adapter.isEnded(result)) {
        this.setMeta({ phase: 'ended' })
        this.setDeadline('game', null)
        for (const ws of this.openSockets()) this.send(ws, { t: 'ended', reason: 'win', winner: adapter.winner(result) })
        this.onEnded(result)
        return
      }
      this.scheduleDriving()
      this.syncOfferWindow(result)
    }

    broadcastViews(events: E[] = []): void {
      const state = this.loadState()
      const meta = this.getMeta()
      if (!state || !meta) return
      for (const row of this.seats()) {
        if (row.kind !== 'human') continue
        const msg: ServerEnvelope = {
          t: 'snapshot',
          seq: meta.seq,
          view: adapter.view(state, row.seat),
          ...(events.length > 0 ? { events: events.map((e) => adapter.redactEvent(e, row.seat)) } : {}),
        }
        this.sendToSeat(row.seat, msg)
      }
    }

    // ---- driving: pilots and bots on the single alarm ------------------------

    humansConnected(): number {
      return this.seats().filter((s) => s.kind === 'human' && s.connected === 1).length
    }

    memoryFor(seat: number): unknown {
      if (!this.hasSchema()) return undefined
      const row = this.ctx.storage.sql.exec<{ json: string }>('SELECT json FROM memory WHERE seat = ?', seat).toArray()[0]
      return row ? JSON.parse(row.json) : undefined
    }

    setMemory(seat: number, memory: unknown): void {
      this.ensureSchema()
      this.ctx.storage.sql.exec(
        'INSERT INTO memory (seat, json) VALUES (?, ?) ON CONFLICT(seat) DO UPDATE SET json = excluded.json',
        seat,
        JSON.stringify(memory ?? null),
      )
    }

    /**
     * A seat's stored memory plus the live offer-window flag. Both the probe and
     * the real drive must see the same flag: the stored copy is stale the moment
     * the window resolves, and a probe that trusts it never arms the alarm.
     */
    driveMemory(seat: number): unknown {
      const offerDeadlineHit = this.metaValue('offerDeadlineHit') === '1'
      const mem = this.memoryFor(seat)
      // A seat that has never driven has no memory yet; the flag must still reach the adapter.
      return { ...(typeof mem === 'object' && mem !== null ? (mem as object) : {}), offerDeadlineHit }
    }

    /** First seat with no human that the game is waiting on, and its kind. Of several people who are away, the one gone longest. */
    nextDrivenSeat(state: S): { seat: number; kind: DriveKind } | null {
      let away: { seat: number; since: number } | null = null
      for (const row of this.seats()) {
        if (row.kind === 'human' && row.connected === 1) continue
        const kind: DriveKind = row.kind === 'bot' ? 'bot' : 'pilot'
        // The probe rng only asks "is anything pending?"; the real rng is used when the alarm fires.
        const probe = adapter.drive(state, row.seat, kind, { next: () => 0 }, this.driveMemory(row.seat))
        if (probe.intent === null) continue
        if (kind === 'bot') {
          if (away) break
          return { seat: row.seat, kind }
        }
        const since = Number(this.metaValue(`droppedAt:${row.seat}`) || 0)
        if (!away || since < away.since) away = { seat: row.seat, since }
      }
      return away && { seat: away.seat, kind: 'pilot' }
    }

    /** Arm (or clear) the pilot deadline for the next driven seat. Replaces the Colyseus room's schedulePilot. */
    scheduleDriving(): void {
      const meta = this.getMeta()
      const state = this.loadState()
      if (!meta || !state || meta.phase !== 'playing' || this.humansConnected() === 0) {
        this.setDeadline('pilot', null) // paused while abandoned (spec §4)
        this.armAlarm()
        return
      }
      const next = this.nextDrivenSeat(state)
      if (!next) {
        this.setDeadline('pilot', null)
      } else {
        const knobs = this.knobs()
        const override = next.kind === 'bot' ? knobs.botDelayMs : knobs.pilotDelayMs
        const now = Date.now()
        let at = now + (typeof override === 'number' ? override : adapter.driveDelayMs(next.kind))
        if (next.kind === 'pilot' && typeof override !== 'number') {
          const droppedAt = Number(this.metaValue(`droppedAt:${next.seat}`) || 0)
          at = Math.max(at, droppedAt + (adapter.pilotGraceMs ?? PILOT_GRACE_MS))
        }
        // A move already on its way keeps its time, or someone else acting over and over would hold it off for good.
        const pending = this.deadlines().pilot
        if (pending !== null && this.metaValue('pilotSeat') === String(next.seat)) at = Math.min(at, pending)
        this.setDeadline('pilot', at)
        this.setMeta({ pilotSeat: next.seat })
      }
      this.armAlarm()
    }

    firePilot(): void {
      this.setDeadline('pilot', null)
      const meta = this.getMeta()
      const state = this.loadState()
      if (!meta || !state || meta.phase !== 'playing' || this.humansConnected() === 0) return
      // Re-derive: the seat that was pending may have reconnected while the alarm was armed.
      const next = this.nextDrivenSeat(state)
      if (!next) return
      const { intent, memory } = adapter.drive(state, next.seat, next.kind, this.rngFor(meta, meta.seq + 1), this.driveMemory(next.seat))
      this.setMemory(next.seat, memory)
      if (intent) this.applyAndBroadcast(intent)
      else this.scheduleDriving()
    }

    /** The game's own deadline, if the adapter has one, as the sixth stored timer. */
    syncGameDeadline(state: S): void {
      if (!adapter.deadline) return
      const paused = adapter.resume !== undefined && this.humansConnected() === 0
      const at = paused || adapter.isEnded(state) ? null : adapter.deadline(state)
      this.setDeadline('game', at)
      this.armAlarm()
    }

    /** The game deadline passed: let the adapter move the state on, through the usual broadcast path. */
    fireGame(): void {
      this.setDeadline('game', null)
      const meta = this.getMeta()
      const state = this.loadState()
      if (!meta || !state || meta.phase !== 'playing' || !adapter.expire) return
      this.advance(meta, adapter.expire(state, Date.now(), this.rngFor(meta, meta.seq + 1)))
    }

    /** The game moved on without an intent: save, tell everyone, and end the match if that ended it. */
    advance(meta: Meta, { state: next, events }: { state: S; events: E[] }): void {
      const seq = meta.seq + 1
      this.saveState(next, seq)
      this.broadcastViews(events)
      if (adapter.isEnded(next)) {
        this.setMeta({ phase: 'ended' })
        for (const ws of this.openSockets()) this.send(ws, { t: 'ended', reason: 'win', winner: adapter.winner(next) })
        this.onEnded(next)
        return
      }
      this.syncGameDeadline(next)
      this.scheduleDriving()
      this.syncOfferWindow(next)
    }

    /** A bot's own offer stays open for offerWindowMs, or until every other seat answered. */
    syncOfferWindow(state: S): void {
      const { open, everyoneAnswered } = adapter.offerWindow(state)
      const current = this.seats().find((s) => s.seat === adapter.currentSeat(state))
      if (!open || current?.kind !== 'bot') {
        this.setDeadline('offer', null)
        this.setMeta({ offerDeadlineHit: 0 })
        this.armAlarm()
        return
      }
      if (everyoneAnswered) {
        // Nobody else can answer now; resolve instead of idling out the window.
        this.setDeadline('offer', null)
        this.setMeta({ offerDeadlineHit: 1 })
        this.scheduleDriving()
        return
      }
      if (this.deadlines().offer === null) {
        const knobs = this.knobs()
        const windowMs = typeof knobs.offerWindowMs === 'number' ? knobs.offerWindowMs : adapter.offerWindowMs
        this.setDeadline('offer', Date.now() + windowMs)
        this.armAlarm()
      }
    }

    async alarm(): Promise<void> {
      const now = Date.now()
      for (const key of dueKeys(this.deadlines(), now)) {
        // an earlier one in this same alarm may have cleared or moved it
        const at = this.deadlines()[key]
        if (at === null || at > now) continue
        switch (key) {
          case 'pilot':
            this.firePilot()
            break
          case 'offer':
            this.setDeadline('offer', null)
            this.setMeta({ offerDeadlineHit: 1 })
            this.scheduleDriving()
            break
          case 'abandon':
            await this.fireAbandon()
            break
          case 'expiry':
            await this.fireExpiry()
            break
          case 'webhook':
            await this.fireWebhook()
            break
          case 'game':
            this.fireGame()
            break
          case 'hold':
            this.fireHold()
            break
          case 'hello':
            this.fireHello()
            break
        }
        // the room expired just now: anything more would write its tables back
        if (!this.hasSchema()) return
      }
      this.armAlarm()
    }

    /** TEST_KNOBS only: read the game state. */
    stateForTest(): S | null {
      return this.env.TEST_KNOBS === '1' ? this.loadState() : null
    }

    /** TEST_KNOBS only: replace the game state (seq unchanged) and schedule it as if it had just been applied. */
    loadStateForTest(state: S): void {
      if (this.env.TEST_KNOBS !== '1') return
      const meta = this.getMeta()
      if (!meta) return
      this.saveState(state, meta.seq)
      this.scheduleDriving()
      this.syncOfferWindow(state)
    }

    /** TEST_KNOBS only: expose the deadline table. */
    deadlinesForTest(): Deadlines | null {
      return this.env.TEST_KNOBS === '1' ? this.deadlines() : null
    }

    /** TEST_KNOBS only: the first draw of a fresh rng. */
    rollForTest(): number | null {
      const meta = this.getMeta()
      return this.env.TEST_KNOBS === '1' && meta ? this.rngFor(meta, 0).next() : null
    }

    // ---- leave, rejoin, end --------------------------------------------------

    async webSocketClose(ws: WebSocket, code = 1006): Promise<void> {
      // Answer the close, or the browser sits in CLOSING and does not start reconnecting.
      try {
        ws.close(code >= 3000 || code === 1000 ? code : 1000)
      } catch {
        // already closed both ways
      }
      const bound = this.attachment(ws)
      const meta = this.getMeta()
      if (!bound || !meta) return
      // by token: seats renumber, and a socket that was already closing may not have heard its new number
      const row = this.seats().find((s) => s.token === bound.token)
      if (!row) return
      const att = { seat: row.seat, token: bound.token }
      // another socket for the same seat (duplicate tab) keeps the seat connected
      const stillOpen = this.ctx
        .getWebSockets()
        .some((o) => o !== ws && o.readyState === WebSocket.OPEN && this.attachment(o)?.token === att.token)
      if (stillOpen) return
      if (meta.phase === 'waiting') {
        // 1000 is the client's Leave. Anything else is a refresh, a closed tab or a lost network: keep the seat a while.
        if (code === 1000) return this.freeSeats([att.seat])
        this.holdSeat(att.seat, att.token)
        this.broadcastLobby()
        return
      }
      if (meta.phase !== 'playing') return
      this.markAway([att.seat])
      const before = this.loadState()
      // 1000 is the client's Leave, as in the waiting room
      if (code === 1000 && before && adapter.left) {
        this.advance(meta, adapter.left(before, att.seat, Date.now(), this.rngFor(meta, meta.seq + 1)))
        if (this.getMeta()?.phase !== 'playing') return
      }
      this.afterDrop()
    }

    /** Playing only: these people have no socket any more. */
    markAway(seats: number[]): void {
      for (const seat of seats) {
        this.ctx.storage.sql.exec('UPDATE seats SET connected = 0 WHERE seat = ?', seat)
        this.setMeta({ [`droppedAt:${seat}`]: Date.now() })
      }
      this.broadcastLobby()
    }

    /** Playing only: somebody else moves for them, and with nobody left the match is on its way out. */
    afterDrop(): void {
      this.scheduleDriving()
      if (this.humansConnected() === 0) {
        const state = this.loadState()
        if (state) this.syncGameDeadline(state) // stops the clock, for a game that wants that
        const knobs = this.knobs()
        const abandonMs = typeof knobs.abandonMs === 'number' ? knobs.abandonMs : 10 * 60_000
        if (this.deadlines().abandon === null) this.setDeadline('abandon', Date.now() + abandonMs)
        this.armAlarm()
      }
    }

    /** Waiting only: mark a seat away and start its own countdown. Keyed by token, because seats renumber. */
    holdSeat(seat: number, token: string): void {
      const until = Date.now() + this.knobMs('seatHoldMs', SEAT_HOLD_MS)
      this.ctx.storage.sql.exec('UPDATE seats SET connected = 0 WHERE seat = ?', seat)
      this.setMeta({ [`heldUntil:${token}`]: until })
      if (this.deadlines().hold === null) this.setDeadline('hold', until)
      this.armAlarm()
    }

    /** Seats marked connected with no socket behind them (a restart that lost the close). */
    reconcileSeats(): void {
      const phase = this.getMeta()?.phase
      if (phase !== 'waiting' && phase !== 'playing') return
      const live = new Set(this.openSockets().map((o) => this.attachment(o)?.token))
      const ghosts = this.seats().filter((s) => s.connected === 1 && s.token && !live.has(s.token))
      if (phase === 'waiting') for (const s of ghosts) this.holdSeat(s.seat, s.token!)
      else if (ghosts.length > 0) {
        this.markAway(ghosts.map((s) => s.seat))
        this.afterDrop()
      }
    }

    /** Waiting only: give up these seats and renumber so seats stay 0..n-1 (bots are only added at start). */
    freeSeats(gone: number[], emptyMs = 30_000): void {
      const rest = this.seats().filter((r) => !gone.includes(r.seat))
      for (const s of this.seats())
        if (gone.includes(s.seat)) this.ctx.storage.sql.exec('DELETE FROM meta WHERE k IN (?, ?)', `ready:${s.token}`, `heldUntil:${s.token}`)
      const seatFor = new Map(rest.map((r, i) => [r.seat, i]))
      this.ctx.storage.sql.exec('DELETE FROM seats')
      rest.forEach((r, i) =>
        this.ctx.storage.sql.exec(
          'INSERT INTO seats (seat, kind, token, seatToken, displayName, connected) VALUES (?, ?, ?, ?, ?, ?)',
          i, r.kind, r.token, r.seatToken, r.displayName, r.connected,
        ),
      )
      for (const o of this.ctx.getWebSockets()) {
        const a = this.attachment(o)
        const seat = a ? seatFor.get(a.seat) : undefined
        if (!a || seat === a.seat) continue
        if (seat === undefined) {
          o.serializeAttachment({ since: Date.now() }) // the seat is gone, and its number is not theirs to keep
          continue
        }
        o.serializeAttachment({ ...a, seat })
        // the client has to hear it: its seat decides whose board is its own, and who gets Start
        this.send(o, { t: 'welcome', seat, token: a.token })
      }
      this.broadcastLobby()
      if (rest.length === 0) {
        // soon when its last player pressed Leave, later when they only lost the connection or others were invited
        this.setDeadline('expiry', Date.now() + (this.getMeta()!.launched === 1 ? EMPTY_ROOM_MS : emptyMs))
        this.armAlarm()
      }
    }

    fireHold(): void {
      this.setDeadline('hold', null)
      if (this.getMeta()?.phase !== 'waiting') return
      const now = Date.now()
      const gone: number[] = []
      let next: number | null = null
      for (const s of this.seats()) {
        if (s.connected === 1) continue
        const until = Number(this.metaValue(`heldUntil:${s.token}`) || 0)
        if (until <= now) gone.push(s.seat)
        else next = next === null ? until : Math.min(next, until)
      }
      if (next !== null) this.setDeadline('hold', next)
      if (gone.length > 0) this.freeSeats(gone, EMPTY_ROOM_MS)
    }

    /** Sockets that never said who they are. */
    fireHello(): void {
      this.setDeadline('hello', null)
      const limit = this.knobMs('helloMs', HELLO_MS)
      let next: number | null = null
      for (const ws of this.ctx.getWebSockets()) {
        if (this.attachment(ws) || ws.readyState !== WebSocket.OPEN) continue
        const due = ((ws.deserializeAttachment() as { since?: number } | null)?.since ?? 0) + limit
        if (due <= Date.now()) ws.close(1008, 'no hello')
        else next = next === null ? due : Math.min(next, due)
      }
      if (next !== null) this.setDeadline('hello', next)
    }

    async webSocketError(ws: WebSocket): Promise<void> {
      return this.webSocketClose(ws)
    }

    onRejoin(seat: number): void {
      this.setDeadline('abandon', null)
      const meta = this.getMeta()!
      let state = this.loadState()
      let told = false
      if (meta.phase === 'playing' && state && adapter.resume && this.deadlines().game === null) {
        state = adapter.resume(state, Date.now())
        this.saveState(state, meta.seq)
        this.syncGameDeadline(state)
      }
      if (meta.phase === 'playing' && state && adapter.returned) {
        const next = adapter.returned(state, seat)
        // everybody saw them go, so everybody hears that they are back
        told = JSON.stringify(next) !== JSON.stringify(state)
        state = next
        if (told) {
          this.saveState(state, meta.seq + 1)
          this.broadcastViews()
        }
      }
      if (meta.phase !== 'waiting' && state) {
        if (!told) this.sendToSeat(seat, { t: 'snapshot', seq: meta.seq, view: adapter.view(state, seat) })
        if (meta.phase === 'ended') {
          const reason = this.metaValue('resultStatus') === 'abandoned' ? 'abandoned' : 'win'
          this.sendToSeat(seat, { t: 'ended', reason, winner: adapter.winner(state) })
        }
      }
      this.scheduleDriving()
    }

    onEnded(state: S): void {
      this.setDeadline('pilot', null)
      this.setDeadline('offer', null)
      this.setDeadline('abandon', null)
      this.setDeadline('game', null)
      this.setMeta({ resultStatus: 'completed', resultJson: JSON.stringify(adapter.result(state)) })
      const status = this.reportAs(state)
      if (status) this.queueReport(status)
      // ended rooms delete their storage a day later
      this.setDeadline('expiry', Date.now() + 24 * 60 * 60_000)
      this.armAlarm()
    }

    async fireAbandon(): Promise<void> {
      this.setDeadline('abandon', null)
      const meta = this.getMeta()
      const state = this.loadState()
      if (!meta || meta.phase !== 'playing' || !state) return
      this.setMeta({ phase: 'ended', resultStatus: 'abandoned', resultJson: JSON.stringify(adapter.result(state)) })
      this.setDeadline('pilot', null)
      this.setDeadline('offer', null)
      this.setDeadline('game', null)
      for (const ws of this.openSockets()) this.send(ws, { t: 'ended', reason: 'abandoned', winner: null })
      if (this.reportAs(state)) this.queueReport('abandoned')
      this.setDeadline('expiry', Date.now() + 24 * 60 * 60_000)
    }

    async fireExpiry(): Promise<void> {
      // A waiting room nobody used, or an ended match past its grace: the instance's storage goes away.
      const meta = this.getMeta()
      if (!meta) return this.setDeadline('expiry', null)
      if (meta.phase === 'playing') {
        // nothing expires mid-match: this is the look for people a restart lost
        this.setDeadline('expiry', Date.now() + this.knobMs('ghostCheckMs', GHOST_CHECK_MS))
        return this.reconcileSeats()
      }
      if (meta.phase === 'waiting') {
        this.reconcileSeats()
        if (this.humansConnected() > 0) {
          this.setDeadline('expiry', Date.now() + this.knobMs('openExpireMs', EMPTY_ROOM_MS))
          return
        }
        // someone may still be on their way back; when their hold runs out, freeSeats sets the next expiry
        const held = Math.max(0, ...this.seats().map((s) => Number(this.metaValue(`heldUntil:${s.token}`) || 0)))
        if (held > Date.now()) return this.setDeadline('expiry', held + 30_000)
        // the last match's result is still being sent, and would go with the room
        const report = this.deadlines().webhook
        if (report !== null) return this.setDeadline('expiry', Math.max(report, Date.now()) + 1_000)
      }
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(1000, 'match expired')
        } catch {
          // already gone
        }
      }
      await this.ctx.storage.deleteAll()
      await this.ctx.storage.deleteAlarm()
      // deleteAll drops the tables too. Recording that, rather than rebuilding them,
      // keeps this instance answerable (lobby() -> null) and leaves an expired match
      // costing nothing once it is evicted.
      this.schema = false
    }

    reportAs(_state: S): 'completed' | 'abandoned' | null {
      return 'completed'
    }

    /**
     * The result is written down whole, with the names in it, because the room may
     * open again while it is still being sent. One already on its way goes first,
     * and a later one gives way to it.
     */
    queueReport(status: string): void {
      if (this.metaValue('report') && this.deadlines().webhook !== null) return
      this.setMeta({ report: this.reportBody(status), webhookAttempts: 0 })
      this.setDeadline('webhook', Date.now())
    }

    reportBody(status: string): string {
      const placements = JSON.parse(this.metaValue('resultJson') ?? '[]') as {
        seat: number
        placement: number
        winner: boolean
        stats: Record<string, unknown>
      }[]
      const seats = this.seats()
      return JSON.stringify({
        code: this.ctx.id.name ?? null,
        status,
        seats: placements.map((p) => {
          const row = seats.find((s) => s.seat === p.seat)
          return {
            ...(row?.seatToken ? { seatToken: row.seatToken } : {}),
            ...(row?.displayName ? { displayName: row.displayName } : {}),
            placement: p.placement,
            winner: p.winner,
            stats: p.stats,
          }
        }),
      })
    }

    async fireWebhook(): Promise<void> {
      const meta = this.getMeta()
      if (!meta || !meta.callbackUrl || !meta.callbackToken) {
        this.setDeadline('webhook', null)
        return
      }
      // a match that ended before reports were written down has none
      const body = this.metaValue('report') ?? this.reportBody(this.metaValue('resultStatus') ?? 'completed')
      const attempt = Number(this.metaValue('webhookAttempts') ?? '0') + 1
      let ok = false
      try {
        const res = await fetch(meta.callbackUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${meta.callbackToken}`, 'content-type': 'application/json' },
          body,
        })
        ok = res.ok
      } catch {
        ok = false
      }
      this.setMeta({ webhookAttempts: attempt })
      if (ok || attempt >= 20) this.setDeadline('webhook', null)
      else this.setDeadline('webhook', Date.now() + Math.min(60 * 60_000, 2 ** attempt * 1000)) // 2s, 4s, ... capped at 1h
    }
  }
}
