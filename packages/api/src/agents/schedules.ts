/** Schedules — native in-chat agent tool.
 *
 * Exposes the Phase 1 `/api/schedules` surface as a single in-chat tool with an
 * `action` enum, mirroring the `memory` host tool (`./memory.ts`):
 *   - the `schedules` marker on `agent.tools` is the capability trigger;
 *   - `getSchedulesToolDefinitions` / `registerSchedulesTools` surface the LLM-facing
 *     definition and idempotently register it at initialize time;
 *   - `buildSchedulesTool` (called from the tool service's `loadTools`) builds the
 *     runtime instance, closing over the chatting user's `userId` so every call acts
 *     as that user, never a service identity.
 *
 * Reads (`list`, `list_agents`, `delete`, `run_now`) run in-process against the
 * schedules service + methods. Writes (`create`, `enable`, `disable`) go over loopback
 * HTTP to the untouched Phase 1 `/api/schedules` handlers with a freshly-minted user
 * JWT, so every Phase 1 guard (role permission, capacity, idempotency, consent, MCP
 * preflight) applies with zero risk to that code.
 */
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import { tool } from '@librechat/agents/langchain/tools';
import {
  Tools,
  Permissions,
  PermissionTypes,
  AgentCapabilities,
  scheduleCadenceSchema,
  scheduleStructuredFrequencies,
} from 'librechat-data-provider';
import type { IUser, IRole, ISchedule, IAgent, IScheduleRun } from '@librechat/data-schemas';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { LCToolRegistry, LCTool } from '@librechat/agents';
import type { ServerRequest } from '~/types';
import { checkAccess } from '~/middleware/access';
import { getSafeErrorMetadata } from '~/utils';
import { isEnabled } from '~/utils/common';

export const SCHEDULES_TOOL_NAME = 'schedules';

/** Bounded page for the model-facing run history: enough to review recent runs, small enough to stay a compact tool result. */
export const LIST_RUNS_LIMIT = 20;

export const SCHEDULES_ACTIONS = [
  'list',
  'create',
  'enable',
  'disable',
  'delete',
  'run_now',
  'list_agents',
  'list_runs',
] as const;
export type SchedulesAction = (typeof SCHEDULES_ACTIONS)[number];

/** The subset of the schedules service the runtime tool drives. */
export interface SchedulesToolServiceDeps {
  getLimits: (user?: {
    id: string;
    tenantId?: string;
    role?: string;
  }) => Promise<{ enabled: boolean; [key: string]: unknown }>;
  fireScheduleNow: (
    schedule: ISchedule,
    limits: { enabled: boolean; [key: string]: unknown },
    options?: { signal?: AbortSignal },
  ) => Promise<{ fired?: boolean; skipped?: string; [key: string]: unknown } | null>;
  deleteScheduleForOwner: (scheduleId: string, userId: string) => Promise<string>;
}

/** The `~/models` methods the runtime tool reads/writes in-process. */
export interface SchedulesToolDbDeps {
  getScheduleById: (id: string, userId?: string) => Promise<ISchedule | null>;
  getSchedulesByUser: (userId: string) => Promise<ISchedule[]>;
  getAgents: (
    filter: Record<string, unknown>,
    select?: string | Record<string, number>,
  ) => Promise<IAgent[]>;
  getUserById: (userId: string, fieldsToSelect?: string | string[] | null) => Promise<IUser | null>;
  generateToken: (user: IUser, expiresIn?: number) => Promise<string>;
  listScheduleRunHistory: (userId: string, page: { limit: number }) => Promise<IScheduleRun[]>;
}

type GetRoleByName = (
  roleName: string,
  fieldsToSelect?: string | string[],
) => Promise<IRole | null>;

type SchedulesAgent =
  | { id?: string; tools?: unknown[]; schedulesToolsRegistered?: boolean }
  | null
  | undefined;

