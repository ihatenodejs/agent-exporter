import {Box, Text} from 'ink';
import {memo, useMemo, useRef} from 'react';

import {getPieOctantGlyph} from './pie-octants';
import {getPieSextantGlyph} from './pie-sextants';

import type {PieRasterMode} from './pie-raster-mode';
import type {ReactElement} from 'react';

export interface PieChartSlice {
  readonly id?: string;
  readonly label: string;
  readonly value: number;
  readonly formattedValue?: string;
  readonly color?: string;
}

interface PieChartProps {
  readonly slices: readonly PieChartSlice[];
  readonly width: number;
  readonly title?: string;
  readonly align?: 'center' | 'left';
  readonly showLegend?: boolean;
  readonly showPercentages?: boolean;
  readonly fitLegend?: boolean;
  readonly rasterMode?: PieRasterMode;
}

interface NormalizedSlice extends PieChartSlice {
  readonly identity: string;
}

interface ColoredSlice extends NormalizedSlice {
  readonly resolvedColor: string;
  readonly percentage: string;
}

interface RasterRun {
  readonly text: string;
  readonly foreground?: string;
  readonly background?: string;
}

const PREFERRED_DIAMETER = 16;
export const PIE_RASTER_HEIGHT = Math.ceil(PREFERRED_DIAMETER / 2);
const GOLDEN_ANGLE = 137.507_764_050_037_85;
const GENERATED_SATURATION = 72;
const GENERATED_LIGHTNESS = 58;
const ONE_LINE_BREAK_PATTERN = /[\t\r\n]+/g;
const SINGLE_WIDTH_MARKERS =
  '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

interface LegendLabelEntry {
  readonly label: string;
  readonly width: number;
}

const takePrefixByWidth = (value: string, maxWidth: number): string => {
  if (maxWidth <= 0) {
    return '';
  }
  let result = '';
  let width = 0;
  for (const character of value) {
    const characterWidth = Bun.stringWidth(character);
    if (width + characterWidth > maxWidth) {
      break;
    }
    result += character;
    width += characterWidth;
  }
  return result;
};

const takeSuffixByWidth = (value: string, maxWidth: number): string => {
  if (maxWidth <= 0) {
    return '';
  }
  let result = '';
  let width = 0;
  const characters = Array.from(value);
  for (let index = characters.length - 1; index >= 0; index -= 1) {
    const character = characters[index] ?? '';
    const characterWidth = Bun.stringWidth(character);
    if (width + characterWidth > maxWidth) {
      break;
    }
    result = character + result;
    width += characterWidth;
  }
  return result;
};

const truncateLabelEnd = (label: string, width: number): string => {
  if (width <= 0) {
    return '';
  }
  if (Bun.stringWidth(label) <= width) {
    return label;
  }
  if (width === 1) {
    return '…';
  }
  return `${takePrefixByWidth(label, width - 1)}…`;
};

const truncateLabelMiddle = (
  label: string,
  width: number,
  suffixWidth: number,
): string => {
  if (width <= 0) {
    return '';
  }
  if (Bun.stringWidth(label) <= width) {
    return label;
  }
  const boundedSuffixWidth = Math.max(0, Math.min(suffixWidth, width - 1));
  const prefixWidth = width - 1 - boundedSuffixWidth;
  const prefix = takePrefixByWidth(label, prefixWidth);
  const suffix = takeSuffixByWidth(label, boundedSuffixWidth);
  return `${prefix}…${suffix}`;
};

const collectCollisionGroups = (labels: readonly string[]): number[][] => {
  const groups = new Map<string, number[]>();
  for (const [index, label] of labels.entries()) {
    const group = groups.get(label);
    if (group) {
      group.push(index);
    } else {
      groups.set(label, [index]);
    }
  }
  return [...groups.values()].filter((group) => group.length > 1);
};

