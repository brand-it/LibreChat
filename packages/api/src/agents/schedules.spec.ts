import { Types } from 'mongoose';
import { Tools, PermissionTypes } from 'librechat-data-provider';
import type { ISchedule, IAgent, IUser, IScheduleRun } from '@librechat/data-schemas';
import type { LCToolRegistry } from '@librechat/agents';
import type { ServerRequest } from '~/types';
import {
  SCHEDULES_TOOL_NAME,
  SCHEDULES_ACTIONS,
  getSchedulesToolDefinitions,
  registerSchedulesTools,
  agentHasSchedulesTool,
  isSchedulesRuntimeEnabled,
  isSchedulesToolAllowed,
  createSchedulesTool,
  buildSchedulesTool,
  resolveSchedulesAvailability,
  scheduleSummary,
  resolveSelfBaseUrl,
} from './schedules';

jest.mock('~/middleware/access', () => ({
  checkAccess: jest.fn(),
}));
jest.mock('~/utils', () => ({
  getSafeErrorMetadata: (error: unknown) => ({
    type: 'Error',
    message: error instanceof Error ? error.message : String(error),
  }),
}));
jest.mock('~/utils/common', () => ({
  isEnabled: jest.fn(() => false),
}));

const { checkAccess } = jest.requireMock('~/middleware/access') as {
  checkAccess: jest.Mock;
};
const { isEnabled } = jest.requireMock('~/utils/common') as { isEnabled: jest.Mock };

beforeEach(() => {
  jest.resetAllMocks();
});

function makeReq(
  overrides: Omit<Partial<ServerRequest>, 'config'> & {
    config?: { interfaceConfig?: { schedules?: unknown } };
  } = {},
): ServerRequest {
  return {
    user: { id: 'user-1', role: 'ADMIN', tenantId: undefined },
    socket: { localAddress: '::1', localPort: 3080 },
    config: { interfaceConfig: { schedules: { use: true, create: true } } },
    ...overrides,
  } as unknown as ServerRequest;
}

function makeUser(overrides: Partial<IUser> = {}): IUser {
  return {
    _id: new Types.ObjectId(),
    id: 'user-1',
    username: 'brandt',
    email: 'brandt@example.com',
    provider: 'email',
    role: 'ADMIN',
    createdAt: new Date(),
    updatedAt: new Date(),
    emailVerified: true,
    ...overrides,
  } as unknown as IUser;
}

function makeSchedule(overrides: Partial<ISchedule> = {}): ISchedule {
  return {
    id: 'agent_sch_1',
    user: 'user-1',
    name: 'Morning',
    prompt: 'Good morning',
    agent_id: 'agent_wO8H3Jbl6VXaBV2HSWq_1',
    cadence: { frequency: 'daily', hour: 7, minute: 0 },
    timezone: 'America/New_York',
    target: 'new',
    enabled: true,
    ...overrides,
  } as unknown as ISchedule;
}

function makeDeps({
  selfUrl = 'http://[::1]:3080',
  schedule,
  user,
}: {
  selfUrl?: string;
  schedule?: ISchedule | null;
  user?: IUser | null;
} = {}) {
  const service = {
    getLimits: jest.fn().mockResolvedValue({ enabled: true }),
    fireScheduleNow: jest.fn().mockResolvedValue({ fired: true }),
    deleteScheduleForOwner: jest.fn().mockResolvedValue('deleted'),
  };
  const db = {
    getScheduleById: jest.fn().mockResolvedValue(schedule ?? makeSchedule()),
    getSchedulesByUser: jest
      .fn()
      .mockResolvedValue([makeSchedule(), makeSchedule({ id: 'agent_sch_2', name: 'Evening' })]),
    getAgents: jest.fn().mockResolvedValue([
      { id: 'agent_wO8H3Jbl6VXaBV2HSWq_1', name: 'Morning Bot' },
      { id: 'agent_other', name: 'Other' },
      { id: 'ephemeral_xyz', name: 'Ephemeral' },
    ] as unknown as IAgent[]),
    getUserById: jest.fn().mockResolvedValue(user ?? makeUser()),
    generateToken: jest.fn().mockResolvedValue('minted-jwt'),
    listScheduleRunHistory: jest.fn().mockResolvedValue([
      {
        scheduleId: 'agent_sch_1',
        scheduledFor: new Date('2026-12-10T07:00:00Z'),
        status: 'success',
        durationMs: 4200,
        conversationId: 'convo-1',
      },
      {
        scheduleId: 'agent_sch_1',
        scheduledFor: new Date('2026-12-09T07:00:00Z'),
        status: 'error',
      },
    ] as unknown as IScheduleRun[]),
  };
  return { service, db, selfUrl };
}

