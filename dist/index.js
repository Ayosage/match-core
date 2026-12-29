import {
  EMPTY_ROOM_MS,
  NO_DEADLINES,
  TIMER_KEYS,
  dueKeys,
  earliest,
  randomCode
} from "./chunk-L65STPAT.js";
import {
  clientEnvelopeSchema,
  lobbyPayloadSchema,
  serverEnvelopeSchema
} from "./chunk-UP34Z6EL.js";

// src/adapter.ts
function isRuleError(x) {
  return typeof x === "object" && x !== null && "code" in x && "message" in x && !("turn" in x);
}

// src/rng.ts
function mulberry32(seed) {
  let a = seed >>> 0;
  return {
    next() {
      a = a + 1831565813 >>> 0;
      let t = a;
      t = Math.imul(t ^ t >>> 15, t | 1);
      t ^= t + Math.imul(t ^ t >>> 7, t | 61);
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    }
  };
}
function intentRng(seed, seq) {
  return mulberry32((seed ^ Math.imul(seq + 1, 2654435769)) >>> 0);
}
var secureRng = {
  next: () => crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296
};

// src/match-object.ts
import { DurableObject } from "cloudflare:workers";
var SEAT_HOLD_MS = 6e4;
var PILOT_GRACE_MS = 15e3;
var HELLO_MS = 15e3;
var MAX_SOCKETS = 64;
var MAX_LINGERING = 2 * MAX_SOCKETS;
var MAX_SOCKETS_PER_SEAT = 6;
var GHOST_CHECK_MS = 5 * 6e4;
var MAX_FRAME = 4096;
var BURST = 40;
var REFILL_PER_SECOND = 10;
var SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS seats (seat INTEGER PRIMARY KEY, kind TEXT NOT NULL, token TEXT, seatToken TEXT, displayName TEXT, connected INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS timers (k TEXT PRIMARY KEY, at INTEGER);
CREATE TABLE IF NOT EXISTS memory (seat INTEGER PRIMARY KEY, json TEXT NOT NULL);
`;
var REMOVED = { t: "error", code: "REMOVED", message: "The host removed you from the room." };
function createMatchObject(adapter) {
  return class MatchObject extends DurableObject {
    /**
     * Whether this object has ever been written to, memoised for the instance.
     * A code is named before anyone knows the room exists, so a lookup for a
     * code nobody created reaches a constructor: creating the tables here
     * would let a caller walking the code space mint an object per guess.
     * `null` means not yet asked.
     */
    schema = null;
    hasSchema() {
      if (this.schema === null) {
        this.schema = this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
      }
      return this.schema;
    }
    /** Before any write. Creating the tables is the moment the object starts costing storage. */
    ensureSchema() {
      if (this.hasSchema()) return;
      this.ctx.storage.sql.exec(SCHEMA);
      this.schema = true;
    }
    /** Message allowance per socket. In memory only: an object that slept had no flood to remember. */
    buckets = /* @__PURE__ */ new WeakMap();
    allow(ws) {
      const now = Date.now();
      const b = this.buckets.get(ws) ?? { left: BURST, at: now };
      const left = Math.min(BURST, b.left + (now - b.at) / 1e3 * REFILL_PER_SECOND) - 1;
      this.buckets.set(ws, { left, at: now });
      return left >= 0;
    }
    /** Seeded test rooms replay; every other room draws from the platform's secure source. */
    rngFor(meta, seq) {
      return this.metaValue("seeded") === "1" ? intentRng(meta.seed, seq) : secureRng;
    }
    knobMs(name, fallback) {
      const v = this.knobs()[name];
      return typeof v === "number" ? v : fallback;
    }
    // ---- storage helpers ---------------------------------------------------
    getMeta() {
      if (!this.hasSchema()) return null;
      const rows = this.ctx.storage.sql.exec("SELECT k, v FROM meta").toArray();
      if (rows.length === 0) return null;
      const m = {};
      for (const r of rows) m[r.k] = r.v;
      return {
        phase: m.phase,
        targetPlayers: Number(m.targetPlayers),
        botCount: Number(m.botCount),
        seed: Number(m.seed),
        seq: Number(m.seq),
        launched: Number(m.launched),
        clientOrigin: m.clientOrigin ?? "",
        callbackUrl: m.callbackUrl || null,
        callbackToken: m.callbackToken || null,
        knobs: m.knobs ?? "{}",
        createdAt: Number(m.createdAt)
      };
    }
    /** Upsert meta keys. Extra keys beyond `Meta` (seatNames, result, webhook bookkeeping) are allowed. */
    setMeta(patch) {
      this.ensureSchema();
      for (const [k, v] of Object.entries(patch)) {
        if (v === void 0) continue;
        this.ctx.storage.sql.exec(
          "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
          k,
          v === null ? "" : String(v)
        );
      }
    }
    metaValue(k) {
      if (!this.hasSchema()) return null;
      const row = this.ctx.storage.sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0];
      return row ? row.v : null;
    }
    seats() {
      if (!this.hasSchema()) return [];
      return this.ctx.storage.sql.exec("SELECT seat, kind, token, seatToken, displayName, connected FROM seats ORDER BY seat").toArray();
    }
    deadlines() {
      const d = { ...NO_DEADLINES };
      if (!this.hasSchema()) return d;
      for (const r of this.ctx.storage.sql.exec("SELECT k, at FROM timers").toArray())
        d[r.k] = r.at;
      return d;
    }
    setDeadline(k, at) {
      this.ensureSchema();
      this.ctx.storage.sql.exec("INSERT INTO timers (k, at) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET at = excluded.at", k, at);
    }
    /** One alarm per object: always the earliest stored deadline. */
    armAlarm() {
      const at = earliest(this.deadlines());
      if (at === null) void this.ctx.storage.deleteAlarm();
      else void this.ctx.storage.setAlarm(at);
    }
    // ---- RPC ---------------------------------------------------------------
    async create(opts) {
      if (this.getMeta() !== null) return { status: "conflict" };
      if (!Number.isInteger(opts.players) || opts.players < adapter.players.min || opts.players > adapter.players.max)
        return { status: "invalid", message: `players must be ${adapter.players.min}..${adapter.players.max}` };
      if (!Number.isInteger(opts.bots) || opts.bots < 0 || opts.bots > opts.players - 1)
        return { status: "invalid", message: "bots must be an integer in 0..players-1" };
      const testing = this.env.TEST_KNOBS === "1";
      const knobs = testing ? opts.knobs ?? {} : {};
      const wanted = typeof opts.seed === "number" ? opts.seed : knobs.seed;
      const seed = testing && typeof wanted === "number" ? wanted : Math.floor(Math.random() * 2 ** 31);
      const now = Date.now();
      this.setMeta({
        phase: "waiting",
        targetPlayers: opts.players,
        botCount: opts.bots,
        seed,
        seeded: testing && typeof wanted === "number" ? 1 : 0,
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
        hostDisplayName: opts.host?.displayName ?? null
      });
      this.setDeadline("expiry", now + this.knobMs(opts.launched ? "launchExpireMs" : "openExpireMs", EMPTY_ROOM_MS));
      this.armAlarm();
      return { status: "created" };
    }
    lobby() {
      const meta = this.getMeta();
      if (!meta) return null;
      const seats = this.seats();
      const names = JSON.parse(this.metaValue("seatNames") ?? "[]");
      return {
        phase: meta.phase,
        seats: seats.map((s) => s.kind === "bot" ? `bot-${s.seat}` : `seat-${s.seat}`),
        connected: seats.map((s) => s.connected === 1),
        targetPlayers: meta.targetPlayers,
        botCount: meta.botCount,
        // Positional: seat i reads seatNames[i]; '' means unnamed (the client falls back to Player N).
        seatNames: seats.map((s, i) => s.displayName ?? names[i] ?? "")
      };
    }
    seatTokens() {
      return this.seats().flatMap((s) => s.kind === "human" && s.seatToken ? [s.seatToken] : []);
    }
    // ---- sockets -----------------------------------------------------------
    async fetch(request) {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      if (this.getMeta() === null) return new Response("no such match", { status: 404 });
      if (this.openSockets().length >= MAX_SOCKETS || this.ctx.getWebSockets().length >= MAX_LINGERING) return new Response("too many connections", { status: 429 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ since: Date.now() });
      if (this.deadlines().hello === null) {
        this.setDeadline("hello", Date.now() + this.knobMs("helloMs", HELLO_MS));
        this.armAlarm();
      }
      return new Response(null, { status: 101, webSocket: client });
    }
    /** The runtime can still list a socket we closed, until the other side agrees. */
    openSockets() {
      return this.ctx.getWebSockets().filter((o) => o.readyState === WebSocket.OPEN);
    }
    send(ws, msg) {
      try {
        ws.send(JSON.stringify(msg));
      } catch {
      }
    }
    attachment(ws) {
      const a = ws.deserializeAttachment();
      return typeof a?.seat === "number" && typeof a.token === "string" ? { seat: a.seat, token: a.token, at: a.at ?? 0 } : null;
    }
    sendToSeat(seat, msg) {
      for (const ws of this.openSockets()) {
        if (this.attachment(ws)?.seat === seat) this.send(ws, msg);
      }
    }
    broadcastLobby() {
      const lobby = this.lobby();
      if (!lobby) return;
      const people = lobby.phase === "waiting" ? this.people() : null;
      for (const ws of this.openSockets()) {
        this.send(ws, { t: "lobby", ...lobby });
        if (people) this.send(ws, { t: "people", people });
      }
    }
    // ---- ready ---------------------------------------------------------------
    /** Seat by seat. The id is a sliver of the token: stable for the person, and no use for taking their seat. */
    people() {
      return this.seats().map((s) => ({ id: s.token?.slice(0, 8) ?? `bot-${s.seat}`, ready: this.isReady(s) }));
    }
    isReady(s) {
      return s.kind === "bot" || this.metaValue(`ready:${s.token}`) === "1";
    }
    hostSeat() {
      return 0;
    }
    socketsPerSeat() {
      return MAX_SOCKETS_PER_SEAT;
    }
    /** Kept by token, so it survives a refresh and a change of seat. */
    handleReady(seat, ready) {
      if (this.getMeta()?.phase !== "waiting") return;
      const row = this.seats().find((s) => s.seat === seat);
      if (!row?.token || this.isReady(row) === ready) return;
      this.setMeta({ [`ready:${row.token}`]: ready ? 1 : 0 });
      this.broadcastLobby();
    }
    refuseHostless() {
      if (this.hostChair() === 0) return false;
      const name = this.metaValue("hostDisplayName") || "The person who opened this game";
      this.sendToSeat(this.hostSeat(), { t: "error", code: "HOST_AWAY", message: `${name} opened this game and is not here yet. If they do not come within five minutes, you can start it.` });
      return true;
    }
    refuseUnready() {
      const before = this.seats().filter((s) => s.connected === 1).length;
      this.reconcileSeats();
      if (this.seats().filter((s) => s.connected === 1).length !== before) this.broadcastLobby();
      if (this.refuseHostless()) return true;
      const host = this.hostSeat();
      const slow = this.seats().filter((s) => s.connected === 1 && s.seat !== host && !this.isReady(s));
      if (slow.length === 0) return false;
      const first = slow[0].seat;
      const who = slow.length > 1 ? `${slow.length} people are` : `${this.lobby().seatNames[first] || `Player ${first + 1}`} is`;
      this.sendToSeat(host, { t: "error", code: "NOT_READY", message: `${who} not ready yet. Wait for them, or remove them.` });
      return true;
    }
    handleRemove(seat, id) {
      if (seat !== this.hostSeat())
        return this.sendToSeat(seat, { t: "error", code: "NOT_HOST", message: "Only the host can remove someone." });
      if (this.getMeta()?.phase !== "waiting")
        return this.sendToSeat(seat, { t: "error", code: "NOT_WAITING", message: "The match has already started." });
      const at = this.people().findIndex((p) => p.id === id);
      const row = this.seats()[at];
      if (!row?.token || row.seat === seat) return;
      const theirs = this.ctx.getWebSockets().filter((ws) => this.attachment(ws)?.token === row.token);
      for (const ws of theirs) ws.serializeAttachment({ since: Date.now() });
      this.setMeta({ [`removed:${row.token}`]: 1 });
      this.freeSeats([row.seat]);
      for (const ws of theirs) {
        this.send(ws, REMOVED);
        void this.drop(ws, 4001, "removed");
      }
    }
    async webSocketMessage(ws, raw) {
      if (ws.readyState !== WebSocket.OPEN) return;
      if ((typeof raw === "string" ? raw.length : raw.byteLength) > MAX_FRAME) return this.drop(ws, 1009, "message too large");
      if (!this.allow(ws)) return this.drop(ws, 1008, "too many messages");
      let parsed;
      try {
        parsed = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
      } catch {
        return this.send(ws, { t: "error", code: "BAD_MESSAGE", message: "malformed message" });
      }
      const env = clientEnvelopeSchema.safeParse(parsed);
      if (!env.success) return this.send(ws, { t: "error", code: "BAD_MESSAGE", message: "malformed message" });
      if (env.data.t === "hello") return this.handleHello(ws, env.data);
      const token = this.attachment(ws)?.token;
      const seat = token ? this.seats().find((s) => s.token === token)?.seat : void 0;
      if (seat === void 0) return;
      switch (env.data.t) {
        case "start":
          return this.handleStart(seat);
        case "configure":
          return this.handleConfigure(seat, env.data.players, env.data.bots);
        case "ready":
          return this.handleReady(seat, env.data.ready);
        case "remove":
          return this.handleRemove(seat, env.data.id);
        case "intent":
          return this.handleIntent(seat, env.data.intent);
      }
    }
    /** Close from our side, and settle the seat now: the runtime may not report a close we made. */
    drop(ws, code, reason) {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.close(code, reason);
      } catch {
      }
      return this.webSocketClose(ws, code);
    }
    handleHello(ws, hello) {
      if (ws.readyState !== WebSocket.OPEN) return;
      const meta = this.getMeta();
      if (!meta) return this.send(ws, { t: "error", code: "NOT_FOUND", message: "no such match" });
      const already = this.attachment(ws);
      if (already) return this.send(ws, { t: "welcome", seat: already.seat, token: already.token });
      if (hello.token && this.metaValue(`removed:${hello.token}`) === "1") return this.send(ws, REMOVED);
      if (hello.token) {
        const row = this.seats().find((s) => s.kind === "human" && s.token === hello.token);
        if (!row) return this.send(ws, { t: "error", code: "BAD_TOKEN", message: "token invalid or expired" });
        return this.seatSocket(ws, row.seat, row.token, true);
      }
      this.reconcileSeats();
      const seats = this.seats();
      const own = hello.seatToken ? seats.find((s) => s.kind === "human" && s.seatToken === hello.seatToken) : void 0;
      if (own) return this.seatSocket(ws, own.seat, own.token, true);
      if (meta.phase !== "waiting")
        return this.send(ws, { t: "error", code: "NOT_WAITING", message: "match already started" });
      const humansWanted = meta.targetPlayers - meta.botCount;
      const hostToken = this.metaValue("hostSeatToken");
      const isHost = !!hostToken && hello.seatToken === hostToken;
      const chair = this.hostChair();
      const kept = isHost ? 0 : chair;
      if (seats.filter((s) => s.kind === "human").length + kept >= humansWanted)
        return this.send(ws, { t: "error", code: "FULL", message: "match is full" });
      if (isHost) this.setMeta({ hostCame: 1 });
      const named = hello.displayName?.replace(/[\p{Cc}\p{Cs}]/gu, "").trim();
      const displayName = named || (isHost ? this.metaValue("hostDisplayName") : null);
      let seat = seats.length;
      const token = crypto.randomUUID();
      this.ctx.storage.sql.exec(
        "INSERT INTO seats (seat, kind, token, seatToken, displayName, connected) VALUES (?, ?, ?, ?, ?, 1)",
        seat,
        "human",
        token,
        hello.seatToken ?? null,
        displayName
      );
      if (isHost && chair === 1 && seat !== 0) {
        this.ctx.storage.sql.exec("UPDATE seats SET seat = -1 WHERE seat = 0");
        this.ctx.storage.sql.exec("UPDATE seats SET seat = 0 WHERE seat = ?", seat);
        this.ctx.storage.sql.exec("UPDATE seats SET seat = ? WHERE seat = -1", seat);
        for (const o of this.ctx.getWebSockets()) {
          const a = this.attachment(o);
          if (a?.seat === 0) {
            o.serializeAttachment({ ...a, seat });
            this.send(o, { t: "welcome", seat, token: a.token });
          }
        }
        seat = 0;
      }
      this.seatSocket(ws, seat, token, false);
    }
    /** 1 while a launcher's host has yet to arrive for the first time: their chair is kept, however many strangers come first. */
    hostChair() {
      const token = this.metaValue("hostSeatToken");
      if (!token || this.metaValue("hostCame") === "1") return 0;
      if (!this.seats().some((s) => s.seatToken === token)) return Date.now() < this.getMeta().createdAt + this.knobMs("launchExpireMs", EMPTY_ROOM_MS) ? 1 : 0;
      this.setMeta({ hostCame: 1 });
      return 0;
    }
    /** Host only, while waiting: resize the table. Never starts it; that is the host's Start. */
    handleConfigure(seat, players, bots) {
      const meta = this.getMeta();
      if (seat !== 0)
        return this.sendToSeat(seat, { t: "error", code: "NOT_HOST", message: "Only the host can change the table." });
      if (meta.phase !== "waiting")
        return this.sendToSeat(seat, { t: "error", code: "NOT_WAITING", message: "The match has already started." });
      const { min, max } = adapter.players;
      if (!Number.isInteger(players) || players < min || players > max)
        return this.sendToSeat(seat, { t: "error", code: "BAD_CONFIG", message: `Players must be ${min} to ${max}.` });
      if (!Number.isInteger(bots) || bots < 0 || bots > players - 1)
        return this.sendToSeat(seat, { t: "error", code: "BAD_CONFIG", message: `Bots must be 0 to ${players - 1}.` });
      const humans = this.seats().filter((s) => s.kind === "human").length + this.hostChair();
      if (humans > players - bots)
        return this.sendToSeat(seat, {
          t: "error",
          code: "BAD_CONFIG",
          message: `${humans} players are already seated, so that table needs at least ${humans} human seats.`
        });
      this.setMeta({ targetPlayers: players, botCount: bots });
      this.broadcastLobby();
    }
    /** Bind the socket to a seat, welcome it, and tell everyone the lobby changed. */
    seatSocket(ws, seat, token, rejoin) {
      const mine = this.openSockets().map((o) => ({ o, a: this.attachment(o) })).filter(({ o, a }) => o !== ws && a?.token === token).sort((x, y) => x.a.at - y.a.at);
      ws.serializeAttachment({ seat, token, at: Math.max(Date.now(), (mine.at(-1)?.a.at ?? 0) + 1) });
      for (const { o } of mine.slice(0, Math.max(0, mine.length + 1 - this.socketsPerSeat()))) void this.drop(o, 4e3, "opened elsewhere");
      this.ctx.storage.sql.exec("UPDATE seats SET connected = 1 WHERE seat = ?", seat);
      this.setMeta({ [`droppedAt:${seat}`]: null });
      if (this.getMeta()?.phase === "waiting") {
        this.setDeadline("expiry", Date.now() + this.knobMs("openExpireMs", EMPTY_ROOM_MS));
        this.armAlarm();
      }
      this.send(ws, { t: "welcome", seat, token });
      this.broadcastLobby();
      if (rejoin) this.onRejoin(seat);
    }
    // ---- state -------------------------------------------------------------
    loadState() {
      if (!this.hasSchema()) return null;
      const row = this.ctx.storage.sql.exec("SELECT json FROM state WHERE id = 1").toArray()[0];
      return row ? JSON.parse(row.json) : null;
    }
    saveState(state, seq) {
      this.ensureSchema();
      this.ctx.storage.sql.exec(
        "INSERT INTO state (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
        JSON.stringify(state)
      );
      this.setMeta({ seq });
    }
    knobs() {
      return JSON.parse(this.metaValue("knobs") ?? "{}");
    }
    /** Seat the bots after the humans present, create the game for the seated count, and go. */
    startGame() {
      const meta = this.getMeta();
      const humans = this.seats().length;
      const knobs = this.knobs();
      const now = Date.now();
      const state = adapter.create({ ...knobs, playerCount: humans + meta.botCount, seed: meta.seed, now }, this.rngFor(meta, 0));
      for (let i = 0; i < meta.botCount; i++) {
        this.ctx.storage.sql.exec(
          "INSERT INTO seats (seat, kind, token, seatToken, displayName, connected) VALUES (?, ?, NULL, NULL, ?, 1)",
          humans + i,
          "bot",
          `Bot ${i + 1}`
        );
      }
      this.saveState(state, 0);
      this.syncGameDeadline(state);
      this.setMeta({ phase: "playing" });
      this.ctx.storage.sql.exec("DELETE FROM meta WHERE k LIKE 'ready:%'");
      for (const s of this.seats()) if (s.connected === 0) this.setMeta({ [`droppedAt:${s.seat}`]: now });
      this.setDeadline("expiry", now + this.knobMs("ghostCheckMs", GHOST_CHECK_MS));
      this.setDeadline("hold", null);
      this.broadcastLobby();
      this.broadcastViews();
      this.scheduleDriving();
    }
    /** Host only, while waiting: start with the people present; bots take every empty seat. */
    handleStart(seat) {
      const meta = this.getMeta();
      if (seat !== 0)
        return this.sendToSeat(seat, { t: "error", code: "NOT_HOST", message: "Only the host can start the match." });
      if (meta.phase !== "waiting")
        return this.sendToSeat(seat, { t: "error", code: "NOT_WAITING", message: "The match has already started." });
      if (this.refuseUnready()) return;
      const humans = this.seats().length;
      this.setMeta({ botCount: meta.targetPlayers - humans });
      try {
        this.startGame();
      } catch (e) {
        console.error("could not create the game", e);
        this.setMeta({ botCount: meta.botCount });
        this.sendToSeat(seat, { t: "error", code: "START_FAILED", message: "The match could not start. Press Start again." });
      }
    }
    handleIntent(seat, raw) {
      const parsed = adapter.intentSchema.safeParse(raw);
      if (!parsed.success)
        return this.sendToSeat(seat, { t: "error", code: "BAD_MESSAGE", message: "Malformed intent." });
      const meta = this.getMeta();
      if (meta.phase !== "playing")
        return this.sendToSeat(seat, { t: "error", code: "NOT_PLAYING", message: "The match is not in progress." });
      this.applyAndBroadcast({ ...parsed.data, player: seat }, seat);
    }
    /** Single choke point: every state change flows through here. The SQLite write lands before any send. */
    applyAndBroadcast(intent, errorTo) {
      const meta = this.getMeta();
      const state = this.loadState();
      if (!state || meta.phase !== "playing") return;
      const result = adapter.apply(state, intent, this.rngFor(meta, meta.seq + 1), Date.now());
      if (isRuleError(result)) {
        if (errorTo !== void 0)
          return this.sendToSeat(errorTo, { t: "error", code: result.code, message: result.message });
        console.warn(
          `[match ${this.ctx.id.name ?? this.ctx.id.toString().slice(0, 8)}] driven seat ${intent.player} rejected: ${result.code} ${result.message}`
        );
        this.scheduleDriving();
        return;
      }
      const seq = meta.seq + 1;
      this.saveState(result, seq);
      this.syncGameDeadline(result);
      const events = adapter.events(state, intent, result);
      this.broadcastViews(events);
      if (adapter.isEnded(result)) {
        this.setMeta({ phase: "ended" });
        this.setDeadline("game", null);
        for (const ws of this.openSockets()) this.send(ws, { t: "ended", reason: "win", winner: adapter.winner(result) });
        this.onEnded(result);
        return;
      }
      this.scheduleDriving();
      this.syncOfferWindow(result);
    }
    broadcastViews(events = []) {
      const state = this.loadState();
      const meta = this.getMeta();
      if (!state || !meta) return;
      for (const row of this.seats()) {
        if (row.kind !== "human") continue;
        const msg = {
          t: "snapshot",
          seq: meta.seq,
          view: adapter.view(state, row.seat),
          ...events.length > 0 ? { events: events.map((e) => adapter.redactEvent(e, row.seat)) } : {}
        };
        this.sendToSeat(row.seat, msg);
      }
    }
    // ---- driving: pilots and bots on the single alarm ------------------------
    humansConnected() {
      return this.seats().filter((s) => s.kind === "human" && s.connected === 1).length;
    }
    memoryFor(seat) {
      if (!this.hasSchema()) return void 0;
      const row = this.ctx.storage.sql.exec("SELECT json FROM memory WHERE seat = ?", seat).toArray()[0];
      return row ? JSON.parse(row.json) : void 0;
    }
    setMemory(seat, memory) {
      this.ensureSchema();
      this.ctx.storage.sql.exec(
        "INSERT INTO memory (seat, json) VALUES (?, ?) ON CONFLICT(seat) DO UPDATE SET json = excluded.json",
        seat,
        JSON.stringify(memory ?? null)
      );
    }
    /**
     * A seat's stored memory plus the live offer-window flag. Both the probe and
     * the real drive must see the same flag: the stored copy is stale the moment
     * the window resolves, and a probe that trusts it never arms the alarm.
     */
    driveMemory(seat) {
      const offerDeadlineHit = this.metaValue("offerDeadlineHit") === "1";
      const mem = this.memoryFor(seat);
      return { ...typeof mem === "object" && mem !== null ? mem : {}, offerDeadlineHit };
    }
    /** First seat with no human that the game is waiting on, and its kind. Of several people who are away, the one gone longest. */
    nextDrivenSeat(state) {
      let away = null;
      for (const row of this.seats()) {
        if (row.kind === "human" && row.connected === 1) continue;
        const kind = row.kind === "bot" ? "bot" : "pilot";
        const probe = adapter.drive(state, row.seat, kind, { next: () => 0 }, this.driveMemory(row.seat));
        if (probe.intent === null) continue;
        if (kind === "bot") {
          if (away) break;
          return { seat: row.seat, kind };
        }
        const since = Number(this.metaValue(`droppedAt:${row.seat}`) || 0);
        if (!away || since < away.since) away = { seat: row.seat, since };
      }
      return away && { seat: away.seat, kind: "pilot" };
    }
    /** Arm (or clear) the pilot deadline for the next driven seat. Replaces the Colyseus room's schedulePilot. */
    scheduleDriving() {
      const meta = this.getMeta();
      const state = this.loadState();
      if (!meta || !state || meta.phase !== "playing" || this.humansConnected() === 0) {
        this.setDeadline("pilot", null);
        this.armAlarm();
        return;
      }
      const next = this.nextDrivenSeat(state);
      if (!next) {
        this.setDeadline("pilot", null);
      } else {
        const knobs = this.knobs();
        const override = next.kind === "bot" ? knobs.botDelayMs : knobs.pilotDelayMs;
        const now = Date.now();
        let at = now + (typeof override === "number" ? override : adapter.driveDelayMs(next.kind));
        if (next.kind === "pilot" && typeof override !== "number") {
          const droppedAt = Number(this.metaValue(`droppedAt:${next.seat}`) || 0);
          at = Math.max(at, droppedAt + (adapter.pilotGraceMs ?? PILOT_GRACE_MS));
        }
        const pending = this.deadlines().pilot;
        if (pending !== null && this.metaValue("pilotSeat") === String(next.seat)) at = Math.min(at, pending);
        this.setDeadline("pilot", at);
        this.setMeta({ pilotSeat: next.seat });
      }
      this.armAlarm();
    }
    firePilot() {
      this.setDeadline("pilot", null);
      const meta = this.getMeta();
      const state = this.loadState();
      if (!meta || !state || meta.phase !== "playing" || this.humansConnected() === 0) return;
      const next = this.nextDrivenSeat(state);
      if (!next) return;
      const { intent, memory } = adapter.drive(state, next.seat, next.kind, this.rngFor(meta, meta.seq + 1), this.driveMemory(next.seat));
      this.setMemory(next.seat, memory);
      if (intent) this.applyAndBroadcast(intent);
      else this.scheduleDriving();
    }
    /** The game's own deadline, if the adapter has one, as the sixth stored timer. */
    syncGameDeadline(state) {
      if (!adapter.deadline) return;
      const paused = adapter.resume !== void 0 && this.humansConnected() === 0;
      const at = paused || adapter.isEnded(state) ? null : adapter.deadline(state);
      this.setDeadline("game", at);
      this.armAlarm();
    }
    /** The game deadline passed: let the adapter move the state on, through the usual broadcast path. */
    fireGame() {
      this.setDeadline("game", null);
      const meta = this.getMeta();
      const state = this.loadState();
      if (!meta || !state || meta.phase !== "playing" || !adapter.expire) return;
      this.advance(meta, adapter.expire(state, Date.now(), this.rngFor(meta, meta.seq + 1)));
    }
    /** The game moved on without an intent: save, tell everyone, and end the match if that ended it. */
    advance(meta, { state: next, events }) {
      const seq = meta.seq + 1;
      this.saveState(next, seq);
      this.broadcastViews(events);
      if (adapter.isEnded(next)) {
        this.setMeta({ phase: "ended" });
        for (const ws of this.openSockets()) this.send(ws, { t: "ended", reason: "win", winner: adapter.winner(next) });
        this.onEnded(next);
        return;
      }
      this.syncGameDeadline(next);
      this.scheduleDriving();
      this.syncOfferWindow(next);
    }
    /** A bot's own offer stays open for offerWindowMs, or until every other seat answered. */
    syncOfferWindow(state) {
      const { open, everyoneAnswered } = adapter.offerWindow(state);
      const current = this.seats().find((s) => s.seat === adapter.currentSeat(state));
      if (!open || current?.kind !== "bot") {
        this.setDeadline("offer", null);
        this.setMeta({ offerDeadlineHit: 0 });
        this.armAlarm();
        return;
      }
      if (everyoneAnswered) {
        this.setDeadline("offer", null);
        this.setMeta({ offerDeadlineHit: 1 });
        this.scheduleDriving();
        return;
      }
      if (this.deadlines().offer === null) {
        const knobs = this.knobs();
        const windowMs = typeof knobs.offerWindowMs === "number" ? knobs.offerWindowMs : adapter.offerWindowMs;
        this.setDeadline("offer", Date.now() + windowMs);
        this.armAlarm();
      }
    }
    async alarm() {
      const now = Date.now();
      for (const key of dueKeys(this.deadlines(), now)) {
        const at = this.deadlines()[key];
        if (at === null || at > now) continue;
        switch (key) {
          case "pilot":
            this.firePilot();
            break;
          case "offer":
            this.setDeadline("offer", null);
            this.setMeta({ offerDeadlineHit: 1 });
            this.scheduleDriving();
            break;
          case "abandon":
            await this.fireAbandon();
            break;
          case "expiry":
            await this.fireExpiry();
            break;
          case "webhook":
            await this.fireWebhook();
            break;
          case "game":
            this.fireGame();
            break;
          case "hold":
            this.fireHold();
            break;
          case "hello":
            this.fireHello();
            break;
        }
        if (!this.hasSchema()) return;
      }
      this.armAlarm();
    }
    /** TEST_KNOBS only: read the game state. */
    stateForTest() {
      return this.env.TEST_KNOBS === "1" ? this.loadState() : null;
    }
    /** TEST_KNOBS only: replace the game state (seq unchanged) and schedule it as if it had just been applied. */
    loadStateForTest(state) {
      if (this.env.TEST_KNOBS !== "1") return;
      const meta = this.getMeta();
      if (!meta) return;
      this.saveState(state, meta.seq);
      this.scheduleDriving();
      this.syncOfferWindow(state);
    }
    /** TEST_KNOBS only: expose the deadline table. */
    deadlinesForTest() {
      return this.env.TEST_KNOBS === "1" ? this.deadlines() : null;
    }
    /** TEST_KNOBS only: the first draw of a fresh rng. */
    rollForTest() {
      const meta = this.getMeta();
      return this.env.TEST_KNOBS === "1" && meta ? this.rngFor(meta, 0).next() : null;
    }
    // ---- leave, rejoin, end --------------------------------------------------
    async webSocketClose(ws, code = 1006) {
      try {
        ws.close(code >= 3e3 || code === 1e3 ? code : 1e3);
      } catch {
      }
      const bound = this.attachment(ws);
      const meta = this.getMeta();
      if (!bound || !meta) return;
      const row = this.seats().find((s) => s.token === bound.token);
      if (!row) return;
      const att = { seat: row.seat, token: bound.token };
      const stillOpen = this.ctx.getWebSockets().some((o) => o !== ws && o.readyState === WebSocket.OPEN && this.attachment(o)?.token === att.token);
      if (stillOpen) return;
      if (meta.phase === "waiting") {
        if (code === 1e3) return this.freeSeats([att.seat]);
        this.holdSeat(att.seat, att.token);
        this.broadcastLobby();
        return;
      }
      if (meta.phase !== "playing") return;
      this.markAway([att.seat]);
      const before = this.loadState();
      if (code === 1e3 && before && adapter.left) {
        this.advance(meta, adapter.left(before, att.seat, Date.now(), this.rngFor(meta, meta.seq + 1)));
        if (this.getMeta()?.phase !== "playing") return;
      }
      this.afterDrop();
    }
    /** Playing only: these people have no socket any more. */
    markAway(seats) {
      for (const seat of seats) {
        this.ctx.storage.sql.exec("UPDATE seats SET connected = 0 WHERE seat = ?", seat);
        this.setMeta({ [`droppedAt:${seat}`]: Date.now() });
      }
      this.broadcastLobby();
    }
    /** Playing only: somebody else moves for them, and with nobody left the match is on its way out. */
    afterDrop() {
      this.scheduleDriving();
      if (this.humansConnected() === 0) {
        const state = this.loadState();
        if (state) this.syncGameDeadline(state);
        const knobs = this.knobs();
        const abandonMs = typeof knobs.abandonMs === "number" ? knobs.abandonMs : 10 * 6e4;
        if (this.deadlines().abandon === null) this.setDeadline("abandon", Date.now() + abandonMs);
        this.armAlarm();
      }
    }
    /** Waiting only: mark a seat away and start its own countdown. Keyed by token, because seats renumber. */
    holdSeat(seat, token) {
      const until = Date.now() + this.knobMs("seatHoldMs", SEAT_HOLD_MS);
      this.ctx.storage.sql.exec("UPDATE seats SET connected = 0 WHERE seat = ?", seat);
      this.setMeta({ [`heldUntil:${token}`]: until });
      if (this.deadlines().hold === null) this.setDeadline("hold", until);
      this.armAlarm();
    }
    /** Seats marked connected with no socket behind them (a restart that lost the close). */
    reconcileSeats() {
      const phase = this.getMeta()?.phase;
      if (phase !== "waiting" && phase !== "playing") return;
      const live = new Set(this.openSockets().map((o) => this.attachment(o)?.token));
      const ghosts = this.seats().filter((s) => s.connected === 1 && s.token && !live.has(s.token));
      if (phase === "waiting") for (const s of ghosts) this.holdSeat(s.seat, s.token);
      else if (ghosts.length > 0) {
        this.markAway(ghosts.map((s) => s.seat));
        this.afterDrop();
      }
    }
    /** Waiting only: give up these seats and renumber so seats stay 0..n-1 (bots are only added at start). */
    freeSeats(gone, emptyMs = 3e4) {
      const rest = this.seats().filter((r) => !gone.includes(r.seat));
      for (const s of this.seats())
        if (gone.includes(s.seat)) this.ctx.storage.sql.exec("DELETE FROM meta WHERE k IN (?, ?)", `ready:${s.token}`, `heldUntil:${s.token}`);
      const seatFor = new Map(rest.map((r, i) => [r.seat, i]));
      this.ctx.storage.sql.exec("DELETE FROM seats");
      rest.forEach(
        (r, i) => this.ctx.storage.sql.exec(
          "INSERT INTO seats (seat, kind, token, seatToken, displayName, connected) VALUES (?, ?, ?, ?, ?, ?)",
          i,
          r.kind,
          r.token,
          r.seatToken,
          r.displayName,
          r.connected
        )
      );
      for (const o of this.ctx.getWebSockets()) {
        const a = this.attachment(o);
        const seat = a ? seatFor.get(a.seat) : void 0;
        if (!a || seat === a.seat) continue;
        if (seat === void 0) {
          o.serializeAttachment({ since: Date.now() });
          continue;
        }
        o.serializeAttachment({ ...a, seat });
        this.send(o, { t: "welcome", seat, token: a.token });
      }
      this.broadcastLobby();
      if (rest.length === 0) {
        this.setDeadline("expiry", Date.now() + (this.getMeta().launched === 1 ? EMPTY_ROOM_MS : emptyMs));
        this.armAlarm();
      }
    }
    fireHold() {
      this.setDeadline("hold", null);
      if (this.getMeta()?.phase !== "waiting") return;
      const now = Date.now();
      const gone = [];
      let next = null;
      for (const s of this.seats()) {
        if (s.connected === 1) continue;
        const until = Number(this.metaValue(`heldUntil:${s.token}`) || 0);
        if (until <= now) gone.push(s.seat);
        else next = next === null ? until : Math.min(next, until);
      }
      if (next !== null) this.setDeadline("hold", next);
      if (gone.length > 0) this.freeSeats(gone, EMPTY_ROOM_MS);
    }
    /** Sockets that never said who they are. */
    fireHello() {
      this.setDeadline("hello", null);
      const limit = this.knobMs("helloMs", HELLO_MS);
      let next = null;
      for (const ws of this.ctx.getWebSockets()) {
        if (this.attachment(ws) || ws.readyState !== WebSocket.OPEN) continue;
        const due = (ws.deserializeAttachment()?.since ?? 0) + limit;
        if (due <= Date.now()) ws.close(1008, "no hello");
        else next = next === null ? due : Math.min(next, due);
      }
      if (next !== null) this.setDeadline("hello", next);
    }
    async webSocketError(ws) {
      return this.webSocketClose(ws);
    }
    onRejoin(seat) {
      this.setDeadline("abandon", null);
      const meta = this.getMeta();
      let state = this.loadState();
      let told = false;
      if (meta.phase === "playing" && state && adapter.resume && this.deadlines().game === null) {
        state = adapter.resume(state, Date.now());
        this.saveState(state, meta.seq);
        this.syncGameDeadline(state);
      }
      if (meta.phase === "playing" && state && adapter.returned) {
        const next = adapter.returned(state, seat);
        told = JSON.stringify(next) !== JSON.stringify(state);
        state = next;
        if (told) {
          this.saveState(state, meta.seq + 1);
          this.broadcastViews();
        }
      }
      if (meta.phase !== "waiting" && state) {
        if (!told) this.sendToSeat(seat, { t: "snapshot", seq: meta.seq, view: adapter.view(state, seat) });
        if (meta.phase === "ended") {
          const reason = this.metaValue("resultStatus") === "abandoned" ? "abandoned" : "win";
          this.sendToSeat(seat, { t: "ended", reason, winner: adapter.winner(state) });
        }
      }
      this.scheduleDriving();
    }
    onEnded(state) {
      this.setDeadline("pilot", null);
      this.setDeadline("offer", null);
      this.setDeadline("abandon", null);
      this.setDeadline("game", null);
      this.setMeta({ resultStatus: "completed", resultJson: JSON.stringify(adapter.result(state)) });
      const status = this.reportAs(state);
      if (status) this.queueReport(status);
      this.setDeadline("expiry", Date.now() + 24 * 60 * 6e4);
      this.armAlarm();
    }
    async fireAbandon() {
      this.setDeadline("abandon", null);
      const meta = this.getMeta();
      const state = this.loadState();
      if (!meta || meta.phase !== "playing" || !state) return;
      this.setMeta({ phase: "ended", resultStatus: "abandoned", resultJson: JSON.stringify(adapter.result(state)) });
      this.setDeadline("pilot", null);
      this.setDeadline("offer", null);
      this.setDeadline("game", null);
      for (const ws of this.openSockets()) this.send(ws, { t: "ended", reason: "abandoned", winner: null });
      if (this.reportAs(state)) this.queueReport("abandoned");
      this.setDeadline("expiry", Date.now() + 24 * 60 * 6e4);
    }
    async fireExpiry() {
      const meta = this.getMeta();
      if (!meta) return this.setDeadline("expiry", null);
      if (meta.phase === "playing") {
        this.setDeadline("expiry", Date.now() + this.knobMs("ghostCheckMs", GHOST_CHECK_MS));
        return this.reconcileSeats();
      }
      if (meta.phase === "waiting") {
        this.reconcileSeats();
        if (this.humansConnected() > 0) {
          this.setDeadline("expiry", Date.now() + this.knobMs("openExpireMs", EMPTY_ROOM_MS));
          return;
        }
        const held = Math.max(0, ...this.seats().map((s) => Number(this.metaValue(`heldUntil:${s.token}`) || 0)));
        if (held > Date.now()) return this.setDeadline("expiry", held + 3e4);
        const report = this.deadlines().webhook;
        if (report !== null) return this.setDeadline("expiry", Math.max(report, Date.now()) + 1e3);
      }
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(1e3, "match expired");
        } catch {
        }
      }
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      this.schema = false;
    }
    reportAs(_state) {
      return "completed";
    }
    /**
     * The result is written down whole, with the names in it, because the room may
     * open again while it is still being sent. One already on its way goes first,
     * and a later one gives way to it.
     */
    queueReport(status) {
      if (this.metaValue("report") && this.deadlines().webhook !== null) return;
      this.setMeta({ report: this.reportBody(status), webhookAttempts: 0 });
      this.setDeadline("webhook", Date.now());
    }
    reportBody(status) {
      const placements = JSON.parse(this.metaValue("resultJson") ?? "[]");
      const seats = this.seats();
      return JSON.stringify({
        code: this.ctx.id.name ?? null,
        status,
        seats: placements.map((p) => {
          const row = seats.find((s) => s.seat === p.seat);
          return {
            ...row?.seatToken ? { seatToken: row.seatToken } : {},
            ...row?.displayName ? { displayName: row.displayName } : {},
            placement: p.placement,
            winner: p.winner,
            stats: p.stats
          };
        })
      });
    }
    async fireWebhook() {
      const meta = this.getMeta();
      if (!meta || !meta.callbackUrl || !meta.callbackToken) {
        this.setDeadline("webhook", null);
        return;
      }
      const body = this.metaValue("report") ?? this.reportBody(this.metaValue("resultStatus") ?? "completed");
      const attempt = Number(this.metaValue("webhookAttempts") ?? "0") + 1;
      let ok = false;
      try {
        const res = await fetch(meta.callbackUrl, {
          method: "POST",
          headers: { authorization: `Bearer ${meta.callbackToken}`, "content-type": "application/json" },
          body
        });
        ok = res.ok;
      } catch {
        ok = false;
      }
      this.setMeta({ webhookAttempts: attempt });
      if (ok || attempt >= 20) this.setDeadline("webhook", null);
      else this.setDeadline("webhook", Date.now() + Math.min(60 * 6e4, 2 ** attempt * 1e3));
    }
  };
}
export {
  EMPTY_ROOM_MS,
  NO_DEADLINES,
  TIMER_KEYS,
  clientEnvelopeSchema,
  createMatchObject,
  dueKeys,
  earliest,
  intentRng,
  isRuleError,
  lobbyPayloadSchema,
  randomCode,
  secureRng,
  serverEnvelopeSchema
};
//# sourceMappingURL=index.js.map