/* eslint-disable global-require, import/no-unresolved, import/extensions --
   the requires must follow jest.mock, and this corpus resolves TS through the TS parser */
// Row B (TASK-132): the shared grant selection, and the hosted projection built
// from it.
//
// Two things are being pinned here rather than in the runtime test:
//   - the SELECTION arms (seat target, pod target with current membership,
//     another pod, another seat, outside the audience) — the daemon and a hosted
//     run must agree on every one of them, and this module is now the only place
//     that decides;
//   - the QUERY, because revoke and expiry are enforced there rather than in a
//     stored projection. A selection that read the grant document and filtered
//     in JS would look identical today and drift on the next change.
const mockRoomGrant = { find: jest.fn() };
const mockPod = { find: jest.fn() };
const mockIntegration = { findOne: jest.fn(), findById: jest.fn() };
const mockCallTool = jest.fn();
const OWNER_ID = '507f1f77bcf86cd799439016';
// The owner check's one account read (F664): the fixture owner has an account.
const mockUser = { find: jest.fn(() => ({ select: () => ({ lean: async () => [{ _id: OWNER_ID }] }) })) };

jest.mock('../../../models/RoomGrant', () => ({ __esModule: true, default: mockRoomGrant }));
jest.mock('../../../models/Pod', () => ({ __esModule: true, default: mockPod }));
jest.mock('../../../models/User', () => ({ __esModule: true, default: mockUser }));
jest.mock('../../../models/Integration', () => ({ __esModule: true, default: mockIntegration }));
jest.mock('../../../services/toolBrokerService', () => ({
  ...jest.requireActual('../../../services/toolBrokerService'),
  callTool: (...args) => mockCallTool(...args),
}));

const {
  GRANT_BROKER_TOOL_NAME_PATTERN,
  sanitizeGrantBrokerToolName,
  selectLiveGrantsForIdentities,
  hostedBrokerToolsForRun,
  dispatchHostedBrokerTool,
} = require('../../../services/grantBrokerProjectionService');
const { RoomGrantError } = require('../../../services/roomGrantService');
const { GRANT_BROKER_ID } = require('../../../services/installable/toolInstallables');

const POD_A = '507f1f77bcf86cd799439011';
const POD_B = '507f1f77bcf86cd799439012';
const SEAT = '507f1f77bcf86cd799439013';
const OTHER_SEAT = '507f1f77bcf86cd799439014';

const seatGrant = (overrides = {}) => ({
  grantId: 'grant-seat',
  target: { kind: 'seat', id: SEAT },
  audience: [SEAT],
  tools: ['github.list_issues'],
  writeMode: 'read',
  ...overrides,
});

const podGrant = (overrides = {}) => ({
  grantId: 'grant-pod',
  target: { kind: 'pod', id: POD_A },
  audience: [SEAT],
  tools: ['github.list_issues'],
  writeMode: 'read',
  ...overrides,
});

const grantQuery = (rows, pods = [{ _id: POD_A, members: [SEAT] }]) => {
  mockRoomGrant.find.mockReturnValue({ select: () => ({ lean: async () => rows }) });
  mockPod.find.mockReturnValue({ select: () => ({ lean: async () => pods }) });
};

beforeEach(() => {
  jest.clearAllMocks();
  grantQuery([]);
});

