/**
 * A soft ring played with Web Audio, so no sound file ships with the
 * app. Browsers may keep audio blocked until the page has been clicked
 * once; the incoming-call card still shows either way.
 */

let context: AudioContext | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

function ringOnce(ctx: AudioContext) {
  const start = ctx.currentTime;
  for (const offset of [0, 0.5]) {
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, start + offset);
    gain.gain.linearRampToValueAtTime(0.12, start + offset + 0.03);
    gain.gain.setValueAtTime(0.12, start + offset + 0.35);
    gain.gain.linearRampToValueAtTime(0, start + offset + 0.4);
    gain.connect(ctx.destination);
    for (const frequency of [440, 480]) {
      const osc = ctx.createOscillator();
      osc.frequency.value = frequency;
      osc.connect(gain);
      osc.start(start + offset);
      osc.stop(start + offset + 0.4);
    }
  }
}

export function startRingtone() {
  if (timer || typeof AudioContext === 'undefined') return;
  context ??= new AudioContext();
  const ctx = context;
  void ctx.resume().catch(() => undefined);
  ringOnce(ctx);
  timer = setInterval(() => ringOnce(ctx), 3_000);
}

export function stopRingtone() {
  if (timer) clearInterval(timer);
  timer = null;
}
