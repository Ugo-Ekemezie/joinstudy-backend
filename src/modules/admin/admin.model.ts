import { Schema, model } from 'mongoose';

/** A one-time sign-in code for the admin dashboard (hashed; gone 10 minutes after it's sent). */
const adminCodeSchema = new Schema(
  {
    email: { type: String, required: true, lowercase: true, trim: true, unique: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    sentAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false }
);
adminCodeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const AdminCodeModel = model('AdminCode', adminCodeSchema);

/** Everything done in the admin dashboard: who, what, to what, and why. Kept for the record. */
const adminActionSchema = new Schema(
  {
    admin: { type: String, required: true, lowercase: true, trim: true },
    action: { type: String, required: true },
    target: { type: String, default: '' },
    note: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
adminActionSchema.index({ createdAt: -1 });
export const AdminActionModel = model('AdminAction', adminActionSchema);