/** A fake fetch that records calls and returns a canned JSON body/status. */
function fakeFetch(body: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = jest.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init: init as RequestInit });
    return {
      status,
      ok: status >= 200 && status < 300,
      text: async () => (body == null ? '' : JSON.stringify(body)),
    };
  });
  return { fn, calls };
}

describe('getSchedulesToolDefinitions', () => {
  it('returns a single tool named "schedules" with the action enum and required "action"', () => {
    const defs = getSchedulesToolDefinitions();
    expect(defs).toHaveLength(1);
    const def = defs[0];
    expect(def.name).toBe(SCHEDULES_TOOL_NAME);
    expect(def.name).toBe('schedules');
    const params = def.parameters as {
      type: string;
      required: string[];
      properties: Record<string, { enum?: string[] }>;
    };
    expect(params.type).toBe('object');
    expect(params.required).toEqual(['action']);
    expect(params.properties.action.enum).toEqual([...SCHEDULES_ACTIONS]);
    expect(SCHEDULES_ACTIONS).toEqual([
      'list',
      'create',
      'enable',
      'disable',
      'delete',
      'run_now',
      'list_agents',
      'list_runs',
    ]);
  });
});

describe('registerSchedulesTools', () => {
  it('registers the tool idempotently into the registry and definitions', () => {
    const toolRegistry = new Map() as unknown as LCToolRegistry;
    const first = registerSchedulesTools({ toolRegistry, toolDefinitions: [] });
    expect(first.registered).toEqual(['schedules']);
    expect(first.toolDefinitions).toHaveLength(1);
    expect(toolRegistry.has('schedules')).toBe(true);

    // Second call with the same registry/defs is a no-op.
    const second = registerSchedulesTools({
      toolRegistry,
      toolDefinitions: first.toolDefinitions,
    });
    expect(second.registered).toEqual([]);
    expect(second.toolDefinitions).toHaveLength(1);
  });
});

describe('agentHasSchedulesTool', () => {
  it('honors the explicit flag over the raw marker', () => {
    expect(agentHasSchedulesTool({ schedulesToolsRegistered: true })).toBe(true);
    expect(agentHasSchedulesTool({ schedulesToolsRegistered: false, tools: ['schedules'] })).toBe(
      false,
    );
    expect(agentHasSchedulesTool({ tools: [Tools.schedules] })).toBe(true);
    expect(agentHasSchedulesTool({ tools: ['memory'] })).toBe(false);
    expect(agentHasSchedulesTool(null)).toBe(false);
  });
});

describe('isSchedulesRuntimeEnabled', () => {
  it('mirrors the getLimits enabled-predicate across the config shapes', () => {
    expect(isSchedulesRuntimeEnabled(undefined)).toBe(false);
    expect(isSchedulesRuntimeEnabled(null)).toBe(false);
    expect(isSchedulesRuntimeEnabled(false)).toBe(false);
    expect(isSchedulesRuntimeEnabled(true)).toBe(true);
    expect(isSchedulesRuntimeEnabled({ use: true })).toBe(true);
    expect(isSchedulesRuntimeEnabled({ use: false })).toBe(false);
    expect(isSchedulesRuntimeEnabled({ use: true, create: true })).toBe(true);
  });

  it('treats the SCHEDULES_DISABLED env kill switch as a global stop', () => {
    (isEnabled as jest.Mock).mockReturnValue(true);
    expect(isSchedulesRuntimeEnabled(true)).toBe(false);
    (isEnabled as jest.Mock).mockReturnValue(false);
  });
});

