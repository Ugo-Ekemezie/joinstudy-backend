import { Schema, model, InferSchemaType } from 'mongoose';
import { accountFields, hideSecrets } from './account.fields';
import { signupProps, trackMilestones } from '../../../utils/analytics';

/**
 * Participant Stage 2: the "About you" profile (canvas 2.1–2.3). Only what matching uses.
 * Field names stay compatible with the matching code in survey/plan.ts.
 * Older profiles may still hold fields we no longer ask for (ethnicity, place of birth…);
 * `npm run trim-participant-profiles` removes them.
 */
const profileSchema = new Schema(
  {
    countryOfResidence: String,
    region: String,
    birthYear: Number,
    birthMonth: Number,
    dateOfBirth: Date, // first day of the birth month: age is all matching needs
    gender: String, // 'female' | 'male'
    firstLanguage: String,
    fluentLanguage: { type: [String], default: undefined },
    educationLevel: String,
    isStudent: String, // 'yes' | 'no'
    employmentStatus: String,
    devices: { type: [String], default: undefined },
    // When each part was last saved (canvas 2.1, 2.2, 2.3).
    parts: { where: Date, languages: Date, work: Date },
  },
  { _id: false, strict: false }
);

/**
 * Participant Stage 1: one-time identity check on Didit before the first study (canvas 1.7–1.9).
 * Nigerians use their NIN (checked against NIMC, with a liveness selfie); everyone else an ID document and a selfie.
 * joinStudy keeps only the result, the Didit session id, a keyed hash of the ID number (to refuse it on a second
 * account) and its last two digits. The ID, the NIN record and the selfie stay with Didit.
 */
const verificationSchema = new Schema(
  {
    // 'phone' is from the old phone-code step (kept so older records still load; treated as 'none').
    status: { type: String, enum: ['none', 'phone', 'checking', 'verified', 'review', 'duplicate', 'rejected'], default: 'none' },
    consentAt: Date,
    provider: String, // didit | test
    method: { type: String, enum: ['nin', 'document'] },
    sessionId: { type: String, select: false },
    attempts: { type: Number, default: 0 },
    identityHash: { type: String, select: false },
    idLast2: String,
    issuingState: String,
    lastDeclineAt: Date,
    // Nigeria: the typed NIN looked off (a partial name match, a different birth date, earlier NINs that weren't
    // found), so a Didit selfie matched to the NIMC photo is needed too. Why, for our records.
    selfieNeeded: Boolean,
    selfieReason: String,
    verifiedAt: Date,
    reviewNote: String,
  },
  { _id: false }
);

