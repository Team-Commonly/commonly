/** The owner a `User.updateOne` puts on an agent's record, or undefined when it puts none (services/agentOwnerRecord). */
const ownerWritten = (update) => (
  Array.isArray(update) ? update[0]?.$set?.['botMetadata.ownerUserId']?.$literal : undefined
);

module.exports = { ownerWritten };
