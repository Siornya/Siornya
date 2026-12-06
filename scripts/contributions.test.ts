import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getContributionStats } from "./contributions.ts";
import type { RequestPage } from "./contributions.ts";

const repo = "Siornya/example";
const login = "Siornya";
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
  getContributionStats([repo], login, dir, request, () => false, "churn");

test("rebuilds from pinned history without counting merge diffs or reusing old totals", async t => {
  const dir = mkdtempSync(join(tmpdir(), "profile-contrib-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacyFile = join(dir, "contrib-cache.json");
  const legacy = JSON.stringify({ [repo]: {
    lastDate: null, boundaryShas: [head], lastHeadSha: head, add: { TypeScript: 999 }, del: {},
  } });
  writeFileSync(legacyFile, legacy);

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
  const saved = JSON.parse(readFileSync(join(dir, "contrib-cache-v2.json"), "utf8"));
  assert.equal(saved[repo].lastHeadSha, head);
});

test("after a merge, counts the author's newly reachable regular commits exactly once", async t => {
  const dir = mkdtempSync(join(tmpdir(), "profile-contrib-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "contrib-cache-v2.json"), JSON.stringify({ [repo]: {
    lastDate: null, boundaryShas: [root], lastHeadSha: root, add: { TypeScript: 10 }, del: {},
  } }));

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
