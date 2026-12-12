import { describe, expect, it } from 'vitest';
import { analyzeSpectrum } from './timeline-fft';
import { TimelineFftStream } from './timeline-fft-stream';
import { dummySamples } from './timeline-fft-dummy';
import type { TimelineDataPoint } from './timeline-sample-buffer';

const request = { tabId: 'test', recordId: 'live', token: 42, expression: 'A', size: 1024 };
function samples(first: number, length: number, hz = 50) {
  const data: TimelineDataPoint[] = dummySamples({ tones: [{ hz, amplitude: 1 }] }, first, length);
  return { data, expression: 'A', color: '#123456', currentValue: '1' };
}

describe('raw FFT window', () => {
  it('keeps the latest window on wrap and skips old calculations without dropping points', () => {
    const stream = new TimelineFftStream(request);
    expect(stream.accept([{ ...samples(0, 1024), expression: 'B' }], 0)).toBeUndefined();
    expect(stream.accept([samples(0, 900)], 0)).toMatchObject({ count: 900 });
    expect(stream.accept([samples(900, 300)], 40)).toBeUndefined();
    const update = stream.accept([samples(1200, 60)], 100)!;
    expect(update).toMatchObject({ ...request, count: 1024 });
    expect(update.frame!.times).toEqual(samples(236, 1024).data.map(p => p.timestamp));
    const changed = stream.accept([samples(1260, 2048, 150)], 200)!;
    const result = analyzeSpectrum(changed.frame!);
    if (typeof result === 'string') throw new Error(result);
    expect(result.peaks).toHaveLength(1);
    expect(result.peaks[0].hz).toBeCloseTo(150);
  });

  it.each(['segment', 'channel', 'time', 'gap', 'invalid', 'mark'])('restarts collection on %s', cause => {
    const stream = new TimelineFftStream(request);
    const before = samples(0, 1024);
    Object.assign(before.data.at(-1)!, { channelId: 1, segmentId: 1 });
    stream.accept([before], 0);
    const after = samples(cause === 'time' ? 0 : cause === 'gap' ? 2048 : 1024, 100);
    if (cause === 'segment') after.data[0].segmentId = 2;
    if (cause === 'channel') after.data[0].channelId = 2;
    if (cause === 'mark') after.data[0].startsNewSegment = true;
    if (cause === 'invalid') after.data[0].value = NaN;
    const update = stream.accept([after], 10)!;
    expect(update.count).toBe(cause === 'invalid' ? 99 : 100);
    expect(update.reason).toBeTruthy();
    expect(update.frame).toBeUndefined();
  });

  it('is independent of delivery timing and batch boundaries', () => {
    const a = new TimelineFftStream(request), b = new TimelineFftStream(request);
    const whole = a.accept([samples(0, 1500)], 0);
    b.accept([samples(0, 200)], 0);
    b.accept([samples(200, 1200)], 30);
    const chunks = b.accept([samples(1400, 100)], 430);
    expect(chunks).toEqual(whole);
  });
});