const fitLegendLabels = (entries: readonly LegendLabelEntry[]): string[] => {
  const fitted = entries.map((entry) =>
    truncateLabelEnd(entry.label, entry.width),
  );

  for (const group of collectCollisionGroups(fitted)) {
    const groupSet = new Set(group);
    const outsideLabels = new Set(
      fitted.filter((_, index) => !groupSet.has(index)),
    );
    const minWidth = Math.min(...group.map((index) => entries[index].width));
    const maxSuffixWidth = Math.max(0, minWidth - 1);
    const targetSuffixWidth =
      minWidth >= 3
        ? Math.min(minWidth - 2, Math.max(4, Math.floor(minWidth / 2)))
        : 1;
    const suffixWidths: number[] = [];
    for (let width = targetSuffixWidth; width >= 1; width -= 1) {
      suffixWidths.push(width);
    }
    for (
      let width = targetSuffixWidth + 1;
      width <= maxSuffixWidth;
      width += 1
    ) {
      suffixWidths.push(width);
    }

    let chosen: string[] | undefined;
    for (const suffixWidth of suffixWidths) {
      const candidates = group.map((index) =>
        truncateLabelMiddle(
          entries[index].label,
          entries[index].width,
          suffixWidth,
        ),
      );
      if (
        new Set(candidates).size === group.length &&
        candidates.every((candidate) => !outsideLabels.has(candidate))
      ) {
        chosen = candidates;
        break;
      }
    }

    if (chosen) {
      const selected = chosen;
      group.forEach((index, candidateIndex) => {
        fitted[index] = selected[candidateIndex] ?? fitted[index];
      });
      continue;
    }

    const assigned = new Set(outsideLabels);
    for (const index of group) {
      const {label, width} = entries[index];
      let markerLabel = truncateLabelEnd(label, width);
      for (let markerIndex = 0; markerIndex < 1024; markerIndex += 1) {
        const rawMarker =
          width >= 2
            ? `#${markerIndex.toString(36)}`
            : (SINGLE_WIDTH_MARKERS[
                markerIndex % SINGLE_WIDTH_MARKERS.length
              ] ?? '');
        const marker =
          Bun.stringWidth(rawMarker) <= width
            ? rawMarker
            : takePrefixByWidth(rawMarker, width);
        const markerWidth = Bun.stringWidth(marker);
        if (markerWidth <= 0 || markerWidth > width) {
          continue;
        }
        const base =
          width - markerWidth > 0
            ? truncateLabelEnd(label, width - markerWidth)
            : '';
        const candidate = `${base}${marker}`;
        if (!assigned.has(candidate)) {
          markerLabel = candidate;
          break;
        }
      }
      fitted[index] = markerLabel;
      assigned.add(markerLabel);
    }
  }

  return fitted;
};

const normalizeColor = (color: string): string => {
  const normalized = color.trim().toLowerCase();
  const shortHex = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(normalized);
  if (!shortHex) {
    return normalized;
  }

  return `#${shortHex[1]}${shortHex[1]}${shortHex[2]}${shortHex[2]}${shortHex[3]}${shortHex[3]}`;
};

const hslToHex = (
  hue: number,
  saturation: number,
  lightness: number,
): string => {
  const normalizedHue = ((hue % 360) + 360) % 360;
  const normalizedSaturation = saturation / 100;
  const normalizedLightness = lightness / 100;
  const chroma =
    (1 - Math.abs(2 * normalizedLightness - 1)) * normalizedSaturation;
  const hueSegment = normalizedHue / 60;
  const intermediate = chroma * (1 - Math.abs((hueSegment % 2) - 1));

  let red = 0;
  let green = 0;
  let blue = 0;
  if (hueSegment < 1) {
    red = chroma;
    green = intermediate;
  } else if (hueSegment < 2) {
    red = intermediate;
    green = chroma;
  } else if (hueSegment < 3) {
    green = chroma;
    blue = intermediate;
  } else if (hueSegment < 4) {
    green = intermediate;
    blue = chroma;
  } else if (hueSegment < 5) {
    red = intermediate;
    blue = chroma;
  } else {
    red = chroma;
    blue = intermediate;
  }

  const offset = normalizedLightness - chroma / 2;
  const channelToHex = (channel: number): string =>
    Math.round((channel + offset) * 255)
      .toString(16)
      .padStart(2, '0');

  return `#${channelToHex(red)}${channelToHex(green)}${channelToHex(blue)}`;
};

