import { describe, expect, it } from 'vitest';
import {
  clampPreferredVariableListWidth,
  DEFAULT_VARIABLE_LIST_WIDTH,
  MAX_VARIABLE_LIST_WIDTH,
  MIN_TIMELINE_PLOT_WIDTH,
  MIN_VARIABLE_LIST_WIDTH,
  maxVariableListWidthForContainer,
  resolveVariableListWidth,
} from './timeline-variable-width';

describe('timeline variable list width helpers', () => {
  it('clamps invalid and out-of-range preferred widths cleanly', () => {
    expect(clampPreferredVariableListWidth(undefined)).toBe(DEFAULT_VARIABLE_LIST_WIDTH);
    expect(clampPreferredVariableListWidth(Number.NaN)).toBe(DEFAULT_VARIABLE_LIST_WIDTH);
    expect(clampPreferredVariableListWidth(Number.POSITIVE_INFINITY)).toBe(DEFAULT_VARIABLE_LIST_WIDTH);
    expect(clampPreferredVariableListWidth('300')).toBe(DEFAULT_VARIABLE_LIST_WIDTH);
    expect(clampPreferredVariableListWidth(40)).toBe(MIN_VARIABLE_LIST_WIDTH);
    expect(clampPreferredVariableListWidth(900)).toBe(MAX_VARIABLE_LIST_WIDTH);
    expect(clampPreferredVariableListWidth(265.6)).toBe(266);
  });

  it('keeps preferred width when container has enough room for the plot', () => {
    expect(resolveVariableListWidth(320, 800)).toBe(320);
    expect(resolveVariableListWidth(MAX_VARIABLE_LIST_WIDTH, 1000)).toBe(MAX_VARIABLE_LIST_WIDTH);
    expect(resolveVariableListWidth(320)).toBe(320);
    expect(resolveVariableListWidth(320, 0)).toBe(320);
  });

  it('caps rendered width to preserve minimum plot width on narrower panels', () => {
    expect(maxVariableListWidthForContainer(420)).toBe(420 - MIN_TIMELINE_PLOT_WIDTH);
    expect(resolveVariableListWidth(400, 420)).toBe(420 - MIN_TIMELINE_PLOT_WIDTH);
    // Once the panel widens again, the same preferred width is restored.
    expect(resolveVariableListWidth(400, 700)).toBe(400);
  });

  it('gracefully handles very narrow containers without starving the canvas', () => {
    expect(resolveVariableListWidth(320, 220)).toBe(160);
    expect(resolveVariableListWidth(320, 120)).toBe(80);
  });
});
