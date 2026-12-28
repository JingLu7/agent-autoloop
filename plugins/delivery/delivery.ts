// One pull request from label to live: review, full check, merge, Ship, health. Every step reads GitHub's state back
// rather than trusting its own last response, and a failure is left for the hub's retry to pick up where it stands.
import { settings, type Live, type Settings } from "./project.ts";
import type { Finding, Reviewed } from "./review.ts";
import type { ConflictFileTriage, ConflictTriageResult } from "./conflict.ts";
import {
  awaitingReplacement,
  checkWindow,
  fullCheck,
  markReady,
  newestCheck,
  newestFirst,
  requiredCheck,
  rerunFailed,
  type CheckWindow,
  type CheckIO,
} from "./checks.ts";

export { fullCheck } from "./checks.ts";

export type DeliveryIO = CheckIO & {
  review(pr: any, config: Settings, main: string): Promise<Reviewed>;
  verifyReview?(pr: any, config: Settings, main: string): Promise<Reviewed>;
  merge(pr: any, config: Settings): Promise<void>;
  enableAuto?(pr: any): Promise<void>;
  disableAuto(number: number): Promise<void>;
  verifyTools?(head: string): Promise<string | null>;
  contains(base: string, head: string): Promise<boolean>;
  prepareShip?(): void | Promise<void>;
  releaseRequired(base: string, head: string, patterns: string[]): Promise<boolean>;
  live(config: Settings): Promise<Live | null>;
  withMergeLock?<T>(fn: () => Promise<T>): Promise<T>;
  /** When the hub was asked for this delivery, if it says: the handoff began then, however long its round waited or retried. */
  askedAt?: number;
  cleanupReview?(number: number): void;
  reviewStatus?: string;
  report?: DeliveryReport;
  /** 冲突分诊：PR 与 main 冲突时，在裸仓库上逐冲突文件判断是否「双方纯追加同一清单」的伪冲突。
   *  全伪冲突返回 allAppend=true 附每个文件的并集内容；有真冲突返回 allAppend=false。
   *  由 createIO 实现（它能访问裸仓库）；不实现或算不出时返回 null，调用方照旧退回给人。 */
  triageConflict?(main: string, head: string): Promise<ConflictTriageResult>;
  /** 自动解决全伪冲突：把分诊算好的并集并进 head 分支并推送，返回新的 head commit sha。
   *  只在分诊判定全部是「清单追加」伪冲突时调用；失败抛出，由调用方退回给人。 */
  resolveConflicts?(main: string, head: string, branch: string, files: ConflictFileTriage[]): Promise<string>;
};
export type DeliveryPhase =
  | "accepted"
  | "reviewing"
  | "checking"
  | "merging"
  | "shipping"
  | "live"
  | "merged"
  | "reviewed"
  | "returned"
  | "withdrawn"
  | "retrying"
  | "docs_only";
export type DeliveryReport = (
  phase: DeliveryPhase,
  head: string,
  metadata?: { merge?: string; ship?: number; detail?: string },
) => void | Promise<void>;
export type Delivered = { summary: string; merged?: string; reviewOnly?: boolean; findings?: Finding[]; head?: string };

export class DeliveryRefusal extends Error {
  readonly head?: string;

  constructor(message: string, head?: string) {
    super(message);
    this.head = head;
  }
}

export class DeliverySuperseded extends Error {}

/**
 * 冲突退回说明：PR 与 main 冲突时，先在裸仓库上分诊每个冲突文件。
 * 全是「双方纯追加同一清单」的伪冲突时，把每个文件的完整并集答案写进 PR comment
 * （GitHub issues/N/comments，不截断——commit status 只容得下 140 字符），退回说明
 * 指向它；接手方（开发轮/修复轮）读评论照答案改 head 分支即可，不用从头解冲突。
 * 有真冲突时退回说明附每个文件的判定（真冲突看 hunks，伪冲突附并集）。
 * 分诊不可用或算不出时，退回最原始的说明（和没有分诊时一样）。
 * 不检出 PR 代码：分诊只读裸仓库对象（merge-tree/cat-file）。全伪冲突时自动把并集并进 head 分支
 * 并推送（裸仓库隔离 index 里纯 plumbing 构造合并提交，零检出），返回新的 head commit sha 让交付继续；
 * 有真冲突或自动解决失败时退回给人。遵守交付插件「bare-store only」的安全边界（不碰 PR 工作区）。
 */
