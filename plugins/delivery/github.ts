// The delivery's way to GitHub: the signed-in `gh`, conditional ETag caching (304 = zero rate-limit cost), and bare
// Git objects fetched into a scratch folder.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { DeliveryIO, DeliveryReport } from "./delivery.ts";
import { parseIncludedHttp, readCached, writeCached } from "./etag.ts";
import { createMergeLock } from "./merge-lock.ts";
import { DIFF, git, liveRelease, releaseRequired, REPO, resolveCommit, type Settings } from "./project.ts";
import { triageInBare, type ConflictFileTriage } from "./conflict.ts";
import { readSharedPolicy, reviewDelivery } from "./review.ts";
import { ledger } from "./review-ledger.ts";
import { cleanupReviewSession, defaultSessionDir } from "./review-sessions.ts";

const LONGEST_WAIT = 1800000;
// Fast adaptive polling: ETag 304 Not Modified costs zero rate-limit quota, so polling every 5s (then 10s after 2 min)
// cuts check/sync/ship latency by 3-6x without exhausting the 5,000/hr user API budget.
const POLL_FAST = 5_000;
const POLL_STEADY = 10_000;
const FAST_WINDOW = 120_000;
class GitHubHiccup extends Error {}
export function isGitHubHiccup(error: unknown): boolean {
  return error instanceof GitHubHiccup || (error instanceof Error && !!error.cause && isGitHubHiccup(error.cause));
}

export type DeliveryOptions = {
  autoMerge?: boolean;
  toolkit?: string;
  reviewByAgent?: boolean;
  riskCommand?: string;
  reviewPolicy?: string;
  reviewStatus?: string;
  report?: DeliveryReport;
  mergeLock?: boolean;
  lockDir?: string;
  cacheDir?: string;
  sessionDir?: string;
};

const GH = { encoding: "utf8", timeout: 60000, maxBuffer: 32 * 1024 * 1024 } as const;
function ghFailure(error: unknown) {
  const stderr = (error as { stderr?: string }).stderr?.trim();
  return stderr && /\bHTTP 5\d\d\b|Something went wrong while executing your query/.test(stderr)
    ? new GitHubHiccup(stderr)
    : error;
}

