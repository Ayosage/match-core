import { DurableObject } from 'cloudflare:workers';
import { LobbyPayload, ServerEnvelope } from './envelope.js';
import { ZodType } from 'zod';

interface Rng {
    /** Uniform in [0, 1). Same contract as @meridian/rules' Rng. */
    next(): number;
}
interface RuleError {
    code: string;
    message: string;
}
declare function isRuleError(x: unknown): x is RuleError;
type DriveKind = 'bot' | 'pilot';
interface Placement {
    seat: number;
    placement: number;
    winner: boolean;
    stats: Record<string, unknown>;
}
/**
 * Everything a game supplies to MatchObject. S = full state (server only),
 * I = client intent (no player field), V = per-seat view, E = event.
 */
interface GameAdapter<S, I, V, E> {
    slug: string;
    players: {
        min: number;
        max: number;
    };
    intentSchema: ZodType<I>;
    /** `now` is the object's clock (ms since epoch) at creation. */
    create(opts: {
        playerCount: number;
        seed: number;
        now: number;
        [k: string]: unknown;
    }, rng: Rng): S;
    /** The engine's reducer; `player` is the seat the object derived from the socket; `now` is the intent's arrival time. */
    apply(state: S, intent: I & {
        player: number;
    }, rng: Rng, now: number): S | RuleError;
    /** An absolute time (ms) the game wants to be woken at, or null. Read after every state change. */
    deadline?(state: S): number | null;
    /** The state after that time passes; runs through the same broadcast path as an intent. */
    expire?(state: S, now: number, rng: Rng): {
        state: S;
        events: E[];
    };
    /**
     * Supply this to stop the game's clock while nobody is connected: it returns
     * the state with a fresh deadline for the first player back. Without it the
     * deadline runs on.
     */
    resume?(state: S, now: number): S;
    /** Someone pressed Leave during play. A lost connection is not this: that player may be back in a second. */
    left?(state: S, seat: number, now: number, rng: Rng): {
        state: S;
        events: E[];
    };
    /** Someone who had left, or only lost their connection, is back in their seat. */
    returned?(state: S, seat: number): S;
    view(state: S, seat: number): V;
    events(before: S, intent: I & {
        player: number;
    }, after: S): E[];
    redactEvent(event: E, seat: number): E;
    /** Next mandatory (pilot) or competent (bot) move for a seat with no human; null when nothing is pending. */
    drive(state: S, seat: number, kind: DriveKind, rng: Rng, memory: unknown): {
        intent: (I & {
            player: number;
        }) | null;
        memory: unknown;
    };
    driveDelayMs(kind: DriveKind): number;
    /** How long a dropped player keeps their turn before the pilot takes it. Default 15s. */
    pilotGraceMs?: number;
    /** Bot trade offers: is one open, and has every other seat answered? */
    offerWindow(state: S): {
        open: boolean;
        everyoneAnswered: boolean;
    };
    offerWindowMs: number;
    isEnded(state: S): boolean;
    winner(state: S): number | null;
    result(state: S): Placement[];
    /** Turn number, for per-turn bot memory. */
    turnNumber(state: S): number;
    /** The seat the game is waiting on this turn. */
    currentSeat(state: S): number;
}

declare const TIMER_KEYS: readonly ["pilot", "offer", "abandon", "expiry", "webhook", "game", "hold", "hello"];
type TimerKey = (typeof TIMER_KEYS)[number];
/** Epoch ms per timer, null when unarmed. Persisted; the single DO alarm is set to the earliest. */
type Deadlines = Record<TimerKey, number | null>;
declare const NO_DEADLINES: Deadlines;
declare function earliest(d: Deadlines): number | null;
/** Keys whose deadline is at or before `now`, soonest first. */
declare function dueKeys(d: Deadlines, now: number): TimerKey[];
/** A waiting room nobody is in goes away after this, and a host who has not arrived by then has lost their chair. */
declare const EMPTY_ROOM_MS: number;

interface CreateOptions {
    players: number;
    bots: number;
    seed?: number;
    launched?: boolean;
    seatNames?: string[];
    callback?: {
        url: string;
        token: string;
    };
    /** The launcher's host: whoever arrives with this seat token takes seat 0, even if others came first. */
    host?: {
        seatToken: string;
        displayName?: string;
    };
    clientOrigin: string;
    /** Test-only knobs (delays, targetVp, layout); ignored unless env.TEST_KNOBS === '1'. */
    knobs?: Record<string, unknown>;
}
/** Validation problems come back as values, not throws: a throw inside the object is logged as an uncaught exception by the runtime. */
type CreateResult = {
    status: 'created';
} | {
    status: 'conflict';
} | {
    status: 'invalid';
    message: string;
};
interface MatchEnv {
    TEST_KNOBS?: string;
}
/**
 * The object's public surface: RPC methods the Worker calls, the socket and
 * alarm handlers the runtime calls, and the test-only hooks. Declared here so
 * createMatchObject can carry an explicit return type (declaration emit cannot
 * describe an anonymous class with inherited protected members).
 */
interface MatchObjectApi<S> {
    create(opts: CreateOptions): Promise<CreateResult>;
    lobby(): LobbyPayload | null;
    /** The personal links whose people hold a seat. For the launcher only: a token takes its seat. */
    seatTokens(): string[];
    fetch(request: Request): Promise<Response>;
    webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void>;
    webSocketClose(ws: WebSocket, code?: number): Promise<void>;
    webSocketError(ws: WebSocket): Promise<void>;
    alarm(): Promise<void>;
    /** A seated player's Start and table changes, after the size and flood limits: override these to add a house rule. */
    handleStart(seat: number): void;
    handleConfigure(seat: number, players: number, bots: number): void;
    handleReady(seat: number, ready: boolean): void;
    handleRemove(seat: number, id: string): void;
    /** Whose Start it is. They never need to press Ready. */
    hostSeat(): number;
    /** How many open tabs one person may have. The oldest closes to make room. */
    socketsPerSeat(): number;
    /** Tells the host why the game cannot start yet and returns true. Call it first in a handleStart that changes anything before super's. */
    refuseUnready(): boolean;
    /** The part of refuseUnready about a launched room whose host has not arrived. A game that starts some other way calls it itself. */
    refuseHostless(): boolean;
    /** What whoever launched it hears about a finished match. `abandoned` closes it with no winner, and null says nothing. */
    reportAs(state: S): 'completed' | 'abandoned' | null;
    sendToSeat(seat: number, msg: ServerEnvelope): void;
    deadlinesForTest(): Deadlines | null;
    stateForTest(): S | null;
    loadStateForTest(state: S): void;
    rollForTest(): number | null;
}
type MatchObjectClass<S> = new (ctx: DurableObjectState, env: MatchEnv) => MatchObjectApi<S> & DurableObject<MatchEnv>;
declare function createMatchObject<S, I, V, E>(adapter: GameAdapter<S, I, V, E>): MatchObjectClass<S>;

export { type CreateOptions as C, type Deadlines as D, EMPTY_ROOM_MS as E, type GameAdapter as G, type MatchEnv as M, NO_DEADLINES as N, type Placement as P, type Rng as R, TIMER_KEYS as T, type CreateResult as a, type DriveKind as b, type MatchObjectApi as c, type MatchObjectClass as d, type RuleError as e, type TimerKey as f, createMatchObject as g, dueKeys as h, earliest as i, isRuleError as j };
