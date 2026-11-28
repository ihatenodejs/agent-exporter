/**
 * Number formatting and color utilities for UI components
 */

import chalk from 'chalk';

export const integerFormatter = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 0,
});

export const decimalFormatter = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

export const currencyFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export const formatCount = (value: number): string =>
  value === 0 ? chalk.gray('0') : chalk.white(integerFormatter.format(value));

export const formatTokens = (value: number): string =>
  value === 0 ? chalk.gray('0') : chalk.yellow(integerFormatter.format(value));

export const formatTokensDecimal = (value: number): string =>
  value === 0
    ? chalk.gray('0.0')
    : chalk.yellow(decimalFormatter.format(value));

export const formatCurrency = (value: number): string =>
  value === 0
    ? chalk.gray(currencyFormatter.format(0))
    : chalk.green(currencyFormatter.format(value));

export const formatCompactTokens = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) {
    return '0';
  }
  if (value >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  }
  return Math.round(value).toString();
};
