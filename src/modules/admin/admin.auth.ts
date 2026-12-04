import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import AppError from '../../error-helpers/appError';
import { config, env } from '../../config/env';
import { matchesHash, randomOtp, sha256 } from '../../utils/hash';
import { sendMail } from '../../utils/mailer';
import { AdminActionModel, AdminCodeModel } from './admin.model';

/**
 * Sign-in to the admin dashboard: only emails in ADMIN_EMAILS, with a 6-digit code emailed each time. The session
 * token is signed with its own key, so a participant or researcher token can never open admin routes (or the reverse).
 */
const CODE_TTL_MS = 10 * 60 * 1000;
const GAP_MS = 45 * 1000;
const MAX_TRIES = 5;
const SESSION = '8h';
const secret = () => sha256(`${env.JWT_SECRET}:admin-dashboard`);
const allowed = (email: string) => config.adminEmails.includes(email);
const SENT = 'If that email can use the admin dashboard, a code is on its way. It works for 10 minutes.';

export async function requestCode(rawEmail: string) {
  const email = rawEmail.toLowerCase().trim();
  // The same answer whether or not the email is allowed, so the list can't be guessed.
  if (!allowed(email)) return { message: SENT };
  const last: any = await AdminCodeModel.findOne({ email });
  if (last && Date.now() - new Date(last.sentAt).getTime() < GAP_MS) return { message: SENT };
  const code = randomOtp();
  await AdminCodeModel.updateOne({ email }, { $set: { codeHash: sha256(code), attempts: 0, sentAt: new Date(), expiresAt: new Date(Date.now() + CODE_TTL_MS) } }, { upsert: true });
  await sendMail({ to: email, subject: `${code} is your joinStudy admin code`, text: `Your code for the joinStudy admin dashboard is ${code}. It works for 10 minutes.\n\nIf you didn't try to sign in, someone has your email address: tell the team.` });
  return { message: SENT };
}

export async function verifyCode(rawEmail: string, code: string) {
  const email = rawEmail.toLowerCase().trim();
  const wrong = new AppError('That code isn’t right, or it has expired. Ask for a new one.', 400, 'wrong_code');
  if (!allowed(email)) throw wrong;
  const c: any = await AdminCodeModel.findOne({ email });
  if (!c || new Date(c.expiresAt).getTime() < Date.now()) throw wrong;
  if (c.attempts >= MAX_TRIES) throw new AppError('Too many tries. Ask for a new code.', 429, 'too_many_attempts');
  if (!matchesHash(code.trim(), c.codeHash)) {
    await AdminCodeModel.updateOne({ _id: c._id }, { $inc: { attempts: 1 } });
    throw wrong;
  }
  await AdminCodeModel.deleteOne({ _id: c._id });
  await AdminActionModel.create({ admin: email, action: 'signed-in' });
  const token = jwt.sign({ email, kind: 'admin' }, secret(), { expiresIn: SESSION });
  return { token, email, expiresInHours: 8 };
}

/** Admin routes: a valid admin token, for an email that is still on the list (removing someone locks them out at once). */
export function adminAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
  const deny = (message: string) => res.status(401).json({ success: false, code: 'admin_signin', error: message, message });
  if (!token) return deny('Sign in to the admin dashboard.');
  try {
    const p: any = jwt.verify(token, secret());
    if (p.kind !== 'admin' || !allowed(String(p.email))) return deny('This email can’t use the admin dashboard.');
    req.admin = { email: String(p.email) };
    next();
  } catch {
    return deny('Your admin session has ended. Sign in again.');
  }
}

/** Records what an admin did, with the reason they gave. */
export async function logAction(admin: string, action: string, target = '', note = '') {
  await AdminActionModel.create({ admin, action, target, note });
}
