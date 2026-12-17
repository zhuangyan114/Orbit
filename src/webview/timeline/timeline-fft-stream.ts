import { FFT_SIZES, isFftGap, MIN_FFT_RANGE_SAMPLES, type FftFrame } from './timeline-fft';
import type { TimelineRange } from './timeline-range';
import { startsTimelineSegment, type TimelineDataPoint, type TimelineSampleSnapshot } from './timeline-sample-buffer';

export interface FftRequest {
  tabId: string;
  recordId: string;
  token: number;
  expression: string;
  size: number;
}

export interface FftUpdate extends FftRequest {
  command: 'fftUpdate';
  count: number;
  reason?: string;
  frame?: FftFrame;
}

export interface FftRangeRequest extends FftRequest {
  command: 'analyzeFftRange';
  range: TimelineRange;
}

export type FftCommand = (FftRequest & { command: 'startFft' | 'stopFft' }) | FftRangeRequest;

export function fftRangeUpdate(request: FftRangeRequest, points: readonly TimelineDataPoint[]): FftUpdate {
  const { range: _range, ...fields } = request;
  const update: FftUpdate = { ...fields, command: 'fftUpdate', count: points.length };
  if (points.length < MIN_FFT_RANGE_SAMPLES) {
    return { ...update, reason: `A/B 区间只有 ${points.length} 个采样点，至少需要 ${MIN_FFT_RANGE_SAMPLES} 个` };
  }
  if (points.some((point, i) => i > 0 && startsTimelineSegment(point, points[i - 1]))) {
    return { ...update, reason: 'A/B 区间跨越采样断段，请缩小区间' };
  }
  return { ...update, frame: { times: points.map(p => p.timestamp), values: points.map(p => p.value), minimumSize: request.size } };
}

/** One bounded raw window per visible panel, independent of display resolution. */
export class TimelineFftStream {
  private points: TimelineDataPoint[] = [];
  private head = 0;
  private period = 0;
  private nextAt = 0;
  private reason?: string;
  constructor(readonly request: FftRequest) {
    if (!FFT_SIZES.includes(request.size)) throw new Error('Invalid FFT size');
  }

  private reset(reason: string) {
    this.points.length = 0;
    this.head = this.period = this.nextAt = 0;
    this.reason = reason;
  }

  accept(snapshots: readonly TimelineSampleSnapshot[], now: number): FftUpdate | undefined {
    const { expression, size } = this.request;
    let changed = false;
    for (const snapshot of snapshots) {
      if (snapshot.expression !== expression) continue;
      for (const point of snapshot.data) {
        changed = true;
        if (!Number.isFinite(point.timestamp) || !Number.isFinite(point.value)) {
          this.reset('采样值无效');
          continue;
        }
        const last = this.points[(this.head + size - 1) % size];
        if (last) {
          const dt = point.timestamp - last.timestamp;
          if (startsTimelineSegment(point, last) || dt <= 0) this.reset('采样段已切换');
          else if (this.period > 0 && isFftGap(dt, this.period)) this.reset('采样中断');
          else this.period = this.period ? this.period * 0.95 + dt * 0.05 : dt;
        }
        this.points[this.head] = point;
        this.head = (this.head + 1) % size;
      }
    }
    if (!changed || now < this.nextAt) return;
    this.nextAt = now + 100;
    const update: FftUpdate = { ...this.request, command: 'fftUpdate', count: this.points.length };
    if (update.count < size) return { ...update, reason: this.reason };
    const times: number[] = [], values: number[] = [];
    for (let i = 0; i < size; i++) {
      const point = this.points[(this.head + i) % size];
      times.push(point.timestamp);
      values.push(point.value);
    }
    return { ...update, frame: { times, values } };
  }
}
