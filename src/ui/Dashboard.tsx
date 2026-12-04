import chalk from 'chalk';
import {Box, Text, useApp, useInput, useWindowSize} from 'ink';
import {useState, useEffect, useCallback, useMemo, useRef} from 'react';

import {getModelDisplayName} from '../core/database/model-labels';
import {
  formatCompactTokens,
  formatCount,
  formatTokens,
  formatCurrency,
} from './formatters';
import {PieChart} from './PieChart';
import {Table, type TableRow} from './Table';

import type {TimePeriod} from '../core/date-utils';
import type {UsageSummary} from '../core/statistics';
import type {PieChartSlice} from './PieChart';
import type {ReactElement} from 'react';

type LayoutKey = '3x1' | '2x2' | '1x3';

interface LayoutOption {
  key: LayoutKey;
  minWidth: number;
  minHeight: number;
  label: string;
}

const LAYOUT_OPTIONS: LayoutOption[] = [
  {
    key: '3x1',
    minWidth: 171,
    minHeight: 50,
    label: '3x1 (wide)',
  },
  {
    key: '2x2',
    minWidth: 119,
    minHeight: 42,
    label: '2x2 (balanced)',
  },
  {
    key: '1x3',
    minWidth: 72,
    minHeight: 62,
    label: '1x3 (tall)',
  },
];

const DEFAULT_LAYOUT = LAYOUT_OPTIONS[1];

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
  onExit,
  lastUpdated,
  isSyncing = false,
  isLoading = false,
  pricingWarning = null,
}: DashboardProps): ReactElement => {
  const {exit} = useApp();
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [refreshInterval, setRefreshInterval] = useState(30); // seconds
  const [timeUntilRefresh, setTimeUntilRefresh] = useState(refreshInterval);
  const timeUntilRefreshRef = useRef(timeUntilRefresh);
  const [showHelp, setShowHelp] = useState(false);
  const {columns, rows} = useWindowSize();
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
  const isWideLayout = activeLayoutInfo?.key === '3x1';
  const isGridLayout = activeLayoutInfo?.key === '2x2';

  const updateRefreshInterval = useCallback((newInterval: number) => {
    setRefreshInterval(newInterval);
    timeUntilRefreshRef.current = newInterval;
    setTimeUntilRefresh(newInterval);
  }, []);

  const handleRefresh = useCallback(
    (isManualRefresh = false) => {
      onRefresh(isManualRefresh, refreshInterval);
      timeUntilRefreshRef.current = refreshInterval;
      setTimeUntilRefresh(refreshInterval);
    },
    [onRefresh, refreshInterval],
  );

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

  useEffect(() => {
    if (!autoRefresh || !hasActiveLayout) {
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
        handleRefresh();
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [autoRefresh, hasActiveLayout, refreshInterval, handleRefresh]);

  const hasUsage =
    summary.messageCount > 0 ||
    summary.totals.totalCost > 0 ||
    summary.totals.totalTokens > 0 ||
    summary.harnessRows.length > 0 ||
    summary.providerRows.length > 0 ||
    summary.modelRows.length > 0;
  const isDailyPeriod = currentPeriod === 'daily';
  const miniTableGap = isWideLayout ? 2 : 1;

  const headerCard = (withMarginBottom: boolean): ReactElement => (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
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
        <Text color="gray">
          Period:{' '}
          {chalk.bold(
            currentPeriod.charAt(0).toUpperCase() + currentPeriod.slice(1),
          )}
        </Text>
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

  const headerPanelGrid = headerCard(false);
  const headerPanelStacked = headerCard(false);

  const controlsCard = (withMarginBottom: boolean): ReactElement => (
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
      paddingX={1}
      paddingY={1}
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
            {chalk.bold('?')} Show or hide this help view
          </Text>
          <Text color="red">{chalk.bold('Ctrl+C')} Exit the dashboard</Text>
        </Box>
        <Box
          flexDirection="column"
          marginTop={1}
        >
          <Text color="gray">
            Auto-refresh runs every {refreshInterval}s while enabled (next
            refresh in {autoRefresh ? `${timeUntilRefresh}s` : 'paused'}).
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

  const providerChartSlices = useMemo<PieChartSlice[]>(
    () =>
      summary.providerRows.map((row) => ({
        id: row.name,
        label: row.name,
        value: row.totalCost,
      })),
    [summary.providerRows],
  );

  const modelChartSlices = useMemo<PieChartSlice[]>(
    () =>
      summary.modelRows.map((row) => ({
        id: row.name,
        label: useRawLabels ? row.name : getModelDisplayName(row.name),
        value: row.totalCost,
      })),
    [summary.modelRows, useRawLabels],
  );

  const showTokenChart = tokenChartSlices.some((slice) => slice.value > 0);
  const showProviderChart = summary.providerRows.length >= 2;
  const chartContentWidth = Math.max(1, terminalWidth - 2);
  const wideAvailableWidth = Math.max(3, chartContentWidth - miniTableGap * 2);
  const wideQuickStatsWidth = Math.floor(wideAvailableWidth * 0.3);
  const wideProvidersWidth = Math.floor(wideAvailableWidth * 0.35);
  const wideModelsWidth =
    wideAvailableWidth - wideQuickStatsWidth - wideProvidersWidth;
  const wideColumnWidths = [
    wideQuickStatsWidth,
    wideProvidersWidth,
    wideModelsWidth,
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
    const primaryWideSections = miniTableSections.slice(0, 3);
    const harnessesSection = miniTableSections[3];
    miniTablesContent = (
      <Box
        flexDirection="column"
        width={chartContentWidth}
        marginBottom={1}
      >
        <Box
          flexDirection="row"
          width={chartContentWidth}
        >
          {primaryWideSections.map((section, index) => (
            <Box
              key={section.key}
              flexDirection="column"
              flexShrink={0}
              marginRight={
                index < primaryWideSections.length - 1 ? miniTableGap : 0
              }
              width={wideColumnWidths[index]}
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
        <Box
          flexDirection="column"
          marginTop={1}
        >
          {harnessesSection.title ? (
            <Text
              color="blueBright"
              bold
            >
              {harnessesSection.title}
            </Text>
          ) : null}
          {harnessesSection.content}
        </Box>
      </Box>
    );
  } else if (isGridLayout) {
    const gridSections: MiniTableSection[] = [
      {
        key: 'dashboard-header-panel',
        content: headerPanelGrid,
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
        content: headerPanelStacked,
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
      paddingX={1}
      paddingY={1}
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
            {headerCard(false)}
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
      {(() => {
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
            width: wideModelsWidth,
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
                    ? availableWidth - baseChartWidth * (rowCharts.length - 1)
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
      })()}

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