describe('isSchedulesToolAllowed', () => {
  it('is false when the runtime switch is off, regardless of the role grant', async () => {
    (checkAccess as jest.Mock).mockResolvedValue(true);
    const req = makeReq({ config: { interfaceConfig: { schedules: false } } });
    await expect(isSchedulesToolAllowed({ req, getRoleByName: jest.fn() })).resolves.toBe(false);
    expect(checkAccess).not.toHaveBeenCalled();
  });

  it('is false when there is no user', async () => {
    const req = makeReq({ user: undefined });
    await expect(isSchedulesToolAllowed({ req, getRoleByName: jest.fn() })).resolves.toBe(false);
  });

  it('delegates to the SCHEDULES:USE+CREATE role grant when the switch is on', async () => {
    (checkAccess as jest.Mock).mockResolvedValue(true);
    const req = makeReq();
    await expect(isSchedulesToolAllowed({ req, getRoleByName: jest.fn() })).resolves.toBe(true);
    expect(checkAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        permissionType: PermissionTypes.SCHEDULES,
        permissions: expect.arrayContaining(['USE', 'CREATE']),
      }),
    );
  });

  it('fails closed when the permission check throws', async () => {
    (checkAccess as jest.Mock).mockRejectedValue(new Error('role read failed'));
    const req = makeReq();
    await expect(isSchedulesToolAllowed({ req, getRoleByName: jest.fn() })).resolves.toBe(false);
  });
});

describe('resolveSelfBaseUrl', () => {
  const ORIGINAL = process.env.AGENT_TRIGGERS_SELF_URL;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.AGENT_TRIGGERS_SELF_URL;
    else process.env.AGENT_TRIGGERS_SELF_URL = ORIGINAL;
  });

  it('prefers the AGENT_TRIGGERS_SELF_URL override', () => {
    process.env.AGENT_TRIGGERS_SELF_URL = 'http://10.0.0.5:3080/';
    expect(resolveSelfBaseUrl(makeReq())).toBe('http://10.0.0.5:3080');
  });

  it('derives the loopback origin from the request socket', () => {
    delete process.env.AGENT_TRIGGERS_SELF_URL;
    expect(resolveSelfBaseUrl(makeReq())).toBe('http://[::1]:3080');
  });

  it('falls back to the configured bind when no socket is available', () => {
    delete process.env.AGENT_TRIGGERS_SELF_URL;
    expect(resolveSelfBaseUrl(undefined)).toBe('http://localhost:3080');
  });
});

describe('scheduleSummary', () => {
  it('surfaces mcpConsentRequired and the disabled reason', () => {
    const summary = scheduleSummary(
      makeSchedule({
        mcpConsentRequired: true,
        enabled: false,
        disabledReason: 'mcp_reauth_required',
      }),
    );
    expect(summary).toMatchObject({
      id: 'agent_sch_1',
      enabled: false,
      disabledReason: 'mcp_reauth_required',
      mcpConsentRequired: true,
      hasMCPConsent: false,
    });
  });

  it('surfaces lastRun when present and null when absent', () => {
    const withLast = scheduleSummary(
      makeSchedule({
        lastRun: {
          status: 'success',
          firedAt: new Date('2026-12-10T07:00:00Z'),
          conversationId: 'convo-1',
        },
      }),
    );
    expect(withLast.lastRun).toEqual({
      status: 'success',
      firedAt: '2026-12-10T07:00:00.000Z',
      conversationId: 'convo-1',
    });
    const without = scheduleSummary(makeSchedule());
    expect(without.lastRun).toBeNull();
  });
});

