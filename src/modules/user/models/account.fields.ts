import { Schema } from 'mongoose';
import { acquisitionField } from '../../../utils/attribution';

/** Fields shared by participant and researcher accounts. Secrets are never selected by default. */
export const accountFields = {
  email: { type: String, required: true, unique: true, trim: true, lowercase: true },
  password: {
    type: String,
    select: false,
    required: function (this: { signupPlatform?: string }) {
      return this.signupPlatform !== 'google';
    },
  },
  firstName: { type: String, required: true, trim: true },
  // Optional: some people have one name. Participant sign-up still asks for both.
  lastName: { type: String, trim: true, default: '' },
  signupPlatform: { type: String, enum: ['email', 'google'], default: 'email' },
  googleId: { type: String },
  image: {
    imageUrl: { type: String },
    publicId: { type: String },
  },
  isVerified: { type: Boolean, default: false },
  verificationToken: { type: String, select: false },
  verificationTokenExpires: { type: Date, default: null, select: false },
  verificationSentAt: { type: Date, default: null, select: false },
  otp: { type: String, select: false },
  otpExpires: { type: Date, default: null, select: false },
  otpAttempts: { type: Number, default: 0, select: false },
  resetToken: { type: String, select: false },
  resetTokenExpires: { type: Date, default: null, select: false },
  isCompleteProfile: { type: Boolean, default: false },
  lastLoginAt: { type: Date },
  // The last day this person used joinStudy while signed in (set at most once a day; see utils/activity.ts).
  lastSeenAt: { type: Date, index: true },
  // Refer a friend: this person's own code (made the first time they open the Refer page) and who invited them.
  referralCode: { type: String, trim: true, uppercase: true, index: { unique: true, sparse: true } },
  referredBy: { type: Schema.Types.ObjectId },
  // Where this account came from (first touch, sent by the browser at signup); see utils/attribution.ts.
  acquisition: acquisitionField,
  // Suspended by the joinStudy team (admin dashboard): can't sign in, and current sessions end. Never sent to the person.
  suspension: { at: Date, reason: String, by: String },
};

/** Removes secrets when a document is turned into JSON for an API response. */
export const hideSecrets = (schema: Schema) => {
  schema.set('toJSON', {
    virtuals: true,
    transform: (_doc: unknown, ret: Record<string, unknown>) => {
      for (const k of ['password', 'verificationToken', 'verificationTokenExpires', 'verificationSentAt', 'otp', 'otpExpires', 'otpAttempts', 'resetToken', 'resetTokenExpires', 'institutionCode', 'institutionCodeExpires', 'institutionCodeAttempts', 'institutionCodeSentAt', 'emailChangeToken', 'emailChangeExpires', 'suspension', '__v', 'id']) delete ret[k];
      const v = ret.verification as Record<string, unknown> | undefined;
      if (v) for (const k of ['identityHash', 'sessionId', 'phoneHash', 'pending', 'sends', 'selfieSession']) delete v[k];
      const li = ret.linkedin as Record<string, unknown> | undefined;
      if (li) delete li.sub;
      delete ret.linkedinState;
      // Participant Stage 6: account details live with the payout provider; never send a hash or lock to the browser.
      delete ret.payoutDetails;
      delete ret.payoutLock;
      const po = ret.payout as Record<string, unknown> | undefined;
      if (po) for (const k of ['accountHash', 'providerRef']) delete po[k];
      return ret;
    },
  });
};
