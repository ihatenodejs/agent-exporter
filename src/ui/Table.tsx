import {Box, Text} from 'ink';
import {memo, useMemo} from 'react';

import type {ReactElement} from 'react';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- extends Record to satisfy table typing
export interface TableRow extends Record<string, string | number> {}

export interface TableColumn {
  readonly key: string;
  readonly width: number;
}

interface TableProps<T extends TableRow> {
  readonly data: T[];
  readonly columns?: readonly TableColumn[];
}

// eslint-disable-next-line no-control-regex -- needed to strip ANSI color codes from table output
const ANSI_ESCAPE_PATTERN = /\u001B\[[0-9;]*m/g;

const stripAnsi = (value: string): string =>
  value.replace(ANSI_ESCAPE_PATTERN, '');

const formatValue = (value: string | number): string =>
  typeof value === 'string' ? value : value.toString();

const measureColumnWidths = (
  data: readonly TableRow[],
): Map<string, number> => {
  const widths = new Map<string, number>();
  if (data.length === 0) {
    return widths;
  }

  for (const columnKey of Object.keys(data[0])) {
    let maxWidth = Bun.stringWidth(columnKey);
    for (const row of data) {
      const cleanValue = stripAnsi(formatValue(row[columnKey]));
      maxWidth = Math.max(maxWidth, Bun.stringWidth(cleanValue));
    }
    widths.set(columnKey, maxWidth);
  }

  return widths;
};

export const measureTableColumns = (
  data: readonly TableRow[],
): TableColumn[] => {
  if (data.length === 0) {
    return [];
  }

  const widths = measureColumnWidths(data);
  return Object.keys(data[0] ?? {}).map((key) => ({
    key,
    width: widths.get(key) ?? Bun.stringWidth(key),
  }));
};

function TableComponent<T extends TableRow>({
  data,
  columns,
}: TableProps<T>): ReactElement | null {
  const preparedTable = useMemo(() => {
    if (data.length === 0) {
      return null;
    }

    if (columns !== undefined) {
      return columns.length === 0 ? null : {columnAllocation: columns};
    }

    const columnKeys = Object.keys(data[0]) as (keyof T)[];
    const columnWidths = new Map<keyof T, number>();

    for (const column of columnKeys) {
      const columnKey = column as string;
      let maxWidth = Bun.stringWidth(columnKey);

      for (const row of data) {
        const formattedValue = formatValue(row[column]);
        const cleanValue = stripAnsi(formattedValue);
        maxWidth = Math.max(maxWidth, Bun.stringWidth(cleanValue));
      }

      columnWidths.set(column, maxWidth);
    }

    const headerRow = columnKeys
      .map((column) => {
        const width = columnWidths.get(column) ?? 0;
        const columnKey = column as string;
        return columnKey.padEnd(width);
      })
      .join('  ');

    const separator = columnKeys
      .map((column) => {
        const width = columnWidths.get(column) ?? 0;
        return '─'.repeat(width);
      })
      .join('  ');

    const dataRows = data.map((row, index) => ({
      key: `row-${index}`,
      value: columnKeys
        .map((column) => {
          const width = columnWidths.get(column) ?? 0;
          const formattedValue = formatValue(row[column]);
          const cleanValue = stripAnsi(formattedValue);
          const padding = width - Bun.stringWidth(cleanValue);
          return formattedValue + ' '.repeat(Math.max(0, padding));
        })
        .join('  '),
    }));

    return {
      columnAllocation: null,
      headerRow,
      separator,
      dataRows,
    };
  }, [data, columns]);

  if (!preparedTable) {
    return null;
  }

  if (preparedTable.columnAllocation) {
    const allocation = preparedTable.columnAllocation;
    const renderLine = (
      key: string,
      renderCell: (column: TableColumn) => ReactElement,
    ): ReactElement => (
      <Box
        key={key}
        flexDirection="row"
        flexShrink={0}
      >
        {allocation.map((column, index) => (
          <Box
            key={column.key}
            width={column.width}
            flexShrink={0}
            marginRight={index === allocation.length - 1 ? 0 : 2}
            overflow="hidden"
          >
            {renderCell(column)}
          </Box>
        ))}
      </Box>
    );

    return (
      <Box flexDirection="column">
        {renderLine('header', (column) => (
          <Text
            bold
            dimColor
            wrap="truncate-end"
          >
            {column.key}
          </Text>
        ))}
        {renderLine('separator', (column) => (
          <Text
            dimColor
            wrap="truncate-end"
          >
            {'─'.repeat(column.width)}
          </Text>
        ))}
        {data.map((row, rowIndex) =>
          renderLine(`row-${rowIndex}`, (column) => (
            <Text wrap="truncate-end">{formatValue(row[column.key])}</Text>
          )),
        )}
      </Box>
    );
  }

  const {headerRow, separator, dataRows} = preparedTable;

  return (
    <Box flexDirection="column">
      <Text
        bold
        dimColor
      >
        {headerRow}
      </Text>
      <Text dimColor>{separator}</Text>
      {dataRows.map((row) => (
        <Text key={row.key}>{row.value}</Text>
      ))}
    </Box>
  );
}

export const Table = memo(TableComponent) as typeof TableComponent;
