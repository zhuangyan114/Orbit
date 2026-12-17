export const FFT_SIZES = [512, 1024, 2048, 4096];
export const MIN_FFT_RANGE_SAMPLES = 8;
export const MAX_FFT_RANGE_SAMPLES = 250_000;
export interface FftFrame { times: number[]; values: number[]; minimumSize?: number }
export interface SpectrumPeak { hz: number; amplitude: number }
export interface Spectrum {
  start: number;
  end: number;
  sampleRate: number;
  spacing: number;
  sampleCount: number;
  irregular: boolean;
  amplitudes: Float64Array;
  peaks: SpectrumPeak[];
}

// Explicit segment boundaries always win. For unmarked gaps, allow two default
// Timeline flush intervals at high rates and eight sample periods at low rates.
export function isFftGap(intervalMs: number, periodMs: number) {
  return intervalMs > Math.max(32, 8 * periodMs);
}

// Iterative radix-2 FFT. Input is a real, windowed signal.
function magnitudes(real: Float64Array, gain: number) {
  const n = real.length;
  const imag = new Float64Array(n);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j |= bit;
    if (i < j) [real[i], real[j]] = [real[j], real[i]];
  }
  for (let width = 2; width <= n; width *= 2) {
    const half = width / 2;
    for (let k = 0; k < half; k++) {
      const angle = -2 * Math.PI * k / width;
      const c = Math.cos(angle), s = Math.sin(angle);
      for (let a = k; a < n; a += width) {
        const b = a + half;
        const re = c * real[b] - s * imag[b];
        const im = s * real[b] + c * imag[b];
        real[b] = real[a] - re;
        imag[b] = imag[a] - im;
        real[a] += re;
        imag[a] += im;
      }
    }
  }
  const bins = new Float64Array(n / 2 + 1);
  for (let i = 0; i < bins.length; i++) {
    bins[i] = Math.hypot(real[i], imag[i]) / gain * (i === 0 || i === n / 2 ? 1 : 2);
  }
  return bins;
}

function findPeaks(bins: Float64Array, spacing: number, paddingRatio: number) {
  const sorted = bins.slice(1).sort();
  const threshold = Math.max(sorted[sorted.length >> 1] * 6, sorted[sorted.length - 1] * 0.01);
  const candidates: SpectrumPeak[] = [];
  const shoulder = Math.ceil(2 * paddingRatio);
  for (let i = 1; i < bins.length; i++) {
    const left = bins[i - 1], center = bins[i], right = bins[i + 1] ?? 0;
    const nyquist = i === bins.length - 1;
    // The periodic Hann window spreads a Nyquist tone equally into the
    // adjacent doubled bin. Resolve that pair at the physical endpoint.
    if (i === bins.length - 2 && Math.abs(center - right) <= center * 1e-10) continue;
    if (center <= threshold || (nyquist ? center < left * (1 - 1e-10) : center <= left) || center < right) continue;
    // Require local prominence outside the main lobe. Avoid interpolating endpoints.
    const flank = Math.max(bins[i - shoulder] ?? 0, bins[i + shoulder] ?? 0);
    if (center - flank < threshold / 2) continue;
    const offset = nyquist ? 0 : 0.5 * (left - right) / (left - 2 * center + right);
    candidates.push({ hz: (i + offset) * spacing, amplitude: center - 0.25 * (left - right) * offset });
  }
  const peaks: SpectrumPeak[] = [];
  for (const peak of candidates.sort((a, b) => b.amplitude - a.amplitude)) {
    if (peaks.every(other => {
      const distance = Math.abs(peak.hz - other.hz);
      if (distance < 2 * paddingRatio * spacing) return false;
      // With zero padding the first Hann sidelobe may become an obvious local maximum.
      return paddingRatio === 1 || distance >= 3 * paddingRatio * spacing || peak.amplitude >= 0.04 * other.amplitude;
    })) peaks.push(peak);
    if (peaks.length === 10) break;
  }
  return peaks;
}

export function analyzeSpectrum({ times, values, minimumSize }: FftFrame): Spectrum | string {
  const sampleCount = times.length;
  const validSize = minimumSize === undefined ? FFT_SIZES.includes(sampleCount) :
    FFT_SIZES.includes(minimumSize) && sampleCount >= MIN_FFT_RANGE_SAMPLES && sampleCount <= MAX_FFT_RANGE_SAMPLES;
  if (!validSize || values.length !== sampleCount || !times.every(Number.isFinite) || !values.every(Number.isFinite)) {
    return '采样窗口无效';
  }
  const n = minimumSize === undefined ? sampleCount : Math.max(minimumSize, 2 ** Math.ceil(Math.log2(sampleCount)));
  const start = times[0], end = times[sampleCount - 1];
  const dt = (end - start) / (sampleCount - 1);
  if (!(dt > 0)) return '采样时间无效';
  let variance = 0, longest = 0;
  for (let i = 1; i < sampleCount; i++) {
    const interval = times[i] - times[i - 1];
    if (interval <= 0) return '采样间隔不连续';
    longest = Math.max(longest, interval);
    variance += (interval / dt - 1) ** 2;
  }
  // A short A/B selection can fit entirely inside the 32 ms allowance.
  // Never interpolate across a hole covering more than a quarter of the window.
  if (isFftGap(longest, dt) || longest > (end - start) / 4) return '采样间隔不连续';
  const irregular = longest > 2.5 * dt || Math.sqrt(variance / (sampleCount - 1)) > 0.25;
  // Resample on the actual time grid. Subtract a reference before summing
  // to retain small AC signals on a large DC offset.
  const real = new Float64Array(n);
  let sum = 0;
  for (let i = 0, j = 1; i < sampleCount; i++) {
    const t = start + i * dt;
    while (j < sampleCount - 1 && times[j] < t) j++;
    const mix = (t - times[j - 1]) / (times[j] - times[j - 1]);
    real[i] = values[j - 1] - values[0] + mix * (values[j] - values[j - 1]);
    sum += real[i];
  }
  let gain = 0;
  for (let i = 0; i < sampleCount; i++) {
    const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / sampleCount);
    real[i] = (real[i] - sum / sampleCount) * w;
    gain += w;
  }
  const amplitudes = magnitudes(real, gain);
  const sampleRate = 1000 / dt;
  const spacing = sampleRate / n;
  return { start, end, sampleRate, spacing, sampleCount, irregular, amplitudes, peaks: findPeaks(amplitudes, spacing, n / sampleCount) };
}
