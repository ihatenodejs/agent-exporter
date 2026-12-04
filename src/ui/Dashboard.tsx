import chalk from 'chalk';
import {Box, Text, useApp, useInput} from 'ink';
import {memo, useState, useEffect, useCallback, useMemo, useRef} from 'react';

import {getModelDisplayName} from '../core/database/model-labels';
import {
  formatCompactTokens,
  formatCount,
  formatTokens,
  formatCurrency,
} from './formatters';
import {PieChart} from './PieChart';
import {Table, type TableRow} from './Table';
import {useTerminalSize} from './use-terminal-size';

import type {TimePeriod} from '../core/date-utils';
import type {UsageSummary} from '../core/statistics';
import type {PieChartSlice} from './PieChart';
import type {ReactElement} from 'react';

type LayoutKey = '4x1' | '2x2' | '1x3' | 'compact';

interface LayoutOption {
  key: LayoutKey;
  minWidth: number;
  minHeight: number;
  label: string;
}

const LAYOUT_OPTIONS: LayoutOption[] = [
  {
    key: '4x1',
    minWidth: 148,
    minHeight: 28,
    label: '4x1 (wide)',
  },
  {
    key: '2x2',
    minWidth: 100,
    minHeight: 26,
    label: '2x2 (balanced)',
  },
  {
    key: '1x3',
    minWidth: 72,
    minHeight: 22,
    label: '1x3 (tall)',
  },
  {
    key: 'compact',
    minWidth: 50,
    minHeight: 16,
    label: 'compact',
  },
];

const DEFAULT_LAYOUT = LAYOUT_OPTIONS[1];

const capChartSlices = (
  slices: readonly PieChartSlice[],
  maxSlices: number,
): PieChartSlice[] => {
  const positive = slices.filter(
    (slice) => Number.isFinite(slice.value) && slice.value > 0,
  );
  if (positive.length <= maxSlices || maxSlices < 2) {
    return positive;
  }

  const sorted = [...positive].sort((a, b) => b.value - a.value);
  const kept = sorted.slice(0, maxSlices - 1);
  const rest = sorted.slice(maxSlices - 1);
  const restValue = rest.reduce((sum, slice) => sum + slice.value, 0);

  return [
    ...kept,
    {
      id: 'other',
      label: `Other (${rest.length})`,
      value: restValue,
    },
  ];
};

interface HeaderCardProps {
  readonly rangeDescription: string;
  readonly currentPeriod: TimePeriod;
  readonly lastUpdated: Date;
  readonly isSyncing: boolean;
  readonly isLoading: boolean;
  readonly autoRefresh: boolean;
  readonly refreshInterval: number;
  readonly isActive: boolean;
  readonly compact: boolean;
  readonly onAutoRefresh: () => void;
}

