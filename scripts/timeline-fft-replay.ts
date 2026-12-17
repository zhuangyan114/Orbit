import { fftRangeUpdate, TimelineFftStream } from '../src/webview/timeline/timeline-fft-stream';
import { dummySamples, type DummySignal } from '../src/webview/timeline/timeline-fft-dummy';
import { prepareTimelineLiveSamples } from '../src/webview/timeline/timeline-live';
import { createTimelineEntry } from '../src/webview/timeline/timeline-entry-state';

const rate = 2048;
const signals: Record<string, DummySignal> = {
  signal_mix: { tones: [{ hz: 50, amplitude: 1 }, { hz: 120, amplitude: 0.6 }, { hz: 300, amplitude: 0.3 }] },
  signal_noise: { tones: [{ hz: 123.4, amplitude: 0.7 }], noise: 0.055, seed: 7 },
  signal_step: { tones: [{ hz: 50, amplitude: 1 }] },
  signal_dc: { tones: [], dc: 0.4 },
};
const colors = ['#56dac7', '#feaf67', '#ab96ff', '#8dbfff'];
let entries = Object.keys(signals).map((expression, i) => createTimelineEntry({ expression, color: colors[i], enabled: i === 0 }));
const tab = { id: 'timeline1', name: 'Dummy', recordId: 'dummy', samplingEnabled: true, running: true, kind: 'live' };
const ids = { tabId: tab.id, recordId: tab.recordId };
const send = (data: object) => window.postMessage({ ...ids, ...data }, '*');
let stream: TimelineFftStream | undefined;
let resolutionKey: number | undefined, generation: number | undefined;
let index = 0;
let startTime = 0;
const bounds = () => ({ start: Math.max(0, (index - 1) * 1000 / rate - 60000), end: (index - 1) * 1000 / rate });

function samples(first: number, count: number) {
  return entries.map(entry => {
    const signal = signals[entry.expression];
    let data;
    if (entry.expression === 'signal_step') {
      data = [];
      for (let i = first; i < first + count;) {
        const block = Math.floor(i / (rate * 3));
        const length = Math.min(first + count, (block + 1) * rate * 3) - i;
        data.push(...dummySamples({ tones: [{ hz: block % 2 ? 150 : 50, amplitude: 1 }] }, i, length));
        i += length;
      }
    } else data = dummySamples(signal, first, count);
    return { ...entry, data, currentValue: data.at(-1)?.display ?? '' };
  });
}
function tick() {
  if (!tab.samplingEnabled) return;
  const now = performance.now();
  const end = Math.floor((now - startTime) * rate / 1000);
  const first = Math.max(index, end - rate * 2);
  if (end <= first) return;
  const raw = samples(first, end - first);
  index = end;
  const fft = stream?.accept(raw, now);
  if (fft) send(fft);
  send({ command: 'samples', sentAtMs: Date.now(), historyBounds: bounds(), generation, resolutionKey,
    sampleRateHz: rate, snapshots: prepareTimelineLiveSamples(raw, resolutionKey) });
}

function postMessage(msg: any) {
  switch (msg.command) {
    case 'init':
      startTime = performance.now() - 1000;
      index = rate;
      send({ command: 'tabs', tabs: [tab] });
      send({ command: 'activate', tab, entries, timePerDiv: 10, autoFollow: true, historyBounds: bounds() });
      window.setInterval(tick, 20);
      break;
    case 'loadRange': {
      resolutionKey = msg.resolutionKey;
      generation = msg.generation;
      const start = Math.max(bounds().start, msg.start);
      const end = Math.min(bounds().end, msg.end);
      const first = Math.ceil(start * rate / 1000);
      const count = Math.floor(end * rate / 1000) + 1 - first;
      send({ ...msg, command: 'rangeSamples', historyBounds: bounds(), range: end >= start ? { start, end } : null,
        snapshots: count > 0 ? prepareTimelineLiveSamples(samples(first, count), resolutionKey) : [] });
      break;
    }
    case 'setSamplingEnabled':
      tab.samplingEnabled = msg.enabled;
      startTime = performance.now() - index * 1000 / rate;
      send({ command: 'tabs', tabs: [tab] });
      break;
    case 'startFft':
      stream = new TimelineFftStream({ ...ids, size: msg.size, expression: msg.expression, token: msg.token });
      break;
    case 'analyzeFftRange': {
      stream = undefined;
      const start = Math.max(bounds().start, msg.range.start);
      const end = Math.min(bounds().end, msg.range.end);
      const first = Math.ceil(start * rate / 1000);
      const count = Math.max(0, Math.floor(end * rate / 1000) + 1 - first);
      const points = samples(first, count).find(s => s.expression === msg.expression)?.data ?? [];
      send(fftRangeUpdate(msg, points));
      break;
    }
    case 'stopFft':
      if (stream?.request.token === msg.token) stream = undefined;
      break;
    case 'removeExpression':
      entries = entries.filter(entry => entry.expression !== msg.expression);
      break;
    case 'saveState':
      entries = msg.state.entries;
      break;
  }
}
Object.assign(window, { acquireVsCodeApi: () => ({ postMessage }) });
