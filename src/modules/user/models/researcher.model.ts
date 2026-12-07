import { Schema, model, InferSchemaType } from 'mongoose';
import { accountFields, hideSecrets } from './account.fields';
import { signupProps, trackMilestones } from '../../../utils/analytics';

const researcherSchema = new Schema(
  {
    ...accountFields,
    userType: { type: String, default: 'researcher', immutable: true },
    jobTitle: { type: String, trim: true },
    organizationType: { type: String, trim: true },
    organizationName: { type: String, trim: true },
    companyName: { type: String, trim: true },
    country: { type: String, trim: true },
    receivesUpdates: { type: Boolean, default: false },
    // What brought them in: the method card they clicked on the homepage, and which button.
    signupIntent: { method: String, source: String },
    // Stage 2 setup ("Tell us about your work")
    role: { type: String, trim: true },
    researchAreas: { type: [String], default: undefined },
    firstMethod: { type: String, trim: true },
    heardFrom: { type: String, trim: true },
    profileCompletedAt: { type: Date },
    // Founding-lab offer on the dashboard (Stage 3): applied once, or hidden with "Not now".
    foundingLab: {
      status: { type: String, enum: ['none', 'applied', 'dismissed'], default: 'none' },
      at: { type: Date },
    },
    // Refer a friend: the dashboard card was hidden with "Not now".
    referralCardHiddenAt: Date,
    // AI evaluation is a managed service: joinStudy switches it on for pilot clients and its own team.
    aiEvaluation: { enabled: { type: Boolean, default: false }, grantedAt: Date },
    // Stage 2.2: proof the researcher works where they say. Gives the badge and the academic fee.
    institutionVerification: {
      status: { type: String, enum: ['none', 'pending', 'verified', 'rejected'], default: 'none' },
      method: { type: String, enum: ['sign-in-email', 'work-email', 'link'] },
      email: { type: String, lowercase: true, trim: true },
      url: { type: String, trim: true },
      requestedAt: Date,
      verifiedAt: Date,
      note: String,
      // Who checked it: "automatic" (the email domain matched the organisation) or the admin's email.
      decidedBy: String,
      // The official name of the university the email domain belongs to; participants see this on the badge.
      organization: String,
      // Staff (faculty, researchers) or a student. Students name a supervisor at the same university.
      academicRole: { type: String, enum: ['staff', 'student'] },
      supervisorName: { type: String, trim: true },
      supervisorEmail: { type: String, lowercase: true, trim: true },
      // Why a person has to look (for the admin screen): "Domain belongs to X, but they named Y", etc.
      reviewHint: String,
    },
    // Stage 9: account settings
    emailPrefs: {
      bookings: { type: Boolean, default: true },
      messages: { type: Boolean, default: true },
      review: { type: Boolean, default: true },
      finish: { type: Boolean, default: true },
      news: { type: Boolean, default: false },
    },
    pendingEmail: { type: String, lowercase: true, trim: true },
    emailChangeToken: { type: String, select: false },
    emailChangeExpires: { type: Date, select: false },
    passwordChangedAt: Date,
    closedAt: Date,
    // Stage 9: the workspace's receipt details, filled in whenever anyone in it pays.
    billingDetails: { name: String, organization: String, email: String, cc: String, reference: String, country: String },
    institutionCode: { type: String, select: false },
    institutionCodeExpires: { type: Date, select: false },
    institutionCodeAttempts: { type: Number, default: 0, select: false },
    institutionCodeSentAt: { type: Date, select: false },
    // Older onboarding answers (kept so existing accounts don't lose data)
    purposeHere: { type: [String], default: undefined },
    researchType: { type: [String], default: undefined },
    researchInterest: { type: [String], default: undefined },
    address: { street: String, address2: String, city: String, country: String },
  },
  { timestamps: true }
);

hideSecrets(researcherSchema);

// Product analytics: the researcher journey, recorded as it happens (see utils/analytics.ts).
const orgProps = (d: any) => ({ organization_type: d.organizationType, academic_role: d.institutionVerification?.academicRole });
trackMilestones(researcherSchema, (d) => d._id, [
  { event: 'signed up', created: true, props: (d) => ({ ...signupProps(d, 'researcher'), signup_button: d.signupIntent?.source, first_method: d.signupIntent?.method }), set: (d) => ({ ...signupProps(d, 'researcher'), signed_up_at: new Date().toISOString() }) },
  { event: 'email confirmed', path: 'isVerified', props: () => ({ user_type: 'researcher' }) },
  { event: 'profile completed', path: 'isCompleteProfile', props: (d) => ({ user_type: 'researcher', ...orgProps(d), heard_from: d.heardFrom }), set: (d) => ({ ...orgProps(d), country: d.country, heard_from: d.heardFrom }) },
  { event: 'organisation verification requested', path: 'institutionVerification.status', to: ['pending'], props: (d) => ({ method: d.institutionVerification?.method, ...orgProps(d) }) },
  { event: 'organisation verified', path: 'institutionVerification.status', to: ['verified'], props: (d) => ({ method: d.institutionVerification?.method, decided_by: d.institutionVerification?.decidedBy === 'automatic' ? 'automatic' : 'team', ...orgProps(d) }), set: () => ({ organisation_verified: true }) },
  { event: 'heard from answered', path: 'heardFrom', props: (d) => ({ heard_from: d.heardFrom }), set: (d) => ({ heard_from: d.heardFrom }) },
  { event: 'account closed', path: 'closedAt', props: () => ({ user_type: 'researcher' }) },
]);

export type Researcher = InferSchemaType<typeof researcherSchema>;
export const ResearcherModel = model('Researcher', researcherSchema);
