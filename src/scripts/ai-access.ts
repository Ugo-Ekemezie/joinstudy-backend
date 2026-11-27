/**
 * AI evaluation is a managed service. Switch it on for a pilot client's workspace (or your own team's) by email:
 *
 *   npm run ai-access -- grant client@company.com
 *   npm run ai-access -- revoke client@company.com
 *   npm run ai-access -- list
 *
 * Everyone in that workspace can then plan AI evaluation studies. Their existing studies are never affected.
 */
import { connectDB, disconnectDB } from '../config/database';
import { ResearcherModel } from '../modules/user/models/researcher.model';
import { setAiAccess } from '../modules/survey/ai-access';

async function main() {
  const [cmd, email] = process.argv.slice(2);
  await connectDB();
  if (cmd === 'grant' || cmd === 'revoke') {
    if (!email) throw new Error('Give the researcher’s email.');
    const r = await setAiAccess(email, cmd === 'grant');
    console.log(`${r.email}: AI evaluation ${r.enabled ? 'on' : 'off'}`);
  } else if (!cmd || cmd === 'list') {
    const rows: any[] = await ResearcherModel.find({ 'aiEvaluation.enabled': true }).select('email organizationName aiEvaluation');
    if (!rows.length) console.log('No workspaces have AI evaluation switched on.');
    for (const r of rows) console.log(`${r.email} · ${r.organizationName || ''} · since ${r.aiEvaluation?.grantedAt?.toISOString().slice(0, 10) || '?'}`);
  } else console.log('Usage: ai-access [list] | grant <email> | revoke <email>');
  await disconnectDB();
}
main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
