import fs from "node:fs";
import path from "node:path";

export type NumberMap = Record<string, number>;
export interface RepoIdentity { repoId: string; nameWithOwner: string }
export function repositoryId(value: unknown): string {
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  throw new Error("Invalid GitHub repository ID");
}
export interface CommitStats { add: NumberMap; del: NumberMap }
export interface ApiPage<T> { data: T; next: string | null }
export type RequestPage = <T>(path: string) => Promise<ApiPage<T> | null>;

interface CacheEntry extends CommitStats {
  nameWithOwner: string;
  lastDate: string | null;
  boundaryShas: string[];
  // New: SHA of the repository's default-branch HEAD at the last completed scan.
  lastHeadSha?: string;
}
type Cache = { version: 1; repositories: Record<string, CacheEntry>; unresolvedByName: Record<string, unknown> };
type Commit = {
  sha: string;
  parents?: Array<{ sha: string }>;
  author?: { login?: string | null } | null;
  commit?: { author?: { date?: string | null }; committer?: { date?: string | null } };
};
type CommitDetails = { files?: Array<{ filename: string; additions?: number; deletions?: number }> };
type Comparison = { status: string; ahead_by: number; behind_by: number; total_commits: number; commits: Commit[] };

export const CONTRIB_EXCLUDE = new Set(["Markdown", "MDX", "YAML", "JSON", "TOML", "TeX", "CSS", "HTML"]);
const EXT_LANGUAGE: Record<string, string> = {
  js:"JavaScript",jsx:"JavaScript",mjs:"JavaScript",cjs:"JavaScript",ts:"TypeScript",tsx:"TypeScript",
  py:"Python",pyw:"Python",java:"Java",kt:"Kotlin",kts:"Kotlin",scala:"Scala",groovy:"Groovy",
  c:"C",h:"C",cpp:"C++",cc:"C++",cxx:"C++",hpp:"C++",hh:"C++",hxx:"C++",cppm:"C++",cs:"C#",
  go:"Go",rs:"Rust",rb:"Ruby",php:"PHP",swift:"Swift",dart:"Dart",m:"Objective-C",mm:"Objective-C++",
  sh:"Shell",bash:"Shell",zsh:"Shell",ps1:"PowerShell",lua:"Lua",r:"R",jl:"Julia",pl:"Perl",
  ex:"Elixir",exs:"Elixir",erl:"Erlang",hs:"Haskell",clj:"Clojure",elm:"Elm",nim:"Nim",
  html:"HTML",htm:"HTML",css:"CSS",scss:"SCSS",sass:"Sass",less:"Less",vue:"Vue",svelte:"Svelte",
  astro:"Astro",sql:"SQL",graphql:"GraphQL",gql:"GraphQL",json:"JSON",yaml:"YAML",yml:"YAML",
  toml:"TOML",md:"Markdown",mdx:"MDX",tex:"TeX",ipynb:"Jupyter Notebook",sol:"Solidity",zig:"Zig",qml:"QML"
};
const IGNORED = new Set(["package-lock.json","yarn.lock","pnpm-lock.yaml","composer.lock","cargo.lock","poetry.lock","go.sum"]);
export function languageOf(filename: string): string | null {
  const base = filename.split("/").pop()?.toLowerCase() ?? "";
  if (IGNORED.has(base) || base.endsWith(".min.js") || base.endsWith(".min.css")) return null;
  if (base === "dockerfile") return "Dockerfile";
  return EXT_LANGUAGE[base.split(".").pop() ?? ""] ?? null;
}
const validMap = (v: unknown): v is NumberMap =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every(n => Number.isSafeInteger(n) && (n as number) >= 0);
const isSha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/.test(v);
function readCache(file: string): Cache {
  const value = JSON.parse(fs.readFileSync(file, "utf8")) as Cache;
  if (value?.version !== 1 || !value.repositories || Array.isArray(value.repositories) ||
      typeof value.repositories !== "object" || !value.unresolvedByName ||
      Array.isArray(value.unresolvedByName) || typeof value.unresolvedByName !== "object" ||
      Object.keys(value.unresolvedByName).length) throw new Error("Missing or unresolved ID contribution cache");
  for (const [id, entry] of Object.entries(value.repositories)) {
    repositoryId(id);
    if (!entry || typeof entry.nameWithOwner !== "string" || !/^[^/]+\/[^/]+$/.test(entry.nameWithOwner) ||
        (entry.lastDate !== null && typeof entry.lastDate !== "string") ||
        !Array.isArray(entry.boundaryShas) || !entry.boundaryShas.every(isSha) ||
        (entry.lastHeadSha !== undefined && !isSha(entry.lastHeadSha)) ||
        (!entry.lastHeadSha && (entry.boundaryShas.length > 0 ||
          [...Object.values(entry.add ?? {}), ...Object.values(entry.del ?? {})].some(n => n !== 0))) ||
        !validMap(entry.add) || !validMap(entry.del)) throw new Error(`Invalid contribution cache entry: ${id}`);
  }
  return value;
}
function save(file: string, value: Cache) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function isAuthoredNonMerge(commit: Commit, login: string): boolean {
  if (commit.author?.login?.toLowerCase() !== login.toLowerCase()) return false;
  if (!Array.isArray(commit.parents)) throw new Error(`Missing parent metadata for ${commit.sha}`);
  return commit.parents.length <= 1;
}