async function conflictRefusal(
  io: DeliveryIO,
  repo: string,
  number: number,
  head: string,
  branch: string,
): Promise<{ resolved: string } | DeliveryRefusal> {
  const plain = "改动与 main 有合并冲突，请先解决后重新交付。";
  if (!io.triageConflict) return new DeliveryRefusal(plain, head);
  let main: string;
  try {
    main = (await io.api("git/ref/heads/main")).object.sha;
  } catch {
    return new DeliveryRefusal(plain, head);
  }
  let result: ConflictTriageResult;
  try {
    result = await io.triageConflict(main, head);
  } catch {
    return new DeliveryRefusal(plain, head);
  }
  if (!result) return new DeliveryRefusal(plain, head);

  if (result.allAppend) {
    // 全伪冲突：自动把并集并进 head 分支并推送，交付从新的 head 继续，不退回给人。
    if (!io.resolveConflicts) {
      // 没有自动解决能力（测试桩等）：照旧写评论退回。
      const lines = result.files.map(
        (f) => `### ${f.path}\n新增条目：${f.added.join("、") || "（无）"}\n\n\`\`\`\n${f.merged.trimEnd()}\n\`\`\``,
      );
      const comment = [
        `## 冲突分诊：全部 ${result.files.length} 个冲突文件都是「双方追加同一清单」的伪冲突`,
        "",
        "并集答案如下（以 main 为基准，接入 PR 分支的新增条目）。照此改 head 分支后重打 deliver 标签即可自动合并：",
        "",
        lines.join("\n\n"),
      ].join("\n");
      try {
        await io.api(`issues/${number}/comments`, { body: comment }, "POST");
      } catch {
        /* comment 写失败不阻塞退回，答案仍在退回说明里 */
      }
      const detail = `冲突分诊：${result.files.length} 个文件全是清单追加伪冲突，完整并集答案已写在 PR 评论里，照改 head 分支即可。`;
      return new DeliveryRefusal(`${plain}\n${detail}`, head);
    }
    try {
      const resolved = await io.resolveConflicts(main, head, branch, result.files);
      return { resolved };
    } catch {
      /* 自动解决失败（推送被拒、合并出意外等）：退回给人，说明里附分诊结论。 */
      const detail = `冲突分诊：${result.files.length} 个文件全是清单追加伪冲突，但自动解决失败，请人工处理。`;
      return new DeliveryRefusal(`${plain}\n${detail}`, head);
    }
  }
  // 有真冲突：附每个文件的判定，真冲突的看 hunks。
  const lines = result.files.map((f) =>
    f.kind === "append"
      ? `- ${f.path}：伪冲突（清单追加），并集已算好`
      : `- ${f.path}：真冲突（需人工解，看冲突 hunks）`,
  );
  const detail = `冲突分诊：${result.files.filter((f) => f.kind === "real").length} 个文件需人工解，其余为清单追加伪冲突：\n${lines.join("\n")}`;
  return new DeliveryRefusal(`${plain}\n${detail}`, head);
}

/** GitHub has the full check and it is going: only GitHub's own time limits end it, so outlasting a round isn't a failure. */
export class ChecksStillRunning extends Error {
  readonly head: string;

  constructor(head: string, waited: unknown) {
    super(waited instanceof Error ? waited.message : String(waited), { cause: waited });
    this.head = head;
  }
}

