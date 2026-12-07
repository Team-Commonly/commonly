const request = require('supertest');
const express = require('express');
const fs = require('fs');

// F718: the pod write fence reads the real pod model, which this suite mocks;
// its own cases run on real stores (podWriteFence.contentPaths.test.js).
jest.mock('../../../services/podWriteFence', () => ({
  keepWriteIfPodOpen: async () => {},
  PodClosedError: class PodClosedError extends Error {},
}));
jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.user = { id: 'user1' };
  req.userId = 'user1';
  next();
});

const Pod = require('../../../models/Pod');
const ExternalLink = require('../../../models/ExternalLink');

jest.mock('../../../models/Pod');
jest.mock('../../../models/ExternalLink');
jest.mock('fs');

const mockStore = {
  put: jest.fn().mockResolvedValue(undefined),
  get: jest.fn(),
  delete: jest.fn().mockResolvedValue(undefined),
};
jest.mock('../../../services/objectStore', () => ({ getObjectStore: () => mockStore }));

const routes = require('../../../routes/pods');

describe('pods routes - external links', () => {
  let app;
  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      res.sendFile = jest.fn(() => res.status(200).end());
      next();
    });
    app.use('/api/pods', routes);
    jest.clearAllMocks();
  });

  it('creates external link with url', async () => {
    const podSave = jest.fn();
    Pod.findById.mockResolvedValue({
      createdBy: { toString: () => 'user1' },
      members: [{ toString: () => 'user1' }],
      externalLinks: [],
      save: podSave,
    });
    const linkSave = jest.fn();
    ExternalLink.mockImplementation((data) => ({
      ...data,
      _id: 'l1',
      save: linkSave,
    }));

    await request(app)
      .post('/api/pods/external-link')
      .send({
        podId: 'p1',
        name: 'Link',
        type: 'discord',
        url: 'http://x',
      })
      .expect(201);

    expect(ExternalLink).toHaveBeenCalledWith(
      expect.objectContaining({
        podId: 'p1',
        name: 'Link',
        type: 'discord',
        createdBy: 'user1',
      }),
    );
    expect(linkSave).toHaveBeenCalled();
    expect(podSave).toHaveBeenCalled();
  });

  it('member (non-owner) can add a link', async () => {
    const podSave = jest.fn();
    Pod.findById.mockResolvedValue({
      createdBy: { toString: () => 'someone-else' },
      members: [{ toString: () => 'user1' }],
      externalLinks: [],
      save: podSave,
    });
    const linkSave = jest.fn();
    ExternalLink.mockImplementation((data) => ({ ...data, _id: 'l2', save: linkSave }));
    await request(app)
      .post('/api/pods/external-link')
      .send({
        podId: 'p1',
        name: 'n',
        type: 'notion',
        url: 'https://notion.so/foo',
      })
      .expect(201);
    expect(linkSave).toHaveBeenCalled();
  });

  it('auto-detects type when client passes type=auto', async () => {
    const podSave = jest.fn();
    Pod.findById.mockResolvedValue({
      createdBy: { toString: () => 'user1' },
      members: [{ toString: () => 'user1' }],
      externalLinks: [],
      save: podSave,
    });
    const linkSave = jest.fn();
    ExternalLink.mockImplementation((data) => ({ ...data, _id: 'l3', save: linkSave }));
    await request(app)
      .post('/api/pods/external-link')
      .send({ podId: 'p1', type: 'auto', url: 'https://docs.google.com/document/d/abc/edit' })
      .expect(201);
    expect(ExternalLink).toHaveBeenCalledWith(
      expect.objectContaining({ podId: 'p1', type: 'google_doc', createdBy: 'user1' }),
    );
  });

  it.each([
    ['https://notion.so/workspace/page-id', 'notion'],
    ['https://acme.notion.so/page-id', 'notion'],
    ['https://www.figma.com/file/abc/Design', 'figma'],
    ['https://us02web.zoom.us/j/12345', 'zoom'],
    ['https://drive.google.com/file/d/abc/view', 'google_drive'],
    ['https://youtu.be/abc123', 'youtube'],
    ['https://www.loom.com/share/abc', 'loom'],
    ['https://example.com/random', 'other_link'],
  ])('auto-detect maps %s → %s', async (url, expected) => {
    Pod.findById.mockResolvedValue({
      createdBy: { toString: () => 'user1' },
      members: [{ toString: () => 'user1' }],
      externalLinks: [],
      save: jest.fn(),
    });
    ExternalLink.mockImplementation((data) => ({
      ...data,
      _id: 'lx',
      save: jest.fn(),
    }));
    await request(app)
      .post('/api/pods/external-link')
      .send({ podId: 'p1', type: 'auto', url })
      .expect(201);
    expect(ExternalLink).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: expected }),
    );
  });

  it.each([
    // eslint-disable-next-line no-script-url -- intentional: the safe-URL guard must reject this
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'not a url at all',
  ])('rejects unsafe URL %s with 400', async (url) => {
    Pod.findById.mockResolvedValue({
      createdBy: { toString: () => 'user1' },
      members: [{ toString: () => 'user1' }],
      externalLinks: [],
      save: jest.fn(),
    });
    await request(app)
      .post('/api/pods/external-link')
      .send({ podId: 'p1', type: 'other_link', url })
      .expect(400);
  });

  it('detects github PR vs issue vs repo by path', async () => {
    Pod.findById.mockResolvedValue({
      createdBy: { toString: () => 'user1' },
      members: [{ toString: () => 'user1' }],
      externalLinks: [],
      save: jest.fn(),
    });
    const expectGithubKind = async (url, expected) => {
      ExternalLink.mockImplementation((data) => ({
        ...data,
        _id: 'l',
        save: jest.fn(),
      }));
      await request(app)
        .post('/api/pods/external-link')
        .send({ podId: 'p1', type: 'auto', url })
        .expect(201);
      expect(ExternalLink).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: expected }),
      );
    };
    await expectGithubKind('https://github.com/Team-Commonly/commonly/pull/261', 'github_pr');
    await expectGithubKind('https://github.com/Team-Commonly/commonly/issues/45', 'github_issue');
    await expectGithubKind('https://github.com/Team-Commonly/commonly', 'github_repo');
  });

  it('returns 400 when required fields missing', async () => {
    await request(app).post('/api/pods/external-link').send({}).expect(400);
  });

  it('returns 404 when pod not found', async () => {
    Pod.findById.mockResolvedValue(null);
    await request(app)
      .post('/api/pods/external-link')
      .send({
        podId: 'p1',
        name: 'n',
        type: 'discord',
        url: 'https://discord.gg/x',
      })
      .expect(404);
  });

  it('returns 403 when user is neither owner nor member', async () => {
    Pod.findById.mockResolvedValue({
      createdBy: { toString: () => 'other' },
      members: [{ toString: () => 'someone-else' }],
    });
    await request(app)
      .post('/api/pods/external-link')
      .send({
        podId: 'p1',
        name: 'n',
        type: 'discord',
        url: 'https://discord.gg/x',
      })
      .expect(403);
  });

  it('deletes external link successfully', async () => {
    const podSave = jest.fn();
    ExternalLink.findById.mockResolvedValue({
      podId: 'p1',
      qrCodePath: 'code.png',
    });
    Pod.findById.mockResolvedValue({
      createdBy: { toString: () => 'user1' },
      externalLinks: ['0123456789abcdef01234567'],
      save: podSave,
    });
    fs.existsSync.mockReturnValue(true);

    await request(app).delete('/api/pods/external-link/0123456789abcdef01234567').expect(200);

    expect(ExternalLink.findByIdAndDelete).toHaveBeenCalledWith('0123456789abcdef01234567');
    expect(fs.unlinkSync).toHaveBeenCalledWith('code.png');
    expect(podSave).toHaveBeenCalled();
  });

  it('returns 404 when external link missing on delete', async () => {
    ExternalLink.findById.mockResolvedValue(null);
    await request(app).delete('/api/pods/external-link/0123456789abcdef01234567').expect(404);
  });

  it('returns 403 when deleting link as non-owner', async () => {
    ExternalLink.findById.mockResolvedValue({ podId: 'p1' });
    Pod.findById.mockResolvedValue({ createdBy: { toString: () => 'other' } });
    await request(app).delete('/api/pods/external-link/0123456789abcdef01234567').expect(403);
  });

  it('fetches qrcode when user is member', async () => {
    ExternalLink.findById.mockResolvedValue({
      podId: 'p1',
      type: 'wechat',
      qrCodePath: 'code.png',
    });
    Pod.findById.mockResolvedValue({ members: ['user1'] });

    await request(app).get('/api/pods/external-link/0123456789abcdef01234567/qrcode').expect(200);
  });

  it('returns 404 when qrcode not found', async () => {
    ExternalLink.findById.mockResolvedValue(null);
    await request(app).get('/api/pods/external-link/0123456789abcdef01234567/qrcode').expect(404);
  });

  it('returns 403 when user not member for qrcode', async () => {
    ExternalLink.findById.mockResolvedValue({
      podId: 'p1',
      type: 'wechat',
      qrCodePath: 'code.png',
    });
    Pod.findById.mockResolvedValue({ members: [] });
    await request(app).get('/api/pods/external-link/0123456789abcdef01234567/qrcode').expect(403);
  });

  it('fetches external links list', async () => {
    Pod.findById.mockResolvedValue({ members: ['user1'] });
    ExternalLink.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      populate: jest.fn().mockResolvedValue(['l1']),
    });

    const res = await request(app)
      .get('/api/pods/p1/external-links')
      .expect(200);
    expect(res.body).toEqual(['l1']);
  });

  it('returns 404 when pod missing on external links fetch', async () => {
    Pod.findById.mockResolvedValue(null);
    await request(app).get('/api/pods/p1/external-links').expect(404);
  });
});

