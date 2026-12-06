import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getContributionStats } from "./contributions.ts";
import { getPrContributionStats } from "./pr-contributions.ts";
import type { RequestPage } from "./contributions.ts";

const repo = "Siornya/example";
const login = "Siornya";
const repoId = "1244589852";
const prefix = `/repos/${repo}`;
const id = (ch: string) => ch.repeat(40);
const root = id("1"), ours = id("2"), theirs = id("3"), head = id("4"), next = id("5");
const commit = (sha: string, author: string | null, parents: string[]) => ({
  sha, author: author === null ? null : { login: author }, parents: parents.map(sha => ({ sha })),
});
const files = (additions: number, deletions: number) => ({ files: [{ filename: "src/index.ts", additions, deletions }] });
const page = (data: unknown, next: string | null = null) => ({ data, next });
const mock = (responses: ReadonlyMap<string, { data: unknown; next: string | null }>): RequestPage =>
  async <T>(url: string) => {
    assert.ok(responses.has(url), `Unexpected request: ${url}`);
    const response = responses.get(url)!;
    return { data: response.data as T, next: response.next };
  };
const tally = (dir: string, request: RequestPage) =>
  getContributionStats([{repoId, nameWithOwner: repo}], login, dir, request, () => false, "churn");

test("rebuilds a removed bucket (OJ) from pinned history without importing name-keyed totals", async t => {
  const dir = mkdtempSync(join(tmpdir(), "profile-contrib-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacyFile = join(dir, "contrib-cache.json");
  const legacy = JSON.stringify({ [repo]: {
    lastDate: null, boundaryShas: [head], lastHeadSha: head, add: { TypeScript: 999 }, del: {},
  } });
  writeFileSync(legacyFile, legacy);
  writeFileSync(join(dir, 'contrib-cache-by-id.json'), JSON.stringify({ version:1, repositories:{}, unresolvedByName:{} }));

  const secondPage = `${prefix}/commits?sha=${head}&author=${login}&per_page=100&page=2`;
  const result = await tally(dir, mock(new Map([
    [`${prefix}/commits?per_page=1`, page([{ sha: head }])],
    [`${prefix}/commits?sha=${head}&author=${login}&per_page=100`, page([
      commit(head, login, [ours, theirs]),
      commit(theirs, "SomeoneElse", [root]),
      commit(ours, "siornya", [root]),
    ], secondPage)],
    [secondPage, page([commit(root, login, [])])],
    [`${prefix}/commits/${ours}?per_page=100`, page(files(7, 2))],
    [`${prefix}/commits/${root}?per_page=100`, page(files(5, 0))],
  ])));
  assert.deepEqual(result, new Map([["TypeScript", 14]]));
  assert.equal(readFileSync(legacyFile, "utf8"), legacy);
  const saved = JSON.parse(readFileSync(join(dir, "contrib-cache-by-id.json"), "utf8"));
  assert.equal(saved.repositories[repoId].lastHeadSha, head);
});

test("after a merge, counts the author's newly reachable regular commits exactly once", async t => {
  const dir = mkdtempSync(join(tmpdir(), "profile-contrib-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "contrib-cache-by-id.json"), JSON.stringify({ version:1, unresolvedByName:{}, repositories:{ [repoId]: {
    nameWithOwner: "Siornya/previous-name", lastDate: null, boundaryShas: [root], lastHeadSha: root, add: { TypeScript: 10 }, del: {},
  } } }));

  const result = await tally(dir, mock(new Map([
    [`${prefix}/commits?per_page=1`, page([{ sha: next }])],
    [`${prefix}/compare/${root}...${next}?per_page=100`, page({
      status: "ahead", behind_by: 0, total_commits: 4,
      commits: [
        commit(ours, login, [root]),
        commit(theirs, "SomeoneElse", [root]),
        commit(head, null, [root]),
        commit(next, login, [ours, theirs]),
      ],
    })],
    [`${prefix}/commits/${ours}?per_page=100`, page(files(7, 2))],
  ])));
  assert.deepEqual(result, new Map([["TypeScript", 19]]));
  // A second run at the same HEAD must not request commit details again.
  assert.deepEqual(await tally(dir, mock(new Map([
    [`${prefix}/commits?per_page=1`, page([{ sha: next }])],
  ]))), result);
});

