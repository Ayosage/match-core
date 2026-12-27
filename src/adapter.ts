import type { ZodType } from 'zod'

export interface Rng {
  /** Uniform in [0, 1). Same contract as @meridian/rules' Rng. */
  next(): number
}

export interface RuleError {
  code: string
  message: string
}
export function isRuleError(x: unknown): x is RuleError {
  return typeof x === 'object' && x !== null && 'code' in x && 'message' in x && !('turn' in x)
}

export type DriveKind = 'bot' | 'pilot'

export interface Placement {
  seat: number
  placement: number
  winner: boolean
  stats: Record<string, unknown>
}

/**
 * Everything a game supplies to MatchObject. S = full state (server only),
 * I = client intent (no player field), V = per-seat view, E = event.
 */
export interface GameAdapter<S, I, V, E> {
  slug: string
  players: { min: number; max: number }
  intentSchema: ZodType<I>
  /** `now` is the object's clock (ms since epoch) at creation. */
  create(opts: { playerCount: number; seed: number; now: number; [k: string]: unknown }, rng: Rng): S
  /** The engine's reducer; `player` is the seat the object derived from the socket; `now` is the intent's arrival time. */
  apply(state: S, intent: I & { player: number }, rng: Rng, now: number): S | RuleError
  /** An absolute time (ms) the game wants to be woken at, or null. Read after every state change. */
  deadline?(state: S): number | null
  /** The state after that time passes; runs through the same broadcast path as an intent. */
  expire?(state: S, now: number, rng: Rng): { state: S; events: E[] }
  /**
   * Supply this to stop the game's clock while nobody is connected: it returns
   * the state with a fresh deadline for the first player back. Without it the
   * deadline runs on.
   */
  resume?(state: S, now: number): S
  /** Someone pressed Leave during play. A lost connection is not this: that player may be back in a second. */
  left?(state: S, seat: number, now: number, rng: Rng): { state: S; events: E[] }
  /** Someone who had left, or only lost their connection, is back in their seat. */
  returned?(state: S, seat: number): S
  view(state: S, seat: number): V
  events(before: S, intent: I & { player: number }, after: S): E[]
  redactEvent(event: E, seat: number): E
  /** Next mandatory (pilot) or competent (bot) move for a seat with no human; null when nothing is pending. */
  drive(
    state: S,
    seat: number,
    kind: DriveKind,
    rng: Rng,
    memory: unknown,
  ): { intent: (I & { player: number }) | null; memory: unknown }
  driveDelayMs(kind: DriveKind): number
  /** How long a dropped player keeps their turn before the pilot takes it. Default 15s. */
  pilotGraceMs?: number
  /** Bot trade offers: is one open, and has every other seat answered? */
  offerWindow(state: S): { open: boolean; everyoneAnswered: boolean }
  offerWindowMs: number
  isEnded(state: S): boolean
  winner(state: S): number | null
  result(state: S): Placement[]
  /** Turn number, for per-turn bot memory. */
  turnNumber(state: S): number
  /** The seat the game is waiting on this turn. */
  currentSeat(state: S): number
}
