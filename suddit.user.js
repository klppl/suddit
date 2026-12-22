// ==UserScript==
// @name         suddit
// @namespace    https://github.com/klppl/suddit
// @version      1.1.0
// @description  Export, overwrite and delete your own Reddit comments and posts. No API key needed.
// @match        https://old.reddit.com/*
// @noframes
// @run-at       document-idle
// @grant        none
// ==/UserScript==

// Runs in your logged-in old.reddit.com tab and uses that session. It only talks
// to old.reddit.com and loads no remote code. Can also be pasted into the console.
(function () {
  "use strict";

  const SORTS = ["new", "hot", "top", "controversial"];
  const TIMEFRAMES = ["all", "year", "month", "week", "day", "hour"];
  const MAX_ATTEMPTS = 6;
  // Listings stop at about 1000 items. A "new" listing that ends well before
  // that holds everything, so the other sort orders would only repeat it.
  const FULL_LISTING = 900;

  class StoppedError extends Error {}
  // The whole run must end: logged out, or Reddit keeps refusing.
  class FatalError extends Error {}

  // ---------------------------------------------------------------- pure logic

  function parseSubs(text) {
    return text
      .split(/[\s,]+/)
      .map((s) => s.replace(/^\/?r\//i, "").toLowerCase())
      .filter(Boolean);
  }

  function matchesFilters(data, f, nowSeconds) {
    if (f.subs.length) {
      const listed = f.subs.includes(String(data.subreddit).toLowerCase());
      if (listed !== (f.subsMode === "only")) return false;
    }
    if (f.keepGilded && data.gilded > 0) return false;
    if (f.keepSaved && data.saved) return false;
    if (f.keepDistinguished && data.distinguished) return false;
    if (f.score !== null) {
      if (f.scoreMode === "above" ? !(data.score > f.score) : !(data.score < f.score)) return false;
    }
    if (f.days !== null) {
      const cutoff = nowSeconds - f.days * 86400;
      if (f.daysMode === "older" ? !(data.created_utc < cutoff) : !(data.created_utc > cutoff)) return false;
    }
    return true;
  }

  function planFor(item, o) {
    const isComment = item.kind === "t1";
    return {
      edit: o.overwrite && (isComment || Boolean(item.data.is_self)),
      del: isComment ? o.deleteComments : o.deletePosts,
    };
  }

  function listingsFor(o) {
    const exportOnly = !o.overwrite && !o.deleteComments && !o.deletePosts;
    const sections = [];
    if (o.deleteComments || o.overwrite || exportOnly) sections.push("comments");
    if (o.deletePosts || o.overwrite || exportOnly) sections.push("submitted", "search");
    const out = [];
    for (const section of sections) {
      for (const sort of SORTS) {
        const ranked = sort === "top" || sort === "controversial";
        // Search has no "controversial" sort.
        if (section === "search" && sort === "controversial") continue;
        for (const t of ranked ? TIMEFRAMES : ["all"]) out.push({ section, sort, t });
      }
    }
    return out;
  }

  function toCsv(items) {
    const cell = (v) => '"' + String(v ?? "").replace(/"/g, '""') + '"';
    const rows = [["ID", "Type", "Subreddit", "Title", "Body", "Permalink", "URL", "Score", "Timestamp UTC"]];
    for (const { kind, data: d } of items) {
      rows.push([
        d.name,
        kind === "t1" ? "comment" : "post",
        d.subreddit,
        d.title ?? d.link_title,
        d.body ?? d.selftext,
        d.permalink ? "https://www.reddit.com" + d.permalink : "",
        d.url,
        d.score,
        new Date(d.created_utc * 1000).toISOString(),
      ]);
    }
    return "\ufeff" + rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
  }

  function junkText() {
    const pick = (list) => list[Math.floor(Math.random() * list.length)];
    const who = ["My neighbour", "The baker", "An old friend", "The librarian", "My cousin", "A sailor"];
    const verb = ["painted", "found", "repaired", "borrowed", "described", "carried"];
    const what = ["a wooden chair", "the blue kettle", "a paper map", "two lanterns", "the garden gate", "a bicycle"];
    const when = ["last spring", "before breakfast", "in the rain", "on a Tuesday", "by the harbour", "after lunch"];
    return `${pick(who)} ${pick(verb)} ${pick(what)} ${pick(when)}.`;
  }

  // ------------------------------------------------------------- Reddit client

  class Reddit {
    constructor({ fetch, sleep, log, minDelay }) {
      Object.assign(this, { fetch, sleep, log, minDelay });
      this.wait = 0;
      this.modhash = "";
      this.user = "";
      // Section -> did "new" hold everything? Decided once, on the first scan:
      // after deletions a short listing no longer proves that nothing is left.
      this.complete = new Map();
    }

    // Spread the remaining quota over the time left until Reddit resets it.
    pace(headers) {
      const remaining = parseFloat(headers.get("x-ratelimit-remaining"));
      const reset = parseFloat(headers.get("x-ratelimit-reset"));
      this.wait = this.minDelay;
      if (Number.isFinite(remaining) && Number.isFinite(reset)) {
        const spread = remaining < 1 ? reset + 1 : reset / remaining;
        this.wait = Math.max(this.wait, spread * 1000);
      }
    }

    async request(path, { params, form } = {}) {
      const url = path + (params ? "?" + new URLSearchParams({ raw_json: "1", ...params }) : "");
      let problem = "";
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        await this.sleep(this.wait);
        const backoff = Math.min(300, 5 * 2 ** attempt);
        let res;
        try {
          res = await this.fetch(url, {
            method: form ? "POST" : "GET",
            credentials: "same-origin",
            cache: "no-store",
            body: form ? new URLSearchParams({ ...form, api_type: "json", uh: this.modhash }) : undefined,
          });
        } catch (e) {
          if (e instanceof FatalError) throw e;
          problem = "network error: " + e.message;
          this.retryIn(backoff, problem);
          continue;
        }
        this.pace(res.headers);
        if (res.status === 429 || res.status >= 500) {
          problem = "HTTP " + res.status;
          const asked = parseFloat(res.headers.get("retry-after") ?? res.headers.get("x-ratelimit-reset"));
          this.retryIn(Math.max(backoff, asked || 0), problem);
          continue;
        }
        if (!res.ok) throw new Error("HTTP " + res.status);
        let body;
        try {
          body = await res.json();
        } catch {
          throw new Error("Reddit did not answer with JSON");
        }
        const errors = body?.json?.errors ?? [];
        if (errors.some((e) => e[0] === "RATELIMIT")) {
          problem = "rate limited";
          this.retryIn(Math.max(backoff, body.json.ratelimit || 0), problem);
          continue;
        }
        if (errors.length) throw new Error(errors.map((e) => e.slice(0, 2).join(": ")).join("; "));
        if (body?.success === false) throw new Error("Reddit refused the request");
        return body;
      }
      throw new FatalError(`Gave up after ${MAX_ATTEMPTS} attempts (${problem}). Try again later.`);
    }

    retryIn(seconds, problem) {
      this.wait = Math.max(this.wait, seconds * 1000);
      this.log(`${problem}, waiting ${Math.ceil(this.wait / 1000)} s`);
    }

    async login() {
      let me;
      try {
        me = (await this.request("/api/me.json", { params: {} })).data;
      } catch (e) {
        if (e instanceof FatalError || e instanceof StoppedError) throw e;
        throw new FatalError(`Reddit refused the login check (${e.message}). The session is wrong or expired, or this network is blocked.`);
      }
      if (!me?.name || !me.modhash) throw new FatalError("You are not logged in on old.reddit.com.");
      if (this.user && this.user !== me.name) throw new FatalError("The logged-in account changed.");
      this.user = me.name;
      this.modhash = me.modhash;
    }

    async *listing({ section, sort, t }) {
      const path = section === "search" ? "/search.json" : `/user/${this.user}/${section}.json`;
      const cursors = new Set();
      let after = "";
      do {
        cursors.add(after);
        const params = { limit: "100", sort, t };
        if (after) params.after = after;
        if (section === "search") Object.assign(params, { q: "author:" + this.user, type: "link", include_over_18: "on" });
        const page = (await this.request(path, { params })).data;
        if (!page?.children) throw new Error("unexpected listing format");
        yield page.children;
        after = page.after;
      } while (after && !cursors.has(after));
    }

    edit(item, text) {
      return this.request("/api/editusertext", { form: { thing_id: item.data.name, text } });
    }

    del(item) {
      return this.request("/api/del", { form: { id: item.data.name } });
    }

    // Names of the given items that Reddit still shows under this account.
    async stillPresent(names) {
      const left = [];
      for (let i = 0; i < names.length; i += 100) {
        const page = await this.request("/api/info.json", { params: { id: names.slice(i, i + 100).join(",") } });
        for (const c of page.data.children) if (c.data.author === this.user) left.push(c.data.name);
      }
      return left;
    }
  }

  // ----------------------------------------------------------------------- run

  // Collects matching items that are not in `seen`, and adds all it looked at.
  async function scan(reddit, o, seen, { log, progress }) {
    const found = [];
    const listings = listingsFor(o);
    let failed = 0;
    for (const [i, l] of listings.entries()) {
      const covered = reddit.complete.get(l.section === "search" ? "submitted" : l.section);
      if (!o.thorough && covered && (l.section === "search" || l.sort !== "new")) continue;
      let count = 0;
      progress(`Scanning ${l.section}/${l.sort}/${l.t} – ${found.length} found`, i / listings.length);
      try {
        for await (const children of reddit.listing(l)) {
          count += children.length;
          for (const item of children) {
            const { name, author } = item.data;
            if (seen.has(name) || author?.toLowerCase() !== reddit.user.toLowerCase()) continue;
            seen.add(name);
            const plan = planFor(item, o);
            const exportOnly = !o.overwrite && !o.deleteComments && !o.deletePosts;
            if ((plan.edit || plan.del || exportOnly) && matchesFilters(item.data, o.filters, Date.now() / 1000)) {
              found.push(item);
            }
          }
        }
        if (l.sort === "new" && !reddit.complete.has(l.section)) reddit.complete.set(l.section, count < FULL_LISTING);
      } catch (e) {
        if (e instanceof FatalError || e instanceof StoppedError) throw e;
        failed++;
        log(`Could not read ${l.section}/${l.sort}/${l.t}: ${e.message}`);
      }
    }
    if (failed === listings.length) throw new FatalError("Could not read any of your listings.");
    return found;
  }

  async function processItems(reddit, items, o, stats, { log, progress }) {
    const deleted = [];
    const attempt = async (what, item, action) => {
      try {
        await action();
        return true;
      } catch (e) {
        if (e instanceof FatalError || e instanceof StoppedError) throw e;
        stats.failed++;
        log(`Could not ${what} https://old.reddit.com${item.data.permalink ?? ""}: ${e.message}`);
        await reddit.login(); // ends the run if the session is gone
        return false;
      }
    };
    for (const [i, item] of items.entries()) {
      progress(
        `Item ${i + 1} of ${items.length} – ${stats.edited} overwritten, ${stats.deleted} deleted, ${stats.failed} failed`,
        i / items.length,
      );
      const plan = planFor(item, o);
      if (plan.edit) {
        const ok = await attempt("overwrite", item, () => reddit.edit(item, o.text || junkText()));
        if (ok) stats.edited++;
        else if (!o.deleteAnyway) continue;
      }
      if (plan.del && (await attempt("delete", item, () => reddit.del(item)))) {
        stats.deleted++;
        deleted.push(item);
      }
    }
    if (deleted.length) {
      progress("Checking that the deletions went through", 1);
      try {
        const left = new Set(await reddit.stillPresent(deleted.map((d) => d.data.name)));
        stats.deleted -= left.size;
        stats.failed += left.size;
        for (const d of deleted) {
          if (left.has(d.data.name)) log(`Still there after delete: https://old.reddit.com${d.data.permalink}`);
        }
      } catch (e) {
        if (e instanceof FatalError || e instanceof StoppedError) throw e;
        log("Could not verify the deletions: " + e.message);
      }
    }
    return deleted.length;
  }

  // Reddit lists at most about 1000 items per sort, so deleting can bring older
  // ones into view. Repeat until a scan finds nothing new.
  async function run(reddit, firstBatch, o, seen, stats, ui) {
    let batch = firstBatch;
    while (batch.length) {
      if (o.export) ui.download(batch);
      if (!o.overwrite && !o.deleteComments && !o.deletePosts) return;
      const removed = await processItems(reddit, batch, o, stats, ui);
      if (!removed) return;
      ui.log("Scanning again for older items");
      batch = await scan(reddit, o, seen, ui);
    }
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      Reddit, StoppedError, FatalError, parseSubs, matchesFilters, planFor, listingsFor, toCsv, junkText, scan, run,
    };
    return;
  }

  // ------------------------------------------------------------------------ UI

  if (location.hostname !== "old.reddit.com") {
    if (confirm("suddit runs on old.reddit.com. Go there now?")) location.href = "https://old.reddit.com/";
    return;
  }
  if (document.getElementById("suddit")) return;

  const CSS = `
    :host { all: initial; color-scheme: light dark; }
    * { box-sizing: border-box; }
    .open, .panel { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; font: 14px/1.45 system-ui, sans-serif; }
    .panel { width: 400px; max-width: calc(100vw - 32px); max-height: calc(100vh - 32px); overflow: auto; padding: 16px;
      background: Canvas; color: CanvasText; border: 1px solid GrayText; border-radius: 6px; }
    [hidden] { display: none !important; }
    header { display: flex; justify-content: space-between; align-items: center; }
    h1 { font-size: 18px; margin: 0; }
    fieldset { border: 0; border-top: 1px solid GrayText; margin: 12px 0 0; padding: 8px 0 0; min-width: 0; }
    legend { font-weight: 600; padding: 0 8px 0 0; }
    label { display: block; margin: 5px 0; }
    .row { display: flex; gap: 6px; align-items: center; margin: 6px 0; }
    .row span { flex: 0 0 76px; }
    textarea, .row input { flex: 1; width: 100%; min-width: 0; font: inherit; }
    button, select { font: inherit; padding: 4px 10px; }
    .actions { display: flex; gap: 8px; margin-top: 12px; }
    progress { width: 100%; margin-top: 12px; }
    .status { margin: 8px 0 0; overflow-wrap: anywhere; }
    .log { max-height: 140px; overflow: auto; margin: 8px 0 0; padding: 0; list-style: none; font-size: 12px; overflow-wrap: anywhere; }
  `;

  const HTML = `
    <button class="open" type="button">suddit</button>
    <form class="panel" hidden>
      <header><h1>suddit</h1><button class="close" type="button">Close</button></header>
      <div class="fields">
        <fieldset><legend>Do</legend>
          <label><input type="checkbox" name="export" checked> Save a CSV copy first</label>
          <label><input type="checkbox" name="overwrite" checked> Overwrite comments and text posts</label>
          <label><input type="checkbox" name="deleteComments" checked> Delete comments</label>
          <label><input type="checkbox" name="deletePosts" checked> Delete posts</label>
          <label>Overwrite with <textarea name="text" rows="2" placeholder="Leave empty for random sentences"></textarea></label>
          <label><input type="checkbox" name="deleteAnyway"> Delete even if the overwrite fails</label>
        </fieldset>
        <fieldset><legend>Only items that match</legend>
          <div class="row"><select name="subsMode" aria-label="Subreddit filter"><option value="only">Only in</option><option value="except">Not in</option></select>
            <input name="subs" aria-label="Subreddits" placeholder="all subreddits, or: aww, sweden"></div>
          <div class="row"><span>Score</span><select name="scoreMode" aria-label="Score filter"><option value="below">below</option><option value="above">above</option></select>
            <input name="score" inputmode="numeric" aria-label="Score" placeholder="any"></div>
          <div class="row"><span>Age, days</span><select name="daysMode" aria-label="Age filter"><option value="older">older than</option><option value="newer">newer than</option></select>
            <input name="days" inputmode="decimal" aria-label="Age in days" placeholder="any"></div>
          <label><input type="checkbox" name="keepGilded"> Keep gilded</label>
          <label><input type="checkbox" name="keepSaved"> Keep items I have saved</label>
          <label><input type="checkbox" name="keepDistinguished"> Keep mod-distinguished</label>
        </fieldset>
        <fieldset><legend>Pace</legend>
          <label><input type="checkbox" name="thorough"> Thorough scan: read every sort order</label>
          <div class="row"><span>Seconds</span><input name="delay" inputmode="decimal" value="2" aria-label="Minimum seconds between requests"></div>
          <label><input type="checkbox" name="remember"> Remember these settings</label>
        </fieldset>
      </div>
      <div class="actions">
        <button class="scan" type="submit">Scan</button>
        <button class="start" type="button" hidden></button>
        <button class="stop" type="button" hidden>Stop</button>
      </div>
      <progress max="1" value="0" hidden></progress>
      <p class="status" role="status">Scan first. Nothing changes until you confirm.</p>
      <ul class="log"></ul>
    </form>`;

  const host = document.createElement("div");
  host.id = "suddit";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = HTML;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(CSS);
  root.adoptedStyleSheets = [sheet];
  document.body.append(host);

  const $ = (sel) => root.querySelector(sel);
  const form = $("form");
  const inputs = [...form.querySelectorAll("[name]")];
  const field = (name) => form.querySelector(`[name="${name}"]`);
  const STORAGE_KEY = "suddit_settings";

  let pending = null; // result of the last scan: { reddit, options, seen, items }
  let running = false;
  let stopped = false;
  let wake = () => {};

  const sleep = async (ms) => {
    if (!stopped) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
    if (stopped) throw new StoppedError();
  };

  const setStatus = (text) => { $(".status").textContent = text; };
  const ui = {
    log(text) {
      const li = document.createElement("li");
      li.textContent = new Date().toLocaleTimeString() + "  " + text;
      $(".log").prepend(li);
    },
    progress(text, fraction) {
      setStatus(text);
      $("progress").value = fraction;
    },
    download(items) {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([toCsv(items)], { type: "text/csv;charset=utf-8" }));
      a.download = `suddit-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      ui.log(`Saved ${items.length} item(s) to ${a.download}`);
    },
  };

  function readNumber(name, label, { min = -Infinity, optional = true } = {}) {
    const raw = field(name).value.trim().replace(",", ".");
    if (!raw && optional) return null;
    const n = Number(raw);
    if (!raw || !Number.isFinite(n) || n < min) throw new Error(`${label} is not a valid number.`);
    return n;
  }

  function readOptions() {
    const on = (name) => field(name).checked;
    const o = {
      export: on("export"),
      overwrite: on("overwrite"),
      deleteComments: on("deleteComments"),
      deletePosts: on("deletePosts"),
      deleteAnyway: on("deleteAnyway"),
      thorough: on("thorough"),
      text: field("text").value.trim(),
      minDelay: readNumber("delay", "Pace", { min: 1, optional: false }) * 1000,
      filters: {
        subsMode: field("subsMode").value,
        subs: parseSubs(field("subs").value),
        scoreMode: field("scoreMode").value,
        score: readNumber("score", "Score"),
        daysMode: field("daysMode").value,
        days: readNumber("days", "Age", { min: 0 }),
        keepGilded: on("keepGilded"),
        keepSaved: on("keepSaved"),
        keepDistinguished: on("keepDistinguished"),
      },
    };
    if (!o.export && !o.overwrite && !o.deleteComments && !o.deletePosts) throw new Error("Choose at least one thing to do.");
    return o;
  }

  function saveSettings() {
    if (!field("remember").checked) return localStorage.removeItem(STORAGE_KEY);
    const values = inputs.map((el) => [el.name, el.type === "checkbox" ? el.checked : el.value]);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(values)));
  }

  function restoreSettings() {
    let saved;
    try {
      saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    } catch {
      return;
    }
    for (const el of inputs) {
      if (!saved || !(el.name in saved)) continue;
      if (el.type === "checkbox") el.checked = saved[el.name];
      else el.value = saved[el.name];
    }
  }

  function clearPending() {
    pending = null;
    $(".start").hidden = true;
  }

  async function guarded(job) {
    running = true;
    stopped = false;
    for (const el of inputs) el.disabled = true;
    $(".scan").hidden = $(".start").hidden = $(".close").hidden = true;
    $(".stop").hidden = $("progress").hidden = false;
    try {
      await job();
    } catch (e) {
      clearPending();
      setStatus(e instanceof StoppedError ? "Stopped." : e.message);
      if (!(e instanceof StoppedError || e instanceof FatalError)) console.error(e);
    } finally {
      running = false;
      for (const el of inputs) el.disabled = false;
      $(".scan").hidden = $(".close").hidden = false;
      $(".stop").hidden = $("progress").hidden = true;
      $(".start").hidden = !pending;
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (running) return;
    clearPending();
    let options;
    try {
      options = readOptions();
    } catch (e) {
      setStatus(e.message);
      return;
    }
    guarded(async () => {
      const reddit = new Reddit({ fetch: window.fetch.bind(window), sleep, log: ui.log, minDelay: options.minDelay });
      const seen = new Set();
      setStatus("Checking who is logged in");
      await reddit.login();
      const items = await scan(reddit, options, seen, ui);
      const comments = items.filter((i) => i.kind === "t1").length;
      setStatus(`u/${reddit.user}: ${comments} comment(s) and ${items.length - comments} post(s) match.`);
      for (const i of items.slice(0, 200).reverse()) {
        ui.log(`r/${i.data.subreddit}: ${(i.data.title ?? i.data.body ?? "").slice(0, 80)}`);
      }
      if (!items.length) return;
      pending = { reddit, options, seen, items };
      const verbs = [
        options.export && "Export",
        options.overwrite && "overwrite",
        (options.deleteComments || options.deletePosts) && "delete",
      ].filter(Boolean).join(" + ");
      $(".start").textContent = `${verbs[0].toUpperCase()}${verbs.slice(1)} ${items.length} item(s)`;
    });
  });

  $(".start").addEventListener("click", () => {
    if (running || !pending) return;
    const { reddit, options, seen, items } = pending;
    const destructive = options.overwrite || options.deleteComments || options.deletePosts;
    if (destructive && !confirm(
      `This changes u/${reddit.user} permanently, starting with ${items.length} item(s). ` +
      "Older items that match and come into view afterwards are included too. Continue?",
    )) return;
    clearPending();
    const stats = { edited: 0, deleted: 0, failed: 0 };
    const summary = () => `${stats.edited} overwritten, ${stats.deleted} deleted, ${stats.failed} failed.`;
    guarded(async () => {
      try {
        await run(reddit, items, options, seen, stats, ui);
        setStatus(destructive ? "Done. " + summary() : "Done.");
      } catch (e) {
        ui.log("Before it ended: " + summary());
        throw e;
      }
    });
  });

  $(".stop").addEventListener("click", () => {
    stopped = true;
    setStatus("Stopping");
    wake();
  });
  $(".open").addEventListener("click", () => { form.hidden = false; $(".open").hidden = true; });
  $(".close").addEventListener("click", () => { form.hidden = true; $(".open").hidden = false; });
  // A changed filter must never apply to an old scan.
  form.addEventListener("input", () => {
    if (pending) setStatus("Settings changed. Scan again.");
    clearPending();
    saveSettings();
  });
  window.addEventListener("beforeunload", (event) => { if (running) event.preventDefault(); });
  restoreSettings();
})();