test("renaming keeps the old ID checkpoint; reusing the old name with a different ID does not", async t => {
  const dir = mkdtempSync(join(tmpdir(), "profile-id-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const oldName = "Siornya/old-name";
  const filename = join(dir, "contrib-cache-by-id.json");
  writeFileSync(filename, JSON.stringify({ version:1, unresolvedByName:{}, repositories:{ [repoId]: {
    nameWithOwner:oldName, lastDate:null, boundaryShas:[root], lastHeadSha:root, add:{ TypeScript:10 }, del:{},
  } } }));
  const request = mock(new Map([
    [`${prefix}/commits?per_page=1`, page([{ sha: root }])],
    [`/repos/${oldName}/commits?per_page=1`, page([{ sha: next }])],
    [`/repos/${oldName}/commits?sha=${next}&author=${login}&per_page=100`, page([commit(next, login, [])])],
    [`/repos/${oldName}/commits/${next}?per_page=100`, page(files(3, 1))],
  ]));
  const result = await getContributionStats([{repoId,nameWithOwner:repo},{repoId:"999",nameWithOwner:oldName}],
    login, dir, request, () => false, "churn");
  assert.deepEqual(result,new Map([["TypeScript",14]]));
  const saved=JSON.parse(readFileSync(filename,"utf8")).repositories;
  assert.equal(saved[repoId].nameWithOwner,repo);
  assert.equal(saved[repoId].lastHeadSha,root);
  assert.equal(saved["999"].lastHeadSha,next);
});

test("external merged PRs add to the stable ID bucket even when the repo has been renamed", async t => {
  const dir = mkdtempSync(join(tmpdir(), "profile-pr-id-"));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const yesterday = new Date(Date.now()-86400000).toISOString().slice(0,10);
  const prior = new Date(Date.now()-172800000).toISOString().slice(0,10);
  const filename = join(dir,"pr-cache-by-id.json");
  writeFileSync(filename,JSON.stringify({version:1,lastMergedDate:prior,unresolvedByName:{},
    repositories:{"42":{nameWithOwner:"external/old",add:{TypeScript:10},del:{}}}}));
  const keyword=encodeURIComponent(`is:pr is:merged author:${login} merged:${yesterday}..${yesterday}`);
  const result=await getPrContributionStats(login,prior,dir,mock(new Map([
    [`/search/issues?q=${keyword}&per_page=100&page=1`,page({total_count:1,incomplete_results:false,
      items:[{number:7,repository_url:"https://api.github.com/repos/external/old",pull_request:{merged_at:yesterday}}]})],
    ["/repos/external/old", page({id:42,full_name:"external/new"})],
    ["/repos/external/new/pulls/7/files?per_page=100",page([{filename:"x.ts",additions:4,deletions:1}])],
  ])),new Set([login.toLowerCase()]),()=>false,"churn");
  assert.deepEqual(result,new Map([["TypeScript",15]]));
  const saved=JSON.parse(readFileSync(filename,"utf8"));
  assert.deepEqual(Object.keys(saved.repositories),["42"]);
  assert.equal(saved.repositories["42"].nameWithOwner,"external/new");
  assert.equal(saved.lastMergedDate,yesterday);
});

test("missing ID seeds cannot silently fall back to old caches or start full scans", async t => {
  const dir=mkdtempSync(join(tmpdir(),"profile-missing-id-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const request=mock(new Map());
  writeFileSync(join(dir,"contrib-cache.json"),"{}");
  writeFileSync(join(dir,"pr-cache.json"),"{}");
  await assert.rejects(tally(dir,request),{code:"ENOENT"});
  await assert.rejects(getPrContributionStats(login,"2020-01-01",dir,request,new Set(),()=>false,"churn"),{code:"ENOENT"});
});
