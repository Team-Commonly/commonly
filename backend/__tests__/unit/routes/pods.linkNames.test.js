// The name a pod link gets when the person adds only its address.
const request = require('supertest');
const express = require('express');

jest.mock('../../../services/podWriteFence', () => ({
  refuseIfPodClosed: async () => {},
  PodClosedError: class PodClosedError extends Error {},
}));
jest.mock('../../../middleware/auth', () => (req, res, next) => {
  req.user = { id: 'user1' };
  req.userId = 'user1';
  next();
});
jest.mock('../../../models/Pod');
jest.mock('../../../models/ExternalLink');

const Pod = require('../../../models/Pod');
const ExternalLink = require('../../../models/ExternalLink');
const routes = require('../../../routes/pods');

const app = express();
app.use(express.json());
app.use('/api/pods', routes);

const nameFor = async (url) => {
  Pod.findById.mockResolvedValue({
    createdBy: { toString: () => 'user1' }, members: [], externalLinks: [], save: jest.fn(),
  });
  let saved;
  ExternalLink.mockImplementation((data) => {
    saved = data;
    return { ...data, _id: 'l1', save: jest.fn() };
  });
  await request(app).post('/api/pods/external-link').send({ podId: 'p1', url }).expect(201);
  return saved.name;
};

describe('the name of a link added by its address', () => {
  it.each([
    ['https://docs.example.com', 'docs.example.com'],
    ['https://docs.example.com/', 'docs.example.com'],
    ['https://docs.example.com///', 'docs.example.com'],
    ['https://docs.example.com/a/b//', 'docs.example.com · b'],
    ['https://docs.example.com//a//b?x=/c/', 'docs.example.com · b'],
    ['https://docs.example.com/%E4%B8%80%20page/', 'docs.example.com · 一 page'],
    [`https://docs.example.com/${'x'.repeat(80)}`, `docs.example.com · ${'x'.repeat(60)}`],
  ])('%s', async (url, name) => {
    expect(await nameFor(url)).toBe(name);
  });

  it('is the last part of the path, whatever comes before it', async () => {
    const start = performance.now();
    expect(await nameFor(`https://docs.example.com/${'/'.repeat(95000)}page`)).toBe('docs.example.com · page');
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