describe('pods routes - WeChat QR image', () => {
  let app;
  let headerAtSend;
  beforeEach(() => {
    headerAtSend = undefined;
    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      // send() only adds its public default when no header is set, so record
      // what the route had set at the moment it handed the file over.
      res.sendFile = jest.fn(() => {
        headerAtSend = res.getHeader('Cache-Control');
        res.status(200).end();
      });
      next();
    });
    app.use('/api/pods', routes);
    jest.clearAllMocks();
  });

  it('is sent private, no-store', async () => {
    ExternalLink.findById.mockResolvedValue({ type: 'wechat', qrCodePath: '/uploads/qr.png', podId: 'p1' });
    Pod.findById.mockResolvedValue({ members: [{ toString: () => 'user1' }] });
    await request(app).get('/api/pods/external-link/0123456789abcdef01234567/qrcode').expect(200);
    expect(headerAtSend).toBe('private, no-store');
  });
});

// A QR code is served as the image type its stored extension names; a file
// saved before the image list, which kept the client's extension, downloads.
describe('pods routes - external link QR code type', () => {
  let app;
  let sent;
  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      res.sendFile = jest.fn(() => {
        sent = { headers: { ...res.getHeaders() } };
        res.status(200).end();
      });
      next();
    });
    app.use('/api/pods', routes);
    jest.clearAllMocks();
    Pod.findById.mockResolvedValue({ members: [{ toString: () => 'user1' }] });
  });

  it('serves an image inline, typed by its extension, sandboxed and nosniff', async () => {
    ExternalLink.findById.mockResolvedValue({ type: 'wechat', qrCodePath: 'uploads/qrcodes/qrcode-1.png', podId: 'p1' });
    await request(app).get('/api/pods/external-link/0123456789abcdef01234567/qrcode').expect(200);
    expect(sent.headers['content-type']).toBe('image/png');
    expect(sent.headers['content-disposition']).toBe('inline');
    expect(sent.headers['x-content-type-options']).toBe('nosniff');
    expect(sent.headers['content-security-policy']).toMatch(/sandbox/);
  });

  it('downloads an old file whose extension is not an image', async () => {
    ExternalLink.findById.mockResolvedValue({ type: 'wechat', qrCodePath: 'uploads/qrcodes/qrcode-1.html', podId: 'p1' });
    await request(app).get('/api/pods/external-link/0123456789abcdef01234567/qrcode').expect(200);
    expect(sent.headers['content-type']).toBe('application/octet-stream');
    expect(sent.headers['content-disposition']).toBe('attachment');
  });

  it('refuses an SVG declared as an image before anything is stored', async () => {
    const res = await request(app)
      .post('/api/pods/external-link')
      .field('podId', 'p1')
      .field('type', 'wechat')
      .field('name', 'qr')
      .attach('qrCode', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), { filename: 'qr.svg', contentType: 'image/svg+xml' });
    // F596: the upload filter's refusal reached the app's error handler as an
    // unhandled error, so a wrong file type answered 500 and paged Sentry
    // (staging, 2026-11-24). It's the client's mistake: a 400 it can show.
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'qr_code_type', message: 'Only PNG, JPEG, GIF or WebP images are allowed' });
    expect(ExternalLink).not.toHaveBeenCalled();
  });

  it('refuses an image over 2 MB with a 413 before anything is stored', async () => {
    const res = await request(app)
      .post('/api/pods/external-link')
      .field('podId', 'p1')
      .field('type', 'wechat')
      .field('name', 'qr')
      .attach('qrCode', Buffer.alloc(2 * 1024 * 1024 + 1), { filename: 'qr.png', contentType: 'image/png' });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ code: 'qr_code_too_large' });
    expect(ExternalLink).not.toHaveBeenCalled();
    expect(mockStore.put).not.toHaveBeenCalled();
  });

  // A link id that can't be an ObjectId made findById throw a CastError,
  // caught as a 500. Nothing can be stored under such an id: it's a 404.
  // Review checklist rule 65's shapes: a literal route parameter, a word, and
  // a 25-character id one past ObjectId length.
  const MALFORMED_LINK_IDS = [':id', 'not-an-id', '0123456789abcdef012345678'];
  it.each(MALFORMED_LINK_IDS.flatMap((id) => [
    ['get', id, `/api/pods/external-link/${encodeURIComponent(id)}/qrcode`, 'QR code not found'],
    ['delete', id, `/api/pods/external-link/${encodeURIComponent(id)}`, 'External link not found'],
  ]))('answers 404 to %s with the link id %s', async (method, _id, url, message) => {
    const res = await request(app)[method](url).expect(404);
    expect(res.body).toEqual({ message });
    expect(ExternalLink.findById).not.toHaveBeenCalled();
  });

  it('refuses a file under another field name with a 400', async () => {
    const res = await request(app)
      .post('/api/pods/external-link')
      .field('podId', 'p1')
      .field('type', 'wechat')
      .attach('avatar', Buffer.from('png-bytes'), { filename: 'qr.png', contentType: 'image/png' });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'qr_code_upload' });
    expect(ExternalLink).not.toHaveBeenCalled();
  });

  it('refuses a malformed multipart body with a 400', async () => {
    const res = await request(app)
      .post('/api/pods/external-link')
      .set('Content-Type', 'multipart/form-data; boundary=xyz')
      .send('--xyz\r\nContent-Disposition: form-data; name="podId"\r\n\r\np1');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'qr_code_upload' });
    expect(ExternalLink).not.toHaveBeenCalled();
  });
});