const SCHEDULES_DESCRIPTION =
  "Manage this user's scheduled agent chats (schedules). Actions: " +
  "`list` (all of the user's schedules), `list_agents` (durable agent ids usable as `agent_id`), " +
  '`create` (name, prompt, agent_id, cadence, timezone), `enable` / `disable` (schedule_id), ' +
  '`delete` (schedule_id), `run_now` (fire a schedule immediately), and ' +
  "`list_runs` (the user's recent schedule run history: status, duration, conversation). " +
  'A schedule runs the given `prompt` against the named agent on its `cadence`, in its `timezone`. ' +
  'Use `list_agents` first to resolve a valid `agent_id` before `create`.';

const cadenceDescription =
  'When the schedule runs. Either a structured cadence ' +
  `({ frequency: one of ${scheduleStructuredFrequencies.join(' | ')}, hour: 0-23, minute: 0-59, ` +
  'daysOfWeek?: 0-6 (0=Sunday) }) or a cron cadence ({ frequency: "cron", expression: "<cron>" }).';

/** LLM-facing JSON-schema shape of `cadence`, mirroring `scheduleCadenceSchema`. */
const cadenceSchema = {
  type: 'object',
  description: cadenceDescription,
  properties: {
    frequency: {
      type: 'string',
      enum: [...scheduleStructuredFrequencies, 'cron'],
      description:
        'hourly | daily | weekdays | weekly | cron. "cron" requires `expression` instead of hour/minute.',
    },
    hour: { type: 'integer', minimum: 0, maximum: 23, description: 'Hour of day (0-23).' },
    minute: { type: 'integer', minimum: 0, maximum: 59, description: 'Minute of hour (0-59).' },
    daysOfWeek: {
      type: 'array',
      items: { type: 'integer', minimum: 0, maximum: 6 },
      description: 'Days of week (0=Sunday). Only for weekly.',
    },
    expression: {
      type: 'string',
      description: 'Cron expression. Only for frequency "cron".',
    },
  },
  required: ['frequency'],
} as object;

/**
 * LLM-facing definition for the single `schedules` tool, used by the event-driven
 * (definitions-only) loader. The `schedules` capability marker on `agent.tools`
 * expands into this tool at initialize time via {@link registerSchedulesTools}; the
 * runtime instance is built in the tool service.
 */
export function getSchedulesToolDefinitions(): LCTool[] {
  return [
    {
      name: SCHEDULES_TOOL_NAME,
      description: SCHEDULES_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [...SCHEDULES_ACTIONS],
            description:
              'The operation to perform. "create" needs name/prompt/agent_id/cadence/timezone; ' +
              '"enable"/"disable"/"delete"/"run_now" need schedule_id.',
          },
          name: {
            type: 'string',
            description: 'Schedule name (create).',
          },
          prompt: {
            type: 'string',
            description:
              'The message the schedule sends the agent each run (create). Supports ' +
              '{{date}}, {{time}}, {{weekday}}, {{schedule}} placeholders.',
          },
          agent_id: {
            type: 'string',
            description:
              'Durable agent id to run (create). Must start with "agent_"; use list_agents to find one.',
          },
          cadence: cadenceSchema,
          timezone: {
            type: 'string',
            description:
              'IANA timezone the cadence is evaluated in (create), e.g. "America/New_York".',
          },
          schedule_id: {
            type: 'string',
            description: 'Target schedule id (enable/disable/delete/run_now).',
          },
        },
        required: ['action'],
      },
    },
  ] as LCTool[];
}

/**
 * Idempotently registers the `schedules` tool into the run's tool registry and
 * tool-definition list. Mirrors `registerMemoryTools`: the `schedules` capability
 * string stays as the `agent.tools` trigger marker and expands into this tool here
 * so the definitions-only loader surfaces it to the LLM.
 */
