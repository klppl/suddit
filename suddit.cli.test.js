// Runs the real command with global fetch replaced by a small fake Reddit.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, writeFileSync, readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");

const dir = mkdtempSync(join(tmpdir(), "suddit-test-"));
const preload = join(dir, "fake.cjs");
writeFileSync(preload, `
const real = setTimeout;
globalThis.setTimeout = (f, ms) => real(f, 0);
const items = ["a", "b"].map((id) => ({ kind: "t1", data: { name: "t1_" + id, author: "me", subreddit: id === "a" ? "aww" : "sweden", body: "text " + id, score: 1, created_utc: 1.6e9, permalink: "/c/" + id } }));
globalThis.fetch = async (url, init) => {
  const u = new URL(url), json = (b) => new Response(JSON.stringify(b));
  if (u.origin !== "https://old.reddit.com" || init.redirect !== "manual") throw new Error("unsafe request");
  if (init.headers.cookie !== "reddit_session=good") return new Response(null, { status: 302, headers: { location: "https://old.reddit.com/login/?reason=lor2" } });
  if (init.method === "POST") console.log("WRITE", u.pathname, init.body.get("id") ?? init.body.get("thing_id"));
  if (u.pathname === "/api/me.json") return json({ data: { name: "me", modhash: "mh" } });
  if (u.pathname === "/api/del") { items.find((i) => i.data.name === init.body.get("id")).data.author = "[deleted]"; return json({}); }
  if (u.pathname === "/api/editusertext") return json({ json: { errors: [] } });
  if (u.pathname === "/api/info.json") return json({ data: { children: items.filter((i) => u.searchParams.get("id").split(",").includes(i.data.name)) } });
  return json({ data: { after: null, children: u.pathname.endsWith("/comments.json") ? items.filter((i) => i.data.author === "me") : [] } });
};`);

const cli = (args, session = "good") => {
  const r = spawnSync(process.execPath, ["--require", preload, join(__dirname, "suddit.js"), ...args], {
    encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, SUDDIT_SESSION: session },
  });
  return { code: r.status, out: r.stdout + r.stderr, writes: r.stdout.split("\n").filter((l) => l.startsWith("WRITE")) };
};

test("changes nothing without --yes", () => {
  const r = cli([]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, []);
  assert.match(r.out, /2 item\(s\) match\. Nothing changed/);
});

test("--yes exports, overwrites and deletes only what matches", () => {
  const r = cli(["--yes", "--only", "aww", "--export-dir", dir]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.writes, ["WRITE /api/editusertext t1_a", "WRITE /api/del t1_a"]);
  const csv = readdirSync(dir).filter((f) => f.endsWith(".csv"));
  assert.equal(csv.length, 1);
  assert.match(readFileSync(join(dir, csv[0]), "utf8"), /text a/);
});

test("changes nothing if the CSV can't be saved", () => {
  const r = cli(["--yes", "--export-dir", join(dir, "missing")]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.writes, []);
});

test("expired cookie ends at once without printing it", () => {
  const r = cli(["--yes"], "expired-secret");
  assert.equal(r.code, 1);
  assert.match(r.out, /expired\.$/m);
  assert.doesNotMatch(r.out, /expired-secret/);
});

test("rejects bad options", () => {
  for (const args of [["--older-than", "x"], ["--only", ","], ["--only", "a", "--except", "b"], ["--delay", "0"], ["--typo"]]) {
    const r = cli(["--yes", ...args]);
    assert.equal(r.code, 1, args.join(" "));
    assert.deepEqual(r.writes, []);
  }
});
