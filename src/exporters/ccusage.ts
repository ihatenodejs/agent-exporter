import {generateCCUsageExport, generateDateRange} from '../core/aggregator';
import {type CCUsageExport, type ExportOptions} from '../core/types';
import {type DatabaseManager} from '../database/manager';
import {writeJsonExport} from './export-utils';

export class CCUsageExporter {
  constructor(private readonly dbManager: DatabaseManager) {}

  async export(options: ExportOptions = {}): Promise<string> {
    return writeJsonExport(this.buildExportData(options), options);
  }

  exportToString(options: ExportOptions = {}): string {
    return JSON.stringify(this.buildExportData(options), null, 2);
  }

  private buildExportData(options: ExportOptions = {}): CCUsageExport {
    const {start, end} = generateDateRange(options.startDate, options.endDate);
    const dailyUsage = this.dbManager.getDailyUsage(start, end);
    return generateCCUsageExport(dailyUsage);
  }
}
