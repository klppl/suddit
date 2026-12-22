// Run with: node --test
const test = require("node:test");
const assert = require("node:assert/strict");
const s = require("./suddit.user.js");

const NOW = Date.now() / 1000;
const comment = (id, extra = {}) => ({
  kind: "t1",
  data: { name: "t1_" + id, author: "me", subreddit: "Aww", body: "b" + id, score: 1, created_utc: NOW - 86400 * 10, gilded: 0, saved: false, distinguished: null, permalink: "/c/" + id, ...extra },
});
const post = (id, extra = {}) => ({ kind: "t3", data: { ...comment(id).data, name: "t3_" + id, body: undefined, title: "t" + id, is_self: true, ...extra } });

const filters = (extra = {}) => ({ subsMode: "only", subs: [], scoreMode: "below", score: null, daysMode: "older", days: null, ...extra });
const options = (extra = {}) => ({ export: false, overwrite: true, deleteComments: true, deletePosts: true, deleteAnyway: false, text: "gone", filters: filters(), ...extra });

// Fake Reddit: `window` is how many items a listing exposes, like the 1000 cap.
function fake(items, { window = 1000, hook = () => {} } = {}) {
  const store = new Map(items.map((i) => [i.data.name, structuredClone(i)]));
  const calls = [], waits = [], logs = [];
  const json = (body, status = 200, headers = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
  const fetch = async (url, init) => {
    const u = new URL(url, "https://old.reddit.com");
    const form = Object.fromEntries(init.body ?? []);
    calls.push({ path: u.pathname, form });
    const hooked = hook(u, form, calls, json);
    if (hooked) return hooked;
    if (u.pathname === "/api/me.json") return json({ data: { name: "me", modhash: "mh" } });
    if (u.pathname === "/api/editusertext") { store.get(form.thing_id).data.body = form.text; return json({ json: { errors: [] } }); }
    if (u.pathname === "/api/del") { store.get(form.id).data.author = "[deleted]"; return json({}); }
    if (u.pathname === "/api/info.json") return json({ data: { children: u.searchParams.get("id").split(",").map((n) => store.get(n)) } });
    const kind = u.pathname.endsWith("/comments.json") ? "t1" : "t3";
    const live = [...store.values()].filter((i) => i.kind === kind && i.data.author !== "[deleted]").slice(0, window);
    const start = Number(u.searchParams.get("after") ?? 0);
    return json({ data: { children: live.slice(start, start + 100), after: start + 100 < live.length ? String(start + 100) : null } });
  };
  const downloads = [];
  const ui = { log: (t) => logs.push(t), progress() {}, download: (b) => downloads.push(b.map((i) => i.data.body ?? i.data.title)) };
  const reddit = new s.Reddit({ fetch, sleep: async (ms) => { waits.push(ms); }, log: ui.log, minDelay: 2000 });
  const go = async (o) => {
    const seen = new Set(), stats = { edited: 0, deleted: 0, failed: 0 };
    await reddit.login();
    const first = await s.scan(reddit, o, seen, ui);
    await s.run(reddit, first, o, seen, stats, ui);
    return stats;
  };
  return { store, calls, waits, logs, downloads, reddit, go };
}
const writes = (f) => f.calls.filter((c) => c.path === "/api/del" || c.path === "/api/editusertext").map((c) => c.path.slice(5) + " " + (c.form.id ?? c.form.thing_id));

test("filters", () => {
  const m = (data, f) => s.matchesFilters(comment("a", data).data, filters(f), NOW);
  assert.equal(m({}, {}), true);
  assert.equal(m({}, { subs: s.parseSubs("r/aww, /r/Sweden") }), true);
  assert.equal(m({}, { subs: ["aww"], subsMode: "except" }), false);
  assert.equal(m({}, { subs: ["other"] }), false);
  assert.equal(m({ score: 5 }, { score: 5 }), false);
  assert.equal(m({ score: 4 }, { score: 5 }), true);
  assert.equal(m({ score: 6 }, { score: 5, scoreMode: "above" }), true);
  assert.equal(m({}, { days: 9 }), true);
  assert.equal(m({}, { days: 11 }), false);
  assert.equal(m({}, { days: 11, daysMode: "newer" }), true);
  assert.equal(m({ gilded: 2 }, { keepGilded: true }), false);
  assert.equal(m({ saved: true }, { keepSaved: true }), false);
  assert.equal(m({ distinguished: "moderator" }, { keepDistinguished: true }), false);
});

test("overwrites before deleting, leaves link post text alone, sends modhash", async () => {
  const f = fake([comment("a"), post("p"), post("l", { is_self: false })]);
  assert.deepEqual(await f.go(options()), { edited: 2, deleted: 3, failed: 0 });
  assert.deepEqual(writes(f), ["editusertext t1_a", "del t1_a", "editusertext t3_p", "del t3_p", "del t3_l"]);
  assert.ok(f.calls.filter((c) => c.form.api_type).every((c) => c.form.uh === "mh"));
});

test("never touches items by other authors or excluded kinds", async () => {
  const f = fake([comment("a"), comment("x", { author: "someone" }), post("p")]);
  await f.go(options({ overwrite: false, deletePosts: false }));
  assert.deepEqual(writes(f), ["del t1_a"]);
});

test("export only changes nothing", async () => {
  const f = fake([comment("a"), post("p")]);
  await f.go(options({ export: true, overwrite: false, deleteComments: false, deletePosts: false }));
  assert.deepEqual(writes(f), []);
  assert.deepEqual(f.downloads, [["ba", "tp"]]);
});

test("rescans to reach items behind the listing cap, and exports originals", async () => {
  const f = fake(Array.from({ length: 250 }, (_, i) => comment(i)), { window: 120 });
  assert.equal((await f.go(options({ export: true, thorough: true }))).deleted, 250);
  assert.deepEqual(f.downloads.map((d) => d.length), [120, 120, 10]);
  assert.ok(f.downloads.flat().every((b) => b !== "gone"));
});

test("reads other sort orders only when needed", async () => {
  const reads = async (n, extra) => {
    const f = fake(Array.from({ length: n }, (_, i) => comment(i)));
    await f.reddit.login();
    const found = await s.scan(f.reddit, options(extra), new Set(), { log() {}, progress() {} });
    assert.equal(found.length, n);
    return f.calls.length - 1;
  };
  assert.equal(await reads(26), 2);
  assert.equal(await reads(26, { thorough: true }), 36);
  assert.ok((await reads(950)) > 100);
});

test("a short listing after deletions does not count as complete", async () => {
  const f = fake([]);
  f.reddit.complete.set("comments", false).set("submitted", true);
  await f.reddit.login();
  await s.scan(f.reddit, options(), new Set(), { log() {}, progress() {} });
  assert.equal(f.calls.length - 1, 15);
});

test("failed overwrite skips the delete unless told otherwise", async () => {
  const hook = (u, form, calls, json) => u.pathname === "/api/editusertext" && json("no", 403);
  const a = fake([comment("a")], { hook });
  assert.deepEqual(await a.go(options()), { edited: 0, deleted: 0, failed: 1 });
  const b = fake([comment("a")], { hook });
  assert.deepEqual(await b.go(options({ deleteAnyway: true })), { edited: 0, deleted: 1, failed: 1 });
});

test("waits out 429 and RATELIMIT, then retries", async () => {
  let n = 0;
  const f = fake([comment("a")], {
    hook: (u, form, calls, json) => {
      if (u.pathname !== "/api/del") return;
      n++;
      if (n === 1) return json("slow down", 429, { "retry-after": "77" });
      if (n === 2) return json({ json: { errors: [["RATELIMIT", "wait", "ratelimit"]], ratelimit: 99 } });
    },
  });
  assert.equal((await f.go(options({ overwrite: false }))).deleted, 1);
  assert.ok(f.waits.includes(77000) && f.waits.includes(99000));
});

test("paces from the rate limit headers", () => {
  const { reddit } = fake([]);
  const wait = (remaining, reset) => (reddit.pace(new Headers({ "x-ratelimit-remaining": remaining, "x-ratelimit-reset": reset })), reddit.wait);
  assert.equal(wait("90", "540"), 6000);
  assert.equal(wait("500", "100"), 2000);
  assert.equal(wait("0", "37"), 38000);
});

test("reports deletions that did not stick", async () => {
  const f = fake([comment("a")], { hook: (u, form, calls, json) => u.pathname === "/api/del" && json({}) });
  assert.deepEqual(await f.go(options({ overwrite: false })), { edited: 0, deleted: 0, failed: 1 });
  assert.match(f.logs.join("\n"), /Still there/);
});

test("stops when the session is lost, or Reddit keeps failing", async () => {
  let out = false;
  const lost = fake([comment("a"), comment("b")], {
    hook: (u, form, calls, json) => {
      if (u.pathname === "/api/del") { out = true; return json("<html>", 403); }
      if (out && u.pathname === "/api/me.json") return json({ data: {} });
    },
  });
  await assert.rejects(lost.go(options({ overwrite: false })), s.FatalError);
  assert.equal(writes(lost).length, 1);
  const down = fake([], { hook: (u, form, calls, json) => json("x", 503) });
  await assert.rejects(down.go(options()), s.FatalError);
});

test("CSV quoting", () => {
  const csv = s.toCsv([comment("a", { body: 'say "hi",\nok #1' })]);
  assert.ok(csv.includes('"say ""hi"",\nok #1"'));
});
