export interface DummySignal {
  tones: { hz: number; amplitude: number; phase?: number }[];
  rate?: number;
  dc?: number;
  noise?: number;
  seed?: number;
  jitter?: number;
}

/** Random access by sample number keeps playback independent of delivery batches. */
export function dummySamples(signal: DummySignal, first: number, count: number) {
  const rate = signal.rate ?? 2048;
  const seed = signal.seed ?? 42;
  function noise(index: number) {
    let x = Math.imul(index + seed, 0x9e3779b9);
    x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
    return ((x ^ (x >>> 15)) | 0) / 2147483648;
  }
  return Array.from({ length: count }, (_, i) => {
    const index = first + i;
    const t = (index + (signal.jitter ?? 0) * noise(index * 2)) / rate;
    let value = (signal.dc ?? 0) + (signal.noise ?? 0) * noise(index * 2 + 1);
    for (const tone of signal.tones) {
      value += tone.amplitude * Math.sin(2 * Math.PI * tone.hz * t + (tone.phase ?? 0));
    }
    return { timestamp: t * 1000, value, display: value.toFixed(5) };
  });
}