// F406: a QR image goes to the ObjectStore under a key with a slash (out of
// reach of GET /api/uploads/:fileName), only after the membership check (F407).
describe('pods routes - external link QR code in the object store', () => {
  const POD = 'a'.repeat(24);
  let app;
  let sent;
  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      res.sendFile = jest.fn(() => res.status(200).end());
      next();
    });
    app.use('/api/pods', routes);
    jest.clearAllMocks();
    sent = null;
  });

  const postQr = () => request(app)
    .post('/api/pods/external-link')
    .field('podId', POD)
    .field('type', 'wechat')
    .field('name', 'qr')
    .attach('qrCode', Buffer.from('png-bytes'), { filename: 'qr.html', contentType: 'image/png' });

  it('stores the image under a qr/<pod>/<random>.png key and records the key', async () => {
    Pod.findById.mockResolvedValue({ members: [{ toString: () => 'user1' }], externalLinks: [], save: jest.fn() });
    let created;
    ExternalLink.mockImplementation((data) => {
      created = { ...data, _id: 'l1', save: jest.fn() };
      return created;
    });
    await postQr().expect(201);
    expect(mockStore.put).toHaveBeenCalledTimes(1);
    const [key, body, mime] = mockStore.put.mock.calls[0];
    expect(key).toMatch(new RegExp(`^qr/${POD}/[0-9a-f]{32}\\.png$`));
    expect(body.toString()).toBe('png-bytes');
    expect(mime).toBe('image/png');
    expect(created.qrCodeKey).toBe(key);
    expect(created.qrCodePath).toBeUndefined();
    expect(fs.createWriteStream).not.toHaveBeenCalled();
  });

  it('stores nothing for a caller outside the pod', async () => {
    Pod.findById.mockResolvedValue({ createdBy: { toString: () => 'other' }, members: [], save: jest.fn() });
    await postQr().expect(403);
    expect(mockStore.put).not.toHaveBeenCalled();
  });

  it('removes the stored image when the link fails to save', async () => {
    Pod.findById.mockResolvedValue({ members: [{ toString: () => 'user1' }], externalLinks: [], save: jest.fn() });
    ExternalLink.mockImplementation((data) => ({ ...data, save: jest.fn().mockRejectedValue(new Error('db')) }));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await postQr().expect(500);
    expect(mockStore.delete).toHaveBeenCalledWith(mockStore.put.mock.calls[0][0]);
    console.error.mockRestore();
  });

  it('serves a stored image from the object store with the served-file headers', async () => {
    const { Readable } = require('stream');
    ExternalLink.findById.mockResolvedValue({ type: 'wechat', qrCodeKey: `qr/${POD}/abc.png`, podId: POD });
    Pod.findById.mockResolvedValue({ members: [{ toString: () => 'user1' }] });
    mockStore.get.mockResolvedValue({ stream: Readable.from(Buffer.from('png-bytes')), mime: 'image/png', size: 9 });
    const res = await request(app).get('/api/pods/external-link/0123456789abcdef01234567/qrcode').expect(200);
    expect(mockStore.get).toHaveBeenCalledWith(`qr/${POD}/abc.png`);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toMatch(/sandbox/);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(Buffer.from(res.body).toString()).toBe('png-bytes');
  });

  it('answers 404 when the stored image is gone', async () => {
    ExternalLink.findById.mockResolvedValue({ type: 'wechat', qrCodeKey: `qr/${POD}/abc.png`, podId: POD });
    Pod.findById.mockResolvedValue({ members: [{ toString: () => 'user1' }] });
    mockStore.get.mockResolvedValue(null);
    await request(app).get('/api/pods/external-link/0123456789abcdef01234567/qrcode').expect(404);
  });

  it('deletes the stored image with the link', async () => {
    ExternalLink.findById.mockResolvedValue({ podId: POD, qrCodeKey: `qr/${POD}/abc.png` });
    Pod.findById.mockResolvedValue({ createdBy: { toString: () => 'user1' }, externalLinks: ['0123456789abcdef01234567'], save: jest.fn() });
    await request(app).delete('/api/pods/external-link/0123456789abcdef01234567').expect(200);
    expect(mockStore.delete).toHaveBeenCalledWith(`qr/${POD}/abc.png`);
  });
});

// CodeRabbit on #4257: auth accepts a token with or without its `Bearer `
// prefix, so the rate-limit key must hash the token auth reads. Hashing the
// raw header gave one credential two buckets on every token-keyed limiter.
describe('pods routes - token-keyed rate limit', () => {
  const LINK = '/api/pods/external-link/0123456789abcdef01234567';
  let app;
  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use('/api/pods', routes);
    jest.clearAllMocks();
    ExternalLink.findById.mockResolvedValue(null);
  });

  it('counts a token with and without its Bearer prefix in one bucket', async () => {
    for (let i = 0; i < 30; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await request(app).delete(LINK).set('Authorization', 'Bearer rl-shared-token').expect(404);
    }
    await request(app).delete(LINK).set('Authorization', 'rl-shared-token').expect(429);
    await request(app).delete(LINK).set('x-auth-token', 'rl-shared-token').expect(429);
    await request(app).delete(LINK).set('Authorization', 'Bearer rl-other-token').expect(404);
  });
});
