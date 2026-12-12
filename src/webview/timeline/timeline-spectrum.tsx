import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import workerSource from 'orbit:fft-worker';
import { FFT_SIZES, type Spectrum } from './timeline-fft';
import type { FftRequest, FftUpdate } from './timeline-fft-stream';
import { drawTimelineGrid, H_DIV, V_DIV, PLOT_MARGIN } from './timeline-grid';
import { readTimelineTheme } from './timeline-theme';

export const DEFAULT_FFT_OPTIONS = { size: 1024, count: 3, show: true };
type Options = typeof DEFAULT_FFT_OPTIONS;
type Theme = ReturnType<typeof readTimelineTheme>;

let nextToken = 0;
interface PanelProps {
  expression: string;
  color: string;
  tabId: string;
  recordId: string;
  sampling: boolean;
  follow: boolean;
  post: (msg: FftRequest & { command: 'startFft' | 'stopFft' }) => void;
  options: Options;
  theme: Theme | null;
}

function useSpectrum({ tabId, recordId, expression, sampling, post }: PanelProps, size: number) {
  const [result, setResult] = useState<Spectrum | string>('');
  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  useEffect(() => {
    if (!sampling || !visible) { setResult('等待开启采样'); return; }
    const request = { tabId, recordId, expression, size, token: ++nextToken };
    setResult('正在收集 0 / ' + size);
    const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
    let worker: Worker;
    try { worker = new Worker(url); }
    catch { setResult('频谱计算线程无法启动'); return; }
    finally { URL.revokeObjectURL(url); }
    let busy = false;
    let pending: FftUpdate | undefined;
    let epoch = 0, runningEpoch = 0;
    const run = (msg: FftUpdate) => {
      runningEpoch = epoch;
      busy = true;
      worker.postMessage(msg.frame);
    };
    worker.onmessage = ({ data }: MessageEvent<Spectrum | string>) => {
      if (runningEpoch === epoch) setResult(data);
      busy = false;
      if (pending) { run(pending); pending = undefined; }
    };
    worker.onerror = () => {
      setResult('频谱计算失败，请重新开启 FFT');
      post({ ...request, command: 'stopFft' });
    };
    const receive = ({ data }: MessageEvent<FftUpdate>) => {
      if (data?.command !== 'fftUpdate' || data.tabId !== tabId || data.recordId !== recordId ||
          data.token !== request.token || data.expression !== expression || data.size !== size) return;
      if (!data.frame) {
        epoch++;
        pending = undefined;
        setResult(data.count === 0 && data.reason ? data.reason :
          (data.reason ? data.reason + ' · ' : '') + '正在收集 ' + data.count + ' / ' + size);
      } else if (busy) pending = data;
      else run(data);
    };
    window.addEventListener('message', receive);
    post({ ...request, command: 'startFft' });
    return () => {
      window.removeEventListener('message', receive);
      worker.terminate();
      post({ ...request, command: 'stopFft' });
    };
  }, [tabId, recordId, expression, size, sampling, visible, post]);
  return result;
}

function fmt(value: number) { return String(Number(value.toPrecision(4))); }

