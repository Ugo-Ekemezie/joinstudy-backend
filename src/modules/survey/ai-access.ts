import AppError from '../../error-helpers/appError';
import { env } from '../../config/env';
import { ResearcherModel } from '../user/models/researcher.model';

/**
 * AI evaluation is run as a managed service at launch. Researchers request a pilot at /ai-pilot; joinStudy then switches
 * the method on for that client's workspace (npm run ai-access -- grant <email>) and sets the study up with them.
 * AI_EVALUATION_SELF_SERVE=true opens it to everyone.
 */
export const AI_METHOD = 'ai-evaluation';

export async function aiEvaluationAllowed(workspaceId: string) {
  if (env.AI_EVALUATION_SELF_SERVE) return true;
  const r: any = await ResearcherModel.findById(workspaceId).select('aiEvaluation');
  return !!r?.aiEvaluation?.enabled;
}

export async function assertAiEvaluationAllowed(workspaceId: string) {
  if (!(await aiEvaluationAllowed(workspaceId))) {
    throw new AppError('AI evaluation is run with our team. Request a pilot and we’ll set it up with you within two working days.', 403, 'ai_managed', { requestUrl: '/ai-pilot' });
  }
}

/** For the team (npm run ai-access). */
export async function setAiAccess(email: string, enabled: boolean) {
  const r: any = await ResearcherModel.findOne({ email: email.toLowerCase().trim() });
  if (!r) throw new Error(`No researcher with email ${email}. They need a researcher account first.`);
  r.set('aiEvaluation', { enabled, grantedAt: enabled ? new Date() : undefined });
  await r.save();
  return { email: r.email, enabled };
}
