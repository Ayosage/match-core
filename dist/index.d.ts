import { R as Rng } from './match-object-DPkqzLIt.js';
export { C as CreateOptions, a as CreateResult, D as Deadlines, b as DriveKind, E as EMPTY_ROOM_MS, G as GameAdapter, M as MatchEnv, c as MatchObjectApi, d as MatchObjectClass, N as NO_DEADLINES, P as Placement, e as RuleError, T as TIMER_KEYS, f as TimerKey, g as createMatchObject, h as dueKeys, i as earliest, j as isRuleError } from './match-object-DPkqzLIt.js';
export { ClientEnvelope, LobbyPayload, ServerEnvelope, clientEnvelopeSchema, lobbyPayloadSchema, serverEnvelopeSchema } from './envelope.js';
import 'cloudflare:workers';
import 'zod';

/**
 * The rng for the intent that will become `seq`. Derived, never persisted:
 * replaying (seed, seq) yields the same rolls, and a retried alarm cannot
 * advance the stream twice.
 */
declare function intentRng(seed: number, seq: number): Rng;
/**
 * What a real room draws from. A game deals public things (a board) and secret
 * things (a deck, the next answers) from one rng, so anything derived from a
 * short seed can be worked backwards from what the players can see.
 */
declare const secureRng: Rng;

/** Four-letter join code. `random` in [0,1). */
declare function randomCode(random?: () => number): string;

export { Rng, intentRng, randomCode, secureRng };
