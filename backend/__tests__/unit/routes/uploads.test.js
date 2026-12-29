// ADR-002 Phase 1 — GET route covers both the driver-hit path and the
// legacy File.data fallback for pre-ADR-002 records.

const request = require('supertest');
const express = require('express');
const { Readable } = require('stream');

const mockStore = {
  capabilities: { name: 'mongo', maxObjectBytes: 10 * 1024 * 1024 },
  get: jest.fn(),
  put: jest.fn(),
  delete: jest.fn(),
};

jest.mock('../../../services/objectStore', () => ({
  getObjectStore: () => mockStore,
  __resetObjectStoreForTests: jest.fn(),
}));

jest.mock('../../../models/File', () => ({
  findByFileName: jest.fn(),
  exists: jest.fn(async () => null),
}));

jest.mock('jsonwebtoken', () => ({ verify: jest.fn() }));

jest.mock('../../../middleware/auth', () => (req, res, next) => next());

const mockCanReadAttachment = jest.fn();
jest.mock('../../../services/attachmentAccess', () => ({
  DEFAULT_TOKEN_TTL_SECONDS: 300,
  canReadAttachment: (...args) => mockCanReadAttachment(...args),
  signAttachmentToken: jest.fn(),
  verifyAttachmentToken: jest.fn(),
}));

const mockAgentRuntimeAuth = jest.fn();
jest.mock('../../../middleware/agentRuntimeAuth', () => (...args) => mockAgentRuntimeAuth(...args));

jest.mock('../../../models/User', () => ({ findById: jest.fn() }));

// Nothing in these routes shells out any more (F405); a spawn would fail here.
const mockSpawn = jest.fn(() => { throw new Error('no process should be spawned'); });
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: (...args) => mockSpawn(...args),
}));

const File = require('../../../models/File');
const User = require('../../../models/User');
const jwt = require('jsonwebtoken');
const routes = require('../../../routes/uploads');