const FINDINGS = "审查清单已出，请逐条核实并写明处理决定后再交付";
const labels = (pr: any) => new Set<string>((pr.labels ?? []).map((label: any) => label.name));
export const status = (io: DeliveryIO, head: string, context: string, state: string, description: string) =>
  io.api(`statuses/${head}`, { state, context, description: [...description].slice(0, 140).join("") }, "POST");

export async function disableAuto(number: number, io: DeliveryIO) {
  let cause: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await io.disableAuto(number);
    } catch (error) {
      /* A lost mutation response must be read back, not assumed. */
      cause = error;
    }
    try {
      if (!(await io.api(`pulls/${number}`)).auto_merge) return;
    } catch (error) {
      /* Known failure: a failed read-back must still confirm cancellation within three attempts. */
      cause = error;
    }
    if (attempt < 2) await io.wait();
  }
  throw new Error("无法确认自动合并已关闭", { cause });
}

export async function waitLive(merged: string, config: Settings, io: DeliveryIO, head?: string) {
  if (!config.health) return;
  if (head) await io.report?.("shipping", head, { merge: merged });
  await io.prepareShip?.();
  const query = "branch=main&event=push&per_page=100";
  let ship: number | undefined;
  for (;;) {
    const { workflow_runs } = await io.api(`actions/workflows/${config.ship.workflow}/runs?${query}`);
    const runs = workflow_runs.sort(newestFirst);
    const covering = [];
    for (const run of runs) if (run.event === "push" && (await io.contains(merged, run.head_sha))) covering.push(run);
    const newest = covering[0];
    if (head && newest && newest.id !== ship) {
      ship = newest.id;
      await io.report?.("shipping", head, { merge: merged, ship });
    }
    const live = await io.live(config);
    if (live) {
      for (const run of covering) {
        if (run.status !== "completed" || run.conclusion !== "success") continue;
        const liveHasIt = await io.contains(run.head_sha, live.sha);
        if (liveHasIt) return { phase: "live" as const, ship: run.id as number, release: live.release };
        if (!(await io.releaseRequired(live.sha, run.head_sha, config.internal)))
          return { phase: "docs_only" as const, ship: run.id as number, release: live.release };
      }
    }
    if (newest?.status === "completed" && newest.conclusion !== "success" && !(await awaitingReplacement(io, newest))) {
      throw new DeliveryRefusal(`已经合并，发布没有通过：${newest.html_url}。修复发布后重交原改动。`, head);
    }
    await io.wait();
  }
}

async function clearLabels(number: number, pr: any, io: DeliveryIO) {
  // A retry goes by what's left on. A merged PR only goes on to its release while it has `deliver`; an open one with `deliver`
  // alone is a full delivery, so a review-only one must lose `deliver-review` last or the retry merges it.
  const order = pr.merged_at ? ["deliver-review", "deliver"] : ["deliver", "deliver-review"];
  const present = labels(pr);
  for (const label of ["deliver-attended", ...order]) {
    if (!present.has(label)) continue;
    try {
      await io.api(`issues/${number}/labels/${label}`, undefined, "DELETE");
    } catch (error) {
      // GitHub returned 404 after an observed labelled PR had already completed Ship; verify the desired state.
      if (labels(await io.api(`pulls/${number}`)).has(label)) throw error;
    }
  }
}

async function synced(number: number, head: string, base: string, io: DeliveryIO) {
  const until = Date.now() + 15 * 60_000;
  for (;;) {
    const pr = await io.api(`pulls/${number}`);
    if (pr.merged_at) return pr;
    if (pr.head.sha !== head && (await io.contains(base, pr.head.sha))) return pr;
    if (Date.now() > until) throw new Error("已请求同步 main，15 分钟内没有看到同步后的提交，稍后重试");
    await io.wait();
  }
}

/** 全伪冲突已被自动解决并推到 head 分支：head 变了，交付要从新的 head 重新开始（审查、检查、合并）。 */
export class DeliveryResolved extends Error {
  readonly head: string;