describe('selectLiveGrantsForIdentities', () => {
  test('the revoke and expiry filters stay in the query, not in a stored projection', async () => {
    grantQuery([]);
    await selectLiveGrantsForIdentities({ identityIds: [SEAT], podIds: [POD_A] });

    expect(mockRoomGrant.find).toHaveBeenCalledWith({
      brokerId: GRANT_BROKER_ID,
      revokedAt: null,
      expiresAt: { $gt: expect.any(Date) },
      audience: { $in: [SEAT] },
    });
  });

  test('a seat-targeted grant reaches the seat it names, and only that seat', async () => {
    grantQuery([
      seatGrant(),
      seatGrant({ grantId: 'grant-other-seat', target: { kind: 'seat', id: OTHER_SEAT } }),
    ]);
    const map = await selectLiveGrantsForIdentities({ identityIds: [SEAT], podIds: [POD_A] });
    expect(map.get(SEAT).map((g) => g.grantId)).toEqual(['grant-seat']);
  });

  test('a pod-targeted grant needs CURRENT membership, not just the mint-time audience', async () => {
    grantQuery([podGrant()], [{ _id: POD_A, members: [SEAT] }]);
    const member = await selectLiveGrantsForIdentities({ identityIds: [SEAT], podIds: [POD_A] });
    expect(member.get(SEAT).map((g) => g.grantId)).toEqual(['grant-pod']);

    // Same grant, same audience, seat no longer in the pod: nothing.
    grantQuery([podGrant()], [{ _id: POD_A, members: [OTHER_SEAT] }]);
    const left = await selectLiveGrantsForIdentities({ identityIds: [SEAT], podIds: [POD_A] });
    expect(left.has(SEAT)).toBe(false);
  });

  test('a grant targeting another pod is never projected, even from an audience member', async () => {
    grantQuery([podGrant({ target: { kind: 'pod', id: POD_B } })]);
    const map = await selectLiveGrantsForIdentities({ identityIds: [SEAT], podIds: [POD_A] });
    expect(map.size).toBe(0);
  });

  test('a seat outside the grant audience is excluded before any target check', async () => {
    grantQuery([seatGrant({ audience: [OTHER_SEAT] })]);
    const map = await selectLiveGrantsForIdentities({ identityIds: [SEAT], podIds: [POD_A] });
    expect(map.size).toBe(0);
  });

  test('seats with nothing live are absent from the map, not mapped to an empty list', async () => {
    grantQuery([seatGrant()]);
    const map = await selectLiveGrantsForIdentities({
      identityIds: [SEAT, OTHER_SEAT],
      podIds: [POD_A],
    });
    expect(map.has(SEAT)).toBe(true);
    expect(map.has(OTHER_SEAT)).toBe(false);
  });
});

