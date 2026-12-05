import mongoose, { Document, Schema, Types } from 'mongoose';

// F693: the code the "Add a computer" line carries (`daemon setup --code`),
// so setup can say how far it got before it has signed in. The page mints it
// for the signed-in person; the CLI reports against it with no sign-in, fixed
// stages and reasons only (services/daemonSetupCode.ts). A code is reused for
// a day and its row is gone after a week.
export const SETUP_CODE_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface IDaemonSetupReport {
  stage: string;
  reason?: string;
  platform?: string;
  nodeMajor?: number;
  at: Date;
}

export interface IDaemonSetupCode extends Document {
  code: string;
  userId: Types.ObjectId;
  createdAt: Date;
  reports: IDaemonSetupReport[];
}

const DaemonSetupCodeSchema = new Schema<IDaemonSetupCode>(
  {
    code: { type: String, required: true, unique: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    createdAt: { type: Date, default: Date.now },
    reports: {
      type: [{
        _id: false,
        stage: { type: String, required: true },
        reason: { type: String },
        platform: { type: String },
        nodeMajor: { type: Number },
        at: { type: Date, required: true },
      }],
      default: [],
    },
  },
  { collection: 'daemonsetupcodes' },
);

DaemonSetupCodeSchema.index({ userId: 1, createdAt: -1 });
DaemonSetupCodeSchema.index({ createdAt: 1 }, { expireAfterSeconds: SETUP_CODE_TTL_SECONDS });

export default mongoose.model<IDaemonSetupCode>('DaemonSetupCode', DaemonSetupCodeSchema);
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports.default; Object.assign(module.exports, exports);