export function SpectrumControls({ entry, options, setOptions, close }: {
  entry: Pick<PanelProps, 'expression' | 'color'>;
  options: Options;
  setOptions: (options: Options) => void;
  close: () => void;
}) {
  const { size, show, count } = options;
  const controls: React.CSSProperties = { background: 'var(--input-bg, #333)', color: 'inherit', border: '1px solid var(--border, #555)', borderRadius: 3, fontSize: 11 };
  return <div style={{ display: 'flex', alignItems: 'center', gap: 7, paddingLeft: 8, flexWrap: 'wrap', marginLeft: 'auto' }}>
    <b style={{ color: entry.color, maxWidth: 180, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
      title={entry.expression}>FFT · {entry.expression}</b>
    <select style={controls} aria-label="FFT 点数" value={size} onChange={e => setOptions({ ...options, size: Number(e.target.value) })}>
      {FFT_SIZES.map(n => <option key={n} value={n}>{n} 点</option>)}
    </select>
    <label style={{ display: 'flex', alignItems: 'center', whiteSpace: 'nowrap' }}>
      <input type="checkbox" checked={show} onChange={e => setOptions({ ...options, show: e.target.checked })} />标注峰值频率
    </label>
    <select style={controls} aria-label="峰值数量" disabled={!show} value={count} onChange={e => setOptions({ ...options, count: Number(e.target.value) })}>
      {Array.from({ length: 10 }, (_, i) => <option key={i} value={i + 1}>{i + 1} 个</option>)}
    </select>
    <button type="button" aria-label="关闭 FFT" title="关闭 FFT" onClick={close} style={{ ...controls, cursor: 'pointer', fontSize: 14 }}>×</button>
  </div>;
}

function drawSpectrum(canvas: HTMLCanvasElement, theme: Theme, spectrum: Spectrum | string, color: string, count: number) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas.getBoundingClientRect();
  const { left, top, right, bottom } = PLOT_MARGIN;
  const w = width - left - right, h = height - top - bottom;
  if (!ctx || w < 20 || h < 20) return;
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * dpr)) canvas.width = Math.round(width * dpr);
  if (canvas.height !== Math.round(height * dpr)) canvas.height = Math.round(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const { centerY } = drawTimelineGrid(ctx, w, h, theme);
  if (typeof spectrum === 'string') return;

  const nyquist = spectrum.sampleRate / 2;
  const peakMax = Math.max(...spectrum.amplitudes) || 1;
  const step = 10 ** Math.floor(Math.log10(peakMax / (V_DIV - 1)));
  const perDiv = Math.ceil(peakMax / (V_DIV - 1) / step - 1e-9) * step;
  const x = (hz: number) => left + w * hz / nyquist;
  const y = (value: number) => top + h * (1 - value / (V_DIV * perDiv));
  ctx.fillStyle = theme.label;
  ctx.font = '10px sans-serif';
  ctx.textBaseline = 'top';
  const stride = w < 190 ? 4 : w < 360 ? 2 : 1;
  for (let i = 0; i <= H_DIV; i += stride) {
    ctx.textAlign = i === H_DIV ? 'right' : i === 0 ? 'left' : 'center';
    ctx.fillText(fmt(nyquist * i / H_DIV) + 'Hz', left + w * i / H_DIV, centerY + 3);
  }
  ctx.textAlign = 'right';
  ctx.fillText(fmt(perDiv) + ' /div', left + w - 4, top + 4);

  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  spectrum.amplitudes.forEach((v, i) => ctx.lineTo(x(i * spectrum.spacing), y(v)));
  ctx.stroke();

  ctx.font = 'bold 11px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  const occupied: { x: number; y: number }[] = [];
  for (const peak of spectrum.peaks.slice(0, count)) {
    const px = x(peak.hz), py = y(peak.amplitude);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(px, py, 2.8, 0, Math.PI * 2);
    ctx.fill();
    const label = fmt(peak.hz) + ' Hz';
    const half = ctx.measureText(label).width / 2 + 3;
    const lx = Math.max(left + half, Math.min(left + w - half, px));
    let ly = py - 5;
    while (occupied.some(p => Math.abs(p.x - lx) < 76 && Math.abs(p.y - ly) < 15)) ly -= 16;
    if (ly < top + 11) continue; // All frequencies are also listed below the plot.
    occupied.push({ x: lx, y: ly });
    ctx.fillStyle = theme.background;
    ctx.fillRect(lx - half, ly - 13, half * 2, 14);
    ctx.fillStyle = theme.foreground;
    ctx.fillText(label, lx, ly);
  }
}

export function TimelineSpectrum(props: PanelProps) {
  const { size, show, count } = props.options;
  const result = useSpectrum(props, size);
  const frozen = useRef<Spectrum | string>('');
  useLayoutEffect(() => {
    if (props.follow || typeof result === 'string') frozen.current = result;
  }, [props.follow, result]);
  const display = props.follow || typeof result === 'string' ? result : frozen.current;
  const canvas = useRef<HTMLCanvasElement>(null);
  const { theme, color } = props;
  const draw = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    draw.current = () => drawSpectrum(canvas.current!, theme ?? readTimelineTheme(), display, color, show ? count : 0);
    draw.current();
  }, [display, color, theme, show, count]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => draw.current());
    observer.observe(canvas.current!);
    return () => observer.disconnect();
  }, []);
  return <section aria-label="FFT 频谱分析" style={{ position: 'relative', flex: 1, minWidth: 0 }}>
    <canvas ref={canvas} aria-label="单边幅度谱" style={{ width: '100%', height: '100%', display: 'block' }} />
    {typeof display === 'string' && <div role="status" style={{ position: 'absolute', top: '36%', width: '100%', textAlign: 'center' }}>
      {props.follow ? display || '等待实时采样' : '已冻结 · 恢复追踪后更新'}
    </div>}
    {typeof display !== 'string' && <div style={{ position: 'absolute', bottom: 0, height: 27, left: 12, right: 12, display: 'flex',
      alignItems: 'center', gap: 10, overflowX: 'auto', whiteSpace: 'nowrap', fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
      {!props.follow && <b>已冻结 · {(display.start / 1000).toFixed(3)} – {(display.end / 1000).toFixed(3)} s</b>}
      {show && <span aria-label="峰值中心频率">{display.peaks.length ? display.peaks.slice(0, count).map((peak, i) =>
        <span key={i} style={{ marginRight: 9 }} title={'峰值幅度 ' + fmt(peak.amplitude)}><b style={{ color }}>#{i + 1}</b> {fmt(peak.hz)} Hz</span>) : '未检测到明显峰值'}</span>}
      <span style={{ marginLeft: 'auto', color: theme?.label }} title={display.start.toFixed(2) + ' – ' + display.end.toFixed(2) + ' ms'}>
        Fs {fmt(display.sampleRate)} Hz · Δf {fmt(display.spacing)} Hz
      </span>
    </div>}
  </section>;
}
