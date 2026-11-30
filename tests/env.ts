// Test settings. Point TEST_MONGO_URI at a throwaway database: the integration tests wipe it.
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/joinstudy_test';
process.env.JWT_SECRET = 'test-secret';
process.env.REQUIRE_EMAIL_VERIFICATION = 'true';
process.env.PLATFORM_FEE_RATE = '0.2';
process.env.MIN_PAYOUT_AMOUNT = '1000';
process.env.DEFAULT_CURRENCY = 'NGN';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
// Stand-ins for Flutterwave (cards and payouts) and Didit (identity), so no test reaches a real provider.
process.env.PAYMENT_PROVIDER = 'test';
process.env.PAYOUT_PROVIDER = 'test';
process.env.VERIFY_PROVIDER = 'test';
process.env.FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
process.env.BREVO_API_KEY = process.env.BREVO_API_KEY ?? '';
process.env.REQUIRE_PARTICIPANT_VERIFICATION = 'false'; // the participant Stage 1 suite turns it on
// Settings the live server must have (env.ts requires them); empty here, so no test reaches a real provider.
process.env.APP_NAME = process.env.APP_NAME || 'joinStudy';
for (const k of ['FLW_SECRET_KEY', 'FLW_SECRET_HASH', 'DIDIT_API_KEY', 'DIDIT_WORKFLOW_ID', 'DIDIT_WEBHOOK_SECRET']) process.env[k] = process.env[k] ?? '';
process.env.FLW_BASE_URL = process.env.FLW_BASE_URL || 'https://api.flutterwave.com';
process.env.DIDIT_BASE_URL = process.env.DIDIT_BASE_URL || 'https://verification.didit.me';