async function getAuthorCommits(repo: string, head: string, login: string, request: RequestPage): Promise<Commit[]> {
  // Keep the history and saved checkpoint on the same snapshot.
  let url: string | null = `/repos/${repo}/commits?sha=${head}&author=${encodeURIComponent(login)}&per_page=100`;
  const result: Commit[] = [];
  while (url) {
    const page: ApiPage<Commit[]> | null = await request<Commit[]>(url);
    if (!page) throw new Error(`Cannot list commits for ${repo}`);
    result.push(...page.data.filter(c => isAuthoredNonMerge(c, login)));
    url = page.next;
  }
  return result;
}

// Compare computes HEAD minus previous HEAD in Git ancestry, independent of
// authored timestamps or merges introducing old commits.
async function sinceHead(repo: string, oldHead: string, newHead: string, login: string, request: RequestPage): Promise<Commit[]> {
  if (oldHead === newHead) return [];
  let url: string | null = `/repos/${repo}/compare/${oldHead}...${newHead}?per_page=100`;
  const commits: Commit[] = [];
  let total: number | null = null;
  while (url) {
    const page: ApiPage<Comparison> | null = await request<Comparison>(url);
    if (!page) throw new Error(`Cannot compare default-branch heads for ${repo}`);
    const c = page.data;
    if (c.behind_by !== 0 || (c.status !== "ahead" && c.status !== "identical")) {
      throw new Error(`Default branch diverged or was force-pushed: ${repo}; manual reconciliation required`);
    }
    if (total === null) total = c.total_commits;
    commits.push(...c.commits);
    url = page.next;
  }
  if (commits.length !== total) throw new Error(`Incomplete compare pagination in ${repo}: ${commits.length}/${total}`);
  return commits.filter(c => isAuthoredNonMerge(c, login));
}

/** Default-branch history of authored non-merge commits, with incremental checkpoints. */
export async function getContributionStats(repositories: Iterable<RepoIdentity>, login: string, dir: string,
  request: RequestPage, stopped: () => boolean, mode: "churn" | "additions"): Promise<Map<string, number> | null> {
  // Existing checkpoints carry over, except repositories intentionally removed from the seed.
  const file = path.join(dir, "contrib-cache-by-id.json");
  const cache = readCache(file);
  const allowed = new Map([...repositories].map(r => [repositoryId(r.repoId), r.nameWithOwner]));
  let complete = true;
  try {
    for (const [id, repo] of allowed) {
      if (stopped()) { complete = false; break; }
      const entry = cache.repositories[id] ?? { nameWithOwner: repo, lastDate: null, boundaryShas: [], add: {}, del: {} };
      entry.nameWithOwner = repo;
      try {
        // GET commits without sha= uses the repository's default branch.
        const headPage = await request<Commit[]>(`/repos/${repo}/commits?per_page=1`);
        if (!headPage) throw new Error(`Cannot read default-branch HEAD: ${repo}`);
        if (headPage.data.length === 0) { cache.repositories[id] = entry; continue; }
        const head = headPage.data[0]!.sha;
        const commits = entry.lastHeadSha
          ? await sinceHead(repo, entry.lastHeadSha, head, login, request)
          : await getAuthorCommits(repo, head, login, request);
        if (stopped()) throw new Error(`Rate limited while listing ${repo}`);
        const deltaAdd: NumberMap = {}, deltaDel: NumberMap = {};
        for (const {sha} of commits) {
          let detailUrl: string | null = `/repos/${repo}/commits/${sha}?per_page=100`;
          let count = 0;
          while (detailUrl) {
            if (stopped()) throw new Error(`Rate limited while reading ${repo}@${sha}`);
            const page: ApiPage<CommitDetails> | null = await request<CommitDetails>(detailUrl);
            if (!page?.data.files) throw new Error(`Cannot read commit details ${repo}@${sha}`);
            count += page.data.files.length;
            if (count >= 3000) throw new Error(`Commit ${sha} reaches GitHub's file limit`);
            for (const f of page.data.files) {
              const lang = languageOf(f.filename);
              if (!lang) continue;
              deltaAdd[lang] = (deltaAdd[lang] ?? 0) + (f.additions ?? 0);
              deltaDel[lang] = (deltaDel[lang] ?? 0) + (f.deletions ?? 0);
            }
            detailUrl = page.next;
          }
        }
        for (const [lang,val] of Object.entries(deltaAdd)) entry.add[lang] = (entry.add[lang] ?? 0) + val;
        for (const [lang,val] of Object.entries(deltaDel)) entry.del[lang] = (entry.del[lang] ?? 0) + val;
        entry.lastHeadSha = head;
        entry.lastDate = new Date().toISOString(); // informational, never used as query boundary
        entry.boundaryShas = [head]; // keep a human-readable SHA checkpoint
        cache.repositories[id] = entry;
      } catch (error) {
        console.warn(`Commit scan incomplete for ${repo}:`, error);
        complete = false;
      }
    }
  } finally { save(file, cache); }
  if (!complete) { console.warn("Commit scan incomplete; saved finished repositories, keeping SVG unchanged"); return null; }
  const result = new Map<string,number>();
  for (const id of allowed.keys()) {
    const entry = cache.repositories[id];
    if (!entry) continue;
    for (const lang of new Set([...Object.keys(entry.add),...Object.keys(entry.del)])) {
      if (CONTRIB_EXCLUDE.has(lang)) continue;
      const weight = (entry.add[lang] ?? 0) + (mode === "churn" ? entry.del[lang] ?? 0 : 0);
      if (weight) result.set(lang, (result.get(lang) ?? 0) + weight);
    }
  }
  return result;
}
