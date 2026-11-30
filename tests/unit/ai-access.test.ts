import {it, expect} from 'vitest'
import { env } from '../../src/config/env';
import { ResearcherModel } from '../../src/modules/user/models/researcher.model';
import { aiEvaluationAllowed, assertAiEvaluationAllowed } from '../../src/modules/survey/ai-access';

/** AI evaluation is managed: only switched-on workspaces can plan it, unless AI_EVALUATION_SELF_SERVE is on. No database needed. */
const fakeResearcher = (enabled?: boolean) =>
  jest.spyOn(ResearcherModel, 'findById').mockReturnValue({ select: () => Promise.resolve(enabled === undefined ? null : { aiEvaluation: { enabled } }) } as any);

afterEach(() => {
  jest.restoreAllMocks();
  Object.assign(env, { AI_EVALUATION_SELF_SERVE: false });
});

it('refuses ordinary researchers with a "request a pilot" message', async () => {
  fakeResearcher(false);
  expect(await aiEvaluationAllowed('64b000000000000000000001')).toBe(false);
  await expect(assertAiEvaluationAllowed('64b000000000000000000001')).rejects.toMatchObject({ statusCode: 403, code: 'ai_managed' });
});

it('allows workspaces joinStudy switched on', async () => {
  fakeResearcher(true);
  await expect(assertAiEvaluationAllowed('64b000000000000000000001')).resolves.toBeUndefined();
});

it('AI_EVALUATION_SELF_SERVE=true opens it to everyone', async () => {
  const spy = fakeResearcher(false);
  Object.assign(env, { AI_EVALUATION_SELF_SERVE: true });
  expect(await aiEvaluationAllowed('64b000000000000000000001')).toBe(true);
  expect(spy).not.toHaveBeenCalled();
});