export function registerSchedulesTools({
  toolRegistry,
  toolDefinitions,
}: {
  toolRegistry?: LCToolRegistry;
  toolDefinitions?: LCTool[];
}): { toolDefinitions: LCTool[]; registered: string[]; toolNames: string[] } {
  const schedulesDefinitions = getSchedulesToolDefinitions();
  const toolNames = schedulesDefinitions.map((def) => def.name);
  const inputDefinitions = toolDefinitions ?? [];
  const newDefs: LCTool[] = [];
  const registered: string[] = [];

  for (const def of schedulesDefinitions) {
    const inRegistry = toolRegistry?.has(def.name) === true;
    const inDefs = inputDefinitions.some((d) => d.name === def.name);
    if (inRegistry || inDefs) {
      continue;
    }
    toolRegistry?.set(def.name, def);
    newDefs.push(def);
    registered.push(def.name);
  }

  if (newDefs.length === 0) {
    return { toolDefinitions: inputDefinitions, registered, toolNames };
  }
  return { toolDefinitions: [...inputDefinitions, ...newDefs], registered, toolNames };
}

/**
 * Whether an agent carries the in-chat schedules tool. Prefers the LibreChat-only
 * `schedulesToolsRegistered` flag set by `initializeAgent`, falling back to the raw
 * `schedules` capability marker on `tools` (mirrors `agentHasInlineMemoryTools`).
 */
export function agentHasSchedulesTool(agent: SchedulesAgent): boolean {
  if (!agent) {
    return false;
  }
  if (typeof agent.schedulesToolsRegistered === 'boolean') {
    return agent.schedulesToolsRegistered;
  }
  return Array.isArray(agent.tools) && agent.tools.includes(Tools.schedules);
}

/**
 * The `interface.schedules` runtime switch, mirroring the schedules service's
 * `getLimits` enabled-predicate: absent / `false` / `{ use: false }` are off;
 * `true` / `{ use: true }` are on. The env kill switch is a global stop too.
 */
export function isSchedulesRuntimeEnabled(config: unknown): boolean {
  if (isEnabled(process.env.SCHEDULES_DISABLED)) {
    return false;
  }
  if (config == null || config === false) {
    return false;
  }
  if (config === true) {
    return true;
  }
  if (typeof config === 'object' && !Array.isArray(config)) {
    return (config as { use?: boolean }).use !== false;
  }
  return false;
}

/**
 * Run-level gate for the in-chat schedules tool: the `interface.schedules` runtime
 * switch must be on AND the role must hold SCHEDULES:USE + CREATE (both inline tools
 * mutate schedules, so read-only roles are refused, mirroring `isMemoryToolAllowed`).
 */
export async function isSchedulesToolAllowed({
  req,
  getRoleByName,
}: {
  req?: ServerRequest;
  getRoleByName: GetRoleByName;
}): Promise<boolean> {
  if (!isSchedulesRuntimeEnabled(req?.config?.interfaceConfig?.schedules)) {
    return false;
  }
  if (!req?.user) {
    return false;
  }
  try {
    return await checkAccess({
      user: req.user,
      permissionType: PermissionTypes.SCHEDULES,
      permissions: [Permissions.USE, Permissions.CREATE],
      getRoleByName,
    });
  } catch (error) {
    logger.error('[schedules] Schedules permission check failed', getSafeErrorMetadata(error));
    return false;
  }
}

/** Resolves the loopback base URL the writes hit: the operator override first, then
 *  the address this request actually landed on, then the configured bind. */
export function resolveSelfBaseUrl(req?: ServerRequest): string {
  const override = process.env.AGENT_TRIGGERS_SELF_URL;
  if (override) {
    return override.replace(/\/+$/, '');
  }
  const localAddress = req?.socket?.localAddress;
  const localPort = req?.socket?.localPort;
  if (localAddress && localPort) {
    const host = localAddress.includes(':') ? `[${localAddress}]` : localAddress;
    return `http://${host}:${localPort}`;
  }
  const host = process.env.HOST || 'localhost';
  const port = process.env.PORT || '3080';
  return `http://${host}:${port}`;
}

