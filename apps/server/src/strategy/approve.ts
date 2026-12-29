/**
 * Approving a target list. The Strategy page and the Approval Inbox both call approveTargetList, so it is
 * one action with one set of rules: the list is the open draft, 6 to 12 money keywords are kept, every kept
 * keyword can be acted on, and the approver is an active owner with 2FA in the last 12 hours (recordApproval
 * checks those last two). Everything happens in one transaction: a failure leaves nothing half done.
 */
import type pg from "pg";
import type { MasterKey } from "../crypto/envelope.js";
import { withTx } from "../db/client.js";
import { recordApproval } from "../inbox/approvals.js";
import { audit } from "../repo/audit.js";
import { applyTracking, currentApproved, decideInboxItem, listContentSha, listKeywords, lockList, MONEY_MAX, MONEY_MIN, newestDraft, type TargetKeyword } from "./lists.js";

export class ApproveRefused extends Error {}

/** Why a list can't be approved as it stands; empty when it can. */
export function approvalProblems(rows: TargetKeyword[]): string[] {
  const kept = rows.filter((r) => r.keep); const money = kept.filter((r) => r.money);
  const name = (l: TargetKeyword[]) => l.slice(0, 3).map((r) => `"${r.keyword}"`).join(", ") + (l.length > 3 ? ` and ${l.length - 3} more` : "");
  const out: string[] = [];
  if (money.length < MONEY_MIN || money.length > MONEY_MAX) out.push(`Choose ${MONEY_MIN} to ${MONEY_MAX} money keywords among the kept ones. There ${money.length === 1 ? "is" : "are"} ${money.length} now.`);
  const skip = money.filter((r) => r.action === "skip"); if (skip.length) out.push(`A money keyword can't be set to "skip": ${name(skip)}.`);
  const noPage = kept.filter((r) => r.action === "improve" && !r.mappedUrl); if (noPage.length) out.push(`No page on the site shows for these yet, so set them to "new": ${name(noPage)}.`);
  const noType = kept.filter((r) => r.action !== "skip" && !r.assetType); if (noType.length) out.push(`Choose an asset type for ${name(noType)}.`);
  return out;
}

export async function approveTargetList(
  q: pg.Pool, mk: MasterKey,
  a: { clientId: string; listId: number; userId: string; twofaAt: string | Date | null; withEdits?: boolean; ip?: string; /** what the approver was looking at; refused if the list differs */ expectedSha256?: string },
): Promise<{ version: number; contentSha256: string; tracked: number; stopped: number }> {
  return withTx(q, async (tx) => {
    await tx.query("SELECT 1 FROM clients WHERE id = $1 FOR UPDATE", [a.clientId]); // not at the same time as a build or another approval
    const list = await lockList(tx, a.clientId, a.listId);
    if (!list) throw new ApproveRefused("That list no longer exists.");
    if (list.status !== "draft" || (await newestDraft(tx, a.clientId))?.id !== list.id) throw new ApproveRefused(`Version ${list.version} is not the open draft any more.`);
    const rows = await listKeywords(tx, a.clientId, list.id);
    const problems = approvalProblems(rows);
    if (problems.length) throw new ApproveRefused(problems.join(" "));
    const contentSha256 = listContentSha(rows);
    if (a.expectedSha256 && a.expectedSha256 !== contentSha256) throw new ApproveRefused("The list changed since you opened it. Look it over again, then approve.");
    await recordApproval(tx, mk, { clientId: a.clientId, itemType: "target_list", itemId: String(list.id), contentSha256, userId: a.userId, twofaAt: a.twofaAt as any, withEdits: !!a.withEdits });
    const prev = await currentApproved(tx, a.clientId);
    const kept = rows.filter((r) => r.keep).map((r) => r.keyword);
    const { stoppedNow, ...tracking } = await applyTracking(tx, a.clientId, kept, prev);
    await tx.query("UPDATE target_lists SET status = 'superseded' WHERE client_id = $1 AND status = 'approved'", [a.clientId]);
    await tx.query("UPDATE target_lists SET status = 'approved', approved_at = now(), approved_by = $2, summary = coalesce(summary, '{}'::jsonb) || $3::jsonb WHERE id = $1", [list.id, a.userId, JSON.stringify({ tracking })]);
    await decideInboxItem(tx, a.clientId, list.id, "approved", a.userId);
    await audit(tx, {
      actorType: "user", actorId: a.userId, ip: a.ip, action: "strategy.list.approved", clientId: a.clientId, target: String(list.id), approvedBy: a.userId, contentSha256,
      inputs: { version: list.version, supersedes: prev?.version ?? null }, outputs: { kept: kept.length, money: rows.filter((r) => r.keep && r.money).map((r) => r.keyword), trackingStopped: stoppedNow },
    });
    return { version: list.version, contentSha256, tracked: kept.length, stopped: stoppedNow };
  });
}
