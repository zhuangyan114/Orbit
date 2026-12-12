export const FFT_SIZES = [512, 1024, 2048, 4096];
export interface FftFrame { times: number[]; values: number[] }
export interface SpectrumPeak { hz: number; amplitude: number }
export interface Spectrum {
  start: number;
  end: number;
  sampleRate: number;
  spacing: number;
  amplitudes: Float64Array;
  peaks: SpectrumPeak[];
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

function findPeaks(bins: Float64Array, spacing: number) {
  const sorted = bins.slice(1).sort();
  const threshold = Math.max(sorted[sorted.length >> 1] * 6, sorted[sorted.length - 1] * 0.01);
  const candidates: SpectrumPeak[] = [];
  for (let i = 1; i < bins.length; i++) {
    const left = bins[i - 1], center = bins[i], right = bins[i + 1] ?? 0;
    const nyquist = i === bins.length - 1;
    // The periodic Hann window spreads a Nyquist tone equally into the
    // adjacent doubled bin. Resolve that pair at the physical endpoint.
    if (i === bins.length - 2 && Math.abs(center - right) <= center * 1e-10) continue;
    if (center <= threshold || (nyquist ? center < left * (1 - 1e-10) : center <= left) || center < right) continue;
    // Require local prominence outside the main lobe. Avoid interpolating endpoints.
    const flank = Math.max(bins[i - 2] ?? 0, bins[i + 2] ?? 0);
    if (center - flank < threshold / 2) continue;
    const offset = nyquist ? 0 : 0.5 * (left - right) / (left - 2 * center + right);
    candidates.push({ hz: (i + offset) * spacing, amplitude: center - 0.25 * (left - right) * offset });
  }
  const peaks: SpectrumPeak[] = [];
  for (const peak of candidates.sort((a, b) => b.amplitude - a.amplitude)) {
    if (peaks.every(other => Math.abs(peak.hz - other.hz) >= 2 * spacing)) peaks.push(peak);
    if (peaks.length === 10) break;
  }
  return peaks;
}

export function analyzeSpectrum({ times, values }: FftFrame): Spectrum | string {
  const n = times.length;
  if (!FFT_SIZES.includes(n) || values.length !== n || !times.every(Number.isFinite) || !values.every(Number.isFinite)) {
    return '采样窗口无效';
  }
  const start = times[0], end = times[n - 1];
  const dt = (end - start) / (n - 1);
  if (!(dt > 0)) return '采样时间无效';
  let variance = 0;
  for (let i = 1; i < n; i++) {
    const ratio = (times[i] - times[i - 1]) / dt;
    if (ratio <= 0 || ratio > 2.5) return '采样间隔不连续';
    variance += (ratio - 1) ** 2;
  }
  if (Math.sqrt(variance / (n - 1)) > 0.25) return '采样抖动过大';
  // Resample on the actual time grid. Subtract a reference before summing
  // to retain small AC signals on a large DC offset.
  const real = new Float64Array(n);
  let sum = 0;
  for (let i = 0, j = 1; i < n; i++) {
    const t = start + i * dt;
    while (j < n - 1 && times[j] < t) j++;
    const mix = (t - times[j - 1]) / (times[j] - times[j - 1]);
    real[i] = values[j - 1] - values[0] + mix * (values[j] - values[j - 1]);
    sum += real[i];
  }
  let gain = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
    real[i] = (real[i] - sum / n) * w;
    gain += w;
  }
  const amplitudes = magnitudes(real, gain);
  const sampleRate = 1000 / dt;
  const spacing = sampleRate / n;
  return { start, end, sampleRate, spacing, amplitudes, peaks: findPeaks(amplitudes, spacing) };
}