/** Shapes an `ISchedule` into the compact, model-readable summary the tool returns. */
export function scheduleSummary(schedule: ISchedule): Record<string, unknown> {
  return {
    id: schedule.id,
    name: schedule.name,
    agent_id: schedule.agent_id,
    cadence: schedule.cadence,
    timezone: schedule.timezone,
    enabled: schedule.enabled,
    nextRunAt: schedule.nextRunAt ?? null,
    disabledReason: schedule.disabledReason ?? null,
    mcpConsentRequired: schedule.mcpConsentRequired === true,
    hasMCPConsent: schedule.mcpConsent != null,
    runCount: schedule.runCount ?? 0,
    failureCount: schedule.failureCount ?? 0,
    lastRun:
      schedule.lastRun != null
        ? {
            status: schedule.lastRun.status,
            firedAt: new Date(schedule.lastRun.firedAt).toISOString(),
            conversationId: schedule.lastRun.conversationId ?? null,
          }
        : null,
  };
}

/** Minimal fetch shape the loopback needs; the global fetch and test mocks both fit. */
type SchedulesFetch = (
  input: string,
  init?: RequestInit,
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

interface CreateSchedulesToolParams {
  userId: string;
  req?: ServerRequest;
  service: SchedulesToolServiceDeps;
  db: SchedulesToolDbDeps;
  /** Injectable for tests; defaults to the runtime global fetch. */
  fetch?: SchedulesFetch;
  /** Injectable for tests; defaults to {@link resolveSelfBaseUrl}. */
  selfUrl?: string;
}

/**
 * Creates the runtime `schedules` tool instance, closing over the chatting user's
 * `userId`. Every action acts as that user: reads hit the schedules service + methods
 * directly; writes mint a user JWT and loop back to the Phase 1 `/api/schedules`
 * handlers. Returns a string on every path (never throws), so a failure is surfaced
 * to the model as a tool result rather than aborting the turn.
 */
export function createSchedulesTool({
  userId,
  req,
  service,
  db,
  fetch: fetchImpl,
  selfUrl: selfUrlOverride,
}: CreateSchedulesToolParams): DynamicStructuredTool {
  const doFetch = fetchImpl ?? fetch;
  const selfUrl = selfUrlOverride ?? resolveSelfBaseUrl(req);
  const userContext = {
    id: userId,
    tenantId: req?.user?.tenantId,
    role: req?.user?.role,
  };

  /** Mint a short-lived user JWT for the chatting user, for one loopback write. */
  const mintUserToken = async (): Promise<string | null> => {
    const user = await db.getUserById(userId);
    if (user == null) {
      return null;
    }
    return await db.generateToken(user);
  };

  /** One loopback call to the Phase 1 schedules handlers, authenticated as the user. */
  const loopback = async (
    method: 'POST' | 'PATCH',
    path: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; ok: boolean; data: unknown; error?: string }> => {
    const token = await mintUserToken();
    if (token == null) {
      return {
        status: 500,
        ok: false,
        data: null,
        error: 'could not authenticate the loopback write (user not found)',
      };
    }
    const res = await doFetch(`${selfUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'Mozilla/5.0 (LibreChat in-chat schedules tool)',
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    return { status: res.status, ok: res.ok, data };
  };

  /** Re-read a schedule in-process so the summary carries the authoritative state
   *  (including `mcpConsentRequired`, which the wire shape omits). */
  const summaryFor = async (id: string): Promise<Record<string, unknown> | null> => {
    const schedule = await db.getScheduleById(id, userId);
    return schedule ? scheduleSummary(schedule) : null;
  };

  const errorString = (message: string, extra?: Record<string, unknown>): string =>
    JSON.stringify({ ok: false, error: message, ...(extra ?? {}) });

  return tool(
    async ({
      action,
      name,
      prompt,
      agent_id,
      cadence,
      timezone,
      schedule_id,
    }: {
      action: SchedulesAction;
      name?: string;
      prompt?: string;
      agent_id?: string;
      cadence?: unknown;
      timezone?: string;
      schedule_id?: string;
    }): Promise<string> => {
      try {
        switch (action) {
          case 'list': {
            const schedules = await db.getSchedulesByUser(userId);
            return JSON.stringify({
              ok: true,
              schedules: schedules.map(scheduleSummary),
            });
          }

          case 'list_runs': {
            const runs = await db.listScheduleRunHistory(userId, { limit: LIST_RUNS_LIMIT });
            return JSON.stringify({
              ok: true,
              runs: runs.map((run) => ({
                scheduleId: run.scheduleId,
                scheduledFor: new Date(run.scheduledFor).toISOString(),
                status: run.status,
                ...(run.durationMs != null && { durationMs: run.durationMs }),
                ...(run.conversationId != null && { conversationId: run.conversationId }),
              })),
            });
          }

          case 'list_agents': {
            const agents = await db.getAgents({ user: userId }, { id: 1, name: 1 });
            const durable = agents.filter(
              (agent) => typeof agent.id === 'string' && agent.id.startsWith('agent_'),
            );
            return JSON.stringify({
              ok: true,
              agents: durable.map((agent) => ({ id: agent.id, name: agent.name ?? null })),
            });
          }

          case 'create': {
            if (!name || !prompt || !agent_id || !cadence || !timezone) {
              return errorString(
                'create requires name, prompt, agent_id, cadence and timezone. Use list_agents to resolve agent_id.',
              );
            }
            if (typeof agent_id !== 'string' || !agent_id.startsWith('agent_')) {
              return errorString(
                `agent_id must be a durable agent id starting with "agent_" (got "${agent_id}"). Use list_agents to find one.`,
              );
            }
            const payload: Record<string, unknown> = {
              name,
              prompt,
              agent_id,
              cadence,
              timezone,
              clientRequestId: randomUUID(),
            };
            const { status, ok, data, error } = await loopback('POST', '/api/schedules', payload);
            if (!ok) {
              const bodyError =
                typeof data === 'object' && data != null && 'error' in data
                  ? String((data as { error: unknown }).error)
                  : undefined;
              return errorString(
                `create failed (${status})${bodyError ? `: ${bodyError}` : ''}${error ? ` (${error})` : ''}`,
                { status, ...(bodyError ? { detail: bodyError } : {}) },
              );
            }
            const created = data as { id?: string } | null;
            const summary = created?.id ? await summaryFor(created.id) : null;
            if (summary?.mcpConsentRequired === true) {
              return JSON.stringify({
                ok: true,
                created: summary,
                mcpConsentRequired: true,
                note: 'Schedule created but its MCP tools are held for owner consent; no tools run until the owner authorizes it.',
              });
            }
            return JSON.stringify({ ok: true, created: summary ?? created });
          }

          case 'enable':
          case 'disable': {
            if (!schedule_id) {
              return errorString(`${action} requires schedule_id`);
            }
            const enabled = action === 'enable';
            const { status, ok, data, error } = await loopback(
              'PATCH',
              `/api/schedules/${encodeURIComponent(schedule_id)}`,
              { enabled },
            );
            if (!ok) {
              const bodyError =
                typeof data === 'object' && data != null && 'error' in data
                  ? String((data as { error: unknown }).error)
                  : undefined;
              return errorString(
                `${action} failed (${status})${bodyError ? `: ${bodyError}` : ''}${error ? ` (${error})` : ''}`,
                { status },
              );
            }
            const summary = await summaryFor(schedule_id);
            return JSON.stringify({ ok: true, [action]: summary ?? { id: schedule_id, enabled } });
          }

          case 'delete': {
            if (!schedule_id) {
              return errorString('delete requires schedule_id');
            }
            const result = await service.deleteScheduleForOwner(schedule_id, userId);
            const deleted = result === 'deleted' || result === 'draining';
            if (!deleted) {
              return errorString(
                result === 'not_found'
                  ? `schedule not found: ${schedule_id}`
                  : `delete could not be confirmed for ${schedule_id} (result: ${result})`,
                { result },
              );
            }
            return JSON.stringify({ ok: true, deleted: true, result });
          }

          case 'run_now': {
            if (!schedule_id) {
              return errorString('run_now requires schedule_id');
            }
            const schedule = await db.getScheduleById(schedule_id, userId);
            if (schedule == null) {
              return errorString(`schedule not found: ${schedule_id}`);
            }
            const limits = await service.getLimits(userContext);
            if (limits.enabled !== true) {
              return errorString('scheduled chats are disabled by the deployment');
            }
            const result = await service.fireScheduleNow(schedule, limits);
            if (result == null) {
              return errorString(
                'could not start a manual run (another run may already be in flight)',
              );
            }
            return JSON.stringify({
              ok: result.fired === true,
              fired: result.fired === true,
              skipped: result.skipped ?? null,
              conversationId: result.conversationId ?? null,
            });
          }

          default: {
            return errorString(`unknown action: ${String(action)}`);
          }
        }
      } catch (error) {
        logger.error('[schedules] In-chat schedules tool failed', getSafeErrorMetadata(error));
        return errorString('schedules tool error', {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    },
    {
      name: SCHEDULES_TOOL_NAME,
      description: SCHEDULES_DESCRIPTION,
      responseFormat: 'content',
      schema: z.object({
        action: z.enum(SCHEDULES_ACTIONS).describe('The operation to perform.'),
        name: z.string().optional().describe('Schedule name (create).'),
        prompt: z
          .string()
          .optional()
          .describe('The message the schedule sends the agent each run (create).'),
        agent_id: z
          .string()
          .optional()
          .describe('Durable agent id to run (create); must start with "agent_".'),
        cadence: scheduleCadenceSchema.optional().describe(cadenceDescription),
        timezone: z
          .string()
          .optional()
          .describe('IANA timezone the cadence is evaluated in (create).'),
        schedule_id: z
          .string()
          .optional()
          .describe('Target schedule id (enable/disable/delete/run_now).'),
      }),
    },
  );
}

/**
 * Builds the in-chat schedules tool for the event-driven executor, applying the full
 * capability + permission gate. Returns `null` when the call is not permitted (a
 * hallucinated/undeclared call, the runtime switch off, or a missing SCHEDULES grant),
 * so the executor drops the tool (mirrors `buildInlineMemoryTool`).
 */
export async function buildSchedulesTool({
  req,
  agent,
  userId,
  getRoleByName,
  service,
  db,
  fetch: fetchImpl,
  selfUrl,
}: CreateSchedulesToolParams & {
  agent: SchedulesAgent;
  getRoleByName: GetRoleByName;
}): Promise<DynamicStructuredTool | null> {
  if (!agentHasSchedulesTool(agent)) {
    return null;
  }
  const allowed = await isSchedulesToolAllowed({ req, getRoleByName });
  if (!allowed) {
    return null;
  }
  return createSchedulesTool({ userId, req, service, db, fetch: fetchImpl, selfUrl });
}

/**
 * The run-level availability flag threaded into `initializeAgent` for the schedules
 * definition gate: the `interface.schedules` runtime switch on AND the SCHEDULES
 * role grant. Mirrors `resolveMemoryAvailability`.
 */
export async function resolveSchedulesAvailability({
  config,
  user,
  getRoleByName,
}: {
  config: { interfaceConfig?: { schedules?: unknown } };
  user: IUser;
  getRoleByName: GetRoleByName;
}): Promise<boolean> {
  if (!isSchedulesRuntimeEnabled(config?.interfaceConfig?.schedules)) {
    return false;
  }
  try {
    return await checkAccess({
      user,
      permissionType: PermissionTypes.SCHEDULES,
      permissions: [Permissions.USE, Permissions.CREATE],
      getRoleByName,
    });
  } catch (error) {
    logger.error('[schedules] Schedules availability check failed', getSafeErrorMetadata(error));
    return false;
  }
}

/** Re-exported so callers can type the marker without importing the enum twice. */
export { Tools, AgentCapabilities };