const getLegendEntryMetrics = (
  slice: ColoredSlice,
  showPercentages: boolean,
  label: string,
): {percentageWidth: number; valueWidth: number; totalWidth: number} => {
  const percentageWidth = showPercentages
    ? 1 + Bun.stringWidth(slice.percentage)
    : 0;
  const valueWidth = slice.formattedValue
    ? 1 + Bun.stringWidth(slice.formattedValue)
    : 0;
  return {
    percentageWidth,
    valueWidth,
    totalWidth: 2 + Bun.stringWidth(label) + percentageWidth + valueWidth,
  };
};

const formatPercentage = (value: number, total: number): string => {
  const percentage = Math.round((value / total) * 1000) / 10;
  return `${percentage.toFixed(1).replace(/\.0$/, '')}%`;
};

const getSliceAtSample = (
  slices: readonly ColoredSlice[],
  x: number,
  y: number,
  diameter: number,
): ColoredSlice | undefined => {
  const radius = diameter / 2;
  const deltaX = x + 0.5 - radius;
  const deltaY = y + 0.5 - radius;
  if (deltaX * deltaX + deltaY * deltaY > radius * radius) {
    return undefined;
  }

  let angle = Math.atan2(deltaX, -deltaY);
  if (angle < 0) {
    angle += Math.PI * 2;
  }
  const position = angle / (Math.PI * 2);

  let cumulative = 0;
  for (const slice of slices) {
    cumulative += slice.value;
    if (position < cumulative) {
      return slice;
    }
  }

  return slices.at(-1);
};

const createHalfBlockCell = (
  upper: ColoredSlice | undefined,
  lower: ColoredSlice | undefined,
): RasterRun => {
  if (!upper && !lower) {
    return {text: ' '};
  } else if (upper && !lower) {
    return {text: '▀', foreground: upper.resolvedColor};
  } else if (!upper && lower) {
    return {text: '▄', foreground: lower.resolvedColor};
  } else if (upper?.resolvedColor === lower?.resolvedColor) {
    return {text: '█', foreground: upper?.resolvedColor};
  } else {
    return {
      text: '▀',
      foreground: upper?.resolvedColor,
      background: lower?.resolvedColor,
    };
  }
};

interface MosaicColorStats {
  count: number;
  readonly firstIndex: number;
  mask: number;
  smallestSliceValue: number;
}

const getMostFrequentColor = (
  stats: ReadonlyMap<string, MosaicColorStats>,
): string => {
  let winner = '';
  let winnerStats: MosaicColorStats | undefined;

  for (const [color, colorStats] of stats) {
    if (
      !winnerStats ||
      colorStats.count > winnerStats.count ||
      (colorStats.count === winnerStats.count &&
        colorStats.firstIndex < winnerStats.firstIndex)
    ) {
      winner = color;
      winnerStats = colorStats;
    }
  }

  return winner;
};

const createMosaicCell = (
  samples: readonly (ColoredSlice | undefined)[],
  glyphForMask: (mask: number) => string,
): RasterRun => {
  const stats = new Map<string, MosaicColorStats>();
  let insideCount = 0;
  let insideMask = 0;

  for (let bit = 0; bit < samples.length; bit += 1) {
    const sample = samples[bit];
    if (!sample) {
      continue;
    }

    insideCount += 1;
    insideMask |= 1 << bit;

    const existing = stats.get(sample.resolvedColor);
    if (existing) {
      existing.count += 1;
      existing.mask |= 1 << bit;
      existing.smallestSliceValue = Math.min(
        existing.smallestSliceValue,
        sample.value,
      );
    } else {
      stats.set(sample.resolvedColor, {
        count: 1,
        firstIndex: bit,
        mask: 1 << bit,
        smallestSliceValue: sample.value,
      });
    }
  }

  if (insideCount === 0) {
    return {text: ' '};
  }

  if (insideCount < samples.length) {
    return {
      text: glyphForMask(insideMask),
      foreground: getMostFrequentColor(stats),
    };
  }

  if (stats.size === 1) {
    return {text: '█', foreground: getMostFrequentColor(stats)};
  }

  const background = getMostFrequentColor(stats);

  if (stats.size === 2) {
    let foreground = '';
    let foregroundMask = 0;
    for (const [color, colorStats] of stats) {
      if (color !== background) {
        foreground = color;
        foregroundMask = colorStats.mask;
      }
    }
    return {
      text: glyphForMask(foregroundMask),
      foreground,
      background,
    };
  }

  let foreground = '';
  let foregroundMask = 0;
  let foregroundStats: MosaicColorStats | undefined;
  for (const [color, colorStats] of stats) {
    if (color === background) {
      continue;
    }
    if (
      !foregroundStats ||
      colorStats.smallestSliceValue < foregroundStats.smallestSliceValue ||
      (colorStats.smallestSliceValue === foregroundStats.smallestSliceValue &&
        colorStats.firstIndex < foregroundStats.firstIndex)
    ) {
      foreground = color;
      foregroundMask = colorStats.mask;
      foregroundStats = colorStats;
    }
  }

  return {
    text: glyphForMask(foregroundMask),
    foreground,
    background,
  };
};

