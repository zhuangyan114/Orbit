import { FFT_SIZES, type FftFrame } from './timeline-fft';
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
          else if (this.period > 0 && dt > 2.5 * this.period) this.reset('采样中断');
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
