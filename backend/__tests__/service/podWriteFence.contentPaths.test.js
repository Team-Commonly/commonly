/**
 * F718: every path that writes a person's content into a pod refuses the
 * write before it lands while the pod is being deleted
 * (services/podWriteFence). Each test writes once into an open pod, which
 * lands, then once into the same pod while it is closing, which is refused
 * with 409 `pod_closing` and leaves nothing behind, not even for a moment.
 * The ordering against the delete's final scan, and a join opening the pod
 * again, are proved for messages and posts in accountDeletionSoloPods.test.js.
 */
process.env.PG_HOST = '';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'pod-write-fence-content-paths';

jest.mock('../../services/taskEventService', () => ({
  ...jest.requireActual('../../services/taskEventService'),
  notifyPodAgents: jest.fn().mockResolvedValue(undefined),
}));

const express = require('express');
const request = require('supertest');
const {
  setupMongoDb, closeMongoDb, clearMongoDb, generateTestToken,
} = require('../utils/testUtils');

const User = require('../../models/User');
const Pod = require('../../models/Pod');
const Post = require('../../models/Post');
const File = require('../../models/File');
const PodAsset = require('../../models/PodAsset');
const PodAssetService = require('../../services/podAssetService');
const Task = require('../../models/Task');
const Announcement = require('../../models/Announcement');
const ExternalLink = require('../../models/ExternalLink');
const { getObjectStore } = require('../../services/objectStore');
const { persistExternalPosts } = require('../../services/externalFeedService');
const { refuseIfPodClosed, POD_CLOSING_TTL_MS } = require('../../services/podWriteFence');

const app = express();
app.use(express.json());
app.use('/api/posts', require('../../routes/posts'));
app.use('/api/uploads', require('../../routes/uploads'));
app.use('/api/skills', require('../../routes/skills'));
app.use('/api/pods', require('../../routes/pods'));
app.use('/api/v1/tasks', require('../../routes/tasksApi'));
app.use('/api/v1', require('../../routes/contextApi'));

let seq = 0;
const person = () => {
  seq += 1;
  return User.create({
    username: `writer-${seq}`, email: `writer-${seq}@example.test`, password: 'Password123!', verified: true,
  });
};
const as = (user) => ({ Authorization: `Bearer ${generateTestToken(user._id)}` });
const teamPod = async () => {
  const owner = await person();
  const pod = await Pod.create({
    name: `Fenced ${seq}`, type: 'chat', createdBy: owner._id, members: [owner._id],
  });
  return { owner, pod };
};
// The delete found the pod solo and closed it, at the version it read.
const closing = async (pod, ago = 0) => {
  const { __v: version } = await Pod.findById(pod._id).select('__v').lean();
  await Pod.updateOne({ _id: pod._id }, {
    $set: {
      soloCheck: {
        personId: 'deleting', at: new Date(), version, closing: new Date(Date.now() - ago), closingToken: 'closing-now',
      },
    },
  }, { timestamps: false });
};
const refused = (res) => {
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('pod_closing');
};

beforeAll(setupMongoDb);
afterAll(closeMongoDb);
afterEach(async () => {
  jest.restoreAllMocks();
  await clearMongoDb();
});