describe('uploads GET /:fileName (ADR-002 Phase 1)', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/uploads', routes);

  beforeEach(() => {
    mockStore.get.mockReset();
    mockStore.put.mockReset();
    mockStore.delete.mockReset();
    File.findByFileName.mockReset();
    mockCanReadAttachment.mockReset();
    mockAgentRuntimeAuth.mockReset().mockImplementation((req, _res, next) => {
      req.agentUser = { _id: 'agent-user' };
      next();
    });
  });

  it('streams bytes from the driver when the key is present', async () => {
    mockStore.get.mockResolvedValue({
      stream: Readable.from(Buffer.from('hello')),
      mime: 'image/png',
      size: 5,
    });

    const res = await request(app)
      .get('/api/uploads/new.png')
      .buffer(true)
      .parse((r, cb) => {
        const chunks = [];
        r.on('data', (c) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(res.headers['content-type']).toMatch(/image\/png/);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.isBuffer(res.body) ? res.body : Buffer.from(res.body)).toEqual(
      Buffer.from('hello'),
    );
    expect(mockStore.get).toHaveBeenCalledWith('new.png');
    // authorizePodFile now consults File.findByFileName to decide whether the
    // file is pod-scoped (requires auth) or public (un-scoped — served as here,
    // since the mock returns no record → no podId → public).
    expect(File.findByFileName).toHaveBeenCalledWith('new.png');
  });

  // TASK-315: the served type comes from the allowlisted extension, never the
  // type the uploading client declared, and the browser may not sniff past it.
  // F406: pod QR codes live in the same store under `qr/<pod>/<rand>.<ext>`.
  // Express decodes %2F in the param, so a slash name must stop here instead of
  // being served as an un-scoped (public) file.
  it.each([
    ['qr%2Faaaaaaaaaaaaaaaaaaaaaaaa%2Fabc.png'],
    ['..%2Fsecret.png'],
    ['a%5Cb.png'],
  ])('a name with a path separator is not served: %s', async (name) => {
    File.findByFileName.mockResolvedValue(null);
    await request(app).get(`/api/uploads/${name}`).expect(404);
    expect(mockStore.get).not.toHaveBeenCalled();
  });

  describe('served headers', () => {
    const fromDriver = (mime) => mockStore.get.mockResolvedValue({
      // '{}' parses as JSON, which supertest does for the json row.
      stream: Readable.from(Buffer.from('{}')), mime, size: 2,
    });

    it.each([
      ['photo.png', 'image/png', 'inline'],
      ['notes.TXT', 'text/plain; charset=utf-8', 'inline'],
      ['readme.md', 'text/plain; charset=utf-8', 'inline'],
      ['rows.csv', 'text/csv; charset=utf-8', 'inline'],
      ['data.json', 'application/json; charset=utf-8', 'inline'],
      ['paper.pdf', 'application/pdf', 'inline'],
      ['shot.webp', 'image/webp', 'inline'],
      ['diagram.svg', 'image/svg+xml', 'attachment'],
      ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'attachment'],
      ['bundle.zip', 'application/zip', 'attachment'],
      ['page.html', 'application/octet-stream', 'attachment'],
      ['noextension', 'application/octet-stream', 'attachment'],
    ])('%s stored as text/html is served as %s, %s, nosniff', async (name, type, disposition) => {
      fromDriver('text/html');
      const res = await request(app).get(`/api/uploads/${name}`).expect(200);
      expect(res.headers['content-type']).toBe(type);
      expect(res.headers['content-disposition']).toBe(disposition);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      // Opened straight from this origin, a file runs with no origin and loads
      // nothing. PDF keeps its viewer, which Chrome refuses under a sandbox.
      if (name === 'paper.pdf') expect(res.headers['content-security-policy']).toBeUndefined();
      else expect(res.headers['content-security-policy']).toMatch(/(^|; )sandbox$/);
    });

    it('a legacy inline record is served by its extension, not its stored type', async () => {
      mockStore.get.mockResolvedValue(null);
      File.findByFileName.mockResolvedValue({ data: Buffer.from('<p>x</p>'), contentType: 'text/html' });
      const res = await request(app).get('/api/uploads/old.txt').expect(200);
      expect(res.headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(res.headers['content-disposition']).toBe('inline');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    });
  });

  // TASK-133 (d): the Bearer branch of authorizePodFile verified the signature and
  // the ACL and never read the row, so a bot user's session read pod-scoped
  // attachments as if it were the person the row was converted from.
  describe('a Bearer session is verified against the live row', () => {
    const sessionRow = (value) => ({ select: () => ({ lean: async () => value }) });

    beforeEach(() => {
      File.findByFileName.mockResolvedValue({ podId: 'pod-1' });
      mockStore.get.mockResolvedValue({
        stream: Readable.from(Buffer.from('bytes')),
        mime: 'text/plain',
        size: 5,
      });
    });

    it('serves a pod-scoped file to a human session', async () => {
      jwt.verify.mockReturnValue({ id: 'human-1' });
      User.findById.mockReturnValue(sessionRow({ banned: false, isBot: false }));
      mockCanReadAttachment.mockResolvedValue(true);

      await request(app)
        .get('/api/uploads/secret.txt')
        .set('Authorization', 'Bearer user-session')
        .expect(200);
    });

    it('refuses an agent session even when the ACL would allow the bot user', async () => {
      jwt.verify.mockReturnValue({ id: 'bot-1' });
      User.findById.mockReturnValue(sessionRow({ banned: false, isBot: true }));
      mockCanReadAttachment.mockResolvedValue(true);

      await request(app)
        .get('/api/uploads/secret.txt')
        .set('Authorization', 'Bearer user-session')
        .expect(403);

      // The row read comes first, so a permissive ACL cannot reach past it.
      expect(mockCanReadAttachment).not.toHaveBeenCalled();
    });

    it('refuses a banned session', async () => {
      jwt.verify.mockReturnValue({ id: 'human-2' });
      User.findById.mockReturnValue(sessionRow({ banned: true, isBot: false }));
      mockCanReadAttachment.mockResolvedValue(true);

      await request(app)
        .get('/api/uploads/secret.txt')
        .set('Authorization', 'Bearer user-session')
        .expect(403);
    });
  });

  it('falls back to legacy File.data when the driver returns null', async () => {
    mockStore.get.mockResolvedValue(null);
    File.findByFileName.mockResolvedValue({
      data: Buffer.from('legacy-bytes'),
      contentType: 'image/jpeg',
    });

    const res = await request(app).get('/api/uploads/legacy.jpg').expect(200);
    expect(res.headers['content-type']).toMatch(/image\/jpeg/);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body.toString()).toBe('legacy-bytes');
    expect(File.findByFileName).toHaveBeenCalledWith('legacy.jpg');
  });

  it('returns 404 when neither driver nor legacy store has the key', async () => {
    mockStore.get.mockResolvedValue(null);
    File.findByFileName.mockResolvedValue(null);
    await request(app).get('/api/uploads/missing').expect(404);
  });

  it('returns 404 when the legacy record exists but has no data (metadata-only)', async () => {
    mockStore.get.mockResolvedValue(null);
    File.findByFileName.mockResolvedValue({ data: Buffer.alloc(0), contentType: 'image/png' });
    await request(app).get('/api/uploads/empty.png').expect(404);
  });

  it('returns 500 when the driver throws', async () => {
    mockStore.get.mockRejectedValue(new Error('boom'));
    await request(app).get('/api/uploads/explode').expect(500);
  });

  it('allows a runtime agent to read a pod attachment when its bot user passes the ACL', async () => {
    File.findByFileName.mockResolvedValue({ podId: 'private-pod' });
    mockCanReadAttachment.mockResolvedValue(true);
    mockStore.get.mockResolvedValue({
      stream: Readable.from(Buffer.from('agent-readable')),
      mime: 'text/plain',
      size: 14,
    });

    const res = await request(app)
      .get('/api/uploads/private.txt')
      .set('Authorization', 'Bearer cm_agent_runtime-token')
      .expect(200);

    expect(res.text).toBe('agent-readable');
    expect(mockAgentRuntimeAuth).toHaveBeenCalledTimes(1);
    expect(mockCanReadAttachment).toHaveBeenCalledWith('private.txt', 'agent-user');
  });

  it('keeps a runtime agent out of a pod attachment when the ACL denies its bot user', async () => {
    File.findByFileName.mockResolvedValue({ podId: 'private-pod' });
    mockCanReadAttachment.mockResolvedValue(false);

    await request(app)
      .get('/api/uploads/private.txt')
      .set('Authorization', 'Bearer cm_agent_runtime-token')
      .expect(403);

    expect(mockCanReadAttachment).toHaveBeenCalledWith('private.txt', 'agent-user');
    expect(mockStore.get).not.toHaveBeenCalled();
  });

  // F405: the deck preview route is retired. Nothing answers it: no storage
  // read and no process, for a private deck or a public one.
  it.each([
    ['a public deck', null],
    ['a private deck', 'private-pod'],
  ])('the PPTX preview path is not routed for %s', async (_label, podId) => {
    File.findByFileName.mockResolvedValue({ podId });
    mockCanReadAttachment.mockResolvedValue(true);
    await request(app).get('/api/uploads/deck.pptx/preview-pptx-html').expect(404);
    expect(mockStore.get).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });
});
