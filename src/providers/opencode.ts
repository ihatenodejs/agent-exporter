import {homedir} from 'os';
import {join, resolve} from 'path';

import {Database} from 'bun:sqlite';
import dayjs from 'dayjs';
import {z} from 'zod';

import {normalizeAndLogError} from '../core/error-utils';
import {
  getDirectories,
  getFiles,
  pathExists,
  readJsonFile,
} from '../core/fs-utils';
import {calculateCost} from '../core/pricing';
import {
  createProjectResolver,
  type ProjectResolver,
} from '../core/project-utils';
import {
  MessageSchema,
  type UnifiedMessage,
  type MessagesProviderAdapter,
} from '../core/types';

const OpenCodeDbMessageDataSchema = z.object({
  role: z.string().optional(),
  model: z
    .object({
      id: z.string(),
      providerID: z.string().optional(),
    })
    .optional(),
  modelID: z.string().optional(),
  providerID: z.string().optional(),
  tokens: z
    .object({
      input: z.number(),
      output: z.number(),
      reasoning: z.number().optional(),
      cache: z
        .object({
          write: z.number(),
          read: z.number(),
        })
        .optional(),
    })
    .optional(),
  cost: z.number().optional(),
  time: z
    .object({
      created: z.number().optional(),
      completed: z.number().optional(),
    })
    .optional(),
});

const LegacySessionMetadataSchema = z.object({
  id: z.string().optional(),
  projectID: z.string().optional(),
  projectId: z.string().optional(),
  project_id: z.string().optional(),
  directory: z.string().optional(),
});

const LegacyProjectMetadataSchema = z.object({
  id: z.string().optional(),
  worktree: z.string().optional(),
  directory: z.string().optional(),
  vcs: z.string().nullable().optional(),
});

interface OpenCodeDbMessageRow {
  id: string;
  session_id: string;
  time_created: number;
  data: string;
  session_directory?: string | null;
  session_project_id?: string | null;
  project_worktree?: string | null;
  project_vcs?: string | null;
}

interface OpenCodeDbReadResult {
  supported: boolean;
  messages: UnifiedMessage[];
}

interface LegacySessionMetadata {
  projectId?: string;
  directory?: string;
}

interface LegacyProjectMetadata {
  worktree?: string;
  directory?: string;
  vcs?: string | null;
}

interface LegacyMetadataIndex {
  sessions: Map<string, LegacySessionMetadata>;
  projects: Map<string, LegacyProjectMetadata>;
}

interface ProjectPathCandidates {
  worktree?: string | null;
  directory?: string | null;
  projectId?: string | null;
  vcs?: string | null;
  homeDir: string;
}

const stripJsonExtension = (fileName: string): string =>
  fileName.endsWith('.json') ? fileName.slice(0, -'.json'.length) : fileName;

const isSameNormalizedPath = (left: string, right: string): boolean =>
  resolve(left) === resolve(right);

const pickProjectPath = (
  candidates: ProjectPathCandidates,
): string | undefined => {
  const worktree = candidates.worktree?.trim();
  const directory = candidates.directory?.trim();
  const projectId = candidates.projectId?.trim();

  const isHomeWithNoVcs =
    candidates.vcs === null &&
    worktree !== undefined &&
    worktree.length > 0 &&
    isSameNormalizedPath(worktree, candidates.homeDir);

  if (
    worktree &&
    worktree !== '/' &&
    projectId !== 'global' &&
    !isHomeWithNoVcs
  ) {
    return worktree;
  }
  if (directory && directory !== '/') {
    return directory;
  }
  return undefined;
};

const getTableColumns = (
  database: Database,
  tableName: string,
): Set<string> => {
  const rows = database.prepare(`PRAGMA table_info(${tableName})`).all() as {
    name: string;
  }[];
  return new Set(rows.map((row) => row.name));
};

const SESSION_MESSAGE_V2_REQUIRED_COLUMNS = [
  'id',
  'session_id',
  'type',
  'time_created',
  'data',
] as const;

const MESSAGE_V1_REQUIRED_COLUMNS = [
  'id',
  'session_id',
  'time_created',
  'data',
] as const;

const hasRequiredColumns = (
  database: Database,
  tableName: string,
  requiredColumns: readonly string[],
): boolean => {
  const columns = getTableColumns(database, tableName);
  return requiredColumns.every((column) => columns.has(column));
};