const participantSchema = new Schema(
  {
    ...accountFields,
    userType: { type: String, default: 'participant', immutable: true },
    receivesUpdates: { type: Boolean, default: false },
    // Participant Stage 3 (canvas 3.4): when we last emailed them about new studies (at most one a day).
    studyAlertAt: Date,
    // Where they live (Stage 1, canvas 1.1): one of PARTICIPANT_COUNTRIES. Older accounts may not have it.
    country: { type: String, trim: true },
    // When they ticked "I'm 18 or older, and I agree to the Participant Terms and Privacy Policy".
    agreedTermsAt: Date,
    // "How did you hear about joinStudy?" (at signup, or asked once afterwards).
    heardFrom: { type: String, trim: true },
    verification: { type: verificationSchema, default: () => ({}) },
    // Participant Stage 2: LinkedIn connected (optional). Only LinkedIn's account id, so one LinkedIn
    // can't be used on two accounts, and whether its name matches ours. Not the profile itself.
    linkedin: {
      sub: { type: String, select: false },
      connectedAt: Date,
      nameMatches: Boolean,
    },
    linkedinState: { type: String, select: false },
    profile: { type: profileSchema, default: undefined },
    // Before Participant Stage 6: typed-in details, including full account numbers. No longer written;
    // `npm run strip-payout-numbers` removes the numbers still stored.
    payoutDetails: {
      method: String,
      bankName: String,
      accountName: String,
      accountNumber: String,
    },
    // Participant Stage 6 (canvas 6.2): where cash-outs go. The provider holds the account; we keep its reference,
    // the last digits, the name it reported, and a one-way hash so one account can't be used on two joinStudy accounts.
    payout: {
      // airtime and paypal: no longer offered (kept so older records still load).
      method: { type: String, enum: ['bank', 'mobile-money', 'airtime', 'paypal'] },
      institution: String,
      institutionCode: String, // the bank or network code Flutterwave uses
      last4: String,
      accountName: String,
      providerRef: String, // the account, encrypted (payouts/provider.ts sealAccount); never sent to the browser
      accountHash: String,
      country: String,
      nameChecked: Boolean, // false where the provider can't look up the account holder (Kenya)
      savedAt: Date,
    },
    // Changing the payout method pauses cash-outs until this time (stops account takeovers).
    payoutHoldUntil: Date,
    // Participant Stage 7 (canvas 7.1): settings. Study emails stay in `receivesUpdates` (Stage 3).
    emailPrefs: {
      messages: { type: Boolean, default: true },
      news: { type: Boolean, default: false },
    },
    pendingEmail: { type: String, lowercase: true, trim: true },
    emailChangeToken: { type: String, select: false },
    emailChangeExpires: { type: Date, select: false },
    passwordChangedAt: Date,
    // Refresh and access tokens issued before this stop working ("Sign out everywhere else", password change, closing).
    signedOutAt: Date,
    keepSession: String, // the sign-in that did "Sign out everywhere else" (or changed the password) stays signed in
    closedAt: Date,
    // The waitlist per country (Refer a friend). No `access` = active (everyone who joined before the waitlist).
    // waiting people see no studies and get no study emails until there's room; invites move them up (score).
    access: {
      status: { type: String, enum: ['active', 'waiting'] },
      since: Date,
      admittedAt: Date,
      score: { type: Number, default: 0 },
    },
  },
  { timestamps: true }
);

participantSchema.index({ country: 1, 'access.status': 1 });
// One ID per account, enforced by the database too (two checks finishing at the same moment can't both win).
participantSchema.index({ 'verification.identityHash': 1 }, { unique: true, sparse: true });
participantSchema.index({ 'linkedin.sub': 1 }, { sparse: true });
participantSchema.index({ 'payout.accountHash': 1 }, { unique: true, sparse: true });

hideSecrets(participantSchema);

// Product analytics: the participant journey, recorded as it happens (see utils/analytics.ts).
trackMilestones(participantSchema, (d) => d._id, [
  { event: 'signed up', created: true, props: (d) => signupProps(d, 'participant'), set: (d) => ({ ...signupProps(d, 'participant'), signed_up_at: new Date().toISOString() }) },
  { event: 'email confirmed', path: 'isVerified', props: () => ({ user_type: 'participant' }) },
  { event: 'profile completed', path: 'isCompleteProfile', props: () => ({ user_type: 'participant' }) },
  { event: 'identity verified', path: 'verification.status', to: ['verified'], props: (d) => ({ method: d.verification?.method, country: d.country }), set: () => ({ identity_verified: true }) },
  { event: 'identity check needs review', path: 'verification.status', to: ['review'], props: (d) => ({ method: d.verification?.method }) },
  { event: 'identity check refused', path: 'verification.status', to: ['rejected', 'duplicate'], props: (d) => ({ outcome: d.verification?.status, method: d.verification?.method }) },
  { event: 'heard from answered', path: 'heardFrom', props: (d) => ({ heard_from: d.heardFrom }), set: (d) => ({ heard_from: d.heardFrom }) },
  { event: 'account closed', path: 'closedAt', props: () => ({ user_type: 'participant' }) },
]);

export type Participant = InferSchemaType<typeof participantSchema>;
export const ParticipantModel = model('Participant', participantSchema);
