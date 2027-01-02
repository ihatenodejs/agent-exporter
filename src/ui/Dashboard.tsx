import chalk from 'chalk';
import {Box, Text, useApp, useInput, useStdout} from 'ink';
import {memo, useState, useEffect, useCallback, useMemo, useRef} from 'react';

import {getModelDisplayName} from '../core/database/model-labels';
import {formatProjectLabels} from '../core/project-utils';
import {
  formatCompactTokens,
  formatCount,
  formatTokens,
  formatCurrency,
} from './formatters';
import {resolvePieRasterMode} from './pie-raster-mode';
import {PIE_RASTER_HEIGHT, PieChart} from './PieChart';
import {
  measureTableColumns,
  Table,
  type TableColumn,
  type TableRow,
} from './Table';
import {useTerminalSize} from './use-terminal-size';

import type {TimePeriod} from '../core/date-utils';
import type {UsageSummary} from '../core/statistics';
import type {PieChartSlice} from './PieChart';
import type {ReactElement} from 'react';

type LayoutKey = '4x1' | '2x2' | '1x3' | 'compact';
type ViewMode = 'overview' | 'projects';

interface ViewTab {
  readonly id: ViewMode;
  readonly label: string;
}

const VIEW_TABS: readonly ViewTab[] = [
  {id: 'overview', label: 'Overview'},
  {id: 'projects', label: 'My Projects'},
];

const TAB_HINT = 'Tab cycles';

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

const formatSharePercentage = (value: number, total: number): string => {
  if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) {
    return '0%';
  }
  const percentage = Math.round((value / total) * 1000) / 10;
  return `${percentage.toFixed(1).replace(/\.0$/, '')}%`;
};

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

const ONE_LINE_BREAK_PATTERN = /[\t\r\n]+/g;

const normalizeTableValue = (value: string | number): string | number =>
  typeof value === 'string'
    ? value.replace(ONE_LINE_BREAK_PATTERN, ' ')
    : value;

const normalizeTableRows = <T extends TableRow>(rows: readonly T[]): T[] =>
  rows.map(
    (row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          normalizeTableValue(value),
        ]),
      ) as T,
  );

const getTableWidth = (
  columns: readonly TableColumn[],
  firstColumnWidth?: number,
): number => {
  if (columns.length === 0) {
    return 0;
  }
  const columnWidths = columns.reduce(
    (sum, column, index) =>
      sum +
      (index === 0 && firstColumnWidth !== undefined
        ? firstColumnWidth
        : Math.max(1, column.width)),
    0,
  );
  return columnWidths + 2 * (columns.length - 1);
};

const fitTableColumns = (
  columns: readonly TableColumn[],
  available: number,
): TableColumn[] => {
  if (columns.length === 0) {
    return [];
  }

  const widths = columns.map((column) => Math.max(1, column.width));
  let excess =
    widths.reduce((sum, width) => sum + width, 0) +
    2 * (widths.length - 1) -
    available;

  if (excess > 0) {
    const labelReduction = Math.min(excess, widths[0] - 1);
    widths[0] -= labelReduction;
    excess -= labelReduction;

    for (let index = widths.length - 1; index >= 1 && excess > 0; index -= 1) {
      const reduction = Math.min(excess, widths[index] - 1);
      widths[index] -= reduction;
      excess -= reduction;
    }
  }

  return columns.map((column, index) =>
    column.width === widths[index]
      ? column
      : {key: column.key, width: widths[index]},
  );
};

const getProjectVisibleCount = (total: number, allowance: number): number =>
  total <= allowance - 4 ? total : Math.min(total, Math.max(0, allowance - 5));

const getMaxFormattedValueWidth = (slices: readonly PieChartSlice[]): number =>
  slices.reduce((maximum, slice) => {
    if (
      !Number.isFinite(slice.value) ||
      slice.value <= 0 ||
      !slice.formattedValue
    ) {
      return maximum;
    }
    return Math.max(maximum, 1 + Bun.stringWidth(slice.formattedValue));
  }, 0);

interface TabBarProps {
  readonly tabs: readonly ViewTab[];
  readonly activeTab: ViewMode;
  readonly width: number;
}