const loadLegacyMetadata = async (
  storageRoot: string,
): Promise<LegacyMetadataIndex> => {
  const sessions = new Map<string, LegacySessionMetadata>();
  const projects = new Map<string, LegacyProjectMetadata>();

  try {
    const projectRoot = join(storageRoot, 'project');
    if (pathExists(projectRoot)) {
      for (const projectFile of getFiles(projectRoot, {suffix: '.json'})) {
        try {
          const parsed = LegacyProjectMetadataSchema.safeParse(
            await readJsonFile(join(projectRoot, projectFile)),
          );
          if (!parsed.success) {
            continue;
          }
          const metadata: LegacyProjectMetadata = {
            worktree: parsed.data.worktree,
            directory: parsed.data.directory,
            vcs: parsed.data.vcs,
          };
          const projectFileId = stripJsonExtension(projectFile);
          projects.set(projectFileId, metadata);
          if (parsed.data.id && parsed.data.id !== projectFileId) {
            projects.set(parsed.data.id, metadata);
          }
        } catch {
          continue;
        }
      }
    }
  } catch {
    // Legacy metadata is optional.
  }

  try {
    const sessionRoot = join(storageRoot, 'session');
    if (pathExists(sessionRoot)) {
      for (const projectDirectory of getDirectories(sessionRoot)) {
        try {
          const projectSessionRoot = join(sessionRoot, projectDirectory);
          for (const sessionFile of getFiles(projectSessionRoot, {
            suffix: '.json',
          })) {
            try {
              const parsed = LegacySessionMetadataSchema.safeParse(
                await readJsonFile(join(projectSessionRoot, sessionFile)),
              );
              if (!parsed.success) {
                continue;
              }
              const metadata: LegacySessionMetadata = {
                projectId:
                  parsed.data.projectID ??
                  parsed.data.projectId ??
                  parsed.data.project_id ??
                  projectDirectory,
                directory: parsed.data.directory,
              };
              const sessionFileId = stripJsonExtension(sessionFile);
              sessions.set(sessionFileId, metadata);
              if (parsed.data.id && parsed.data.id !== sessionFileId) {
                sessions.set(parsed.data.id, metadata);
              }
            } catch {
              continue;
            }
          }
        } catch {
          continue;
        }
      }
    }
  } catch {
    // Legacy metadata is optional.
  }

  return {sessions, projects};
};

