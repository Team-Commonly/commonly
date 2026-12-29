/** How a row came to be is Commonly's to write. A client that saves back what it read is not changing it. */
const { configWriteRefusal } = require('../../../services/configWriteGuard');

const made = (autoJoinSource) => ({ autonomy: { autoJoinSource } });
const ask = (requested, ...targets) => configWriteRefusal({ requested, targets, isInstanceAdmin: true });

describe('the join source in a config write', () => {
  test('is accepted when every row it reaches stores the same', () => {
    expect(ask(made('pod-create'), made('pod-create'), made('pod-create'))).toBeNull();
    expect(ask({ autoJoinSource: 'mention-resolution' }, { autoJoinSource: 'mention-resolution' })).toBeNull();
  });

  test.each([
    ['another source', made('mention-resolution')], ['none', {}],
  ])('is refused when one of them stores %s', (_label, different) => {
    expect(ask(made('pod-create'), made('pod-create'), different)).toMatchObject({
      code: 'kernel_owned_field', status: 403, fields: ['config.autonomy.autoJoinSource'],
    });
  });
});
