import { describe, expect, it } from 'vitest';
import { analyzeSpectrum, FFT_SIZES } from './timeline-fft';
import { dummySamples, type DummySignal } from './timeline-fft-dummy';

function frame(signal: DummySignal, n = 1024) {
  const data = dummySamples(signal, 0, n);
  return { times: data.map(p => p.timestamp), values: data.map(p => p.value) };
}
function spectrum(signal: DummySignal, n = 1024) {
  const result = analyzeSpectrum(frame(signal, n));
  if (typeof result === 'string') throw new Error(result);
  return result;
}

describe('Timeline FFT', () => {
  it.each(FFT_SIZES)('normalizes a single tone with DC bias at N=%d', n => {
    const result = spectrum({ dc: 5, rate: 1600, tones: [{ hz: 50, amplitude: 1 }] }, n);
    expect(result.sampleRate).toBeCloseTo(1600);
    expect(result.spacing).toBeCloseTo(1600 / n);
    expect(result.peaks).toHaveLength(1);
    expect(result.peaks[0].hz).toBeCloseTo(50, 6);
    expect(result.peaks[0].amplitude).toBeCloseTo(1, 6);
  });
  it('orders separate lobes by amplitude and rejects DC', () => {
    const result = spectrum({ tones: [{ hz: 120, amplitude: 0.6 }, { hz: 50, amplitude: 1 }, { hz: 300, amplitude: 0.3 }] });
    expect(result.peaks.map(p => Math.round(p.hz))).toEqual([50, 120, 300]);
    expect(result.peaks[1].amplitude).toBeCloseTo(0.6, 6);
    expect(spectrum({ dc: 0.1, tones: [] }).peaks).toEqual([]);
    expect(spectrum({ tones: [] }).peaks).toEqual([]);
  });
  it.each([0, 0.05])('interpolates 123.4 Hz with noise %s', noise => {
    const result = spectrum({ tones: [{ hz: 123.4, amplitude: 1 }], noise, jitter: noise });
    expect(result.peaks).toHaveLength(1);
    expect(Math.abs(result.peaks[0].hz - 123.4)).toBeLessThan(0.5);
  });
  it('does not double Nyquist amplitude', () => {
    const result = spectrum({ tones: [{ hz: 1024, amplitude: 1, phase: Math.PI / 2 }] });
    expect(result.amplitudes[512]).toBeCloseTo(1);
    expect(result.peaks[0].hz).toBe(1024);
  });
  it('rejects short, gapped, reversed, nonfinite and irregular windows', () => {
    for (const change of [0, -2, 10, NaN]) {
      const data = frame({ tones: [] });
      data.times[34] = data.times[33] + change;
      expect(typeof analyzeSpectrum(data)).toBe('string');
    }
    expect(typeof analyzeSpectrum(frame({ tones: [], jitter: 0.4 }))).toBe('string');
    expect(typeof analyzeSpectrum(frame({ tones: [] }, 100))).toBe('string');
  });
});