export class OpenCodeAdapter implements MessagesProviderAdapter {
  name = 'opencode' as const;
  dataType = 'messages' as const;
  private readonly sourcePath?: string;
  private readonly homeDir: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    sourcePath?: string,
    homeDir: string = homedir(),
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.sourcePath = sourcePath;
    this.homeDir = homeDir;
    this.env = env;
  }

  async fetchMessages(): Promise<UnifiedMessage[]> {
    const projectResolver = createProjectResolver({homeDir: this.homeDir});
    const configuredDataHome = this.env.XDG_DATA_HOME?.trim();
    const dataHome =
      configuredDataHome && configuredDataHome.length > 0
        ? configuredDataHome
        : join(this.homeDir, '.local', 'share');
    const defaultDbPath = join(dataHome, 'opencode', 'opencode.db');
    const defaultMessagesPath = join(
      dataHome,
      'opencode',
      'storage',
      'message',
    );

    if (this.sourcePath !== undefined) {
      if (!pathExists(this.sourcePath)) {
        return [];
      }
      if (this.sourcePath.endsWith('.db')) {
        return this.fetchMessagesFromDatabase(this.sourcePath, projectResolver)
          .messages;
      }
      return this.fetchMessagesFromJsonDirectory(
        this.sourcePath,
        projectResolver,
      );
    }

    if (pathExists(defaultDbPath)) {
      const result = this.fetchMessagesFromDatabase(
        defaultDbPath,
        projectResolver,
      );
      if (result.supported) {
        return result.messages;
      }
    }
    if (pathExists(defaultMessagesPath)) {
      return this.fetchMessagesFromJsonDirectory(
        defaultMessagesPath,
        projectResolver,
      );
    }
    return [];
  }

  private fetchMessagesFromDatabase(
    dbPath: string,
    projectResolver: ProjectResolver,
  ): OpenCodeDbReadResult {
    const unifiedMessages: UnifiedMessage[] = [];
    let db: Database | undefined;

    try {
      const database = new Database(dbPath, {readonly: true});
      db = database;
      const tableCheck = database.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
      );
      const hasV2Schema = hasRequiredColumns(
        database,
        'session_message',
        SESSION_MESSAGE_V2_REQUIRED_COLUMNS,
      );
      const hasV1Schema = hasRequiredColumns(
        database,
        'message',
        MESSAGE_V1_REQUIRED_COLUMNS,
      );
      if (!hasV2Schema && !hasV1Schema) {
        return {supported: false, messages: unifiedMessages};
      }

      const buildQuery = (
        sourceTable: string,
        sessionTable: string,
        whereClauses: readonly string[],
      ): string => {
        const selectColumns = [
          'm.id',
          'm.session_id',
          'm.time_created',
          'm.data',
        ];
        const joins: string[] = [];

        if (tableCheck.get(sessionTable)) {
          const sessionColumns = getTableColumns(database, sessionTable);
          if (sessionColumns.has('id')) {
            joins.push(`LEFT JOIN ${sessionTable} s ON m.session_id = s.id`);
            if (sessionColumns.has('directory')) {
              selectColumns.push('s.directory AS session_directory');
            }
            if (sessionColumns.has('project_id')) {
              selectColumns.push('s.project_id AS session_project_id');
              if (tableCheck.get('project')) {
                const projectColumns = getTableColumns(database, 'project');
                if (projectColumns.has('id')) {
                  if (projectColumns.has('worktree')) {
                    selectColumns.push('p.worktree AS project_worktree');
                  }
                  if (projectColumns.has('vcs')) {
                    selectColumns.push('p.vcs AS project_vcs');
                  }
                  joins.push('LEFT JOIN project p ON s.project_id = p.id');
                }
              }
            }
          }
        }

        const queryParts = [
          `SELECT ${selectColumns.join(', ')}`,
          `FROM ${sourceTable} m`,
          ...joins,
        ];
        if (whereClauses.length > 0) {
          queryParts.push(`WHERE ${whereClauses.join(' AND ')}`);
        }
        return queryParts.join(' ');
      };

      const seenMessageIds = new Set<string>();
      const appendMessages = (
        rows: readonly OpenCodeDbMessageRow[],
        requireAssistantRole: boolean,
      ): void => {
        for (const row of rows) {
          let rawData: unknown;
          try {
            rawData = JSON.parse(row.data);
          } catch (error) {
            console.warn(`Failed to parse OpenCode message ${row.id}:`, error);
            continue;
          }

          const parsed = OpenCodeDbMessageDataSchema.safeParse(rawData);
          if (!parsed.success) {
            continue;
          }

          const data = parsed.data;
          if (requireAssistantRole && data.role !== 'assistant') {
            continue;
          }

          const tokens = data.tokens;
          if (!tokens) {
            continue;
          }

          if (seenMessageIds.has(row.id)) {
            continue;
          }
          seenMessageIds.add(row.id);

          const inputTokens = tokens.input;
          const outputTokens = tokens.output;
          const reasoningTokens = tokens.reasoning ?? 0;
          const cacheCreationTokens = tokens.cache?.write ?? 0;
          const cacheReadTokens = tokens.cache?.read ?? 0;

          const provider =
            data.model?.providerID ?? data.providerID ?? 'opencode';
          const model = data.model?.id ?? data.modelID ?? 'unknown';
          const providedCost = data.cost;
          const cost =
            providedCost !== undefined && providedCost !== 0
              ? providedCost
              : calculateCost(
                  model,
                  inputTokens,
                  outputTokens,
                  cacheCreationTokens,
                  cacheReadTokens,
                  provider,
                );

          const timestamp =
            data.time?.completed ?? data.time?.created ?? row.time_created;
          const date = dayjs(timestamp).format('YYYY-MM-DD');
          const project = projectResolver.resolve(
            pickProjectPath({
              worktree: row.project_worktree,
              directory: row.session_directory,
              projectId: row.session_project_id,
              vcs: row.project_vcs,
              homeDir: this.homeDir,
            }),
          );

          unifiedMessages.push({
            id: row.id,
            sessionId: row.session_id,
            harness: this.name,
            ...(project ? {project} : {}),
            provider,
            model,
            inputTokens,
            outputTokens,
            reasoningTokens,
            cacheCreationTokens,
            cacheReadTokens,
            cost,
            timestamp,
            date,
          });
        }
      };

      if (hasV2Schema) {
        const rows = database
          .prepare(
            buildQuery('session_message', 'session_v2', [
              "m.type = 'assistant'",
            ]),
          )
          .all() as OpenCodeDbMessageRow[];
        appendMessages(rows, false);
      }

      if (hasV1Schema) {
        const whereClauses = hasV2Schema
          ? [
              'NOT EXISTS (SELECT 1 FROM session_message v2 WHERE v2.session_id = m.session_id)',
            ]
          : [];
        const rows = database
          .prepare(buildQuery('message', 'session', whereClauses))
          .all() as OpenCodeDbMessageRow[];
        appendMessages(rows, true);
      }
    } catch (error: unknown) {
      throw normalizeAndLogError(`to read OpenCode database ${dbPath}`, error);
    } finally {
      db?.close();
    }

    return {supported: true, messages: unifiedMessages};
  }

  private async fetchMessagesFromJsonDirectory(
    messagesPath: string,
    projectResolver: ProjectResolver,
  ): Promise<UnifiedMessage[]> {
    const unifiedMessages: UnifiedMessage[] = [];

    try {
      if (!pathExists(messagesPath)) {
        return unifiedMessages;
      }
      const legacyMetadata = await loadLegacyMetadata(
        resolve(messagesPath, '..'),
      );
      const allDirs = getDirectories(messagesPath);
      const sessionDirs = allDirs.filter((name) => name.startsWith('ses_'));

      for (const sessionDir of sessionDirs) {
        const sessionPath = join(messagesPath, sessionDir);

        try {
          const messageFiles = getFiles(sessionPath, {
            prefix: 'msg_',
            suffix: '.json',
          });

          for (const messageFile of messageFiles) {
            const messagePath = join(sessionPath, messageFile);

            try {
              const data = await readJsonFile(messagePath);

              const parsed = MessageSchema.safeParse(data);
              if (!parsed.success) {
                continue;
              }

              const message = parsed.data;

              if (message.role !== 'assistant' || !message.tokens) {
                continue;
              }

              const inputTokens = message.tokens.input;
              const outputTokens = message.tokens.output;
              const reasoningTokens = message.tokens.reasoning ?? 0;
              const cacheCreationTokens = message.tokens.cache?.write ?? 0;
              const cacheReadTokens = message.tokens.cache?.read ?? 0;

              const provider = message.providerID ?? 'opencode';
              const model = message.modelID ?? 'unknown';
              const cost =
                message.cost !== undefined && message.cost !== 0
                  ? message.cost
                  : calculateCost(
                      model,
                      inputTokens,
                      outputTokens,
                      cacheCreationTokens,
                      cacheReadTokens,
                      provider,
                    );

              const timestamp = message.time.completed ?? message.time.created;
              const date = dayjs(timestamp).format('YYYY-MM-DD');
              const legacySession = legacyMetadata.sessions.get(
                message.sessionID,
              );
              const legacyProject = legacySession?.projectId
                ? legacyMetadata.projects.get(legacySession.projectId)
                : undefined;
              const project = projectResolver.resolve(
                pickProjectPath({
                  worktree: legacyProject?.worktree,
                  directory:
                    legacySession?.directory ?? legacyProject?.directory,
                  projectId: legacySession?.projectId,
                  vcs: legacyProject?.vcs,
                  homeDir: this.homeDir,
                }),
              );

              unifiedMessages.push({
                id: message.id,
                sessionId: message.sessionID,
                harness: this.name,
                ...(project ? {project} : {}),
                provider,
                model,
                inputTokens,
                outputTokens,
                reasoningTokens,
                cacheCreationTokens,
                cacheReadTokens,
                cost,
                timestamp,
                date,
              });
            } catch (error) {
              console.warn(
                `Failed to parse message file ${messageFile}:`,
                error,
              );
            }
          }
        } catch (error) {
          console.warn(
            `Failed to read session directory ${sessionDir}:`,
            error,
          );
        }
      }
    } catch (error: unknown) {
      throw normalizeAndLogError(
        `to read messages path ${messagesPath}`,
        error,
      );
    }

    return unifiedMessages;
  }
}