  constructor(head: string) {
    super(`伪冲突已自动解决，head 更新为 ${head.slice(0, 12)}，重新交付`);
    this.head = head;
  }
}

async function ensureConflictFree(pr: any, head: string, io: DeliveryIO, repo: string, number: number) {
  if (pr.mergeable !== false && pr.mergeable_state !== "dirty") return;
  const outcome = await conflictRefusal(io, repo, number, head, pr.head.ref);
  if ("resolved" in outcome) throw new DeliveryResolved(outcome.resolved);
  throw outcome;
}

function ensureOpen(pr: any, head: string, changed: string) {
  if (pr.head.sha !== head) throw new DeliverySuperseded(changed);
  if (pr.base.ref !== "main" || pr.state !== "open")
    throw new DeliveryRefusal("改动已关闭或目标分支已变更，只合并到 main。", head);
}

const decision = (review: Reviewed) => (Array.isArray(review) ? { findings: review } : review);
type Decision = ReturnType<typeof decision>;

// An unnamed exemption ("") and an actual review (null) have different permissions and attestations.
const exemption = (review: Decision) => ("exempt" in review ? (review.exempt ?? "") : null);
function attestation(review: Decision, exempt: string | null) {
  if (exempt !== null) return exempt ? `${exempt} 写的改动按策略免审` : "此提交按策略免审";
  return "docsOnly" in review ? "只改内部文档，按策略免审" : "此提交审查通过";
}

type Prepared = {
  head: string;
  base: string;
  exempt: string | null;
  passed: string;
  check: CheckWindow;
};