const createRasterRows = (
  slices: readonly ColoredSlice[],
  diameter: number,
  rasterMode: PieRasterMode,
): RasterRun[][] => {
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  const proportionalSlices = slices.map((slice) => ({
    ...slice,
    value: slice.value / total,
  }));
  const rows: RasterRun[][] = [];
  const rowCount = Math.ceil(diameter / 2);
  const sampleDiameter = diameter * 2;
  const details =
    rasterMode === 'half-block'
      ? undefined
      : {
          subcellRows: rasterMode === 'sextant' ? 3 : 4,
          glyphForMask:
            rasterMode === 'sextant' ? getPieSextantGlyph : getPieOctantGlyph,
          samples: [] as (ColoredSlice | undefined)[],
        };

  const appendCell = (runs: RasterRun[], cell: RasterRun): void => {
    const previous = runs.at(-1);
    if (
      previous &&
      previous.foreground === cell.foreground &&
      previous.background === cell.background
    ) {
      runs[runs.length - 1] = {...previous, text: previous.text + cell.text};
    } else {
      runs.push(cell);
    }
  };

  for (let row = 0; row < rowCount; row += 1) {
    const runs: RasterRun[] = [];
    for (let column = 0; column < diameter; column += 1) {
      let cell: RasterRun;
      if (!details) {
        const y = row * 2;
        const upper = getSliceAtSample(proportionalSlices, column, y, diameter);
        const lower =
          y + 1 < diameter
            ? getSliceAtSample(proportionalSlices, column, y + 1, diameter)
            : undefined;
        cell = createHalfBlockCell(upper, lower);
      } else {
        details.samples.length = 0;
        for (let dy = 0; dy < details.subcellRows; dy += 1) {
          for (let dx = 0; dx < 2; dx += 1) {
            const sampleX = column * 2 + dx;
            const sampleY =
              ((row * details.subcellRows + dy + 0.5) * 4) /
              details.subcellRows;
            details.samples.push(
              sampleY >= sampleDiameter
                ? undefined
                : getSliceAtSample(
                    proportionalSlices,
                    sampleX,
                    sampleY - 0.5,
                    sampleDiameter,
                  ),
            );
          }
        }
        cell = createMosaicCell(details.samples, details.glyphForMask);
      }
      appendCell(runs, cell);
    }
    rows.push(runs);
  }

  return rows;
};

