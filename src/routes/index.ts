import { Router } from 'express';
import { config, env } from '../config/env';
import participantRoutes from '../modules/user/routes/participant.routes';
import researcherRoutes from '../modules/user/routes/researcher.routes';
import projectRoutes from '../modules/project/project.routes';
import surveyRoutes from '../modules/survey/survey.routes';
import leadRoutes from '../modules/leads/lead.routes';
import billingRoutes from '../modules/billing/billing.routes';
import authRoutes from '../modules/user/routes/auth.routes';
import runRoutes from '../modules/run/run.routes';
import reviewRoutes from '../modules/review/review.routes';
import finishRoutes from '../modules/finish/finish.routes';
import teamRoutes from '../modules/team/team.routes';
import adminRoutes from '../modules/admin/admin.routes';
import { COUNTRY_LANGUAGES, REGIONS } from '../modules/user/profile.options';
import { participantReferralRoutes, publicReferralRoutes, researcherReferralRoutes } from '../modules/referrals/referral.routes';

const router = Router();

// Public prices for the website and the study builder.
router.get('/pricing', (_req, res) =>
  res.json({ success: true, message: 'ok', data: { platformFeeRate: config.platformFeeRate, academicFeeRate: config.academicFeeRate, minPayoutAmount: config.minPayoutAmount, minHourlyPay: config.minHourlyPay, recommendedHourlyPay: config.recommendedHourlyPay, currency: env.DEFAULT_CURRENCY } })
);
// Participant Stage 2: the countries, places and languages participants can answer, for the researcher's "Who you need".
router.get('/participant-options', (_req, res) =>
  res.json({
    success: true,
    message: 'ok',
    data: {
      countries: config.participantCountries,
      regions: Object.fromEntries(config.participantCountries.map((c) => [c, REGIONS[c] || { label: 'Region', list: [] }])),
      languages: Object.fromEntries(config.participantCountries.map((c) => [c, COUNTRY_LANGUAGES[c] || []])),
      genders: [{ value: 'female', label: 'Female' }, { value: 'male', label: 'Male' }],
      // "Only people who've connected LinkedIn" is offered only once LinkedIn sign-in is set up.
      linkedinAvailable: Boolean(env.LINKEDIN_CLIENT_ID) || env.NODE_ENV !== 'production',
    },
  })
);
router.get('/health', (_req, res) => res.json({ success: true, message: 'ok', data: { time: new Date().toISOString() } }));
router.use('/auth', authRoutes);
// The team's admin dashboard: its own sign-in, before the routers that check participant and researcher tokens.
router.use('/admin', adminRoutes);
// Stage 6 (live studies, bookings, messages): before the older routers so its paths win.
router.use('/', runRoutes);
router.use('/', reviewRoutes); // Stage 7
router.use('/', finishRoutes); // Stage 8
router.use('/', teamRoutes); // Stage 9
router.use('/billing', billingRoutes);
// Refer a friend (before the account routers so these paths win).
router.use('/referrals', publicReferralRoutes);
router.use('/researchers/me/referrals', researcherReferralRoutes);
router.use('/participants/me/referrals', participantReferralRoutes);
router.use('/participants', participantRoutes);
router.use('/researchers', researcherRoutes);
router.use('/projects', projectRoutes);
router.use('/surveys', surveyRoutes);
router.use('/', leadRoutes);

export default router;