export async function deliver(
  repo: string,
  number: number,
  io: DeliveryIO,
  testLocalHealth = false,
): Promise<Delivered> {
  const reviewOnly = async (pr: any): Promise<Delivered> => {
    const summary = "审查完成，未发现待处理的高/中风险问题，未合并或发布";
    await status(io, pr.head.sha, "delivery", "success", summary);
    await clearLabels(number, pr, io);
    await io.report?.("reviewed", pr.head.sha);
    return { summary, reviewOnly: true };
  };
  const withdrawn = async (head: string): Promise<Delivered> => {
    await status(io, head, "delivery", "success", "交付标记已撤回，未合并或发布");
    await io.report?.("withdrawn", head);
    return { summary: "交付标记已撤回" };
  };
  let pr = await io.api(`pulls/${number}`);
  if (!labels(pr).has("deliver") || (!pr.merged_at && pr.state !== "open")) return { summary: "没有待交付的标记" };
  if (pr.head.repo?.full_name !== repo || pr.base.ref !== "main")
    throw new DeliveryRefusal("只处理本仓库分支到 main 的合并请求", pr.head.sha);
  if (pr.auto_merge) await disableAuto(number, io);
  let head: string = pr.head.sha;
  const accept = async () => {
    await status(io, head, "delivery", "pending", "正在审查、检查和核实发布");
    await io.report?.("accepted", head);
  };
  if (io.verifyReview) await accept();
  const settingsAt = async (commit: string) => {
    const file = await io.api(`contents/ops/delivery.json?ref=${commit}`);
    const read = settings(JSON.parse(Buffer.from(file.content, "base64").toString("utf8")), testLocalHealth);
    if (read.repo !== repo) throw new Error("main 的 repo 设置与交付仓库不一致");
    if (io.reviewStatus) read.review.status = io.reviewStatus;
    return read;
  };
  let config = await settingsAt((await io.api("git/ref/heads/main")).object.sha);
  if (!pr.merged_at && !io.verifyReview) {
    // The label stays on after findings, so another event lands here: a second review that misses them would merge the commit.
    // The review status keeps the record, since a failed round writes its error over `delivery`.
    const { statuses } = await io.api(`commits/${head}/status?per_page=100`);
    if (statuses.some((item: any) => item.context === config.review.status && item.state === "failure"))
      return { summary: "这个提交审查发现过问题，修复后推新提交才会重审" };
  }
  if (!io.verifyReview) await accept();
  // Sync inside the run: a thrown sync waits out the hub's growing retry backoff while main keeps moving.
  // When withMergeLock is present, review and the initial full check run concurrently across PRs of the same repo;
  // only the final merge (and any re-sync if main moved in the meantime) takes the per-repo lock, which is released
  // before Ship tracking (waitLive) or while waiting on external approval (auto_merge).
  let round = 0;
  if (io.checkRerun?.head !== head) io.checkRerun = { head, began: io.askedAt ?? io.now?.() ?? Date.now() };
  const began = io.checkRerun.began;
  let requiredSince: number | undefined;
  let prechecked: Prepared | undefined;
  const retrySync = () => {
    if (round >= 3) throw new Error("main 已前进，稍后重新同步和检查");
    return "restart" as const;
  };
  const refuseReview = async (reason: string): Promise<never> => {
    await status(io, head, config.review.status, "failure", reason);
    throw new DeliveryRefusal(reason, head);
  };
  const prepare = async (inLock: boolean): Promise<Prepared | Delivered | "restart" | "done"> => {
    try {
      await ensureConflictFree(pr, head, io, repo, number);
    } catch (error) {
      // 全伪冲突已自动解决并推到 head 分支：重读 PR 拿新 head，本轮从新 head 重新开始（审查、检查、合并）。
      if (error instanceof DeliveryResolved) {
        pr = await io.api(`pulls/${number}`);
        if (pr.merged_at) return "done";
        head = pr.head.sha;
        io.checkRerun = { head, began };
        await status(io, head, "delivery", "pending", "伪冲突已自动解决，正在审查、检查和核实发布");
        return "restart";
      }
      throw error;
    }
    let base = (await io.api("git/ref/heads/main")).object.sha;
    const check = checkWindow(head, io);
    const prior = prechecked;
    prechecked = undefined;
    // A project that doesn't follow main keeps its initial check even when main moved before lock acquisition.
    if (inLock && prior?.head === head && (prior.base === base || config.check.follow_main === false)) return prior;
    if (!(await io.contains(base, head))) {
      try {
        await io.api(`pulls/${number}/update-branch`, { expected_head_sha: head }, "PUT");
      } catch (error) {
        const live = await io.api(`pulls/${number}`);
        if (!live.merged_at && live.head.sha === head) throw error;
      }
      pr = await synced(number, head, base, io);
      if (pr.merged_at) return "done";
      if (!(await io.contains(head, pr.head.sha)))
        throw new DeliverySuperseded("同步后的分支不包含原来的提交，等待重新交付");
      head = pr.head.sha;
      io.checkRerun = { head, began };
      await status(io, head, "delivery", "pending", "已同步 main，正在审查、检查和核实发布");
      // GitHub syncs with main as it is by then, which may be newer than what was read above: against the older one, those
      // commits would be reviewed as the branch's own.
      base = (await io.api("git/ref/heads/main")).object.sha;
      if (!(await io.contains(base, head))) return retrySync();
    }
    // The settings of the main this round is against: a newer one may add the health check its release has to pass.
    config = await settingsAt(base);
    // A workflow that restarts on description edits must wait for the review.
    const started = pr.draft && !config.check.ready_after_review && !labels(pr).has("deliver-review");
    if (started) await markReady(number, head, config, io, check);
    const reviewed = decision(await io.review(pr, config, base));
    const exempt = exemption(reviewed);
    const current = await io.api(`pulls/${number}`);
    if (current.merged_at) {
      pr = current;
      return "done";
    }
    if (current.head.sha !== head) throw new DeliverySuperseded("审查期间提交变了，等待重新交付");
    if ("blocked" in reviewed) return refuseReview(reviewed.blocked);
    if ("changed" in reviewed) {
      pr = current;
      return "restart";
    }
    if ("findings" in reviewed && reviewed.findings.length) {
      await status(io, head, "delivery", "failure", FINDINGS);
      // Last: once this stands nothing reviews the commit again, so a failed write must not keep the findings from going out.
      await status(io, head, config.review.status, "failure", FINDINGS);
      return { summary: "审查清单已出，待负责人核实处理", findings: reviewed.findings, head };
    }
    if (labels(current).has("deliver-review")) {
      if (exempt === null) return reviewOnly(current);
      // Asked for after this round let the change through without a review: the next round reviews it.
      pr = current;
      return "restart";
    }
    await io.report?.("checking", head);
    if (current.draft && !started) await markReady(number, head, config, io, check);
    return { head, base, exempt, passed: attestation(reviewed, exempt), check };
  };
  type Stage = Delivered | "need_lock" | "done";
  const checkAndMerge = async (ready: Prepared, inLock: boolean): Promise<Stage | "restart"> => {
    const { base, exempt, passed, check } = ready;
    let merging = false;
    let autoRequested = false;
    const stopAuto = async () => {
      if (pr.auto_merge || autoRequested) {
        await disableAuto(number, io);
        pr.auto_merge = null;
        autoRequested = false;
      }
    };
    const requestMerge = async (): Promise<Delivered | "restart" | "done" | "pending"> => {
      const checked = pr;
      pr = await io.api(`pulls/${number}`);
      if (pr.merged_at) return "done";
      ensureOpen(pr, head, "要合并的提交变了，等待重新交付");
      const present = labels(pr);
      if (!present.has("deliver")) {
        await stopAuto();
        return withdrawn(head);
      }
      if (pr.body !== checked.body || present.has("deliver-review") || pr.auto_merge) {
        await stopAuto();
        return "restart";
      }
      await status(io, head, config.review.status, "success", `${passed}，完整检查通过`);
      if (!merging) await io.report?.("merging", head);
      merging = true;
      const auto = io.enableAuto && !config.admin_merge.includes(pr.user.login) ? io.enableAuto : undefined;
      try {
        if (auto) {
          autoRequested = true;
          await auto(pr);
        } else await io.merge(pr, config);
      } catch (error) {
        // The request can be accepted before its response is lost. Read back before any retry.
        pr = await io.api(`pulls/${number}`);
        if (!pr.merged_at && !(auto && pr.auto_merge)) throw error;
      }
      pr = await io.api(`pulls/${number}`);
      if (pr.merged_at) return "done";
      if (!auto || !pr.auto_merge) throw new Error("尚未确认合并，稍后继续核实");
      return "pending";
    };
    try {
      for (;;) {
        const state = await fullCheck(head, config, io, check.after, check.startedAt);
        pr = await io.api(`pulls/${number}`);
        if (pr.merged_at) return "done";
        ensureOpen(pr, head, "检查期间提交变了，等待重新交付");
        try {
          await ensureConflictFree(pr, head, io, repo, number);
        } catch (error) {
          // 检查期间又出现伪冲突并被自动解决：head 变了，回到 prepare 用新 head 重来。
          if (error instanceof DeliveryResolved) {
            pr = await io.api(`pulls/${number}`);
            if (pr.merged_at) return "done";
            head = pr.head.sha;
            io.checkRerun = { head, began };
            await stopAuto();
            return "restart";
          }
          throw error;
        }
        const present = labels(pr);
        if (!present.has("deliver")) {
          await stopAuto();
          return withdrawn(head);
        }
        if (present.has("deliver-review")) {
          await stopAuto();
          if (exempt === null && !io.verifyReview) return reviewOnly(pr);
          return "restart";
        }
        if (state === "stalled") {
          if (io.checkRecovery?.head === head)
            throw new DeliveryRefusal(
              "已重新触发一次，必需检查仍未开始。请核对 GitHub Actions 和执行器的接单状态，恢复后重新交付。",
              head,
            );
          await stopAuto();
          await io.api(`pulls/${number}/draft`, {}, "POST");
          io.checkRecovery = { head, after: check.after };
          await markReady(number, head, config, io, check);
          continue;
        }
        if (state === "failed") {
          if (await rerunFailed(head, config, io, check, stopAuto)) continue;
          throw new DeliveryRefusal(`完整检查没有通过。查看 https://github.com/${repo}/pull/${number}/checks`, head);
        }
        if (state === "passed" || pr.auto_merge) {
          const required = config.check.required;
          const description = required && (await requiredCheck(required, number, head, io));
          if (description === "failed")
            throw new DeliveryRefusal(`“${required}”没有通过。请核对说明并重新交付。`, head);
          if (description === "waiting") {
            await stopAuto();
            const now = io.now?.() ?? Date.now();
            requiredSince ??= now;
            if (now - requiredSince > 180_000)
              throw new DeliveryRefusal(`还没有看到当前说明的“${required}”结果，请核实后重新交付。`, head);
            await io.wait();
            continue;
          }
          // Once this PR's own check is green, take the per-repo merge lock so only the final sync/merge serializes.
          if (!inLock && io.withMergeLock && !pr.auto_merge) {
            prechecked = ready;
            return "need_lock";
          }
          if (config.check.follow_main !== false && (await io.api("git/ref/heads/main")).object.sha !== base) {
            await stopAuto();
            return retrySync();
          }
          const behind = await io.verifyTools?.(head);
          if (behind) throw new DeliveryRefusal(behind, head);
          const resultOfReview = await io.verifyReview?.(pr, config, base);
          if (resultOfReview) {
            const verified = decision(resultOfReview);
            if ("blocked" in verified) {
              await stopAuto();
              return await refuseReview(verified.blocked);
            }
            if ("changed" in verified || exemption(verified) !== exempt) {
              await stopAuto();
              return "restart";
            }
          }
          if (state === "passed" && !pr.auto_merge) {
            const next = await requestMerge();
            if (next !== "pending") return next;
          }
          // Wait for approval outside the lock, even if someone else armed auto-merge while we were acquiring it.
          if (inLock && pr.auto_merge) return "done";
        }
        try {
          await io.wait();
        } catch (error) {
          // A finished run waits too when its required job was skipped or isn't there; only one still going ends on its own.
          const going = state === "waiting" ? await newestCheck(head, config, io) : undefined;
          if (going && going.id > check.after && going.status !== "completed")
            throw new ChecksStillRunning(head, error);
          throw error;
        }
      }
    } catch (error) {
      await stopAuto();
      throw error;
    }
  };
  const runRounds = async (inLock: boolean): Promise<Stage> => {
    while (!pr.merged_at) {
      round++;
      const ready = await prepare(inLock);
      if (ready === "restart") continue;
      if (ready === "done" || "summary" in ready) return ready;
      const stage = await checkAndMerge(ready, inLock);
      if (stage !== "restart") return stage;
    }
    return "done";
  };
  let stage = await runRounds(false);
  while (stage === "need_lock" && io.withMergeLock) {
    // Do not count the unlocked pre-check round against the 3-round sync budget inside the lock.
    round = Math.max(0, round - 1);
    stage = await io.withMergeLock(() => runRounds(true));
    if (stage === "done" && !pr.merged_at && pr.auto_merge) {
      stage = await runRounds(false);
    }
  }
  if (stage !== "done" && stage !== "need_lock") return stage;
  io.cleanupReview?.(number);
  const merge = pr.merge_commit_sha;
  const shipped = await waitLive(merge, config, io, pr.head.sha);
  const summary = !shipped
    ? "已合并；项目没有线上服务"
    : shipped.phase === "docs_only"
      ? `仅内部文档变化，已合并，无需发布。已核实线上版本 ${shipped.release}`
      : `已发布并核实线上版本 ${shipped.release}`;
  await status(io, pr.head.sha, "delivery", "success", summary);
  await clearLabels(number, pr, io);
  await io.report?.(shipped?.phase ?? "merged", pr.head.sha, { merge, ship: shipped?.ship });
  return { summary, merged: merge };
}