export const PieChart = memo(function PieChart({
  slices,
  width,
  title,
  align = 'center',
  showLegend = false,
  showPercentages = false,
  fitLegend = false,
  rasterMode = 'half-block',
}: PieChartProps): ReactElement {
  const isLeftAligned = align === 'left';
  const generatedColors = useRef(new Map<string, string>());
  const initialHue = useRef(Math.random() * 360);
  const generationIndex = useRef(0);
  const boundedWidth = Math.max(1, Math.floor(width));

  const normalizedSlices = useMemo<NormalizedSlice[]>(() => {
    const identityOccurrences = new Map<string, number>();

    return slices.flatMap((slice) => {
      if (!Number.isFinite(slice.value) || slice.value <= 0) {
        return [];
      }

      const baseIdentity = slice.id ?? slice.label;
      const occurrence = (identityOccurrences.get(baseIdentity) ?? 0) + 1;
      identityOccurrences.set(baseIdentity, occurrence);

      return [
        {
          ...slice,
          identity:
            occurrence === 1 ? baseIdentity : `${baseIdentity}#${occurrence}`,
        },
      ];
    });
  }, [slices]);

  const total = useMemo(
    () => normalizedSlices.reduce((sum, slice) => sum + slice.value, 0),
    [normalizedSlices],
  );

  const coloredSlices = useMemo<ColoredSlice[]>(() => {
    const customColors = new Set(
      normalizedSlices.flatMap((slice) =>
        slice.color ? [normalizeColor(slice.color)] : [],
      ),
    );

    return normalizedSlices.map((slice) => {
      if (slice.color) {
        return {
          ...slice,
          resolvedColor: slice.color,
          percentage: formatPercentage(slice.value, total),
        };
      }

      let resolvedColor = generatedColors.current.get(slice.identity);
      if (resolvedColor && customColors.has(normalizeColor(resolvedColor))) {
        resolvedColor = undefined;
      }

      if (!resolvedColor) {
        const occupiedColors = new Set(customColors);
        for (const [identity, generatedColor] of generatedColors.current) {
          if (identity !== slice.identity) {
            occupiedColors.add(normalizeColor(generatedColor));
          }
        }

        do {
          resolvedColor = hslToHex(
            initialHue.current + generationIndex.current * GOLDEN_ANGLE,
            GENERATED_SATURATION,
            GENERATED_LIGHTNESS,
          );
          generationIndex.current += 1;
        } while (occupiedColors.has(normalizeColor(resolvedColor)));

        generatedColors.current.set(slice.identity, resolvedColor);
      }

      return {
        ...slice,
        resolvedColor,
        percentage: formatPercentage(slice.value, total),
      };
    });
  }, [normalizedSlices, total]);

  const layout = useMemo(() => {
    const normalizedLabels = coloredSlices.map((slice) =>
      fitLegend
        ? slice.label.replace(ONE_LINE_BREAK_PATTERN, ' ')
        : slice.label,
    );
    const metrics = coloredSlices.map((slice, index) =>
      getLegendEntryMetrics(
        slice,
        showPercentages,
        normalizedLabels[index] ?? '',
      ),
    );
    const entryWidths = metrics.map((metric) => metric.totalWidth);
    const longestEntryWidth = Math.max(0, ...entryWidths);
    const widestSuffixWidth = metrics.reduce(
      (maximum, metric) =>
        Math.max(maximum, metric.percentageWidth + metric.valueWidth),
      0,
    );
    const titleWidth = title ? Bun.stringWidth(title) : 0;
    const rightLegendFits = fitLegend
      ? PREFERRED_DIAMETER + 2 + Math.max(titleWidth, 3 + widestSuffixWidth) <=
        boundedWidth
      : PREFERRED_DIAMETER + 2 + Math.max(longestEntryWidth, titleWidth) <=
        boundedWidth;
    const legendOnRight = showLegend && rightLegendFits;
    const availableLegendWidth = Math.max(
      0,
      boundedWidth - PREFERRED_DIAMETER - 2,
    );
    const allocatedEntryWidths =
      legendOnRight && fitLegend
        ? entryWidths.map((entryWidth) =>
            Math.min(entryWidth, availableLegendWidth),
          )
        : entryWidths;
    const baseLegendWidth =
      legendOnRight && fitLegend
        ? Math.max(0, ...allocatedEntryWidths)
        : longestEntryWidth;
    const legendWidth = legendOnRight
      ? Math.max(baseLegendWidth, titleWidth)
      : baseLegendWidth;
    const diameter = Math.max(
      1,
      Math.min(
        PREFERRED_DIAMETER,
        legendOnRight
          ? fitLegend
            ? PREFERRED_DIAMETER
            : boundedWidth - 2 - longestEntryWidth
          : boundedWidth,
      ),
    );
    const displayLabels = fitLegend
      ? fitLegendLabels(
          coloredSlices.map((_, index) => {
            const metric = metrics[index];
            const entryWidth = allocatedEntryWidths[index] ?? boundedWidth;
            return {
              label: normalizedLabels[index] ?? '',
              width: Math.max(
                1,
                Math.min(entryWidth, boundedWidth) -
                  2 -
                  metric.percentageWidth -
                  metric.valueWidth,
              ),
            };
          }),
        )
      : normalizedLabels;

    return {
      diameter,
      displayLabels,
      entryWidths: allocatedEntryWidths,
      legendOnRight,
      legendWidth,
    };
  }, [
    boundedWidth,
    coloredSlices,
    showLegend,
    showPercentages,
    fitLegend,
    title,
  ]);

  const rasterRows = useMemo(
    () =>
      coloredSlices.length === 0
        ? []
        : createRasterRows(coloredSlices, layout.diameter, rasterMode),
    [coloredSlices, layout.diameter, rasterMode],
  );

  const pie = (
    <Box
      width={layout.diameter}
      flexDirection="column"
    >
      {rasterRows.map((runs, rowIndex) => (
        <Text key={`pie-row-${rowIndex}`}>
          {runs.map((run, runIndex) => (
            <Text
              key={`pie-run-${rowIndex}-${runIndex}`}
              color={run.foreground}
              backgroundColor={run.background}
            >
              {run.text}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );

  const legendEntry = (
    slice: ColoredSlice,
    entryWidth: number,
    label: string,
  ): ReactElement => {
    const {percentageWidth, valueWidth} = getLegendEntryMetrics(
      slice,
      showPercentages,
      label,
    );
    const allocatedWidth = Math.min(entryWidth, boundedWidth);
    const labelWidth = Math.max(
      1,
      allocatedWidth - 2 - percentageWidth - valueWidth,
    );

    return (
      <Box
        key={slice.identity}
        width={allocatedWidth}
        overflow="hidden"
      >
        <Text color={slice.resolvedColor}>■</Text>
        <Text> </Text>
        <Box width={labelWidth}>
          <Text
            bold={showPercentages}
            wrap="truncate-end"
          >
            {label}
          </Text>
        </Box>
        {showPercentages ? <Text> {slice.percentage}</Text> : null}
        {slice.formattedValue ? (
          <Text color="gray"> {slice.formattedValue}</Text>
        ) : null}
      </Box>
    );
  };

  const titleInLegend =
    Boolean(title) &&
    showLegend &&
    layout.legendOnRight &&
    coloredSlices.length > 0;

  return (
    <Box
      width={boundedWidth}
      overflow="hidden"
      flexDirection="column"
    >
      {title && !titleInLegend ? (
        <Box
          width={boundedWidth}
          justifyContent={isLeftAligned ? 'flex-start' : 'center'}
        >
          <Text bold>{title}</Text>
        </Box>
      ) : null}
      {coloredSlices.length === 0 ? (
        <Box
          width={boundedWidth}
          justifyContent={isLeftAligned ? 'flex-start' : 'center'}
        >
          <Text color="gray">No data</Text>
        </Box>
      ) : (
        <Box
          width={boundedWidth}
          flexDirection={layout.legendOnRight ? 'row' : 'column'}
          alignItems={
            layout.legendOnRight || isLeftAligned ? 'flex-start' : 'center'
          }
          justifyContent={
            layout.legendOnRight
              ? isLeftAligned
                ? 'flex-start'
                : 'center'
              : undefined
          }
          overflow="hidden"
        >
          {pie}
          {showLegend ? (
            <Box
              flexDirection={layout.legendOnRight ? 'column' : 'row'}
              flexWrap={layout.legendOnRight ? 'nowrap' : 'wrap'}
              justifyContent={
                layout.legendOnRight
                  ? undefined
                  : isLeftAligned
                    ? 'flex-start'
                    : 'center'
              }
              width={layout.legendOnRight ? layout.legendWidth : boundedWidth}
              marginLeft={layout.legendOnRight ? 2 : 0}
            >
              {titleInLegend ? (
                <Box
                  width={layout.legendWidth}
                  flexShrink={0}
                >
                  <Text bold>{title}</Text>
                </Box>
              ) : null}
              {coloredSlices.map((slice, index) =>
                legendEntry(
                  slice,
                  layout.entryWidths[index] ?? boundedWidth,
                  layout.displayLabels[index] ?? slice.label,
                ),
              )}
            </Box>
          ) : null}
        </Box>
      )}
    </Box>
  );
});
