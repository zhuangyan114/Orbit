export const DEFAULT_VARIABLE_LIST_WIDTH = 181;
export const MIN_VARIABLE_LIST_WIDTH = 140;
export const MAX_VARIABLE_LIST_WIDTH = 560;
export const MIN_TIMELINE_PLOT_WIDTH = 140;
export const VARIABLE_LIST_RESIZE_STEP = 12;

const MIN_FALLBACK_VARIABLE_LIST_WIDTH = 80;
const MIN_FALLBACK_PLOT_WIDTH = 60;

export function clampPreferredVariableListWidth(width: unknown): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) return DEFAULT_VARIABLE_LIST_WIDTH;
  return Math.round(Math.min(MAX_VARIABLE_LIST_WIDTH, Math.max(MIN_VARIABLE_LIST_WIDTH, width)));
}

export function maxVariableListWidthForContainer(containerWidth?: number): number {
  if (typeof containerWidth !== 'number' || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return MAX_VARIABLE_LIST_WIDTH;
  }
  const available = Math.floor(containerWidth - MIN_TIMELINE_PLOT_WIDTH);
  if (available >= MIN_VARIABLE_LIST_WIDTH) {
    return Math.min(MAX_VARIABLE_LIST_WIDTH, available);
  }
  return Math.max(MIN_FALLBACK_VARIABLE_LIST_WIDTH, Math.floor(containerWidth - MIN_FALLBACK_PLOT_WIDTH));
}

export function resolveVariableListWidth(preferredWidth: number, containerWidth?: number): number {
  const preferred = clampPreferredVariableListWidth(preferredWidth);
  if (typeof containerWidth !== 'number' || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return preferred;
  }
  const maxWidth = maxVariableListWidthForContainer(containerWidth);
  return Math.max(Math.min(MIN_VARIABLE_LIST_WIDTH, maxWidth), Math.min(preferred, maxWidth));
}