// ANSI black is palette-mapped to mid-gray; use a truecolor near-black on cyan.
const TabBar = memo(function TabBar({
  tabs,
  activeTab,
  width,
}: TabBarProps): ReactElement {
  const labels = tabs.map((tab, index) => ` [${index + 1}] ${tab.label} `);
  const labelsWidth = labels.reduce(
    (sum, label) => sum + Bun.stringWidth(label),
    0,
  );
  const showHint = labelsWidth + 2 + TAB_HINT.length <= width;

  return (
    <Box
      flexDirection="row"
      justifyContent="space-between"
      width={width}
      flexShrink={0}
      overflow="hidden"
    >
      <Box
        flexDirection="row"
        flexShrink={1}
        overflow="hidden"
      >
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeTab;
          return (
            <Box
              key={tab.id}
              flexShrink={isActive ? 0 : 1}
              overflow="hidden"
            >
              <Text
                color={isActive ? '#0b0d14' : 'gray'}
                backgroundColor={isActive ? 'cyan' : undefined}
                bold={isActive}
                wrap="truncate-end"
              >
                {labels[index]}
              </Text>
            </Box>
          );
        })}
      </Box>
      {showHint ? (
        <Text
          color="gray"
          wrap="truncate-end"
        >
          {TAB_HINT}
        </Text>
      ) : null}
    </Box>
  );
});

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
  readonly projectFilter?: string;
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
  projectFilter,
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
      <Box flexDirection="column">
        <Box
          flexDirection="row"
          justifyContent="space-between"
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
        {projectFilter ? (
          <Box>
            <Text
              color="magentaBright"
              wrap="truncate-end"
            >
              {`Project: ${projectFilter}`}
            </Text>
          </Box>
        ) : null}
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
          wrap="truncate-end"
        >
          Agent Exporter
        </Text>
        <Text
          color="gray"
          wrap="truncate-end"
        >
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
        <Text
          color="magentaBright"
          wrap="truncate-end"
        >
          {rangeDescription}
        </Text>
        <Text
          color="gray"
          wrap="truncate-end"
        >
          Period: {chalk.bold(periodLabel)}
        </Text>
      </Box>
      {projectFilter ? (
        <Box marginBottom={0}>
          <Text
            color="magentaBright"
            wrap="truncate-end"
          >{`Project: ${projectFilter}`}</Text>
        </Box>
      ) : null}
      <Box
        flexDirection="row"
        justifyContent="space-between"
      >
        <Text
          color="gray"
          wrap="truncate-end"
        >
          Auto-refresh: {autoRefresh ? chalk.green('ON') : chalk.red('OFF')} (
          {refreshInterval}s)
        </Text>
        <Text
          color="gray"
          wrap="truncate-end"
        >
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

interface ProjectUsageRow extends TableRow {
  Project: string;
  Cost: string;
  Tokens: string;
  Share: string;
  Messages: string;
  Days: string;
}

interface MiniTableSection {
  readonly key: string;
  readonly title: string;
  readonly columns: readonly TableColumn[];
  readonly data: TableRow[];
  readonly emptyLabel?: string;
}

interface MiniTableRowLayout {
  readonly sections: readonly MiniTableSection[];
  readonly widths: readonly number[];
}

interface OverviewChart {
  readonly key: string;
  readonly title: string;
  readonly slices: readonly PieChartSlice[];
  readonly minWidth: number;
  readonly capSlices: boolean;
}

interface PlannedChart {
  readonly key: string;
  readonly title: string;
  readonly slices: readonly PieChartSlice[];
  readonly width: number;
}

interface PlannedChartRow {
  readonly charts: readonly PlannedChart[];
}

interface DashboardProps {
  readonly summary: UsageSummary;
  readonly rangeDescription: string;
  readonly useRawLabels?: boolean;
  readonly projectFilter?: string;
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
  projectFilter,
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
  const {stdout} = useStdout();
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [refreshInterval, setRefreshInterval] = useState(30); // seconds
  const [showHelp, setShowHelp] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>('overview');
  const [, setRedrawNonce] = useState(0);
  const {columns, rows} = useTerminalSize(60, onClearScreen);
  const pieRasterMode = resolvePieRasterMode(
    (stdout as Partial<NodeJS.WriteStream>).isTTY === true,
    chalk.level,
    process.env,
  );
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