describe('hostedBrokerToolsForRun', () => {
  test('offers the read tools the grant names, under function-name-safe names', async () => {
    grantQuery([seatGrant({
      tools: ['github.list_issues', 'github.get_issue', 'github.create_issue'],
    })]);
    const { tools, dispatch } = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A });

    expect(tools.map((tool) => tool.function.name)).toEqual(['github_list_issues', 'github_get_issue']);
    expect(dispatch.get('github_list_issues')).toEqual({ grantId: 'grant-seat', tool: 'github.list_issues' });
    expect(tools[0].function.parameters).toBe(
      jest.requireActual('../../../services/toolBrokerService').TOOL_DEFINITIONS['github.list_issues'].inputSchema,
    );
    // The dot the broker uses is not a legal function name — that is the whole
    // reason the exposure is renamed rather than passed through.
    expect(GRANT_BROKER_TOOL_NAME_PATTERN.test('github.list_issues')).toBe(false);
    expect(sanitizeGrantBrokerToolName('github.list_issues')).toBe('github_list_issues');
  });

  // F92: a Limited-Use connector's data may reach only the platform's no-training
  // model. The projection offers its tools only when the run says it is on that
  // model; by default (no flag) they stay out, so a new caller fails closed.
  test('a Limited-Use connector (Calendar) is offered only to a run on the no-training model', async () => {
    const calendar = () => grantQuery([seatGrant({ tools: ['google-calendar.list_events', 'github.list_issues'] })]);
    calendar();
    const closed = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A });
    expect(closed.tools.map((tool) => tool.function.name)).toEqual(['github_list_issues']);
    expect(closed.dispatch.has('google-calendar_list_events')).toBe(false);

    calendar();
    const open = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A, limitedUse: true });
    expect(open.tools.map((tool) => tool.function.name)).toEqual(['github_list_issues', 'google-calendar_list_events']);
    expect(closed.limitedUse).toBe(false);
    expect(open.limitedUse).toBe(true);

    // The run's dispatch tells the broker it may run the Limited-Use tool.
    mockCallTool.mockResolvedValueOnce({ callId: 'c', outcome: 'ok', result: {} });
    await dispatchHostedBrokerTool({ projection: open, name: 'google-calendar_list_events', args: {}, agentUserId: SEAT });
    expect(mockCallTool).toHaveBeenLastCalledWith(expect.objectContaining({
      tool: 'google-calendar.list_events', hostedTurn: true, limitedUse: true,
    }));
  });

  test('a write tool is not offered even when the grant would allow it (reads only, v1)', async () => {
    grantQuery([seatGrant({
      writeMode: 'write',
      tools: ['github.list_issues', 'github.create_issue', 'github.merge_pull_request'],
    })]);
    const { tools, dispatch } = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A });
    expect(tools.map((tool) => tool.function.name)).toEqual(['github_list_issues']);
    expect(dispatch.has('github_create_issue')).toBe(false);
  });

  describe('the writes a write-with-confirm grant parks (F215)', () => {
    const names = async () => (await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A }))
      .tools.map((tool) => tool.function.name);

    test('a catalogue write is offered under its function name, on the grant that names it', async () => {
      grantQuery([podGrant({
        writeMode: 'write-with-confirm', tools: ['sentry.find_organizations', 'sentry.update_issue'],
      })]);
      const { tools, dispatch } = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A });
      expect(tools.map((tool) => tool.function.name))
        .toEqual(['sentry_find_organizations', 'sentry_update_issue']);
      expect(dispatch.get('sentry_update_issue')).toEqual({ grantId: 'grant-pod', tool: 'sentry.update_issue' });
    });

    test('a write the grant does not name stays out', async () => {
      grantQuery([podGrant({ writeMode: 'write-with-confirm', tools: ['sentry.find_organizations'] })]);
      expect(await names()).toEqual(['sentry_find_organizations']);
    });

    test.each(['read', 'write'])('a %s grant is offered no write', async (writeMode) => {
      grantQuery([podGrant({ writeMode, tools: ['sentry.find_organizations', 'sentry.update_issue'] })]);
      expect(await names()).toEqual(['sentry_find_organizations']);
    });

    test('the PR writes need prWrite, and push_branch is never offered', async () => {
      process.env.SEAT_GITHUB_PUSH_ENABLED = 'true';
      grantQuery([podGrant({
        writeMode: 'write-with-confirm',
        tools: ['github.create_pull_request', 'github.commit_files', 'github.push_branch'],
      })]);
      expect(await names()).toEqual([]);
      delete process.env.SEAT_GITHUB_PUSH_ENABLED;
    });

    test('a prWrite grant holds the PR writes and no other write', async () => {
      grantQuery([podGrant({
        writeMode: 'write-with-confirm', prWrite: true,
        tools: ['github.create_pull_request', 'github.merge_pull_request'],
      })]);
      expect(await names()).toEqual(['github_create_pull_request']);
    });

    test('a grant that names a BYO seat is offered no write', async () => {
      grantQuery([podGrant({
        writeMode: 'write-with-confirm', byoConsent: { by: 'owner' }, tools: ['sentry.update_issue'],
      })]);
      expect(await names()).toEqual([]);
    });

    test('an issue write stays off a Connect row, and its other writes are still offered', async () => {
      mockIntegration.findOne.mockResolvedValue(null);
      mockIntegration.findById.mockResolvedValue({
        _id: 'row-1', type: 'github-app', status: 'connected', createdBy: OWNER_ID, createdAt: new Date(0),
        config: { installationId: 'inst-1', owner: 'o', repo: 'r', app: 'connect' },
      });
      process.env.GITHUB_CONNECT_APP_ID = '1';
      process.env.GITHUB_CONNECT_APP_PRIVATE_KEY = 'test-only';
      grantQuery([podGrant({
        writeMode: 'write-with-confirm', connectionId: '507f1f77bcf86cd799439015', ownerId: OWNER_ID,
        createdAt: new Date(1000),
        tools: ['github.create_issue', 'github.comment_on_issue', 'github.comment_on_pull_request'],
        // The owner is in the pod: a pod grant whose owner is not is never offered (F664).
      })], [{ _id: POD_A, members: [SEAT, OWNER_ID] }]);
      expect(await names()).toEqual(['github_comment_on_pull_request']);
      delete process.env.GITHUB_CONNECT_APP_ID;
      delete process.env.GITHUB_CONNECT_APP_PRIVATE_KEY;
    });

    test('a connection that will not resolve drops the issue writes rather than offer a dead tool', async () => {
      mockIntegration.findOne.mockResolvedValue(null);
      mockIntegration.findById.mockResolvedValue(null);
      grantQuery([podGrant({
        writeMode: 'write-with-confirm', connectionId: '507f1f77bcf86cd799439015',
        tools: ['github.create_issue'],
      })]);
      expect(await names()).toEqual([]);
    });
  });

  test('the grant tools list is the boundary: an unlisted read tool stays unoffered', async () => {
    grantQuery([seatGrant({ tools: ['github.get_pull_request'] })]);
    const { tools } = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A });
    expect(tools.map((tool) => tool.function.name)).toEqual(['github_get_pull_request']);
  });

  test('two live grants covering one tool expose it once, from the same grant every time', async () => {
    grantQuery([
      seatGrant({ grantId: 'grant-z', tools: ['github.list_issues'] }),
      seatGrant({ grantId: 'grant-a', tools: ['github.list_issues'] }),
    ]);
    const { tools, dispatch } = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A });
    expect(tools.map((tool) => tool.function.name)).toEqual(['github_list_issues']);
    expect(dispatch.get('github_list_issues').grantId).toBe('grant-a');
  });

  test('no live grant means no broker tools, and no map to dispatch into', async () => {
    grantQuery([]);
    const { tools, dispatch } = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A });
    expect(tools).toEqual([]);
    expect(dispatch.size).toBe(0);
  });
});

