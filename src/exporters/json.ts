import {
  aggregateMessagesByDailyUsage,
  generateDateRange,
  generateCCUsageExport,
} from '../core/aggregator';
import {type ExportOptions, type CCUsageExport} from '../core/types';
import {type DatabaseManager} from '../database/manager';
import {writeJsonExport} from './export-utils';

type JSONExport = Record<string, CCUsageExport>;

export class JSONExporter {
  constructor(private readonly dbManager: DatabaseManager) {}

  async export(options: ExportOptions = {}): Promise<string> {
    const exportData = this.generateExport(options);
    return writeJsonExport(exportData, options);
  }

  exportToString(options: ExportOptions = {}): string {
    const exportData = this.generateExport(options);
    return JSON.stringify(exportData, null, 2);
  }

  private generateExport(options: ExportOptions = {}): JSONExport {
    const {start, end} = generateDateRange(options.startDate, options.endDate);
    const messages = this.dbManager.getMessagesByDateRange(start, end);

    const providerMessagesMap = new Map<string, typeof messages>();
    for (const msg of messages) {
      let providerMessages = providerMessagesMap.get(msg.provider);
      if (providerMessages === undefined) {
        providerMessages = [];
        providerMessagesMap.set(msg.provider, providerMessages);
      }
      providerMessages.push(msg);
    }

    const providerData: JSONExport = {};
    for (const [provider, providerMessages] of providerMessagesMap.entries()) {
      const dailyUsage = aggregateMessagesByDailyUsage(providerMessages);
      providerData[provider] = generateCCUsageExport(dailyUsage);
    }

    return providerData;
  }
}
