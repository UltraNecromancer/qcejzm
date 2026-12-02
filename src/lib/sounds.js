// Sound alerts for order events.
// Uses the Web Audio API to synthesize short tones — no audio files needed.
// Each event type has a distinct pattern so it can be recognized by ear.

let audioCtx = null;

// Lazily create (and resume) the AudioContext. Browsers require a user gesture
// before audio can play, so the first sound is triggered by a button click —
// after that the context stays usable.
function getAudioContext() {
  if (!audioCtx) {
    const Ctx =
      window.AudioContext ||
      window.webkitAudioContext;
    if (!Ctx) return null;
    audioCtx = new Ctx();
  }
  if (audioCtx.state === "suspended") {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

// Play a sequence of tones. Each tone: [freq, startOffsetSec, durationSec, volume]
function playPattern(pattern) {
  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.value = 0.25;
  master.connect(ctx.destination);

  for (const [freq, start, duration, volume] of pattern) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const t0 = now + start;

    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(volume, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);

    osc.connect(gain);
    gain.connect(master);

    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }
}

// Distinct event sounds (frequencies in Hz)
export const soundEvents = {
  // BUY executed — bright ascending two-note chime
  buy: [
    [880, 0, 0.18, 1.0],
    [1174.66, 0.12, 0.22, 1.0],
  ],
  // SELL executed — lower descending two-note chime
  sell: [
    [880, 0, 0.18, 1.0],
    [659.25, 0.12, 0.22, 1.0],
  ],
  // SL placed — single short confirmation blip
  slPlaced: [[988, 0, 0.12, 0.9]],
  // SL hit — three descending warning beeps
  slHit: [
    [880, 0, 0.12, 1.0],
    [659.25, 0.15, 0.12, 1.0],
    [523.25, 0.3, 0.2, 1.0],
  ],
  // Target hit — three ascending triumphant notes
  targetHit: [
    [523.25, 0, 0.15, 1.0],
    [659.25, 0.15, 0.15, 1.0],
    [880, 0.3, 0.25, 1.0],
  ],
  // Straddle executed — quick double blip pair
  straddle: [
    [784, 0, 0.1, 1.0],
    [784, 0.12, 0.1, 1.0],
    [1046.5, 0.24, 0.18, 1.0],
  ],
};

export function playSound(eventName) {
  const pattern = soundEvents[eventName];
  if (!pattern) return;
  playPattern(pattern);
}