  const cycleView = useCallback((direction: 1 | -1) => {
    setViewMode((current) => {
      const currentIndex = VIEW_TABS.findIndex((tab) => tab.id === current);
      const nextIndex =
        (currentIndex + direction + VIEW_TABS.length) % VIEW_TABS.length;
      return VIEW_TABS[nextIndex].id;
    });
  }, []);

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
    } else if (key.tab) {
      cycleView(key.shift ? -1 : 1);
    } else if (input.length === 1 && input >= '1' && input <= '9') {
      const tabIndex = Number(input) - 1;
      if (tabIndex < VIEW_TABS.length) {
        setViewMode(VIEW_TABS[tabIndex].id);
      }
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
    summary.modelRows.length > 0 ||
    summary.projectRows.length > 0;
  const isDailyPeriod = currentPeriod === 'daily';
  const contentWidth = Math.max(1, terminalWidth - 2);
  const chromePanelGap = isWideLayout ? 2 : 1;
  const topPanelLeftWidth = Math.floor((contentWidth - chromePanelGap) / 2);
  const topPanelRightWidth = contentWidth - chromePanelGap - topPanelLeftWidth;
  const isSideBySideChrome = isWideLayout || isGridLayout;
  const headerHeight = isCompactChrome
    ? projectFilter
      ? 2
      : 1
    : 7 + (projectFilter ? 1 : 0);
  const controlsHeight = isCompactChrome ? 1 : 8;
  const chromeHeight = isSideBySideChrome
    ? Math.max(headerHeight + 1, controlsHeight) + 1
    : headerHeight + 1 + 1 + controlsHeight + 1;
  const rootPaddingHeight = terminalHeight >= 20 ? 2 : 0;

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
      projectFilter={projectFilter}
    />
  );

  const controlsCard = (): ReactElement =>
    isCompactChrome ? (
      <Box
        flexDirection="row"
        justifyContent="space-between"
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
      >
        <Box
          flexDirection="row"
          justifyContent="space-between"
          marginBottom={1}
        >
          <Text
            color="blueBright"
            bold
            wrap="truncate-end"
          >
            Controls
          </Text>
          <Text
            color="gray"
            wrap="truncate-end"
          >
            Press keys to interact
          </Text>
        </Box>
        <Box flexDirection="column">
          <Text
            color="cyan"
            wrap="truncate-end"
          >
            {chalk.bold('Enter')} / {chalk.bold('r')} Refresh{'   '}
            {chalk.bold('a')} Auto-refresh:{' '}
            {autoRefresh ? chalk.green('ON') : chalk.red('OFF')}
          </Text>
          <Text
            color="magenta"
            wrap="truncate-end"
          >
            {chalk.bold('+')} / {chalk.bold('-')} Interval:{' '}
            {chalk.bold(`${refreshInterval}s`)}
          </Text>
          <Text
            color="yellow"
            wrap="truncate-end"
          >
            {chalk.bold('p')} Cycle period →{' '}
            {chalk.bold(
              currentPeriod.charAt(0).toUpperCase() + currentPeriod.slice(1),
            )}{' '}
            {canNavigatePrevious && canNavigateNext
              ? `${chalk.bold('<-/->')} Prev/Next period`
              : canNavigatePrevious
                ? `${chalk.bold('<-')} Prev period`
                : canNavigateNext
                  ? `${chalk.bold('->')} Next period`
                  : 'No adjacent periods available'}
          </Text>
          <Text
            color="red"
            wrap="truncate-end"
          >
            {chalk.bold('Ctrl+C')} Exit
          </Text>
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
        flexShrink={0}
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
          <Text color="greenBright">
            {chalk.bold('Tab')} Cycle tabs / {chalk.bold('1')}-
            {chalk.bold(String(VIEW_TABS.length))} Pick a tab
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

  const attributedCost = summary.projectRows.reduce(
    (sum, row) => sum + row.totalCost,
    0,
  );
  const attributedTokens = summary.projectRows.reduce(
    (sum, row) => sum + row.totalTokens,
    0,
  );
  const projectCount = summary.projectRows.length;
  const projectCountLabel = `${formatCount(projectCount)} project${projectCount === 1 ? '' : 's'}`;
  const projectCoverageLine =
    summary.totals.totalCost > 0
      ? `Attributed: ${formatCurrency(attributedCost)} / ${formatCurrency(summary.totals.totalCost)} (${formatSharePercentage(attributedCost, summary.totals.totalCost)}) • ${projectCountLabel}`
      : summary.totals.totalTokens > 0
        ? `Attributed: ${formatCount(attributedTokens)} / ${formatCount(summary.totals.totalTokens)} tokens (${formatSharePercentage(attributedTokens, summary.totals.totalTokens)}) • ${projectCountLabel}`
        : `Attributed: ${formatCurrency(attributedCost)} / ${formatCurrency(summary.totals.totalCost)} • ${projectCountLabel}`;
  const sortedProjectRows = [...summary.projectRows].sort((a, b) =>
    b.totalCost === a.totalCost
      ? b.totalTokens - a.totalTokens
      : b.totalCost - a.totalCost,
  );

  const warningRows = pricingWarning ? 2 : 0;
  const noUsageRows = !hasUsage ? 3 : 0;
  const overviewBodyHeight =
    terminalHeight -
    rootPaddingHeight -
    chromeHeight -
    warningRows -
    noUsageRows;
  const projectsBodyHeight = overviewBodyHeight - 2;

  const tableOnlyVisibleCount = getProjectVisibleCount(
    sortedProjectRows.length,
    projectsBodyHeight,
  );
  const maxVisibleProjectRows = sortedProjectRows.slice(
    0,
    tableOnlyVisibleCount,
  );
  const projectLabels = formatProjectLabels(
    sortedProjectRows.map((row) => row.name),
  );
  const shareForProject = (row: (typeof sortedProjectRows)[number]): string =>
    summary.totals.totalCost > 0
      ? formatSharePercentage(row.totalCost, summary.totals.totalCost)
      : summary.totals.totalTokens > 0
        ? formatSharePercentage(row.totalTokens, summary.totals.totalTokens)
        : '0%';
  const rawProjectTableRows: ProjectUsageRow[] = maxVisibleProjectRows.map(
    (row) => ({
      Project: chalk.bold(projectLabels.get(row.name) ?? row.name),
      Cost: formatCurrency(row.totalCost),
      Tokens: formatTokens(row.totalTokens),
      Share: shareForProject(row),
      Messages: formatCount(row.messageCount),
      Days: formatCount(row.activeDays),
    }),
  );
  const formattedProjectRows = normalizeTableRows(rawProjectTableRows);
  const rawProjectChartSlices: PieChartSlice[] = summary.projectRows.map(
    (row) => ({
      id: row.name,
      label: projectLabels.get(row.name) ?? row.name,
      value: row.totalCost,
    }),
  );
  const hasPositiveProjectCost = rawProjectChartSlices.some(
    (slice) => Number.isFinite(slice.value) && slice.value > 0,
  );

  const miniStatsTableData = normalizeTableRows(miniStatsData);
  const topProviderTableData = normalizeTableRows(topProviderRows);
  const topModelTableData = normalizeTableRows(topModelRows);
  const topHarnessTableData = normalizeTableRows(topHarnessRows);
  const miniTableSections: MiniTableSection[] = [
    {
      key: 'quick-stats-table',
      title: '▸ Quick Stats',
      columns: measureTableColumns(miniStatsTableData),
      data: miniStatsTableData,
    },
    {
      key: 'top-providers-table',
      title: '▸ Top Providers',
      columns: measureTableColumns(topProviderTableData),
      data: topProviderTableData,
      emptyLabel: 'No provider activity',
    },
    {
      key: 'top-models-table',
      title: '▸ Top Models',
      columns: measureTableColumns(topModelTableData),
      data: topModelTableData,
      emptyLabel: 'No model activity',
    },
    {
      key: 'top-harnesses-table',
      title: '▸ Top Harnesses',
      columns: measureTableColumns(topHarnessTableData),
      data: topHarnessTableData,
      emptyLabel: 'No harness activity',
    },
  ];
  const sectionMetrics = miniTableSections.map((section) => {
    const titleWidth = Bun.stringWidth(section.title);
    const emptyWidth = section.emptyLabel
      ? Bun.stringWidth(section.emptyLabel)
      : 0;
    const naturalTableWidth = getTableWidth(section.columns);
    const reducedTableWidth =
      section.columns[0]?.key === 'Name'
        ? getTableWidth(section.columns, Math.min(section.columns[0].width, 7))
        : naturalTableWidth;
    return {
      naturalWidth: Math.max(titleWidth, emptyWidth, naturalTableWidth),
      minimumWidth: Math.max(titleWidth, emptyWidth, reducedTableWidth),
    };
  });
  const sectionGutter = 2;
  const tableRowLayouts: MiniTableRowLayout[] = [];

  if (terminalWidth >= 148) {
    const naturalSum = sectionMetrics.reduce(
      (sum, metric) => sum + metric.naturalWidth,
      0,
    );
    const gutterTotal = sectionGutter * (miniTableSections.length - 1);
    if (naturalSum + gutterTotal <= contentWidth) {
      const surplus = contentWidth - naturalSum - gutterTotal;
      const share = Math.floor(surplus / miniTableSections.length);
      const widths = sectionMetrics.map(
        (metric, index) =>
          metric.naturalWidth +
          share +
          (index === miniTableSections.length - 1
            ? surplus - share * miniTableSections.length
            : 0),
      );
      tableRowLayouts.push({sections: miniTableSections, widths});
    }
  }

  if (tableRowLayouts.length === 0 && terminalWidth >= 72) {
    const pairs = [
      [0, 1],
      [2, 3],
    ] as const;
    const pairsFit = pairs.every(([leftIndex, rightIndex]) => {
      const left = sectionMetrics[leftIndex];
      const right = sectionMetrics[rightIndex];
      return (
        left.minimumWidth + right.minimumWidth + sectionGutter <= contentWidth
      );
    });

    if (pairsFit) {
      for (const [leftIndex, rightIndex] of pairs) {
        const left = sectionMetrics[leftIndex];
        const right = sectionMetrics[rightIndex];
        const available = contentWidth - sectionGutter;
        const leftNatural = left.naturalWidth;
        const rightNatural = right.naturalWidth;
        let leftWidth = Math.floor(available / 2);

        if (leftNatural + rightNatural <= available) {
          leftWidth = Math.min(
            available - rightNatural,
            Math.max(leftNatural, leftWidth),
          );
        } else {
          leftWidth = Math.min(
            available - right.minimumWidth,
            Math.max(left.minimumWidth, leftWidth),
          );
        }

        tableRowLayouts.push({
          sections: [
            miniTableSections[leftIndex],
            miniTableSections[rightIndex],
          ],
          widths: [leftWidth, available - leftWidth],
        });
      }
    }
  }

  if (tableRowLayouts.length === 0) {
    for (const section of miniTableSections) {
      tableRowLayouts.push({sections: [section], widths: [contentWidth]});
    }
  }

  const tableRowHeights = tableRowLayouts.map((row) =>
    Math.max(
      ...row.sections.map(
        (section) =>
          1 + (section.data.length > 0 ? 2 + section.data.length : 1),
      ),
    ),
  );
  const tableBlockHeight =
    tableRowHeights.reduce((sum, height) => sum + height, 0) +
    tableRowLayouts.length;

  const showTokenChart = tokenChartSlices.some((slice) => slice.value > 0);
  const showProviderChart = summary.providerRows.length >= 2;
  const rawProviderChartSlices: PieChartSlice[] = summary.providerRows.map(
    (row) => ({
      id: row.name,
      label: row.name,
      value: row.totalCost,
    }),
  );
  const rawModelChartSlices: PieChartSlice[] = summary.modelRows.map((row) => ({
    id: row.name,
    label: useRawLabels ? row.name : getModelDisplayName(row.name),
    value: row.totalCost,
  }));
  const visibleCharts: OverviewChart[] = [
    ...(showTokenChart
      ? [
          {
            key: 'tokens-chart',
            title: 'Tokens',
            slices: tokenChartSlices,
            minWidth: 27 + getMaxFormattedValueWidth(tokenChartSlices),
            capSlices: false,
          },
        ]
      : []),
    ...(showProviderChart
      ? [
          {
            key: 'providers-chart',
            title: 'Providers',
            slices: rawProviderChartSlices,
            minWidth: 27,
            capSlices: true,
          },
        ]
      : []),
    {
      key: 'models-chart',
      title: 'Models',
      slices: rawModelChartSlices,
      minWidth: 27,
      capSlices: true,
    },
  ];
  const packableCharts = visibleCharts.filter(
    (chart) => chart.minWidth <= contentWidth,
  );
  const maxChartsPerRow =
    terminalWidth >= 100 ? 3 : terminalWidth >= 72 ? 2 : 1;
  const chartRowPacks: OverviewChart[][] = [];
  let chartPackIndex = 0;
  while (chartPackIndex < packableCharts.length) {
    const remaining = packableCharts.length - chartPackIndex;
    let rowCount = Math.min(maxChartsPerRow, remaining);
    while (rowCount > 1) {
      const candidate = packableCharts.slice(
        chartPackIndex,
        chartPackIndex + rowCount,
      );
      const rowMinWidth =
        candidate.reduce((sum, chart) => sum + chart.minWidth, 0) +
        sectionGutter * (rowCount - 1);
      if (rowMinWidth <= contentWidth) {
        break;
      }
      rowCount -= 1;
    }
    chartRowPacks.push(
      packableCharts.slice(chartPackIndex, chartPackIndex + rowCount),
    );
    chartPackIndex += rowCount;
  }
  const plannedChartRows: PlannedChartRow[] = [];
  const availableChartHeight = overviewBodyHeight - tableBlockHeight;
  if (chartRowPacks.length > 0 && availableChartHeight >= PIE_RASTER_HEIGHT) {
    let selectedRowCount = 0;
    for (let count = 1; count <= chartRowPacks.length; count += 1) {
      const required = count * PIE_RASTER_HEIGHT + (count - 1);
      if (required <= availableChartHeight) {
        selectedRowCount = count;
      } else {
        break;
      }
    }

    if (selectedRowCount > 0) {
      const baseRows =
        selectedRowCount * PIE_RASTER_HEIGHT + (selectedRowCount - 1);
      const leftover = availableChartHeight - baseRows;
      const shareRows = Math.floor(leftover / selectedRowCount);
      const remainderRows = leftover - shareRows * selectedRowCount;
      for (let rowIndex = 0; rowIndex < selectedRowCount; rowIndex += 1) {
        const rowBudget =
          PIE_RASTER_HEIGHT +
          shareRows +
          (rowIndex === selectedRowCount - 1 ? remainderRows : 0);
        const charts = chartRowPacks[rowIndex] ?? [];
        const fourUpWidths =
          tableRowLayouts.length === 1 &&
          tableRowLayouts[0].sections.length === 4
            ? tableRowLayouts[0].widths
            : undefined;
        let widths: number[];
        if (
          fourUpWidths !== undefined &&
          charts.length === 3 &&
          charts.every((chart, index) => {
            if (index < 2) {
              return chart.minWidth <= fourUpWidths[index];
            }
            return (
              chart.minWidth <=
              fourUpWidths[2] + sectionGutter + fourUpWidths[3]
            );
          })
        ) {
          widths = [
            fourUpWidths[0],
            fourUpWidths[1],
            fourUpWidths[2] + sectionGutter + fourUpWidths[3],
          ];
        } else {
          const gutterTotal = sectionGutter * (charts.length - 1);
          const minTotal = charts.reduce(
            (sum, chart) => sum + chart.minWidth,
            0,
          );
          const unused = Math.max(0, contentWidth - minTotal - gutterTotal);
          const shareWidth = Math.floor(unused / charts.length);
          const remainderWidth = unused - shareWidth * charts.length;
          widths = charts.map(
            (chart, index) =>
              chart.minWidth +
              shareWidth +
              (index === charts.length - 1 ? remainderWidth : 0),
          );
        }

        plannedChartRows.push({
          charts: charts.map((chart, index) => ({
            key: chart.key,
            title: chart.title,
            slices: chart.capSlices
              ? capChartSlices(chart.slices, Math.min(10, rowBudget - 1))
              : chart.slices,
            width: widths[index] ?? chart.minWidth,
          })),
        });
      }
    }
  }

  const renderProjectTableBlock = (
    visibleRows: readonly ProjectUsageRow[],
    columns: readonly TableColumn[],
    hiddenCount: number,
    width: number,
  ): ReactElement => (
    <Box
      flexDirection="column"
      width={width}
      flexShrink={0}
      overflow="hidden"
    >
      <Text
        color="blueBright"
        bold
        wrap="truncate-end"
      >
        ▸ Projects
      </Text>
      <Box
        marginTop={1}
        flexShrink={0}
        overflow="hidden"
      >
        <Table
          data={[...visibleRows]}
          columns={columns}
        />
      </Box>
      {hiddenCount > 0 ? (
        <Box
          width={width}
          flexShrink={0}
          overflow="hidden"
        >
          <Text
            color="gray"
            wrap="truncate-end"
          >
            {`+${hiddenCount} more project${hiddenCount === 1 ? '' : 's'} not shown. Enlarge the terminal to see all.`}
          </Text>
        </Box>
      ) : null}
    </Box>
  );

  const sideColumnCount = measureTableColumns(formattedProjectRows);
  const sideNaturalTableWidth = getTableWidth(sideColumnCount);
  const sideNaturalProjectWidth = sideColumnCount[0]?.width ?? 0;
  const sideTableBudget = contentWidth - 50;
  const sideBySideTableFits =
    sideColumnCount.length > 0 &&
    getTableWidth(sideColumnCount, Math.min(sideNaturalProjectWidth, 16)) <=
      sideTableBudget;
  const useSideBySideProjects =
    tableOnlyVisibleCount >= 1 &&
    hasPositiveProjectCost &&
    projectsBodyHeight >= PIE_RASTER_HEIGHT &&
    sideBySideTableFits;

  let projectBodyElement: ReactElement;

  if (projectCount === 0) {
    projectBodyElement = (
      <Box
        flexDirection="column"
        width={contentWidth}
        flexShrink={0}
        overflow="hidden"
      >
        <Text
          color="blueBright"
          bold
          wrap="truncate-end"
        >
          ▸ Projects
        </Text>
        <Box
          marginTop={1}
          flexShrink={0}
          overflow="hidden"
        >
          <Text color="gray">
            No project-attributed usage for this range. Sync oh-my-pi or
            opencode to track projects.
          </Text>
        </Box>
      </Box>
    );
  } else if (useSideBySideProjects) {
    const visibleCount = tableOnlyVisibleCount;
    const leftWidth = Math.min(sideNaturalTableWidth, contentWidth - 50);
    const leftColumns = fitTableColumns(sideColumnCount, leftWidth);
    const rightWidth = contentWidth - sectionGutter - leftWidth;
    const hiddenCount = projectCount - visibleCount;
    const chartSliceCap = Math.min(10, projectsBodyHeight - 1);
    const chartSlices = capChartSlices(rawProjectChartSlices, chartSliceCap);
    projectBodyElement = (
      <Box
        flexDirection="row"
        width={contentWidth}
        flexShrink={0}
        overflow="hidden"
      >
        <Box
          flexDirection="column"
          width={leftWidth}
          marginRight={sectionGutter}
          flexShrink={0}
          overflow="hidden"
        >
          {renderProjectTableBlock(
            formattedProjectRows.slice(0, visibleCount),
            leftColumns,
            hiddenCount,
            leftWidth,
          )}
        </Box>
        <Box
          width={rightWidth}
          flexShrink={0}
          overflow="hidden"
        >
          <PieChart
            slices={chartSlices}
            width={rightWidth}
            title="Projects"
            align="left"
            showLegend
            showPercentages
            fitLegend
            rasterMode={pieRasterMode}
          />
        </Box>
      </Box>
    );
  } else {
    const minStackTableRows = Math.min(projectCount, 5);
    const minStackTableBlockHeight =
      4 + minStackTableRows + (minStackTableRows < projectCount ? 1 : 0);
    const chartReserveHeight = PIE_RASTER_HEIGHT + 1;
    const reserveChart =
      hasPositiveProjectCost &&
      projectsBodyHeight >= minStackTableBlockHeight + chartReserveHeight;
    const tableAllowance = reserveChart
      ? projectsBodyHeight - chartReserveHeight
      : projectsBodyHeight;
    const visibleCount = getProjectVisibleCount(projectCount, tableAllowance);
    const hiddenCount = projectCount - visibleCount;

    if (visibleCount === 0) {
      projectBodyElement = (
        <Box
          flexDirection="column"
          width={contentWidth}
          flexShrink={0}
          overflow="hidden"
        >
          {tableAllowance >= 1 ? (
            <Text
              color="blueBright"
              bold
              wrap="truncate-end"
            >
              ▸ Projects
            </Text>
          ) : null}
          {tableAllowance >= 2 ? (
            <Box
              width={contentWidth}
              flexShrink={0}
              overflow="hidden"
            >
              <Text
                color="gray"
                wrap="truncate-end"
              >
                {`+${hiddenCount} more project${hiddenCount === 1 ? '' : 's'} not shown. Enlarge the terminal to see all.`}
              </Text>
            </Box>
          ) : null}
        </Box>
      );
    } else {
      const visibleRows = formattedProjectRows.slice(0, visibleCount);
      const stackedColumns = measureTableColumns(visibleRows);
      const columnKeyCandidates = [
        ['Project', 'Cost', 'Tokens', 'Share', 'Messages', 'Days'],
        ['Project', 'Cost', 'Tokens', 'Share', 'Messages'],
        ['Project', 'Cost', 'Tokens', 'Share'],
        ['Project', 'Cost', 'Tokens'],
        ['Project', 'Cost'],
      ] as const;
      let fittedColumns: readonly TableColumn[] | undefined;
      for (const keys of columnKeyCandidates) {
        const allowedKeys = new Set<string>(keys);
        const subset = stackedColumns.filter((column) =>
          allowedKeys.has(column.key),
        );
        if (subset.length === 0) {
          continue;
        }
        const reducedTableWidth = getTableWidth(
          subset,
          Math.min(subset[0]?.width ?? 0, 7),
        );
        if (reducedTableWidth <= contentWidth) {
          fittedColumns = fitTableColumns(subset, contentWidth);
          break;
        }
      }
      fittedColumns ??= fitTableColumns(
        stackedColumns.filter(
          (column) => column.key === 'Project' || column.key === 'Cost',
        ),
        contentWidth,
      );
      const tableBlockHeight = 4 + visibleCount + (hiddenCount > 0 ? 1 : 0);
      let chartElement: ReactElement | null = null;
      if (reserveChart) {
        const availableChartRows = projectsBodyHeight - tableBlockHeight - 1;
        const chartHeight = Math.min(11, availableChartRows);
        const chartSlices = capChartSlices(
          rawProjectChartSlices,
          chartHeight - 1,
        );
        if (chartSlices.length > 0) {
          chartElement = (
            <Box
              marginTop={1}
              width={contentWidth}
              flexShrink={0}
              overflow="hidden"
            >
              <PieChart
                slices={chartSlices}
                width={contentWidth}
                title="Projects"
                align="left"
                showLegend
                showPercentages
                fitLegend
                rasterMode={pieRasterMode}
              />
            </Box>
          );
        }
      }
      projectBodyElement = (
        <Box
          flexDirection="column"
          width={contentWidth}
          flexShrink={0}
          overflow="hidden"
        >
          {renderProjectTableBlock(
            visibleRows,
            fittedColumns,
            hiddenCount,
            contentWidth,
          )}
          {chartElement}
        </Box>
      );
    }
  }

  const tabBarElement = (
    <TabBar
      tabs={VIEW_TABS}
      activeTab={viewMode}
      width={isSideBySideChrome ? topPanelLeftWidth : contentWidth}
    />
  );

  const topPanelsElement = isSideBySideChrome ? (
    <Box
      flexDirection="row"
      width={contentWidth}
      marginBottom={1}
      flexShrink={0}
      overflow="hidden"
    >
      <Box
        flexDirection="column"
        width={topPanelLeftWidth}
        marginRight={chromePanelGap}
        flexShrink={0}
        overflow="hidden"
      >
        {headerCardElement}
        {tabBarElement}
      </Box>
      <Box
        flexDirection="column"
        width={topPanelRightWidth}
        flexShrink={0}
        overflow="hidden"
      >
        {controlsCard()}
      </Box>
    </Box>
  ) : (
    <Box
      flexDirection="column"
      marginBottom={1}
      flexShrink={0}
    >
      <Box
        flexDirection="column"
        marginBottom={1}
        flexShrink={0}
        overflow="hidden"
      >
        {headerCardElement}
        {tabBarElement}
      </Box>
      <Box
        flexDirection="column"
        flexShrink={0}
        overflow="hidden"
      >
        {controlsCard()}
      </Box>
    </Box>
  );

  const miniTablesContent = (
    <Box
      flexDirection="column"
      width={contentWidth}
      flexShrink={0}
      overflow="hidden"
    >
      {tableRowLayouts.map((rowLayout, rowIndex) => (
        <Box
          key={`mini-table-row-${rowIndex}`}
          flexDirection="row"
          width={contentWidth}
          marginBottom={1}
          flexShrink={0}
          overflow="hidden"
        >
          {rowLayout.sections.map((section, sectionIndex) => {
            const sectionWidth = rowLayout.widths[sectionIndex] ?? contentWidth;
            return (
              <Box
                key={section.key}
                flexDirection="column"
                width={sectionWidth}
                flexShrink={0}
                marginRight={
                  sectionIndex < rowLayout.sections.length - 1
                    ? sectionGutter
                    : 0
                }
                overflow="hidden"
              >
                <Text
                  color="blueBright"
                  bold
                  wrap="truncate-end"
                >
                  {section.title}
                </Text>
                {section.data.length > 0 ? (
                  <Table
                    data={section.data}
                    columns={fitTableColumns(section.columns, sectionWidth)}
                  />
                ) : (
                  <Text
                    color="gray"
                    wrap="truncate-end"
                  >
                    {section.emptyLabel ?? ''}
                  </Text>
                )}
              </Box>
            );
          })}
        </Box>
      ))}
    </Box>
  );

  const overviewChartsElement =
    plannedChartRows.length > 0 ? (
      <Box
        flexDirection="column"
        width={contentWidth}
        flexShrink={0}
        overflow="hidden"
      >
        {plannedChartRows.map((row, rowIndex) => (
          <Box
            key={`chart-row-${rowIndex}`}
            flexDirection="row"
            width={contentWidth}
            marginBottom={rowIndex < plannedChartRows.length - 1 ? 1 : 0}
            flexShrink={0}
            overflow="hidden"
          >
            {row.charts.map((chart, chartIndex) => (
              <Box
                key={chart.key}
                width={chart.width}
                flexShrink={0}
                marginRight={
                  chartIndex < row.charts.length - 1 ? sectionGutter : 0
                }
                overflow="hidden"
              >
                <PieChart
                  slices={chart.slices}
                  width={chart.width}
                  title={chart.title}
                  align="left"
                  showLegend
                  showPercentages
                  fitLegend
                  rasterMode={pieRasterMode}
                />
              </Box>
            ))}
          </Box>
        ))}
      </Box>
    ) : null;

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

  if (viewMode === 'projects') {
    return (
      <Box
        flexDirection="column"
        width={terminalWidth}
        height={terminalHeight}
        paddingX={1}
        paddingY={terminalHeight >= 20 ? 1 : 0}
        overflow="hidden"
      >
        {topPanelsElement}

        {pricingWarning ? (
          <Box
            width={contentWidth}
            marginBottom={1}
            flexShrink={0}
            overflow="hidden"
          >
            <Text
              color="yellow"
              wrap="truncate-end"
            >
              ⚠ {pricingWarning}
            </Text>
          </Box>
        ) : null}

        <Box
          width={contentWidth}
          flexShrink={0}
          overflow="hidden"
        >
          <Text
            color="gray"
            wrap="truncate-end"
          >
            {projectCoverageLine}
          </Text>
        </Box>

        <Box
          flexDirection="column"
          width={contentWidth}
          marginTop={1}
          flexShrink={0}
          overflow="hidden"
        >
          {projectBodyElement}
        </Box>

        {!hasUsage ? (
          <Box
            marginTop={1}
            flexShrink={0}
          >
            <Text color="gray">
              No usage records found. Try syncing providers before running the
              live view.
            </Text>
          </Box>
        ) : null}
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
      {/* Header, Controls & Tabs */}
      {topPanelsElement}

      {/* Mini Tables */}
      {miniTablesContent}

      {pricingWarning ? (
        <Box
          width={contentWidth}
          marginBottom={1}
          flexShrink={0}
          overflow="hidden"
        >
          <Text
            color="yellow"
            wrap="truncate-end"
          >
            ⚠ {pricingWarning}
          </Text>
        </Box>
      ) : null}

      {/* Usage & Cost Charts */}
      {overviewChartsElement}

      {!hasUsage ? (
        <Box
          marginTop={1}
          flexShrink={0}
        >
          <Text color="gray">
            No usage records found. Try syncing providers before running the
            live view.
          </Text>
        </Box>
      ) : null}
    </Box>
  );
};