describe('dispatchHostedBrokerTool', () => {
  const projection = {
    tools: [],
    dispatch: new Map([['github_list_issues', { grantId: 'grant-seat', tool: 'github.list_issues' }]]),
  };

  test('a name that is not a broker tool falls through to the runtime', async () => {
    const call = await dispatchHostedBrokerTool({
      projection,
      name: 'commonly_read_context',
      args: {},
      agentUserId: SEAT,
    });
    expect(call).toBeNull();
    expect(mockCallTool).not.toHaveBeenCalled();
  });

  test('the mapped grant and tool are used, so a forged id in the arguments decides nothing', async () => {
    mockCallTool.mockResolvedValue({ callId: 'tool_call_1', result: [{ number: 7 }], outcome: 'ok' });
    const call = await dispatchHostedBrokerTool({
      projection,
      name: 'github_list_issues',
      // Pod content is untrusted: both ids here are attacker-chosen and neither
      // is consulted — the agent identity comes from the run, the grant from the
      // projection.
      args: { grantId: 'grant-someone-else', agentUserId: OTHER_SEAT, state: 'open' },
      agentUserId: SEAT,
      agentName: 'kai',
      instanceId: 'default',
      noOutboundRelay: true,
      runId: 'aaaaaaaaaaaaaaaaaaaaa111',
      runPodId: POD_A,
    });

    expect(mockCallTool).toHaveBeenCalledWith({
      grantId: 'grant-seat',
      agentUserId: SEAT,
      agentName: 'kai',
      instanceId: 'default',
      // Set only here: a hosted turn has no shell, web or file tools to confine,
      // so the seat-confinement refusal does not apply to it (Wren, TASK-175).
      hostedTurn: true,
      // F92: this projection was not built for the no-training model.
      limitedUse: false,
      noOutboundRelay: true,
      runId: 'aaaaaaaaaaaaaaaaaaaaa111',
      runPodId: POD_A,
      tool: 'github.list_issues',
      args: { grantId: 'grant-someone-else', agentUserId: OTHER_SEAT, state: 'open' },
    });
    expect(call).toEqual({ content: [{ number: 7 }], callId: 'tool_call_1', outcome: 'ok' });
  });

  test('an in-band provider failure preserves the result and failed outcome for native runs', async () => {
    const providerResult = {
      isError: true,
      content: [{ type: 'text', text: 'provider refused this call' }],
    };
    mockCallTool.mockResolvedValue({
      callId: 'tool_call_failed', result: providerResult, outcome: 'failed',
    });

    const call = await dispatchHostedBrokerTool({
      projection,
      name: 'github_list_issues',
      args: {},
      agentUserId: SEAT,
    });

    expect(call).toEqual({
      content: providerResult,
      callId: 'tool_call_failed',
      outcome: 'failed',
    });
  });

  test('a refusal carries the broker row id and the same payload shape MCP sends', async () => {
    const refusal = new RoomGrantError(
      'grant_revoked',
      'grant is revoked',
      403,
      { recorded: true, callId: 'tool_call_refused' },
    );
    mockCallTool.mockRejectedValue(refusal);
    const call = await dispatchHostedBrokerTool({
      projection,
      name: 'github_list_issues',
      args: {},
      agentUserId: SEAT,
    });
    expect(call).toEqual({
      content: {
        error: 'grant_revoked',
        message: 'grant is revoked',
        details: { recorded: true, callId: 'tool_call_refused' },
      },
      callId: 'tool_call_refused',
      outcome: 'refused',
    });
  });

  test('an approval park is reported as pending_approval, not as a failure', async () => {
    mockCallTool.mockRejectedValue(Object.assign(new Error('tool call requires approval'), {
      code: 'approval_required',
      details: { approvalId: 'approval-9', callId: 'tool_call_parked', recorded: true },
    }));
    const call = await dispatchHostedBrokerTool({
      projection,
      name: 'github_list_issues',
      args: {},
      agentUserId: SEAT,
    });
    expect(call).toEqual({
      content: {
        status: 'pending_approval',
        approvalId: 'approval-9',
        // TASK-783: the agent is told it waits, and how the decision reaches it.
        message: expect.stringContaining('approval.resolved'),
      },
      callId: 'tool_call_parked',
      outcome: 'pending_approval',
    });
  });

  test('an unexpected throw is a failure, not a refusal', async () => {
    mockCallTool.mockRejectedValue(new Error('socket hang up'));
    const call = await dispatchHostedBrokerTool({
      projection,
      name: 'github_list_issues',
      args: {},
      agentUserId: SEAT,
    });
    expect(call.outcome).toBe('failed');
    expect(call.content.error).toBe('broker_error');
    expect(call.callId).toBeUndefined();
  });
});

