const mongoose = require('mongoose');
const { isTransientStoreError } = require('../../../utils/transientStoreError');

const coded = (code, message = 'failed') => Object.assign(new Error(message), { code });

describe('isTransientStoreError', () => {
  it.each([
    ['a refused connection', coded('ECONNREFUSED')],
    ['a Postgres connection failure', coded('08006')],
    ['a Postgres statement timeout', coded('57014')],
    ['Postgres shutting down', coded('57P01')],
    ['a deadlock', coded('40P01')],
    ['a Mongo maxTimeMS expiry', coded(50)],
    ['no Mongo server to select', new mongoose.Error.MongooseServerSelectionError('no server')],
    ['a Mongo network error', new mongoose.mongo.MongoNetworkError('socket closed')],
    ['a Mongo failover', new mongoose.mongo.MongoServerError({
      message: 'not primary', code: 10107, errorLabels: ['RetryableWriteError'],
    })],
    ['an unlabelled Mongo failover read (10107)', new mongoose.mongo.MongoServerError({
      message: 'not primary', code: 10107,
    })],
    ['an unlabelled Mongo shutdown read (91)', new mongoose.mongo.MongoServerError({
      message: 'shutdown in progress', code: 91,
    })],
    ['an unlabelled Mongo step-down read (11602)', new mongoose.mongo.MongoServerError({
      message: 'interrupted due to repl state change', code: 11602,
    })],
    ['an unlabelled Mongo secondary read (13435)', new mongoose.mongo.MongoServerError({
      message: 'not primary and secondaryOk=false', code: 13435,
    })],
    ['a pool that gave no connection', new Error('timeout exceeded when trying to connect')],
    ['a mongoose buffer timeout', new Error('Operation `pods.findOne()` buffering timed out after 10000ms')],
    ['a wrapped network error', Object.assign(new Error('read failed'), { cause: coded('ECONNRESET') })],
  ])('is true for %s', (_name, error) => {
    expect(isTransientStoreError(error)).toBe(true);
  });

  it.each([
    ['a bug', new TypeError('x is not a function')],
    ['a bad id', new mongoose.Error.CastError('ObjectId', 'nope', '_id')],
    ['a Mongo duplicate key', coded(11000)],
    ['a Postgres syntax error', coded('42601')],
    ['a Postgres auth failure', coded('28P01')],
    ['an error that only mentions a timeout', new Error('bad value for timeout')],
    ['a string', 'ECONNREFUSED'],
    ['nothing', undefined],
  ])('is false for %s', (_name, error) => {
    expect(isTransientStoreError(error)).toBe(false);
  });

  it('gives up on an error that is its own cause', () => {
    const error = new Error('loop');
    error.cause = error;
    expect(isTransientStoreError(error)).toBe(false);
  });
});
