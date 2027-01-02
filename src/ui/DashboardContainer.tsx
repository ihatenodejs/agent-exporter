import {Box, Text} from 'ink';
import {useState, useEffect, useCallback, useRef} from 'react';
import React from 'react';

import {Dashboard} from './Dashboard';
import {useTerminalSize} from './use-terminal-size';

import type {TimePeriod} from '../core/date-utils';
import type {UsageSummary} from '../core/statistics';
import type {ReactElement} from 'react';

interface DashboardContainerProps {
  readonly getRangeDescription: () => string;
  readonly useRawLabels?: boolean;
  readonly projectFilter?: string;
  readonly fetchData: (
    isManualRefresh?: boolean,
    refreshIntervalSeconds?: number,
  ) => Promise<{
    summary: UsageSummary;
    lastUpdated: Date;
    isSyncing: boolean;
    canNavigatePrevious: boolean;
    canNavigateNext: boolean;
    pricingWarning?: string | null;
  }>;
  readonly onPeriodChange?: (period: TimePeriod) => void;
  readonly onPeriodNavigate?: (direction: 'previous' | 'next') => void;
  readonly currentPeriod?: TimePeriod;
  readonly onClearScreen?: () => void;
  readonly onExit: () => void;
}

export const DashboardContainer = ({
  getRangeDescription,
  useRawLabels = false,
  projectFilter,
  fetchData,
  onPeriodChange,
  onPeriodNavigate,
  currentPeriod = 'monthly',
  onClearScreen,
  onExit,
}: DashboardContainerProps): ReactElement => {
  const [data, setData] = useState<{
    summary: UsageSummary;
    lastUpdated: Date;
    isSyncing: boolean;
    canNavigatePrevious: boolean;
    canNavigateNext: boolean;
    pricingWarning?: string | null;
  } | null>(null);
  const [currentRangeDescription, setCurrentRangeDescription] =
    useState(getRangeDescription);
  const [internalCurrentPeriod, setInternalCurrentPeriod] =
    useState(currentPeriod);
  const [isLoading, setIsLoading] = useState(true);
  const hasInitialized = useRef(false);
  const {columns, rows} = useTerminalSize(60, onClearScreen);

  const handleRefresh = useCallback(
    async (isManualRefresh = false, refreshIntervalSeconds = 30) => {
      setIsLoading(true);
      try {
        const newData = await fetchData(
          isManualRefresh,
          refreshIntervalSeconds,
        );
        setData(newData);
        setCurrentRangeDescription(getRangeDescription());
      } finally {
        setIsLoading(false);
      }
    },
    [fetchData],
  );

  const handlePeriodChange = useCallback(
    async (period: TimePeriod) => {
      try {
        setInternalCurrentPeriod(period);

        if (onPeriodChange) {
          onPeriodChange(period);
        }

        await handleRefresh();
      } catch (error) {
        console.error('Error during period change:', error);
      }
    },
    [onPeriodChange, handleRefresh],
  );

  const handlePeriodNavigate = useCallback(
    async (direction: 'previous' | 'next') => {
      try {
        onPeriodNavigate?.(direction);
        await handleRefresh();
      } catch (error) {
        console.error('Error during period navigation:', error);
      }
    },
    [onPeriodNavigate, handleRefresh],
  );
  useEffect(() => {
    if (!hasInitialized.current) {
      hasInitialized.current = true;
      handleRefresh().catch(() => {
        // Ignore errors during initial load
      });
    }
  }, [handleRefresh]);

  useEffect(() => {
    const interval = setInterval(() => {
      handleRefresh().catch(() => {
        // Ignore errors during auto-refresh
      });
    }, 30000);

    return () => clearInterval(interval);
  }, [handleRefresh]);

  if (!data) {
    return (
      <Box
        flexDirection="column"
        width={columns > 0 ? columns : 80}
        height={rows > 0 ? rows : 24}
        paddingX={1}
        paddingY={1}
      >
        <Text
          color="cyanBright"
          bold
        >
          Agent Exporter
        </Text>
        <Text color="gray">Loading usage data...</Text>
      </Box>
    );
  }

  return React.createElement(Dashboard, {
    summary: data.summary,
    rangeDescription: currentRangeDescription,
    useRawLabels,
    projectFilter,
    onRefresh: handleRefresh,
    onPeriodChange: handlePeriodChange,
    onPeriodNavigate: handlePeriodNavigate,
    currentPeriod: internalCurrentPeriod,
    canNavigatePrevious: data.canNavigatePrevious,
    canNavigateNext: data.canNavigateNext,
    onClearScreen,
    onExit,
    lastUpdated: data.lastUpdated,
    isSyncing: data.isSyncing,
    isLoading,
    pricingWarning: data.pricingWarning,
  });
};