// F658: on a hosted run a person started, a grant that person gave this agent
// supplies a tool they both cover, and every call names them. Only this run's
// own candidates are ever ordered: a grant the person gave another agent, or one
// for another pod, is not one of them, so it can't be borrowed.
describe('the person who asked (F658)', () => {
  const ASKER = '507f1f77bcf86cd799439017';
  const bothHaveAccounts = () => mockUser.find.mockReturnValueOnce({
    select: () => ({ lean: async () => [{ _id: OWNER_ID }, { _id: ASKER }] }),
  });
  const membersWithAsker = [{ _id: POD_A, members: [SEAT, OWNER_ID, ASKER] }, { _id: POD_B, members: [SEAT, ASKER] }];
  const ownersGrant = podGrant({ grantId: 'grant-a-owner', ownerId: OWNER_ID });
  const askersGrant = podGrant({ grantId: 'grant-z-asker', ownerId: ASKER });

  test("the asker's own grant to this agent in this pod supplies the tool, ahead of the first by id", async () => {
    grantQuery([ownersGrant, askersGrant], membersWithAsker);
    bothHaveAccounts();
    const { dispatch } = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A, askerUserId: ASKER });
    expect(dispatch.get('github_list_issues').grantId).toBe('grant-z-asker');
  });

  test('with no asker, or an asker who gave no grant, the order stays by grant id', async () => {
    grantQuery([ownersGrant, askersGrant], membersWithAsker);
    bothHaveAccounts();
    const unasked = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A, askerUserId: null });
    expect(unasked.dispatch.get('github_list_issues').grantId).toBe('grant-a-owner');

    grantQuery([ownersGrant], membersWithAsker);
    const { dispatch } = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A, askerUserId: ASKER });
    expect(dispatch.get('github_list_issues').grantId).toBe('grant-a-owner');
  });

  test('a grant the asker gave their own other agent, or gave for another pod, is never borrowed', async () => {
    // The query is by audience, so a stub returning every row is the worst
    // case: the selection itself must drop both of the asker's grants.
    grantQuery([
      ownersGrant,
      seatGrant({
        grantId: 'grant-0-asker-other-agent',
        ownerId: ASKER,
        target: { kind: 'seat', id: OTHER_SEAT },
        audience: [OTHER_SEAT],
      }),
      podGrant({ grantId: 'grant-1-asker-other-pod', ownerId: ASKER, target: { kind: 'pod', id: POD_B } }),
    ], membersWithAsker);
    bothHaveAccounts();
    const { dispatch } = await hostedBrokerToolsForRun({ identityId: SEAT, podId: POD_A, askerUserId: ASKER });
    expect(dispatch.get('github_list_issues').grantId).toBe('grant-a-owner');
  });

  test('the dispatch hands the asker to the broker, and a run no person started hands none', async () => {
    mockCallTool.mockResolvedValue({ callId: 'tool_call_1', result: [], outcome: 'ok' });
    const projection = {
      tools: [],
      dispatch: new Map([['github_list_issues', { grantId: 'grant-a-owner', tool: 'github.list_issues' }]]),
    };
    await dispatchHostedBrokerTool({
      projection, name: 'github_list_issues', args: {}, agentUserId: SEAT, onBehalfOfUserId: ASKER,
    });
    expect(mockCallTool.mock.calls[0][0]).toMatchObject({ grantId: 'grant-a-owner', onBehalfOfUserId: ASKER });

    await dispatchHostedBrokerTool({
      projection, name: 'github_list_issues', args: {}, agentUserId: SEAT, onBehalfOfUserId: null,
    });
    expect(mockCallTool.mock.calls[1][0]).not.toHaveProperty('onBehalfOfUserId');
  });
});