const HeaderCard = memo(function HeaderCard({
  rangeDescription,
  currentPeriod,
  lastUpdated,
  isSyncing,
  isLoading,
  autoRefresh,
  refreshInterval,
  isActive,
  compact,
  onAutoRefresh,
}: HeaderCardProps): ReactElement {
  const [timeUntilRefresh, setTimeUntilRefresh] = useState(refreshInterval);
  const timeUntilRefreshRef = useRef(refreshInterval);

  useEffect(() => {
    timeUntilRefreshRef.current = refreshInterval;
    setTimeUntilRefresh(refreshInterval);
  }, [lastUpdated, refreshInterval]);

  useEffect(() => {
    if (!autoRefresh || !isActive) {
      return;
    }

    const timer = setInterval(() => {
      const shouldRefresh = timeUntilRefreshRef.current <= 1;
      const nextTimeUntilRefresh = shouldRefresh
        ? refreshInterval
        : timeUntilRefreshRef.current - 1;
      timeUntilRefreshRef.current = nextTimeUntilRefresh;
      setTimeUntilRefresh(nextTimeUntilRefresh);

      if (shouldRefresh) {
        onAutoRefresh();
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [autoRefresh, isActive, refreshInterval, onAutoRefresh]);

  const periodLabel =
    currentPeriod.charAt(0).toUpperCase() + currentPeriod.slice(1);

  if (compact) {
    return (
      <Box
        flexDirection="row"
        justifyContent="space-between"
        marginBottom={1}
      >
        <Text wrap="truncate-end">
          <Text
            color="cyanBright"
            bold
          >
            Agent Exporter
          </Text>{' '}
          <Text color="magentaBright">{rangeDescription}</Text>{' '}
          <Text color="gray">({periodLabel})</Text>
        </Text>
        <Text
          color="gray"
          wrap="truncate-end"
        >
          {lastUpdated.toLocaleTimeString()}
          {isSyncing && ' • Syncing'}
          {isLoading && ' • Loading'} •{' '}
          {autoRefresh ? `${timeUntilRefresh}s` : 'paused'}
        </Text>
      </Box>
    );
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={1}
      paddingY={0}
    >
      <Box
        flexDirection="row"
        justifyContent="space-between"
        marginBottom={1}
      >
        <Text
          color="cyanBright"
          bold
        >
          Agent Exporter
        </Text>
        <Text color="gray">
          Updated {lastUpdated.toLocaleTimeString()}
          {isSyncing && ' • Syncing...'}
          {isLoading && ' • Loading...'}
        </Text>
      </Box>
      <Box
        flexDirection="row"
        justifyContent="space-between"
        marginBottom={1}
      >
        <Text color="magentaBright">{rangeDescription}</Text>
        <Text color="gray">Period: {chalk.bold(periodLabel)}</Text>
      </Box>
      <Box
        flexDirection="row"
        justifyContent="space-between"
      >
        <Text color="gray">
          Auto-refresh: {autoRefresh ? chalk.green('ON') : chalk.red('OFF')} (
          {refreshInterval}s)
        </Text>
        <Text color="gray">
          Next refresh: {autoRefresh ? `${timeUntilRefresh}s` : 'paused'}
        </Text>
      </Box>
    </Box>
  );
});

interface MiniStatsRow extends TableRow {
  Metric: string;
  Value: string;
}

interface MiniUsageRow extends TableRow {
  Name: string;
  Cost: string;
  Tokens: string;
}

interface MiniTableSection {
  key: string;
  title?: string;
  rowWidth?: string;
  content: ReactElement;
}

interface DashboardProps {
  readonly summary: UsageSummary;
  readonly rangeDescription: string;
  readonly useRawLabels?: boolean;
  readonly onRefresh: (
    isManualRefresh?: boolean,
    refreshIntervalSeconds?: number,
  ) => void;
  readonly onPeriodChange?: (period: TimePeriod) => void;
  readonly onPeriodNavigate?: (direction: 'previous' | 'next') => void;
  readonly canNavigatePrevious?: boolean;
  readonly canNavigateNext?: boolean;
  readonly currentPeriod?: TimePeriod;
  readonly onClearScreen?: () => void;
  readonly onExit: () => void;
  readonly lastUpdated: Date;
  readonly isSyncing?: boolean;
  readonly isLoading?: boolean;
  readonly pricingWarning?: string | null;
}

export const Dashboard = ({
  summary,
  rangeDescription,
  useRawLabels = false,
  onRefresh,
  onPeriodChange,
  onPeriodNavigate,
  canNavigatePrevious = false,
  canNavigateNext = false,
  currentPeriod = 'monthly',
  onClearScreen,
  onExit,
  lastUpdated,
  isSyncing = false,
  isLoading = false,
  pricingWarning = null,
}: DashboardProps): ReactElement => {
  const {exit} = useApp();
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [refreshInterval, setRefreshInterval] = useState(30); // seconds
  const [showHelp, setShowHelp] = useState(false);
  const [, setRedrawNonce] = useState(0);
  const {columns, rows} = useTerminalSize(60, onClearScreen);
  const terminalWidth = columns > 0 ? columns : DEFAULT_LAYOUT.minWidth;
  const terminalHeight = rows > 0 ? rows : DEFAULT_LAYOUT.minHeight;

  const layoutStates = useMemo(() => {
    return LAYOUT_OPTIONS.map((option) => {
      const widthShortfall = Math.max(0, option.minWidth - terminalWidth);
      const heightShortfall = Math.max(0, option.minHeight - terminalHeight);
      return {
        ...option,
        widthShortfall,
        heightShortfall,
        fits: widthShortfall === 0 && heightShortfall === 0,
        distance: widthShortfall + heightShortfall,
      };
    });
  }, [terminalHeight, terminalWidth]);
  const activeLayoutInfo = layoutStates.find((layout) => layout.fits);
  const hasActiveLayout = Boolean(activeLayoutInfo);
  const isWideLayout = activeLayoutInfo?.key === '4x1';
  const isGridLayout = activeLayoutInfo?.key === '2x2';
  const isCompactLayout = activeLayoutInfo?.key === 'compact';
  const isCompactChrome = isCompactLayout || terminalHeight < 26;

  const updateRefreshInterval = useCallback((newInterval: number) => {
    setRefreshInterval(newInterval);
  }, []);

  const handleRefresh = useCallback(
    (isManualRefresh = false) => {
      onRefresh(isManualRefresh, refreshInterval);
    },
    [onRefresh, refreshInterval],
  );

  const handleAutoRefresh = useCallback(() => {
    handleRefresh(false);
  }, [handleRefresh]);

  const handlePeriodToggle = useCallback(() => {
    if (!onPeriodChange) return;

    const periods: TimePeriod[] = ['daily', 'weekly', 'monthly', 'yearly'];
    const currentIndex = periods.indexOf(currentPeriod);
    const nextIndex = (currentIndex + 1) % periods.length;
    const nextPeriod = periods[nextIndex];
    onPeriodChange(nextPeriod);
  }, [onPeriodChange, currentPeriod]);

  const handlePeriodNavigate = useCallback(
    (direction: 'previous' | 'next') => {
      if (
        !onPeriodNavigate ||
        (direction === 'previous' && !canNavigatePrevious) ||
        (direction === 'next' && !canNavigateNext)
      ) {
        return;
      }

      onPeriodNavigate(direction);
    },
    [onPeriodNavigate, canNavigatePrevious, canNavigateNext],
  );

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      onExit();
      exit();
      return;
    }

    if (key.ctrl && input === 'l') {
      onClearScreen?.();
      setRedrawNonce((prev) => prev + 1);
      return;
    }

    if (showHelp) {
      if (input === '?' || key.escape || key.return) {
        setShowHelp(false);
      }
      return;
    }

    if (key.return) {
      handleRefresh(true);
    } else if (input === 'r') {
      handleRefresh(true);
    } else if (input === 'a') {
      setAutoRefresh((prev) => !prev);
    } else if (input === '+') {
      updateRefreshInterval(Math.min(300, refreshInterval + 10));
    } else if (input === '-') {
      updateRefreshInterval(Math.max(10, refreshInterval - 10));
    } else if (input === 'p') {
      handlePeriodToggle();
    } else if (key.leftArrow) {
      handlePeriodNavigate('previous');
    } else if (key.rightArrow) {
      handlePeriodNavigate('next');
    } else if (input === '?') {
      setShowHelp(true);
    }
  });

  const hasUsage =
    summary.messageCount > 0 ||
    summary.totals.totalCost > 0 ||
    summary.totals.totalTokens > 0 ||
    summary.harnessRows.length > 0 ||
    summary.providerRows.length > 0 ||
    summary.modelRows.length > 0;
  const isDailyPeriod = currentPeriod === 'daily';
  const miniTableGap = isWideLayout ? 2 : 1;

  const headerCardElement = (
    <HeaderCard
      rangeDescription={rangeDescription}
      currentPeriod={currentPeriod}
      lastUpdated={lastUpdated}
      isSyncing={isSyncing}
      isLoading={isLoading}
      autoRefresh={autoRefresh}
      refreshInterval={refreshInterval}
      isActive={hasActiveLayout}
      compact={isCompactChrome}
      onAutoRefresh={handleAutoRefresh}
    />
  );

  const controlsCard = (withMarginBottom: boolean): ReactElement =>
    isCompactChrome ? (
      <Box
        flexDirection="row"
        justifyContent="space-between"
        marginBottom={withMarginBottom ? 1 : 0}
      >
        <Text
          color="cyan"
          wrap="truncate-end"
        >
          {chalk.bold('r')} Refresh • {chalk.bold('a')} Auto:{' '}
          {autoRefresh ? chalk.green('ON') : chalk.red('OFF')} (
          {refreshInterval}
          s) • {chalk.bold('p')} Period • {chalk.bold('Ctrl+L')} Redraw •{' '}
          {chalk.bold('?')} Help
        </Text>
      </Box>
    ) : (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="blue"
        paddingX={1}
        paddingY={0}
        marginBottom={withMarginBottom ? 1 : 0}
      >
        <Box
          flexDirection="row"
          justifyContent="space-between"
          marginBottom={1}
        >
          <Text
            color="blueBright"
            bold
          >
            Controls
          </Text>
          <Text color="gray">Press keys to interact</Text>
        </Box>
        <Box flexDirection="column">
          <Text color="cyan">
            {chalk.bold('Enter')} / {chalk.bold('r')} Refresh{'   '}
            {chalk.bold('a')} Auto-refresh:{' '}
            {autoRefresh ? chalk.green('ON') : chalk.red('OFF')}
          </Text>
          <Text color="magenta">
            {chalk.bold('+')} / {chalk.bold('-')} Interval:{' '}
            {chalk.bold(`${refreshInterval}s`)}
          </Text>
          <Text color="yellow">
            {chalk.bold('p')} Cycle period →{' '}
            {chalk.bold(
              currentPeriod.charAt(0).toUpperCase() + currentPeriod.slice(1),
            )}
            {'   '}
            {canNavigatePrevious && canNavigateNext
              ? `${chalk.bold('<-/->')} Prev/Next period`
              : canNavigatePrevious
                ? `${chalk.bold('<-')} Prev period`
                : canNavigateNext
                  ? `${chalk.bold('->')} Next period`
                  : 'No adjacent periods available'}
          </Text>
          <Text color="red">{chalk.bold('Ctrl+C')} Exit</Text>
        </Box>
      </Box>
    );

  const helpOverlay = (): ReactElement => (
    <Box
      flexDirection="column"
      width={terminalWidth}
      height={terminalHeight}
      paddingX={1}
      paddingY={1}
      overflow="hidden"
    >
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor="yellow"
        paddingX={1}
        paddingY={0}
      >
        <Text
          color="yellowBright"
          bold
        >
          Help & Shortcuts
        </Text>
        <Text color="gray">
          Use these keys to control the dashboard and understand the live data.
        </Text>
        <Box
          flexDirection="column"
          marginTop={1}
        >
          <Text color="cyan">
            {chalk.bold('Enter')} / {chalk.bold('r')} Refresh data immediately
          </Text>
          <Text color="magenta">
            {chalk.bold('+')} / {chalk.bold('-')} Adjust refresh interval
          </Text>
          <Text color="yellow">
            {chalk.bold('a')} Toggle auto-refresh →{' '}
            {autoRefresh ? chalk.green('ON') : chalk.red('OFF')}
          </Text>
          <Text color="blueBright">
            {chalk.bold('p')} Cycle time period (daily → weekly → monthly →
            yearly)
          </Text>
          <Text color="blueBright">
            {chalk.bold('<-')} Previous period / {chalk.bold('->')} Next period
          </Text>
          <Text color="white">
            {chalk.bold('Ctrl+L')} Redraw screen / {chalk.bold('?')} Show or
            hide this help view
          </Text>
          <Text color="red">{chalk.bold('Ctrl+C')} Exit the dashboard</Text>
        </Box>
        <Box
          flexDirection="column"
          marginTop={1}
        >
          <Text color="gray">
            Auto-refresh runs every {refreshInterval}s while enabled (
            {autoRefresh ? 'active' : 'paused'}).
          </Text>
          <Text color="gray">
            Press {chalk.bold('?')}, {chalk.bold('Esc')}, or{' '}
            {chalk.bold('Enter')} to close help.
          </Text>
        </Box>
      </Box>
    </Box>
  );

  const miniStatsData = useMemo<MiniStatsRow[]>(() => {
    const {totals, messageCount, activeDays} = summary;
    const rows: MiniStatsRow[] = [
      {
        Metric: chalk.bold('Total Cost'),
        Value: formatCurrency(totals.totalCost),
      },
      {
        Metric: chalk.bold('Total Tokens'),
        Value: formatTokens(totals.totalTokens),
      },
      {
        Metric: chalk.bold('Messages'),
        Value: formatCount(messageCount),
      },
    ];
    if (!isDailyPeriod) {
      rows.push({
        Metric: chalk.bold('Active Days'),
        Value: formatCount(activeDays),
      });
    }
    return rows;
  }, [summary, isDailyPeriod]);

  const topProviderRows = useMemo<MiniUsageRow[]>(() => {
    if (summary.providerRows.length === 0) {
      return [];
    }

    return [...summary.providerRows]
      .sort((a, b) => b.totalCost - a.totalCost)
      .slice(0, 5)
      .map((row) => ({
        Name: chalk.bold(row.name),
        Cost: formatCurrency(row.totalCost),
        Tokens: formatTokens(row.totalTokens),
      }));
  }, [summary]);

  const topHarnessRows = useMemo<MiniUsageRow[]>(() => {
    if (summary.harnessRows.length === 0) {
      return [];
    }

    return [...summary.harnessRows]
      .sort((a, b) => b.totalCost - a.totalCost)
      .slice(0, 5)
      .map((row) => ({
        Name: chalk.bold(row.name),
        Cost: formatCurrency(row.totalCost),
        Tokens: formatTokens(row.totalTokens),
      }));
  }, [summary.harnessRows]);

  const topModelRows = useMemo<MiniUsageRow[]>(() => {
    if (summary.modelRows.length === 0) {
      return [];
    }

    return [...summary.modelRows]
      .sort((a, b) => b.totalCost - a.totalCost)
      .slice(0, 5)
      .map((row) => {
        const displayName = useRawLabels
          ? row.name
          : getModelDisplayName(row.name);

        return {
          Name: chalk.bold(displayName),
          Cost: formatCurrency(row.totalCost),
          Tokens: formatTokens(row.totalTokens),
        };
      });
  }, [summary, useRawLabels]);

  const tokenChartSlices = useMemo<PieChartSlice[]>(
    () => [
      {
        id: 'input',
        label: 'Input',
        value: summary.totals.inputTokens,
        formattedValue: formatCompactTokens(summary.totals.inputTokens),
      },
      {
        id: 'output',
        label: 'Output',
        value: summary.totals.outputTokens,
        formattedValue: formatCompactTokens(summary.totals.outputTokens),
      },
      {
        id: 'cache-write',
        label: 'Cache Write',
        value: summary.totals.cacheCreationTokens,
        formattedValue: formatCompactTokens(summary.totals.cacheCreationTokens),
      },
      {
        id: 'cache-read',
        label: 'Cache Read',
        value: summary.totals.cacheReadTokens,
        formattedValue: formatCompactTokens(summary.totals.cacheReadTokens),
      },
    ],
    [summary.totals],
  );

  const estimatedTopRows = isWideLayout
    ? isCompactChrome
      ? 11
      : 16
    : isGridLayout
      ? isCompactChrome
        ? 21
        : 29
      : isCompactLayout
        ? 22
        : isCompactChrome
          ? 28
          : 38;
  const remainingChartHeight = terminalHeight - estimatedTopRows;
  const showCharts = remainingChartHeight >= 10;
  const maxLegendSlices = Math.max(3, Math.min(10, remainingChartHeight - 2));

  const providerChartSlices = useMemo<PieChartSlice[]>(
    () =>
      capChartSlices(
        summary.providerRows.map((row) => ({
          id: row.name,
          label: row.name,
          value: row.totalCost,
        })),
        maxLegendSlices,
      ),
    [summary.providerRows, maxLegendSlices],
  );

  const modelChartSlices = useMemo<PieChartSlice[]>(
    () =>
      capChartSlices(
        summary.modelRows.map((row) => ({
          id: row.name,
          label: useRawLabels ? row.name : getModelDisplayName(row.name),
          value: row.totalCost,
        })),
        maxLegendSlices,
      ),
    [summary.modelRows, useRawLabels, maxLegendSlices],
  );

  const showTokenChart = tokenChartSlices.some((slice) => slice.value > 0);
  const showProviderChart = summary.providerRows.length >= 2;
  const chartContentWidth = Math.max(1, terminalWidth - 2);
  const wideAvailableWidth = Math.max(4, chartContentWidth - miniTableGap * 3);
  const wideQuickStatsWidth = Math.floor(wideAvailableWidth * 0.22);
  const wideProvidersWidth = Math.floor(wideAvailableWidth * 0.26);
  const wideModelsWidth = Math.floor(wideAvailableWidth * 0.28);
  const wideHarnessesWidth =
    wideAvailableWidth -
    wideQuickStatsWidth -
    wideProvidersWidth -
    wideModelsWidth;
  const wideColumnWidths = [
    wideQuickStatsWidth,
    wideProvidersWidth,
    wideModelsWidth,
    wideHarnessesWidth,
  ];
  const maxChartsPerRow = isWideLayout || isGridLayout ? 3 : 2;
  const visibleCharts = [
    ...(showTokenChart
      ? [{key: 'tokens-chart', title: 'Tokens', slices: tokenChartSlices}]
      : []),
    ...(showProviderChart
      ? [
          {
            key: 'providers-chart',
            title: 'Providers',
            slices: providerChartSlices,
          },
        ]
      : []),
    {key: 'models-chart', title: 'Models', slices: modelChartSlices},
  ];
  const chartRows: (typeof visibleCharts)[] = [];
  for (let index = 0; index < visibleCharts.length; index += maxChartsPerRow) {
    chartRows.push(visibleCharts.slice(index, index + maxChartsPerRow));
  }

  const miniTableSections: MiniTableSection[] = [
    {
      key: 'quick-stats-table',
      title: '▸ Quick Stats',
      rowWidth: '30%',
      content: <Table data={miniStatsData} />,
    },
    {
      key: 'top-providers-table',
      title: '▸ Top Providers',
      rowWidth: '35%',
      content:
        topProviderRows.length > 0 ? (
          <Table data={topProviderRows} />
        ) : (
          <Text color="gray">No provider activity</Text>
        ),
    },
    {
      key: 'top-models-table',
      title: '▸ Top Models',
      rowWidth: '35%',
      content:
        topModelRows.length > 0 ? (
          <Table data={topModelRows} />
        ) : (
          <Text color="gray">No model activity</Text>
        ),
    },
    {
      key: 'top-harnesses-table',
      title: '▸ Top Harnesses',
      rowWidth: '35%',
      content:
        topHarnessRows.length > 0 ? (
          <Table data={topHarnessRows} />
        ) : (
          <Text color="gray">No harness activity</Text>
        ),
    },
  ];

  let miniTablesContent: ReactElement;

  if (isWideLayout) {
    miniTablesContent = (
      <Box
        flexDirection="row"
        width={chartContentWidth}
        marginBottom={1}
      >
        {miniTableSections.map((section, index) => (
          <Box
            key={section.key}
            flexDirection="column"
            flexShrink={0}
            marginRight={
              index < miniTableSections.length - 1 ? miniTableGap : 0
            }
            width={wideColumnWidths[index]}
            overflow="hidden"
          >
            {section.title ? (
              <Text
                color="blueBright"
                bold
              >
                {section.title}
              </Text>
            ) : null}
            {section.content}
          </Box>
        ))}
      </Box>
    );
  } else if (isGridLayout) {
    const gridSections: MiniTableSection[] = [
      {
        key: 'dashboard-header-panel',
        content: headerCardElement,
      },
      {
        key: 'controls-panel-grid',
        content: controlsCard(false),
      },
      ...miniTableSections,
    ];

    const gridRows: MiniTableSection[][] = [];
    for (let index = 0; index < gridSections.length; index += 2) {
      gridRows.push(gridSections.slice(index, index + 2));
    }

    miniTablesContent = (
      <Box
        flexDirection="column"
        marginBottom={1}
      >
        {gridRows.map((rowSections, rowIndex) => (
          <Box
            key={`mini-table-row-${rowIndex}`}
            flexDirection="row"
            marginBottom={rowIndex < gridRows.length - 1 ? miniTableGap : 0}
          >
            {rowSections.map((section, sectionIndex) => (
              <Box
                key={section.key}
                flexDirection="column"
                flexGrow={1}
                marginRight={
                  sectionIndex < rowSections.length - 1 ? miniTableGap : 0
                }
                width="50%"
              >
                {section.title ? (
                  <Text
                    color="blueBright"
                    bold
                  >
                    {section.title}
                  </Text>
                ) : null}
                {section.content}
              </Box>
            ))}
            {rowSections.length === 1 ? (
              <Box
                key={`mini-table-row-${rowIndex}-placeholder`}
                flexDirection="column"
                flexGrow={1}
                width="50%"
              />
            ) : null}
          </Box>
        ))}
      </Box>
    );
  } else {
    const stackedSections: MiniTableSection[] = [
      {
        key: 'dashboard-header-panel-stacked',
        content: headerCardElement,
      },
      {
        key: 'controls-panel-stacked',
        content: controlsCard(false),
      },
      ...miniTableSections,
    ];

    miniTablesContent = (
      <Box
        flexDirection="column"
        marginBottom={1}
      >
        {stackedSections.map((section, index) => (
          <Box
            key={section.key}
            flexDirection="column"
            marginBottom={index < stackedSections.length - 1 ? miniTableGap : 0}
          >
            {section.title ? (
              <Text
                color="blueBright"
                bold
              >
                {section.title}
              </Text>
            ) : null}
            {section.content}
          </Box>
        ))}
      </Box>
    );
  }

  if (showHelp) {
    return helpOverlay();
  }

  if (!activeLayoutInfo) {
    const describeShortfall = (
      count: number,
      unit: 'column' | 'row',
    ): string => {
      const suffix = count === 1 ? unit : `${unit}s`;
      return `${count === 0 ? '0' : `+${count}`} ${suffix}`;
    };

    const sortedLayouts = [...layoutStates].sort((a, b) => {
      if (a.distance !== b.distance) {
        return a.distance - b.distance;
      }
      if (a.widthShortfall !== b.widthShortfall) {
        return a.widthShortfall - b.widthShortfall;
      }
      return a.heightShortfall - b.heightShortfall;
    });

    return (
      <Box
        flexDirection="column"
        paddingX={1}
        paddingY={1}
      >
        <Text
          color="redBright"
          bold
        >
          Terminal too small to display dashboard.
        </Text>
        <Text color="gray">
          Current size: {terminalWidth}×{terminalHeight}. Try one of these
          layouts (sorted by distance):
        </Text>
        {sortedLayouts.map((layout) => (
          <Text
            key={layout.key}
            color="gray"
          >
            {layout.label} requires {layout.minWidth}×{layout.minHeight} → needs{' '}
            {describeShortfall(layout.widthShortfall, 'column')},{' '}
            {describeShortfall(layout.heightShortfall, 'row')} (distance
            cols+rows {layout.distance})
          </Text>
        ))}
        <Text color="gray">
          Increase columns or rows until a layout requirement is met; the view
          will refresh automatically.
        </Text>
      </Box>
    );
  }

  return (
    <Box
      flexDirection="column"
      width={terminalWidth}
      height={terminalHeight}
      paddingX={1}
      paddingY={terminalHeight >= 20 ? 1 : 0}
      overflow="hidden"
    >
      {/* Agent Exporter Header & Controls */}
      {isWideLayout ? (
        <Box
          flexDirection="row"
          marginBottom={1}
        >
          <Box
            flexDirection="column"
            flexGrow={1}
            marginRight={miniTableGap}
          >
            {headerCardElement}
          </Box>
          <Box
            flexDirection="column"
            flexGrow={1}
          >
            {controlsCard(false)}
          </Box>
        </Box>
      ) : null}

      {/* Mini Tables */}
      {miniTablesContent}

      {pricingWarning ? (
        <Box marginBottom={1}>
          <Text color="yellow">⚠ {pricingWarning}</Text>
        </Box>
      ) : null}

      {/* Usage & Cost Charts */}
      {showCharts
        ? (() => {
            const wideColumns = [
              {
                key: 'tokens-chart',
                title: 'Tokens',
                slices: tokenChartSlices,
                width: wideQuickStatsWidth,
                visible: showTokenChart,
              },
              {
                key: 'providers-chart',
                title: 'Providers',
                slices: providerChartSlices,
                width: wideProvidersWidth,
                visible: showProviderChart,
              },
              {
                key: 'models-chart',
                title: 'Models',
                slices: modelChartSlices,
                width: wideModelsWidth + miniTableGap + wideHarnessesWidth,
                visible: true,
              },
            ];

            const renderChartRow = (
              rowCharts: {
                key: string;
                title: string;
                slices: PieChartSlice[];
                width: number;
                visible: boolean;
              }[],
              rowKey: string,
              align: 'left' | 'center',
              marginBottom: number,
            ): ReactElement => (
              <Box
                key={rowKey}
                flexDirection="row"
                width={chartContentWidth}
                marginBottom={marginBottom}
                overflow="hidden"
              >
                {rowCharts.map((chart, chartIndex) => {
                  const isLastInRow = chartIndex === rowCharts.length - 1;
                  return (
                    <Box
                      key={chart.key}
                      width={chart.width}
                      flexShrink={0}
                      marginRight={isLastInRow ? 0 : miniTableGap}
                      overflow="hidden"
                    >
                      {chart.visible ? (
                        <PieChart
                          slices={chart.slices}
                          width={chart.width}
                          title={chart.title}
                          align={align}
                          showLegend
                          showPercentages
                        />
                      ) : null}
                    </Box>
                  );
                })}
              </Box>
            );

            if (isWideLayout) {
              return renderChartRow(wideColumns, 'wide-chart-row', 'left', 1);
            }

            return (
              <Box
                flexDirection="column"
                width={chartContentWidth}
                marginBottom={1}
                overflow="hidden"
              >
                {chartRows.map((rowCharts, rowIndex) => {
                  const rowGapTotal = miniTableGap * (rowCharts.length - 1);
                  const availableWidth = Math.max(
                    rowCharts.length,
                    chartContentWidth - rowGapTotal,
                  );
                  const baseChartWidth = Math.floor(
                    availableWidth / rowCharts.length,
                  );

                  const sizedCharts = rowCharts.map((chart, chartIndex) => {
                    const isLastInRow = chartIndex === rowCharts.length - 1;
                    return {
                      ...chart,
                      width: isLastInRow
                        ? availableWidth -
                          baseChartWidth * (rowCharts.length - 1)
                        : baseChartWidth,
                      visible: true,
                    };
                  });

                  return renderChartRow(
                    sizedCharts,
                    `chart-row-${rowIndex}`,
                    'center',
                    rowIndex < chartRows.length - 1 ? miniTableGap : 0,
                  );
                })}
              </Box>
            );
          })()
        : null}

      {!hasUsage ? (
        <Box marginTop={1}>
          <Text color="gray">
            No usage records found. Try syncing providers before running the
            live view.
          </Text>
        </Box>
      ) : null}
    </Box>
  );
};
