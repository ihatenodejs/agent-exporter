import {generateDateRange} from '../core/aggregator';

import type {ExportOptions} from '../core/types';

/**
 * Formats export data as pretty-printed JSON and writes it to the resolved output path.
 */
export async function writeJsonExport(
  data: unknown,
  options: ExportOptions = {},
): Promise<string> {
  const {start, end} = generateDateRange(options.startDate, options.endDate);
  const outputPath =
    options.outputPath ?? `usage-export-${start}-to-${end}.json`;

  await Bun.write(outputPath, JSON.stringify(data, null, 2));
  return outputPath;
}
