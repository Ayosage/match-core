// src/timers.ts
var TIMER_KEYS = ["pilot", "offer", "abandon", "expiry", "webhook", "game", "hold", "hello"];
var NO_DEADLINES = { pilot: null, offer: null, abandon: null, expiry: null, webhook: null, game: null, hold: null, hello: null };
function earliest(d) {
  let best = null;
  for (const k of TIMER_KEYS) {
    const v = d[k];
    if (v !== null && (best === null || v < best)) best = v;
  }
  return best;
}
function dueKeys(d, now) {
  return TIMER_KEYS.filter((k) => d[k] !== null && d[k] <= now).sort((a, b) => d[a] - d[b]);
}
var EMPTY_ROOM_MS = 5 * 6e4;

// src/codes.ts
var ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
function randomCode(random = Math.random) {
  let code = "";
  for (let i = 0; i < 4; i++) code += ALPHABET[Math.min(25, Math.floor(random() * 26))];
  return code;
}

export {
  TIMER_KEYS,
  NO_DEADLINES,
  earliest,
  dueKeys,
  EMPTY_ROOM_MS,
  randomCode
};
//# sourceMappingURL=chunk-L65STPAT.js.map