/**
 * Query-parameter coercion at the task list boundary.
 *
 * Express's extended query parser is the whole problem: `?assignee[$ne]=x`
 * arrives as an OBJECT and `?status=a&status=b` as an ARRAY. Destructured
 * straight out of req.query, the first reached Mongo as an operator and the
 * second turned `status.includes(',')` into Array.includes — a predicate that
 * still reads like a substring test while meaning something else.
 *
 * These assert on the QUERY OBJECT the list's $match hands Mongo (since F761
 * the list reads through Task.aggregate, which trims its history), rather than
 * on the response, because the response cannot distinguish "operator rejected" from
 * "operator ran and matched everything" — an unfiltered list returns every
 * pod task either way, which is exactly why this was invisible.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../../../middleware/auth', () => jest.fn((req, res, next) => {
  req.userId = 'u1';
  req.user = { id: 'u1', _id: 'u1' };
  next();
}));
jest.mock('../../../middleware/agentRuntimeAuth', () => jest.fn((req, res, next) => { req.agentUser = { _id: 'u1' }; next(); }));

jest.mock('../../../models/Pod', () => ({
  findById: jest.fn(() => ({
    lean: jest.fn().mockResolvedValue({ type: 'chat', members: [{ toString: () => 'u1' }] }),
  })),
}));

const mockAggregate = jest.fn();
jest.mock('../../../models/Task', () => ({
  aggregate: (...args) => mockAggregate(...args),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));

jest.mock('../../../models/User', () => ({
  findById: jest.fn(() => ({
    select: jest.fn(() => ({ lean: jest.fn().mockResolvedValue({ username: 'alice' }) })),
  })),
}));

jest.mock('../../../services/taskAssigneeService', () => ({
  ...jest.requireActual('../../../services/taskAssigneeService'),
  canonicalAssignee: async (_podId, typed) => typed,
}));

const tasksApiRoutes = require('../../../routes/tasksApi');

const POD = '69b7ddff0ce64c9648365fc4';

describe('GET /api/v1/tasks/:podId — query coercion at the boundary', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    mockAggregate.mockResolvedValue([]);
    app = express();
    app.use(express.json());
    app.use('/api/v1/tasks', tasksApiRoutes);
  });

  test('task reads accept the alternate runtime header without human auth', async () => {
    const agentAuth = require('../../../middleware/agentRuntimeAuth');
    const humanAuth = require('../../../middleware/auth');
    const res = await request(app).get(`/api/v1/tasks/${POD}`).set('x-commonly-agent-token', 'cm_agent_valid');
    expect(res.status).toBe(200);
    expect(agentAuth).toHaveBeenCalledTimes(1);
    expect(humanAuth).not.toHaveBeenCalled();
  });

  test('an alternate runtime token keeps one write budget while x-auth-token rotates', async () => {
    for (let i = 0; i < 20; i += 1) {
      const response = await request(app).post(`/api/v1/tasks/${POD}`)
        .set('x-commonly-agent-token', 'cm_agent_budget').set('x-auth-token', `unrelated-${i}`).send({});
      expect(response.status).toBe(400); // Missing title, after the real limiter/auth chain.
    }
    const refused = await request(app).post(`/api/v1/tasks/${POD}`)
      .set('x-commonly-agent-token', 'cm_agent_budget').set('x-auth-token', 'another-unused-header').send({});
    expect(refused.status).toBe(429);
    const control = await request(app).post(`/api/v1/tasks/${POD}`)
      .set('x-commonly-agent-token', 'cm_agent_other_budget').set('x-auth-token', 'unrelated-0').send({});
    expect(control.status).toBe(400);
  });

  // Domain guard, by the rule these tests are an instance of: every assertion
  // below is negative-form (`not.toHaveProperty`), and a negative passes on a
  // subject that does not exist. Asserting the query is well-formed FIRST means
  // "the key is absent" can only mean the coercion dropped it — never that the
  // handler bailed, that the $match ran with undefined, or that the shape changed
  // underneath. Positive-form assertions need no such guard: `toBe('nova')`
  // fails honestly on undefined.
  const queryPassedToMongo = () => {
    const q = mockAggregate.mock.calls[0][0][0].$match;
    expect(q).toHaveProperty('podId');
    return q;
  };

  test('an operator object in assignee never reaches the query', async () => {
    const res = await request(app).get(`/api/v1/tasks/${POD}?assignee[$ne]=nova`);
    expect(res.status).toBe(200);
    expect(queryPassedToMongo()).not.toHaveProperty('assignee');
  });

  test('an operator object in status never reaches the query', async () => {
    const res = await request(app).get(`/api/v1/tasks/${POD}?status[$ne]=done`);
    expect(res.status).toBe(200);
    expect(queryPassedToMongo()).not.toHaveProperty('status');
  });

  test('a repeated status param is an array, and is dropped rather than misread', async () => {
    const res = await request(app).get(`/api/v1/tasks/${POD}?status=pending&status=claimed`);
    expect(res.status).toBe(200);
    expect(queryPassedToMongo()).not.toHaveProperty('status');
  });

  test('claimable only fires on the exact string, so an array cannot force it', async () => {
    await request(app).get(`/api/v1/tasks/${POD}?claimable[]=true`);
    expect(queryPassedToMongo()).not.toHaveProperty('$or');
    jest.clearAllMocks();
    mockAggregate.mockResolvedValue([]);
    await request(app).get(`/api/v1/tasks/${POD}?claimable=true`);
    expect(queryPassedToMongo()).toHaveProperty('$or');
  });

  test('legitimate string filters still work, comma list included', async () => {
    await request(app).get(`/api/v1/tasks/${POD}?assignee=nova&status=pending,claimed`);
    const q = queryPassedToMongo();
    expect(q.assignee).toBe('nova');
    expect(q.status).toEqual({ $in: ['pending', 'claimed'] });
  });
});