describe('createSchedulesTool', () => {
  it("list returns the user's schedules as compact summaries", async () => {
    const deps = makeDeps();
    const tool = createSchedulesTool({ userId: 'user-1', req: makeReq(), ...deps });
    const result = JSON.parse(await tool.invoke({ action: 'list' }));
    expect(deps.db.getSchedulesByUser).toHaveBeenCalledWith('user-1');
    expect(result.ok).toBe(true);
    expect(result.schedules).toHaveLength(2);
    expect(result.schedules[0]).toMatchObject({
      id: 'agent_sch_1',
      name: 'Morning',
      agent_id: 'agent_wO8H3Jbl6VXaBV2HSWq_1',
      enabled: true,
    });
  });

  it("list_runs returns the owner's recent run history, bounded and shaped", async () => {
    const deps = makeDeps();
    const tool = createSchedulesTool({ userId: 'user-1', req: makeReq(), ...deps });
    const result = JSON.parse(await tool.invoke({ action: 'list_runs' }));
    expect(deps.db.listScheduleRunHistory).toHaveBeenCalledWith('user-1', { limit: 20 });
    expect(result.ok).toBe(true);
    expect(result.runs).toHaveLength(2);
    expect(result.runs[0]).toEqual({
      scheduleId: 'agent_sch_1',
      scheduledFor: '2026-12-10T07:00:00.000Z',
      status: 'success',
      durationMs: 4200,
      conversationId: 'convo-1',
    });
    // A run without durationMs/conversationId omits those keys.
    expect(result.runs[1]).toEqual({
      scheduleId: 'agent_sch_1',
      scheduledFor: '2026-12-09T07:00:00.000Z',
      status: 'error',
    });
  });

  it('list_agents returns only durable agent_* ids', async () => {
    const deps = makeDeps();
    const tool = createSchedulesTool({ userId: 'user-1', req: makeReq(), ...deps });
    const result = JSON.parse(await tool.invoke({ action: 'list_agents' }));
    expect(deps.db.getAgents).toHaveBeenCalledWith({ user: 'user-1' }, { id: 1, name: 1 });
    expect(result.ok).toBe(true);
    expect(result.agents.map((a: { id: string }) => a.id)).toEqual([
      'agent_wO8H3Jbl6VXaBV2HSWq_1',
      'agent_other',
    ]);
  });

  it('create mints a clientRequestId and a user JWT, then POSTs to /api/schedules', async () => {
    const created = makeSchedule({ id: 'agent_sch_new' });
    const fetchMock = fakeFetch(created);
    const deps = makeDeps({ schedule: created });
    const tool = createSchedulesTool({
      userId: 'user-1',
      req: makeReq(),
      ...deps,
      fetch: fetchMock.fn,
    });
    const result = JSON.parse(
      await tool.invoke({
        action: 'create',
        name: 'Morning',
        prompt: 'Good morning',
        agent_id: 'agent_wO8H3Jbl6VXaBV2HSWq_1',
        cadence: { frequency: 'daily', hour: 7, minute: 0 },
        timezone: 'America/New_York',
      }),
    );

    expect(deps.db.getUserById).toHaveBeenCalledWith('user-1');
    expect(deps.db.generateToken).toHaveBeenCalledWith(expect.objectContaining({ id: 'user-1' }));
    expect(fetchMock.calls).toHaveLength(1);
    const { url, init } = fetchMock.calls[0];
    expect(url).toBe('http://[::1]:3080/api/schedules');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual(expect.objectContaining({ Authorization: 'Bearer minted-jwt' }));
    const body = JSON.parse(init.body as string);
    expect(body.name).toBe('Morning');
    expect(body.agent_id).toBe('agent_wO8H3Jbl6VXaBV2HSWq_1');
    expect(body.clientRequestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(result.ok).toBe(true);
    expect(result.created.id).toBe('agent_sch_new');
  });

  it('create mints a fresh clientRequestId on every call', async () => {
    const created = makeSchedule({ id: 'agent_sch_new' });
    const fetchMock = fakeFetch(created);
    const deps = makeDeps();
    const tool = createSchedulesTool({
      userId: 'user-1',
      req: makeReq(),
      ...deps,
      fetch: fetchMock.fn,
    });
    const args = {
      action: 'create',
      name: 'Morning',
      prompt: 'x',
      agent_id: 'agent_wO8H3Jbl6VXaBV2HSWq_1',
      cadence: { frequency: 'daily', hour: 7, minute: 0 },
      timezone: 'UTC',
    };
    await tool.invoke(args);
    await tool.invoke(args);
    const ids = fetchMock.calls.map((c) => JSON.parse(c.init.body as string).clientRequestId);
    expect(new Set(ids).size).toBe(2);
  });

  it('create rejects a non-durable agent_id before any HTTP call', async () => {
    const fetchMock = fakeFetch(makeSchedule());
    const deps = makeDeps();
    const tool = createSchedulesTool({
      userId: 'user-1',
      req: makeReq(),
      ...deps,
      fetch: fetchMock.fn,
    });
    const result = JSON.parse(
      await tool.invoke({
        action: 'create',
        name: 'Morning',
        prompt: 'x',
        agent_id: 'ephemeral_xyz',
        cadence: { frequency: 'daily', hour: 7, minute: 0 },
        timezone: 'UTC',
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/agent_.*list_agents/);
    expect(fetchMock.calls).toHaveLength(0);
  });

  it('create surfaces the handler error body when the loopback write fails', async () => {
    const fetchMock = fakeFetch({ error: 'Agent not found or not accessible' }, 400);
    const deps = makeDeps();
    const tool = createSchedulesTool({
      userId: 'user-1',
      req: makeReq(),
      ...deps,
      fetch: fetchMock.fn,
    });
    const result = JSON.parse(
      await tool.invoke({
        action: 'create',
        name: 'Morning',
        prompt: 'x',
        agent_id: 'agent_missing',
        cadence: { frequency: 'daily', hour: 7, minute: 0 },
        timezone: 'UTC',
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/400.*Agent not found or not accessible/);
  });

  it('create surfaces mcpConsentRequired when the re-read schedule needs owner consent', async () => {
    const created = makeSchedule({ id: 'agent_sch_new' });
    const fetchMock = fakeFetch(created);
    const deps = makeDeps({
      schedule: makeSchedule({ id: 'agent_sch_new', mcpConsentRequired: true }),
    });
    const tool = createSchedulesTool({
      userId: 'user-1',
      req: makeReq(),
      ...deps,
      fetch: fetchMock.fn,
    });
    const result = JSON.parse(
      await tool.invoke({
        action: 'create',
        name: 'Morning',
        prompt: 'x',
        agent_id: 'agent_wO8H3Jbl6VXaBV2HSWq_1',
        cadence: { frequency: 'daily', hour: 7, minute: 0 },
        timezone: 'UTC',
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.mcpConsentRequired).toBe(true);
    expect(result.created.mcpConsentRequired).toBe(true);
  });

  it('enable/disable PATCH /api/schedules/:id with the right enabled flag', async () => {
    const updated = makeSchedule({ id: 'agent_sch_1', enabled: false });
    const fetchMock = fakeFetch(updated);
    const deps = makeDeps();
    const tool = createSchedulesTool({
      userId: 'user-1',
      req: makeReq(),
      ...deps,
      fetch: fetchMock.fn,
    });
    await tool.invoke({ action: 'disable', schedule_id: 'agent_sch_1' });
    await tool.invoke({ action: 'enable', schedule_id: 'agent_sch_1' });
    expect(fetchMock.calls).toHaveLength(2);
    expect(fetchMock.calls[0].url).toBe('http://[::1]:3080/api/schedules/agent_sch_1');
    expect(JSON.parse(fetchMock.calls[0].init.body as string)).toEqual({ enabled: false });
    expect(JSON.parse(fetchMock.calls[1].init.body as string)).toEqual({ enabled: true });
  });

  it('delete calls deleteScheduleForOwner and reports the outcome', async () => {
    const deps = makeDeps();
    const tool = createSchedulesTool({ userId: 'user-1', req: makeReq(), ...deps });
    const result = JSON.parse(await tool.invoke({ action: 'delete', schedule_id: 'agent_sch_1' }));
    expect(deps.service.deleteScheduleForOwner).toHaveBeenCalledWith('agent_sch_1', 'user-1');
    expect(result.ok).toBe(true);
    expect(result.deleted).toBe(true);
    expect(result.result).toBe('deleted');
  });

  it('delete reports ok:false when the schedule is not found or unconfirmed', async () => {
    const deps = makeDeps();
    deps.service.deleteScheduleForOwner = jest.fn().mockResolvedValue('not_found');
    const tool = createSchedulesTool({ userId: 'user-1', req: makeReq(), ...deps });
    const result = JSON.parse(await tool.invoke({ action: 'delete', schedule_id: 'missing' }));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not found/);
    expect(result.result).toBe('not_found');
  });

  it('run_now reads the schedule, resolves limits, and fires it in-process', async () => {
    const deps = makeDeps();
    deps.service.fireScheduleNow = jest
      .fn()
      .mockResolvedValue({ fired: true, conversationId: 'convo_123' });
    const tool = createSchedulesTool({ userId: 'user-1', req: makeReq(), ...deps });
    const result = JSON.parse(await tool.invoke({ action: 'run_now', schedule_id: 'agent_sch_1' }));
    expect(deps.db.getScheduleById).toHaveBeenCalledWith('agent_sch_1', 'user-1');
    expect(deps.service.getLimits).toHaveBeenCalled();
    expect(deps.service.fireScheduleNow).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'agent_sch_1' }),
      expect.objectContaining({ enabled: true }),
    );
    expect(result.ok).toBe(true);
    expect(result.fired).toBe(true);
    expect(result.conversationId).toBe('convo_123');
  });

  it('run_now refuses when the deployment has scheduled chats disabled', async () => {
    const deps = makeDeps();
    deps.service.getLimits = jest.fn().mockResolvedValue({ enabled: false });
    const tool = createSchedulesTool({ userId: 'user-1', req: makeReq(), ...deps });
    const result = JSON.parse(await tool.invoke({ action: 'run_now', schedule_id: 'agent_sch_1' }));
    expect(result.ok).toBe(false);
    expect(deps.service.fireScheduleNow).not.toHaveBeenCalled();
  });

  it('reports a clean error when the user cannot be resolved for a loopback write', async () => {
    const fetchMock = fakeFetch(makeSchedule());
    const deps = makeDeps();
    deps.db.getUserById = jest.fn().mockResolvedValue(null);
    const tool = createSchedulesTool({
      userId: 'user-1',
      req: makeReq(),
      ...deps,
      fetch: fetchMock.fn,
    });
    const result = JSON.parse(
      await tool.invoke({
        action: 'enable',
        schedule_id: 'agent_sch_1',
      }),
    );
    expect(result.ok).toBe(false);
    expect(fetchMock.calls).toHaveLength(0);
  });

  it('never throws: an unexpected dependency failure becomes a tool error string', async () => {
    const deps = makeDeps();
    deps.db.getSchedulesByUser = jest.fn().mockRejectedValue(new Error('db down'));
    const tool = createSchedulesTool({ userId: 'user-1', req: makeReq(), ...deps });
    const result = JSON.parse(await tool.invoke({ action: 'list' }));
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/schedules tool error/);
  });
});

describe('buildSchedulesTool', () => {
  it('returns null when the agent does not carry the schedules marker', async () => {
    const deps = makeDeps();
    const tool = await buildSchedulesTool({
      req: makeReq(),
      agent: { tools: ['memory'] },
      userId: 'user-1',
      getRoleByName: jest.fn(),
      ...deps,
    });
    expect(tool).toBeNull();
  });

  it('returns null when the role grant is denied', async () => {
    (checkAccess as jest.Mock).mockResolvedValue(false);
    const deps = makeDeps();
    const tool = await buildSchedulesTool({
      req: makeReq(),
      agent: { tools: [Tools.schedules] },
      userId: 'user-1',
      getRoleByName: jest.fn(),
      ...deps,
    });
    expect(tool).toBeNull();
  });

  it('builds the tool when the agent opts in and the grant is allowed', async () => {
    (checkAccess as jest.Mock).mockResolvedValue(true);
    const deps = makeDeps();
    const tool = await buildSchedulesTool({
      req: makeReq(),
      agent: { tools: [Tools.schedules] },
      userId: 'user-1',
      getRoleByName: jest.fn(),
      ...deps,
    });
    expect(tool).not.toBeNull();
    const result = JSON.parse(await tool!.invoke({ action: 'list' }));
    expect(result.ok).toBe(true);
  });
});

describe('resolveSchedulesAvailability', () => {
  it('is false when the runtime switch is off', async () => {
    (checkAccess as jest.Mock).mockResolvedValue(true);
    await expect(
      resolveSchedulesAvailability({
        config: { interfaceConfig: { schedules: false } },
        user: { id: 'user-1', role: 'ADMIN' } as IUser,
        getRoleByName: jest.fn(),
      }),
    ).resolves.toBe(false);
    expect(checkAccess).not.toHaveBeenCalled();
  });

  it('is the SCHEDULES:USE+CREATE grant when the switch is on', async () => {
    (checkAccess as jest.Mock).mockResolvedValue(true);
    await expect(
      resolveSchedulesAvailability({
        config: { interfaceConfig: { schedules: { use: true, create: true } } },
        user: { id: 'user-1', role: 'ADMIN' } as IUser,
        getRoleByName: jest.fn(),
      }),
    ).resolves.toBe(true);
  });
});
