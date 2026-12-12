import type { readTimelineTheme } from './timeline-theme';

export const H_DIV = 8;
export const V_DIV = 6;
const SUB_DIV = 5;
export const PLOT_MARGIN = { left: 12, right: 12, top: 8, bottom: 28 };

/** Scope and FFT share the same paper, center axes and theme. */
export function drawTimelineGrid(ctx: CanvasRenderingContext2D, plotW: number, plotH: number, theme: ReturnType<typeof readTimelineTheme>) {
  const margin = PLOT_MARGIN;
  const divW = plotW / H_DIV, divH = plotH / V_DIV;
  ctx.fillStyle = theme.background;
  ctx.fillRect(margin.left, margin.top, plotW, plotH);

  const centerX = margin.left + divW * (H_DIV / 2);
  const centerY = margin.top + divH * (V_DIV / 2);

  const drawSubLines = (start: number, len: number, step: number, isHorizontal: boolean) => {
    for (let i = 1; i < step; i++) {
      const offset = len / step * i;
      ctx.strokeStyle = theme.grid;
      ctx.globalAlpha = theme.highContrast ? 0.4 : 0.12;
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (isHorizontal) {
        const y = start + offset;
        ctx.moveTo(margin.left, y); ctx.lineTo(margin.left + plotW, y);
      } else {
        const x = start + offset;
        ctx.moveTo(x, margin.top); ctx.lineTo(x, margin.top + plotH);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
  };

  // sub-grid lines
  for (let i = 0; i < H_DIV; i++) drawSubLines(margin.left + divW * i, divW, SUB_DIV, false);
  for (let i = 0; i < V_DIV; i++) drawSubLines(margin.top + divH * i, divH, SUB_DIV, true);

  // division grid lines (more visible)
  ctx.strokeStyle = theme.grid;
  ctx.globalAlpha = theme.highContrast ? 1 : 0.6;
  ctx.lineWidth = 0.5;
  for (let i = 0; i <= H_DIV; i++) {
    const x = margin.left + divW * i;
    if (x === centerX) continue;
    ctx.beginPath(); ctx.moveTo(x, margin.top); ctx.lineTo(x, margin.top + plotH); ctx.stroke();
  }
  for (let i = 0; i <= V_DIV; i++) {
    const y = margin.top + divH * i;
    if (y === centerY) continue;
    ctx.beginPath(); ctx.moveTo(margin.left, y); ctx.lineTo(margin.left + plotW, y); ctx.stroke();
  }

  // center axes (thicker, brighter)
  ctx.globalAlpha = 1;
  ctx.strokeStyle = theme.label;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(margin.left, centerY); ctx.lineTo(margin.left + plotW, centerY); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(centerX, margin.top); ctx.lineTo(centerX, margin.top + plotH); ctx.stroke();
  return { centerX, centerY };
}
