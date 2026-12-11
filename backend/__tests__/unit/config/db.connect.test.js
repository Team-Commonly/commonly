// connectDB against a real mongod, with mongoose not mocked. db.test.js mocks
// mongoose.connect, so it cannot see the driver refuse an option: driver 7 throws
// MongoParseError for options it no longer knows (useNewUrlParser,
// useUnifiedTopology), and connectDB answers any connect error with
// process.exit(1), so the server would exit on boot while every mocked test passed.
const mongoose = require('mongoose');
const { createMongoServer } = require('../../utils/testUtils');
const connectDB = require('../../../config/db');

describe('connectDB with a real connection', () => {
  let mongod;
  let savedUri;

  beforeAll(async () => {
    // The shared helper retries a mongod that misses its launch window on a busy runner.
    mongod = await createMongoServer();
    savedUri = process.env.MONGO_URI;
    process.env.MONGO_URI = mongod.getUri();
  });

  afterAll(async () => {
    await mongoose.disconnect();
    // A mongod that never started leaves nothing to stop, and the launch error is the one to read.
    if (mongod) await mongod.stop();
    if (savedUri === undefined) delete process.env.MONGO_URI;
    else process.env.MONGO_URI = savedUri;
  });

  it('connects without exiting', async () => {
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation(() => {});
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    await connectDB();
    expect(errSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mongoose.connection.readyState).toBe(1);
  });
});
