import mongoose, { Document, Model, Schema, Types } from 'mongoose';

interface IFile extends Document {
  fileName: string;
  originalName: string;
  contentType: string;
  size: number;
  /**
   * Legacy inline byte storage. For records created before ADR-002 Phase 1
   * this holds the full payload. New records leave it empty — bytes live in
   * the configured ObjectStore driver, keyed by `fileName`. Phase 2 removes
   * this field entirely after backfilling legacy records.
   */
  data?: Buffer;
  uploadedBy: Types.ObjectId;
  /**
   * Pod the file was uploaded into, if any. Populated when a member or agent
   * uploads via the pod composer / agent runtime; left null for profile-
   * picture and other personal uploads. Used to surface uploaded files in
   * the pod inspector's Artifacts section without joining through messages.
   */
  podId?: Types.ObjectId | null;
  /** Set when the message it came with is being deleted (services/messageFileService). */
  leavingSince?: Date;
  /** Set once it is deleted, before its stored bytes go. No ordinary read finds it from then on. */
  removedAt?: Date;
  createdAt: Date;
}

interface IFileModel extends Model<IFile> {
  findByFileName(fileName: string): mongoose.Query<IFile | null, IFile>;
}

const fileSchema = new Schema<IFile>({
  fileName: { type: String, required: true },
  originalName: { type: String, required: true },
  contentType: { type: String, required: true },
  size: { type: Number, required: true },
  data: { type: Buffer, required: false },
  uploadedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  podId: { type: Schema.Types.ObjectId, ref: 'Pod', required: false, default: null },
  leavingSince: { type: Date },
  removedAt: { type: Date },
  createdAt: { type: Date, default: Date.now },
});

fileSchema.index({ fileName: 1 });
fileSchema.index({ uploadedBy: 1 });
fileSchema.index({ podId: 1, createdAt: -1 });
fileSchema.index({ leavingSince: 1 }, { sparse: true });

// A deleted file whose bytes couldn't be removed keeps its row for the retry, and
// must not show up anywhere meanwhile. A query that names `removedAt` means it.
fileSchema.pre(['find', 'findOne', 'countDocuments', 'distinct'], function hideRemoved() {
  if (!('removedAt' in this.getFilter())) this.where({ removedAt: null });
});

fileSchema.statics.findByFileName = function (fileName: string) {
  return this.findOne({ fileName });
};

export default mongoose.model<IFile, IFileModel>('File', fileSchema);
// CJS compat: let require() return the default export directly
// eslint-disable-next-line @typescript-eslint/no-require-imports
module.exports = exports["default"]; Object.assign(module.exports, exports);
