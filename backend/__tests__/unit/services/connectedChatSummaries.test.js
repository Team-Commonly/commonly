/**
 * Summaries of connected chats: which ones get the mark, and when they go.
 */
const mongoose = require('mongoose');
const { setupMongoDb, closeMongoDb } = require('../../utils/testUtils');
const PodAsset = require('../../../models/PodAsset');
const Summary = require('../../../models/Summary');
const PodAssetService = require('../../../services/podAssetService');
const { givesConnectedChat, sweepConnectedChatSummaries } = require('../../../services/connectedChatSummaries');

const DAY = 24 * 60 * 60 * 1000;
const ago = (days) => new Date(Date.now() - days * DAY);
const podId = new mongoose.Types.ObjectId();
const titles = async (Model) => (await Model.find({}).lean()).map((row) => row.title).sort();

const asset = (title, days, metadata = { connectedChat: true }) => PodAsset.create({
  podId, type: 'integration-summary', sourceType: 'slack-summary', title, content: 'Ben said hello', metadata, createdAt: ago(days),
});
const recap = (title, days, metadata = { connectedChat: true }) => Summary.create({
  podId, type: 'chats', title, content: 'Ben said hello', timeRange: { start: ago(days), end: ago(days) }, metadata, createdAt: ago(days),
});

describe('summaries of connected chats', () => {
  beforeAll(setupMongoDb);
  afterAll(closeMongoDb);
  beforeEach(() => Promise.all([PodAsset.deleteMany({}), Summary.deleteMany({})]));
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['discord.summary', true],
    ['integration.summary', true],
    ['summary.request', false],
    ['chat.mention', false],
  ])('%s gives one to post: %s', (type, given) => {
    expect(givesConnectedChat({ type })).toBe(given);
  });

  it('is not one when the event is unknown', () => {
    expect(givesConnectedChat(null)).toBe(false);
  });

  it('marks what is saved in pod memory, and no other recap', async () => {
    await PodAssetService.createIntegrationSummaryAsset({
      integration: { _id: new mongoose.Types.ObjectId(), podId, type: 'slack' },
      summary: { sourceLabel: 'Slack', channelName: 'general', content: 'Ben said hello' },
    });
    const posted = await recap('posted', 0);
    await PodAssetService.createChatSummaryAsset({ podId, summary: posted });
    await PodAssetService.createChatSummaryAsset({ podId, summary: await recap('of the pod', 0, {}) });

    const marks = Object.fromEntries((await PodAsset.find({}).lean()).map((row) => [row.title, row.metadata.connectedChat]));
    expect(marks).toEqual({ 'Slack Summary · general': true, posted: true, 'of the pod': undefined });
  });

  it('go once they are as old as a message may get', async () => {
    await Promise.all([
      asset('old', 31), asset('recent', 29),
      // The newest recap of a quiet pod stays otherwise.
      recap('old recap', 31), recap('recent recap', 29),
    ]);
    await sweepConnectedChatSummaries(30);
    expect(await titles(PodAsset)).toEqual(['recent']);
    expect(await titles(Summary)).toEqual(['recent recap']);
  });

  it("leaves the pod's own recaps, and what was saved before the mark", async () => {
    await Promise.all([asset('from before', 90, {}), recap('of the pod', 90, {})]);
    await sweepConnectedChatSummaries(30);
    expect(await titles(PodAsset)).toEqual(['from before']);
    expect(await titles(Summary)).toEqual(['of the pod']);
  });

  it('leaves everything when the number of days is not a number', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await Promise.all([asset('old', 900), recap('old recap', 900)]);
    await sweepConnectedChatSummaries(NaN);
    expect(warn).not.toHaveBeenCalled();
    expect(await titles(PodAsset)).toEqual(['old']);
    expect(await titles(Summary)).toEqual(['old recap']);
  });

  it('takes the copies when the recaps cannot be deleted, and never throws', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(Summary, 'deleteMany').mockRejectedValueOnce(new Error('mongo away'));
    await Promise.all([asset('old', 31), recap('old recap', 31)]);
    await sweepConnectedChatSummaries(30);
    expect(await titles(PodAsset)).toEqual([]);
    expect(warn).toHaveBeenCalledWith('[connected-chats] sweep failed:', 'mongo away');

    await sweepConnectedChatSummaries(30);
    expect(await titles(Summary)).toEqual([]);
  });
});
