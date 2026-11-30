import * as Sentry from '@sentry/node';

/**
 * Error tracking (sentry.io, free tier). Off until SENTRY_DSN is set. Sends only unexpected server errors (5xx and
 * crashes), with no request bodies, cookies, IP addresses or personal details, so NINs, emails and account numbers
 * never leave the server. Read straight from process.env so it can start before everything else.
 */
const dsn = process.env.SENTRY_DSN;
export const sentryOn = Boolean(dsn);

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV || 'development',
    sendDefaultPii: false,
    tracesSampleRate: 0,
    beforeSend(event) {
      if (event.request) {
        delete event.request.data;
        delete event.request.cookies;
        delete event.request.headers;
        delete event.request.query_string;
      }
      delete event.user;
      return event;
    },
  });
}

/** Reports an unexpected error (does nothing when Sentry is off). */
export function reportError(err: unknown, where?: string) {
  if (!dsn) return;
  Sentry.withScope((scope) => {
    if (where) scope.setTag('where', where);
    Sentry.captureException(err);
  });
}
