/**
 * F775: a pod stored without `publicRead` or `communityListed` (pods made
 * before those fields existed) runs through the app's real exposure paths:
 * the public-read gate a non-member hits (GET /api/showcase/:podId) and the
 * Community listing queries (COMMUNITY_LISTING_QUERY, communityDiscoverQuery).
 * Notes are allowed exactly when neither path reaches the pod, so if the app
 * ever starts treating a missing field as exposed, this fails.
 */
const request = require('supertest');
const express = require('express');
const User = require('../../models/User');
const Pod = require('../../models/Pod');
const showcaseRoutes = require('../../routes/showcase');
const { COMMUNITY_LISTING_QUERY, communityDiscoverQuery } = require('../../services/podListing');
const { podLocalNotesAllowed, confirmedPrivate } = require('../../services/agentMemoryScope');
const { setupMongoDb, closeMongoDb, clearMongoDb } = require('../utils/testUtils');

describe('memory notes vs the app\'s exposure paths, fields missing', () => {
  let app;
  let owner;
  let stranger;

  beforeAll(async () => {
    await setupMongoDb();
    app = express();
    app.use(express.json());
    app.use('/api/showcase', showcaseRoutes);
  });
  afterAll(async () => { await closeMongoDb(); });
  beforeEach(async () => {
    await clearMongoDb();
    owner = await User.create({ username: 'mf-owner', email: 'mf-owner@test.com', password: 'Password123!' });
    stranger = await User.create({ username: 'mf-stranger', email: 'mf-stranger@test.com', password: 'Password123!' });
  });

  // Store a pod, then strip the named fields from the raw document, the way a
  // pod made before the field existed looks in the collection.
  const storePod = async (fields, unset = []) => {
    const pod = await Pod.create({
      name: 'legacy pod', type: 'team', createdBy: owner._id, members: [owner._id], ...fields,
    });
    if (unset.length) {
      await Pod.collection.updateOne({ _id: pod._id }, { $unset: Object.fromEntries(unset.map((f) => [f, ''])) });
    }
    return pod._id;
  };

  const reachable = async (podId) => {
    const showcase = await request(app).get(`/api/showcase/${podId}`);
    const listed = await Pod.countDocuments({ _id: podId, ...COMMUNITY_LISTING_QUERY });
    const discover = await Pod.countDocuments({ _id: podId, ...communityDiscoverQuery({ callerId: stranger._id }) });
    return { publicRead: showcase.status === 200, listed: listed > 0 || discover > 0 };
  };

  it.each([
    ['both fields missing', {}, ['publicRead', 'communityListed', 'joinPolicy']],
    ['publicRead missing, unlisted', { communityListed: false }, ['publicRead']],
    ['communityListed missing, not public', { publicRead: false }, ['communityListed']],
    ['publicRead missing, communityListed true', { communityListed: true }, ['publicRead']],
    ['communityListed missing, publicRead true', { publicRead: true }, ['communityListed']],
    ['both true', { publicRead: true, communityListed: true }, []],
  ])('%s: notes allowed exactly when no exposure path reaches it', async (_label, fields, unset) => {
    const podId = await storePod(fields, unset);
    const raw = await Pod.collection.findOne({ _id: podId });
    for (const field of unset) expect(raw).not.toHaveProperty(field);

    const exposure = await reachable(podId);
    const lean = await Pod.findById(podId).lean();
    expect(podLocalNotesAllowed(lean)).toBe(!exposure.publicRead && !exposure.listed);
    // A missing field also fails the confirmed-private test, whatever the gates say.
    if (unset.length) expect(confirmedPrivate(lean)).toBe(false);
  });

  it('the pod with every field missing is reachable by neither path, so notes are on', async () => {
    const podId = await storePod({}, ['publicRead', 'communityListed']);
    expect(await reachable(podId)).toEqual({ publicRead: false, listed: false });
    expect(podLocalNotesAllowed(await Pod.findById(podId).lean())).toBe(true);
  });
});