export function gh(args: string[], input?: object) {
  const stdin = input === undefined ? undefined : JSON.stringify(input);
  try {
    return execFileSync("gh", args, { ...GH, input: stdin, stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw ghFailure(error);
  }
}

/** The same call without holding the process, so several questions can be out at once. */
function ghTogether(args: string[]) {
  return new Promise<string>((resolve, reject) => {
    execFile("gh", args, GH, (error, stdout, stderr) =>
      error ? reject(ghFailure(Object.assign(error, { stdout, stderr }))) : resolve(stdout.trim()),
    ).stdin?.end();
  });
}

function cachedArgs(endpoint: string, cacheDir?: string) {
  const cached = readCached(endpoint, cacheDir);
  const args = ["api", endpoint, "--method", "GET", "-i", ...(cached ? ["-H", `If-None-Match: ${cached.etag}`] : [])];
  return { cached, args };
}
type Cached = ReturnType<typeof readCached>;
type Answer = { text: string; headers?: Map<string, string> };

/** Real `gh api -i` exits with status 1 and stderr `gh: HTTP 304` on 304 Not Modified. */
function notModified(cached: Cached, error: unknown): Answer {
  const err = error as { stdout?: string; stderr?: string };
  const stdout = typeof err.stdout === "string" ? err.stdout.trim() : "";
  const stderr = typeof err.stderr === "string" ? err.stderr : "";
  const parsed = stdout ? parseIncludedHttp(stdout) : null;
  if (cached && (parsed?.status === 304 || /\bHTTP\s+304\b/i.test(stderr))) {
    return { text: cached.body, headers: parsed?.headers ?? new Map() };
  }
  throw error;
}

function answered(endpoint: string, cached: Cached, raw: string, cacheDir?: string): Answer {
  const parsed = parseIncludedHttp(raw);
  if (!parsed) return { text: raw };
  if (parsed.status === 304 && cached) return { text: cached.body, headers: parsed.headers };
  const etag = parsed.headers.get("etag");
  const hasNext = /\brel="next"/.test(parsed.headers.get("link") ?? "");
  if (parsed.status >= 200 && parsed.status < 300 && etag && !hasNext) {
    writeCached(endpoint, etag, parsed.body, cacheDir);
  }
  return { text: parsed.body, headers: parsed.headers };
}

function ghGetCached(endpoint: string, cacheDir?: string): Answer {
  const { cached, args } = cachedArgs(endpoint, cacheDir);
  let raw: string;
  try {
    raw = gh(args);
  } catch (error) {
    return notModified(cached, error);
  }
  return answered(endpoint, cached, raw, cacheDir);
}

async function ghGetCachedTogether(endpoint: string, cacheDir?: string): Promise<Answer> {
  const { cached, args } = cachedArgs(endpoint, cacheDir);
  let raw: string;
  try {
    raw = await ghTogether(args);
  } catch (error) {
    return notModified(cached, error);
  }
  return answered(endpoint, cached, raw, cacheDir);
}

export function github(repo: string, cacheDir?: string) {
  if (!REPO.test(repo)) throw new Error("仓库要写成 owner/name");
  return async (path: string, body?: any, method = body === undefined ? "GET" : "POST") => {
    const ready = /^pulls\/(\d+)\/(ready|draft)$/.exec(path);
    if (ready) {
      gh(["pr", "ready", ready[1], "--repo", repo, ...(ready[2] === "draft" ? ["--undo"] : [])]);
      return {};
    }
    const endpoint = `repos/${repo}/${path}`;
    if (method === "GET" && body === undefined) {
      const { text } = ghGetCached(endpoint, cacheDir);
      return text ? JSON.parse(text) : {};
    }
    const text = gh(["api", endpoint, "--method", method, ...(body === undefined ? [] : ["--input", "-"])], body);
    return text ? JSON.parse(text) : {};
  };
}

function listed({ text, headers }: Answer): { rows: any[]; more: boolean } {
  const data = text ? JSON.parse(text) : [];
  // Without headers it is plain JSON from a non-HTTP shim (or a --slurp compatible array).
  if (!headers) return { rows: Array.isArray(data) ? data.flat() : [], more: false };
  if (/\brel="next"/.test(headers.get("link") ?? "")) return { rows: [], more: true };
  return { rows: Array.isArray(data) ? data : [], more: false };
}

function endpointOf(repo: string, path: string) {
  if (!REPO.test(repo)) throw new Error("仓库要写成 owner/name");
  return `repos/${repo}/${path}`;
}

export function pages(repo: string, path: string, cacheDir?: string): any[] {
  const endpoint = endpointOf(repo, path);
  const { rows, more } = listed(ghGetCached(endpoint, cacheDir));
  return more ? JSON.parse(gh(["api", endpoint, "--paginate", "--slurp"])).flat() : rows;
}

/** pages and a single read for callers that ask several questions at once (the poll). */
export async function pagesTogether(repo: string, path: string, cacheDir?: string): Promise<any[]> {
  const endpoint = endpointOf(repo, path);
  const { rows, more } = listed(await ghGetCachedTogether(endpoint, cacheDir));
  return more ? JSON.parse(await ghTogether(["api", endpoint, "--paginate", "--slurp"])).flat() : rows;
}
export async function readTogether(repo: string, path: string, cacheDir?: string): Promise<any> {
  const { text } = await ghGetCachedTogether(endpointOf(repo, path), cacheDir);
  return text ? JSON.parse(text) : {};
}

const commitSha = /^[a-f0-9]{40}$/;
const commitPrefix = /^[a-f0-9]{7,40}$/;

function decoded(file: { content: string }) {
  return JSON.parse(Buffer.from(file.content, "base64").toString("utf8"));
}

export function createIO(repo: string, folder: string, options: DeliveryOptions = {}): DeliveryIO {
  const api = github(repo, options.cacheDir);
  const bare = join(folder, "objects.git");
  const started = Date.now();
  let initialized = false;
  const fetched = new Set<string>();
  const localCommit = (sha: string) => (initialized && commitPrefix.test(sha) ? resolveCommit(bare, sha) : undefined);
  const fetchObjects = (...refs: string[]) => {
    if (!initialized) {
      mkdirSync(bare, { recursive: true });
      git(bare, "init", "--bare", "--template=");
      git(bare, "config", "remote.origin.url", `https://github.com/${repo}.git`);
      initialized = true;
    }
    const missing = refs.filter((ref) => !commitSha.test(ref) || (!fetched.has(ref) && !localCommit(ref)));
    if (missing.length) {
      git(bare, "fetch", "--no-tags", "origin", ...missing);
      missing.filter((ref) => commitSha.test(ref)).forEach((ref) => fetched.add(ref));
    }
  };
  const ancestors = new Map<string, boolean>();
  let reviewer: number | undefined;
  const sessionDir = options.sessionDir ?? defaultSessionDir();
  async function checkReview(pr: any, config: Settings, main: string, verifyOnly: boolean) {
    fetchObjects(main, pr.head.sha);
    const previousHead = ledger(pr.body).rounds.at(-1)?.head;
    if (previousHead && commitSha.test(previousHead) && previousHead !== pr.head.sha) {
      try {
        fetchObjects(previousHead);
      } catch {
        /* a garbage-collected force-pushed commit is simply treated as absent */
      }
    }
    const policy = options.reviewPolicy
      ? await readSharedPolicy(options.reviewPolicy, (r) => github(r, options.cacheDir))
      : undefined;
    return reviewDelivery(bare, join(folder, `review-${pr.head.sha}`), main, pr, config, {
      api,
      statuses: (sha) => pages(repo, `commits/${sha}/statuses?per_page=100`, options.cacheDir),
      policy,
      reviewerId: () => (reviewer ??= Number(gh(["api", "user", "--jq", ".id"]))),
      reviewByAgent: options.reviewByAgent,
      riskCommand: options.riskCommand,
      verifyOnly,
      onReview: () => options.report?.("reviewing", pr.head.sha),
      repo,
      sessionDir,
    });
  }
  const kit =
    options.toolkit && options.toolkit.toLowerCase() !== repo.toLowerCase()
      ? github(options.toolkit, options.cacheDir)
      : null;
  const mergeLock = options.mergeLock ? createMergeLock(repo, options.lockDir) : undefined;
  const squash = (pr: any) => api(`pulls/${pr.number}/merge`, { sha: pr.head.sha, merge_method: "squash" }, "PUT");
  return {
    api,
    review: (pr, config, main) => checkReview(pr, config, main, false),
    verifyReview: (pr, config, main) => checkReview(pr, config, main, true),
    async descriptionSince(number) {
      const [owner, name] = repo.split("/");
      const result = JSON.parse(
        gh(["api", "graphql", "--input", "-"], {
          query:
            "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){createdAt lastEditedAt}}}",
          variables: { owner, name, number },
        }),
      );
      const pr = result.data.repository.pullRequest;
      return Date.parse(pr.lastEditedAt ?? pr.createdAt);
    },
    cleanupReview: (number) => cleanupReviewSession(repo, number, sessionDir),
    reviewStatus: options.reviewStatus,
    report: options.report,
    now: Date.now,
    async triageConflict(main: string, head: string) {
      // 先确保 main 与 head 都在裸仓库里（fetchObjects 会跳过已存在的），再在裸仓库上分诊。
      fetchObjects(main, head);
      return triageInBare(git, bare, main, head);
    },
    /**
     * 自动解决全伪冲突：纯 plumbing 在裸仓库的隔离 index 里构造合并提交（零检出、零工作区）。
     * 算法：从 head 的树出发，叠加 main 独有的非冲突改动，冲突文件用分诊算好的并集覆盖；
     * 合并提交的双亲是 [main, head]，head 分支推到它。只在分诊判定全部是「清单追加」伪冲突时调用。
     * 返回新的 head commit sha；任何一步失败都抛出，由调用方退回给人。
     */
    async resolveConflicts(main: string, head: string, branch: string, files: ConflictFileTriage[]) {
      fetchObjects(main, head);
      const index = join(folder, `resolve-${head.slice(0, 12)}.idx`);
      const scratch = join(folder, `resolve-${head.slice(0, 12)}`);
      rmSync(index, { force: true });
      rmSync(scratch, { recursive: true, force: true });
      mkdirSync(scratch, { recursive: true });
      const withIndex = (args: string[], input?: string) =>
        execFileSync("git", args, {
          cwd: bare,
          encoding: "utf8",
          timeout: 60000,
          input,
          env: { ...process.env, GIT_INDEX_FILE: index },
        }).trim();
      try {
        const base = git(bare, "merge-base", main, head);
        // 从 head 的树出发：head 的改动（含非冲突文件）全部保留。
        withIndex(["read-tree", `${head}^{tree}`]);
        // 分诊给出的冲突文件路径 → 并集内容。
        const union = new Map(files.map((file) => [file.path, file]));
        // main 相对 base 改过的文件、head 相对 base 改过的文件。
        const changed = (from: string, to: string) =>
          git(bare, "diff", ...DIFF, "--name-only", "-z", from, to, "--")
            .split("\0")
            .filter(Boolean);
        const mainChanged = changed(base, main);
        const headChanged = new Set(changed(base, head));
        // 只 main 改过、head 没碰的文件：取 main 的版本（这些不构成冲突，main 的改动要保留）。
        for (const path of mainChanged) {
          if (headChanged.has(path)) continue;
          const mode = git(bare, "ls-tree", main, "--", path).split(/\s+/)[0];
          const blob = git(bare, "rev-parse", `${main}:${path}`);
          withIndex(["update-index", "--cacheinfo", `${mode},${blob},${path}`]);
        }
        // 两侧都改过的文件：分诊判定为伪冲突的用并集；其余（理论上不该出现，分诊已保证全伪）保守抛出。
        for (const path of mainChanged) {
          if (!headChanged.has(path)) continue;
          const file = union.get(path);
          if (!file || file.kind !== "append") throw new Error(`文件 ${path} 不是分诊认可的伪冲突，不能自动解决`);
          const mode = git(bare, "ls-tree", head, "--", path).split(/\s+/)[0];
          const blob = withIndex(["hash-object", "-w", "--stdin"], file.merged);
          withIndex(["update-index", "--cacheinfo", `${mode},${blob},${path}`]);
        }
        const tree = withIndex(["write-tree"]);
        const merged = withIndex([
          "commit-tree",
          tree,
          "-p",
          main,
          "-p",
          head,
          "-m",
          "merge: 自动并入 main（清单追加伪冲突已解决）",
        ]);
        // 把合并提交推到 head 分支：走裸仓库的 origin 远端（它的 URL 受 git insteadOf 约束，测试里可指向本地目录），
        // 生产环境由 git 的凭据系统（gh 登录的 credential helper）提供 token。
        execFileSync("git", ["push", "origin", `${merged}:refs/heads/${branch}`], {
          cwd: bare,
          encoding: "utf8",
          timeout: 60000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        return merged;
      } finally {
        rmSync(index, { force: true });
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    ...(mergeLock && {
      withMergeLock: <T>(fn: () => Promise<T>) => mergeLock(fn, { deadline: started + LONGEST_WAIT }),
    }),
    ...(options.autoMerge && {
      async enableAuto(pr: any) {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            gh([
              "pr",
              "merge",
              String(pr.number),
              "--repo",
              repo,
              "--auto",
              "--squash",
              "--match-head-commit",
              pr.head.sha,
            ]);
            return;
          } catch (error) {
            const stderr = String((error as { stderr?: unknown })?.stderr ?? (error as Error)?.message ?? "");
            // GitHub GraphQL rejects enablePullRequestAutoMerge with "unstable status" or "clean status" right after
            // required checks pass or while a just-posted commit status settles: fall back to direct squash merge.
            if (!/in (?:unstable|clean) status/i.test(stderr)) throw error;
            try {
              if ((await squash(pr))?.merged) return;
            } catch (mergeError) {
              if (attempt === 2) throw mergeError;
            }
            if (attempt === 2) throw error;
            await setTimeout(2_000);
          }
        }
      },
    }),
    ...(kit && {
      async verifyTools(head: string) {
        const installed = decoded(await api(`contents/ops/delivery/kit.json?ref=${head}`)).kit;
        const main = (await kit("git/ref/heads/main")).object.sha;
        const latest = (await kit(`commits?sha=${main}&path=delivery&per_page=1`))[0]?.sha;
        if (!commitSha.test(installed ?? "") || !commitSha.test(latest ?? ""))
          throw new Error("无法识别项目安装的交付工具或工具仓库 main 上的版本");
        const includes = async (base: string, head: string) =>
          base === head || ["ahead", "identical"].includes((await kit(`compare/${base}...${head}`)).status);
        if ((await includes(installed, main)) && (await includes(latest, installed))) return null;
        return `ops/delivery/ 装的是 ${options.toolkit} ${installed.slice(0, 12)}，不是 main 上的最新版（交付工具最近一次改在 ${latest.slice(0, 12)}）。请重新安装并提交后再交付。`;
      },
    }),
    async merge(pr, config) {
      if (config.admin_merge.includes(pr.user.login)) {
        const number = String(pr.number);
        gh(["pr", "merge", number, "--repo", repo, "--squash", "--admin", "--match-head-commit", pr.head.sha]);
        return;
      }
      const result = await squash(pr);
      if (!result.merged) throw new Error("GitHub 没有接受合并");
    },
    async disableAuto(number) {
      gh(["pr", "merge", String(number), "--repo", repo, "--disable-auto"]);
    },
    prepareShip() {
      // Every older Ship run would otherwise consume a compare request, even when the exact merge is already live.
      fetchObjects("refs/heads/main");
    },
    async contains(base, head) {
      if (base === head) return true;
      const key = `${base}:${head}`;
      if (!ancestors.has(key)) {
        if (initialized && commitPrefix.test(base) && commitPrefix.test(head)) {
          try {
            git(bare, "merge-base", "--is-ancestor", base, head);
            ancestors.set(key, true);
            return true;
          } catch (error) {
            const status = (error as { status?: number }).status;
            // All objects in this scratch repository are fetched with their full history.
            if (status === 1) {
              ancestors.set(key, false);
              return false;
            }
            if (status !== 128) throw error;
          }
        }
        const { status } = await api(`compare/${base}...${head}`);
        ancestors.set(key, ["ahead", "identical"].includes(status));
      }
      return ancestors.get(key)!;
    },
    async releaseRequired(base, head, patterns) {
      let full;
      try {
        full = localCommit(base) ?? (base.length < 40 ? (await api(`commits/${base}`)).sha : base);
        fetchObjects(full, head);
      } catch (error) {
        if (isGitHubHiccup(error)) throw error;
        return true;
      }
      return releaseRequired(bare, full, head, patterns);
    },
    live: liveRelease,
    async wait() {
      const elapsed = Date.now() - started;
      if (elapsed > LONGEST_WAIT) throw new Error("等待超过半小时，保留远端状态，稍后继续核实");
      await setTimeout(elapsed < FAST_WINDOW ? POLL_FAST : POLL_STEADY);
    },
  };
}
