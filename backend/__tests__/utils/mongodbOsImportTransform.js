// Jest-only rewrite of one line in the MongoDB driver (mongodb/lib/runtime_adapters.js).
//
// Since 7.8.0 the driver loads `os` with a dynamic `import('os')` while it builds the
// handshake's client metadata. Jest runs CommonJS inside a vm context where a dynamic
// import() throws unless Node runs with --experimental-vm-modules, so under Jest every
// connection sends a handshake without its `driver` document and the server refuses it:
// "Missing required sub-document 'driver' in the client metadata document". Mongoose
// surfaces that as a server-selection timeout, which reads as a hung beforeAll.
//
// Outside Jest the dynamic import works, so production and scripts load the driver as
// published. The driver's public escape hatch is the `runtimeAdapters: { os }` client
// option, but Jest has ~70 connection sites (mongoose.connect, createConnection, direct
// MongoClient, isolateModules); rewriting the one line here covers all of them.
//
// If a driver upgrade changes the line, this throws instead of silently passing the file
// through, so the next bump fails loudly here rather than as 1,300 hung suites.
const crypto = require('crypto');
const fs = require('fs');

const DYNAMIC_OS_IMPORT = "(await import('os'))";
const SELF = fs.readFileSync(__filename, 'utf8');

module.exports = {
  process(sourceText, sourcePath) {
    if (!sourceText.includes(DYNAMIC_OS_IMPORT)) {
      throw new Error(
        `${sourcePath} no longer contains ${DYNAMIC_OS_IMPORT}; `
        + 'update __tests__/utils/mongodbOsImportTransform.js for the new driver.',
      );
    }
    return { code: sourceText.replace(DYNAMIC_OS_IMPORT, "require('os')") };
  },
  getCacheKey(sourceText) {
    return crypto.createHash('sha256').update(SELF).update('\0').update(sourceText).digest('hex');
  },
};
