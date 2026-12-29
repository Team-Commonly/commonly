import mongoose, { Document, Schema, Types } from 'mongoose';

type DiscordPermission =
  | 'read_messages'
  | 'send_messages'
  | 'read_message_history'
  | 'manage_webhooks';

interface IDiscordMessageHistory {
  messageId?: string;
  content?: string;
  author?: string;
  timestamp?: Date;
  attachments?: string[];
}

interface IDiscordIntegration extends Document {
  integrationId: Types.ObjectId;
  serverId: string;
  serverName: string;
  channelId: string;
  channelName: string;
  /** Legacy plaintext. Migrated rows carry only `config.webhookUrlRef`. */
  webhookUrl?: string;
  webhookId: string;
  botToken: string;
  permissions: DiscordPermission[];
  messageHistory: IDiscordMessageHistory[];
  lastMessageId: string | null;
  messageCount: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const DiscordIntegrationSchema = new Schema<IDiscordIntegration>(
  {
    integrationId: { type: Schema.Types.ObjectId, ref: 'Integration', required: true },
    serverId: { type: String, required: true },
    serverName: { type: String, required: true },
    channelId: { type: String, required: true },
    channelName: { type: String, required: true },
    // Optional since TASK-124: the URL is a bearer credential (it embeds the
    // webhook's own token), so writers put it in the connector-secret envelope
    // and store the ref at `Integration.config.webhookUrlRef`. This field stays
    // declared because rows connected before the migration still carry one, and
    // `utils/discordWebhookUrl` reads it as a FALLBACK behind the ref. The
    // migration (`scripts/encrypt-discord-webhook-url`) unsets it.
    webhookUrl: { type: String, required: false },
    webhookId: { type: String, required: true },
    // Optional: no writer sets it any more (TASK-124). Legacy rows still carry
    // a value, which is why the field stays declared rather than removed —
    // Mongoose reads stored data for a declared-but-optional path, and the
    // toJSON transform below keeps it out of every response. The token's
    // authority is DISCORD_BOT_TOKEN; this is only a fallback for those rows.
    botToken: { type: String, required: false },
    permissions: [
      {
        type: String,
        enum: ['read_messages', 'send_messages', 'read_message_history', 'manage_webhooks'],
      },
    ],
    messageHistory: [
      {
        messageId: String,
        content: String,
        author: String,
        timestamp: Date,
        attachments: [String],
      },
    ],
    lastMessageId: { type: String, default: null },
    messageCount: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true, collection: 'discord_integrations' },
);

DiscordIntegrationSchema.index({ integrationId: 1 }, { unique: true });
DiscordIntegrationSchema.index({ serverId: 1, channelId: 1 });
DiscordIntegrationSchema.index({ webhookId: 1 });

// Fires only when a plaintext URL is present, so a migrated row (ref only) is
// not validated against a value it no longer stores. The ref is opaque on
// purpose and must never be format-checked here.
// Mongoose 9 calls a pre hook without `next`: it refuses a document by throwing.
DiscordIntegrationSchema.pre<IDiscordIntegration>('save', function () {
  if (this.webhookUrl && !this.webhookUrl.includes('discord.com/api/webhooks/')) {
    throw new Error('Invalid Discord webhook URL format');
  }
});

DiscordIntegrationSchema.virtual('recentMessages').get(function (this: IDiscordIntegration) {
  return this.messageHistory
    .sort((a, b) => new Date(b.timestamp!).getTime() - new Date(a.timestamp!).getTime())
    .slice(0, 50);
});

// The record joins onto Integration as `platformIntegration` and rides out
// through every list that populates it (admin Apps list, pod list, create).
// webhookUrl carries the webhook's secret and stays server-only in every JSON
// response — the plaintext copy where it survives the migration and the
// `config.webhookUrlRef` pointer to the encrypted one, which is stripped by
// `toPublicIntegrationConfig`; `botToken` is deleted for the same reason and
// because it is a legacy field no writer sets any more (TASK-124). Server code
// reads the token from the environment and the webhook URL through
// `utils/discordWebhookUrl`, never off this document's JSON.
// The channel's stored messages stay too, with the virtual made from them: no
// response needs them, and most of these lists reach people who didn't make
// the connector. Server code reads them off the document.
DiscordIntegrationSchema.set('toJSON', {
  virtuals: true,
  transform: (_doc: unknown, ret: object) => {
    const returned = ret as Record<string, unknown>;
    delete returned.botToken;
    delete returned.webhookUrl;
    delete returned.messageHistory;
    delete returned.recentMessages;
    return returned;
  },
});
DiscordIntegrationSchema.set('toObject', { virtuals: true });

export default mongoose.model<IDiscordIntegration>('DiscordIntegration', DiscordIntegrationSchema);
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