describe('a content write into a pod being deleted is refused before it lands (F718)', () => {
  // Only a real id reaches the fence's query: an operator object would match
  // the open pod below and let the write in.
  test.each([
    ['an operator object', { $ne: null }],
    ['an object holding an id', 'wrapped'],
    ['a string that is not an id', 'not-a-pod-id'],
    ['nothing', null],
  ])('a pod id that is %s is refused as gone', async (_, given) => {
    const { pod } = await teamPod();
    const podId = given === 'wrapped' ? { _id: pod._id } : given;
    const exists = jest.spyOn(Pod, 'exists');

    await expect(refuseIfPodClosed(podId)).rejects.toMatchObject({ status: 404, code: 'pod_gone' });
    expect(exists).not.toHaveBeenCalled();
    await expect(refuseIfPodClosed(pod._id)).resolves.toBeUndefined();
    await expect(refuseIfPodClosed(String(pod._id))).resolves.toBeUndefined();
  });

  test('a closed pod opens again when its version moves on or its flag outlives its time', async () => {
    const { pod } = await teamPod();
    const closed = { status: 409, code: 'pod_closing' };
    await closing(pod);
    await expect(refuseIfPodClosed(pod._id)).rejects.toMatchObject(closed);

    // Every way into a pod bumps its version, so a join opens it in the same write.
    await Pod.updateOne({ _id: pod._id }, { $inc: { __v: 1 } });
    await expect(refuseIfPodClosed(pod._id)).resolves.toBeUndefined();

    await closing(pod, POD_CLOSING_TTL_MS - 60_000);
    await expect(refuseIfPodClosed(pod._id)).rejects.toMatchObject(closed);
    await closing(pod, POD_CLOSING_TTL_MS + 60_000);
    await expect(refuseIfPodClosed(pod._id)).resolves.toBeUndefined();

    await Pod.deleteOne({ _id: pod._id });
    await expect(refuseIfPodClosed(pod._id)).rejects.toMatchObject({ status: 404, code: 'pod_gone' });
  });

  test('a post', async () => {
    const { owner, pod } = await teamPod();
    const post = (content) => request(app).post('/api/posts').set(as(owner)).send({ content, podId: String(pod._id) });
    expect((await post('open')).status).toBe(201);

    await closing(pod);
    refused(await post('closing'));

    expect((await Post.find({ podId: pod._id }).lean()).map((p) => p.content)).toEqual(['open']);
  });

  test('a comment', async () => {
    const { owner, pod } = await teamPod();
    const thread = await Post.create({ userId: owner._id, content: 'thread', podId: pod._id });
    const comment = (text) => request(app).post(`/api/posts/${thread._id}/comments`).set(as(owner)).send({ text });
    expect((await comment('open')).status).toBe(201);

    await closing(pod);
    refused(await comment('closing'));

    expect((await Post.findById(thread._id).lean()).comments.map((c) => c.text)).toEqual(['open']);
  });

  test('an upload, bytes and record', async () => {
    const { owner, pod } = await teamPod();
    const store = getObjectStore();
    const put = jest.spyOn(store, 'put');
    const upload = (name) => request(app).post('/api/uploads').set(as(owner))
      .field('podId', String(pod._id)).attach('image', Buffer.from(name), `${name}.png`);
    expect((await upload('open')).status).toBe(200);

    await closing(pod);
    refused(await upload('closing'));

    const files = await File.find({ podId: pod._id }).lean();
    expect(files.map((f) => f.originalName)).toEqual(['open.png']);
    // The refused one never stored its bytes.
    expect(put).toHaveBeenCalledTimes(1);
  });

  test('a skill import, new or over one already there', async () => {
    const { owner, pod } = await teamPod();
    const other = await person();
    await Pod.updateOne({ _id: pod._id }, { $push: { members: other._id } });
    const skill = (who, name, content) => request(app).post('/api/skills/import').set(as(who))
      .send({ podId: String(pod._id), name, content });
    expect((await skill(owner, 'deploys', '# Deploys\nfirst')).status).toBe(201);

    await closing(pod);
    // Refused before the upsert, not upserted and taken back.
    const upsert = jest.spyOn(PodAsset, 'findOneAndUpdate');
    refused(await skill(other, 'reviews', '# Reviews'));
    refused(await skill(other, 'deploys', '# Deploys\nrewritten'));
    expect(upsert).not.toHaveBeenCalled();
    upsert.mockRestore();

    const assets = await PodAsset.find({ podId: pod._id, type: 'skill' }).lean();
    expect(assets).toHaveLength(1);
    expect(assets[0].content).toBe('# Deploys\nfirst');
    expect(String(assets[0].createdBy)).toBe(String(owner._id));
  });

  test('a skill archive', async () => {
    const { owner, pod } = await teamPod();
    const other = await person();
    await Pod.updateOne({ _id: pod._id }, { $push: { members: other._id } });
    for (const name of ['deploys', 'reviews']) {
      // eslint-disable-next-line no-await-in-loop
      expect((await request(app).post('/api/skills/import').set(as(owner))
        .send({ podId: String(pod._id), name, content: `# ${name}` })).status).toBe(201);
    }
    const archive = (who, name) => request(app).delete(`/api/skills/pods/${pod._id}/imported`)
      .query({ name, scope: 'pod' }).set(as(who));
    expect((await archive(other, 'deploys')).status).toBe(200);

    await closing(pod);
    // Refused before the update: neither the status nor the writers change.
    const update = jest.spyOn(PodAsset, 'findOneAndUpdate');
    refused(await archive(other, 'reviews'));
    expect(update).not.toHaveBeenCalled();
    update.mockRestore();

    const named = (name) => PodAsset.findOne({
      podId: pod._id, type: 'skill', 'metadata.skillKey': PodAssetService.buildScopedSkillKey({ name, scope: 'pod' }),
    }).lean();
    expect((await named('deploys')).status).toBe('archived');
    const reviews = await named('reviews');
    expect(reviews.status).toBe('active');
    expect((reviews.writers || []).map(String)).not.toContain(String(other._id));
  });

  test('an announcement', async () => {
    const { owner, pod } = await teamPod();
    const announce = (title) => request(app).post('/api/pods/announcement').set(as(owner))
      .send({ podId: String(pod._id), title, content: 'body' });
    expect((await announce('open')).status).toBe(201);

    await closing(pod);
    refused(await announce('closing'));

    expect((await Announcement.find({ podId: pod._id }).lean()).map((a) => a.title)).toEqual(['open']);
    expect((await Pod.findById(pod._id).lean()).announcements).toHaveLength(1);
  });

  test('a link', async () => {
    const { owner, pod } = await teamPod();
    const link = (name) => request(app).post('/api/pods/external-link').set(as(owner))
      .send({ podId: String(pod._id), name, url: `https://example.com/${name}` });
    expect((await link('open')).status).toBe(201);

    await closing(pod);
    refused(await link('closing'));

    expect((await ExternalLink.find({ podId: pod._id }).lean()).map((l) => l.name)).toEqual(['open']);
    expect((await Pod.findById(pod._id).lean()).externalLinks).toHaveLength(1);
  });

  test('pod memory, new or over what was there', async () => {
    const { owner, pod } = await teamPod();
    const write = (target, content) => request(app).post(`/api/v1/memory/${pod._id}`).set(as(owner))
      .send({ target, content });
    expect((await write('memory', 'first')).status).toBe(200);

    await closing(pod);
    refused(await write('memory', 'rewritten'));
    refused(await write('daily', 'a new log'));
    refused(await write('skill', 'a new skill'));

    const assets = await PodAsset.find({ podId: pod._id }).lean();
    expect(assets.map((a) => [a.type, a.content])).toEqual([['memory', 'first']]);
  });

  test('posts mirrored from an external feed', async () => {
    const { owner, pod } = await teamPod();
    const integration = { _id: owner._id, podId: pod._id, type: 'x', createdBy: owner._id, config: {} };
    const mirror = (externalId) => persistExternalPosts({
      integration, messages: [{ externalId, content: `post ${externalId}`, attachments: [], metadata: {} }],
    });
    expect(await mirror('1')).toEqual({ created: 1 });

    await closing(pod);
    // The sync fails, so the feed's seen state stays where it was.
    await expect(mirror('2')).rejects.toMatchObject({ code: 'pod_closing' });

    expect((await Post.find({ podId: pod._id }).lean()).map((p) => p.content)).toEqual(['post 1']);
  });

  describe('a task', () => {
    const api = (pod, rest = '') => `/api/v1/tasks/${pod._id}${rest}`;
    const authored = async (pod, user) => (await Task.find({ podId: pod._id }).lean())
      .flatMap((task) => task.updates.filter((u) => String(u.authorId) === String(user._id)).map((u) => u.text));

    test('created', async () => {
      const { owner, pod } = await teamPod();
      const create = (title) => request(app).post(api(pod)).set(as(owner)).send({ title });
      expect((await create('open')).status).toBe(201);

      await closing(pod);
      refused(await create('closing'));

      expect((await Task.find({ podId: pod._id }).lean()).map((t) => t.title)).toEqual(['open']);
    });

    test('a note, a claim, a change and a completion are each refused, and the row stays as it was', async () => {
      const { owner, pod } = await teamPod();
      const { body } = await request(app).post(api(pod)).set(as(owner)).send({ title: 'ship it' });
      const row = (rest) => api(pod, `/${body.task.taskId}${rest}`);
      expect((await request(app).post(row('/updates')).set(as(owner)).send({ text: 'open note' })).status)
        .toBe(200);
      const before = await authored(pod, owner);
      const stored = () => Task.findOne({ podId: pod._id }).select('-__v').lean();
      const rowBefore = await stored();

      await closing(pod);
      refused(await request(app).post(row('/updates')).set(as(owner)).send({ text: 'closing note' }));
      refused(await request(app).post(row('/claim')).set(as(owner)).send({}));
      refused(await request(app).patch(row('')).set(as(owner)).send({ priority: 'P0' }));
      refused(await request(app).patch(row('')).set(as(owner)).send({ status: 'in_progress' }));
      refused(await request(app).post(row('/complete')).set(as(owner)).send({}));

      expect(await authored(pod, owner)).toEqual(before);
      expect(await stored()).toEqual(rowBefore);
    });
  });
});
