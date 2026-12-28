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

/**
 * The team's own notes and tags on a participant or researcher (admin dashboard → person page).
 * Kept apart from the account, so nothing here is ever shown to the person.
 */
const adminPersonSchema = new Schema(
  {
    type: { type: String, enum: ['participant', 'researcher'], required: true },
    personId: { type: Schema.Types.ObjectId, required: true },
    tags: { type: [String], default: [] },
    notes: { type: [{ by: String, text: String, at: { type: Date, default: Date.now } }], default: [] },
  },
  { timestamps: true }
);
adminPersonSchema.index({ type: 1, personId: 1 }, { unique: true });
adminPersonSchema.index({ type: 1, tags: 1 });
export const AdminPersonModel = model('AdminPerson', adminPersonSchema);

/**
 * An email the team sent from the admin dashboard to one person or a group: what, to whom, and how it went.
 * service = about their account, studies or money (everyone it concerns); news = announcements (only people who chose news).
 */
const adminMessageSchema = new Schema(
  {
    by: { type: String, required: true },
    kind: { type: String, enum: ['service', 'news'], required: true },
    subject: { type: String, required: true },
    body: { type: String, required: true },
    audience: { type: { type: String, enum: ['participant', 'researcher'] }, description: String, filters: Schema.Types.Mixed },
    recipientIds: { type: [Schema.Types.ObjectId], default: [], index: true },
    total: { type: Number, default: 0 },
    sent: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    status: { type: String, enum: ['sending', 'sent', 'failed'], default: 'sending' },
    progressAt: Date,
    finishedAt: Date,
  },
  { timestamps: true }
);
adminMessageSchema.index({ createdAt: -1 });
export const AdminMessageModel = model('AdminMessage', adminMessageSchema);
