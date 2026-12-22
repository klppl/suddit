#!/usr/bin/env node
// Headless version. Uses the same logic as the userscript, with your
// reddit_session cookie instead of a browser tab. Needs Node 22+, no packages.
"use strict";

const { execFileSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { parseArgs } = require("node:util");
const { Reddit, StoppedError, FatalError, parseSubs, toCsv, scan, run } = require("./suddit.user.js");

const ORIGIN = "https://old.reddit.com";
const USER_AGENT = "personal-account-cleanup/1.0";

const HELP = `Usage: node suddit.js [options]

Lists what matches and changes nothing, unless you add --yes.

  --yes                 really overwrite and delete
  --no-overwrite        delete without overwriting first
  --no-comments         leave comments undeleted (they are still overwritten)
  --no-posts            leave posts undeleted (text posts are still overwritten)
  --text TEXT           overwrite with this instead of random sentences
  --delete-anyway       delete even if the overwrite fails
  --no-export           skip the CSV copy that --yes saves first
  --export-dir DIR      where to save the CSV (default: current directory)

  --only SUBS           only these subreddits, comma separated
  --except SUBS         all but these subreddits
  --score-below N       --score-above N
  --older-than DAYS     --newer-than DAYS
  --keep-gilded         --keep-saved         --keep-distinguished
  --thorough            read every sort order, even if "new" looks complete
  --delay SECONDS       minimum time between requests (default 2)

The cookie is read from SUDDIT_SESSION, or on macOS from the login keychain
item "suddit". See README.md.`;

const bool = { type: "boolean" };
const string = { type: "string" };
const FLAGS = {
  help: bool, yes: bool, overwrite: bool, comments: bool, posts: bool, export: bool,
  "delete-anyway": bool, thorough: bool, "keep-gilded": bool, "keep-saved": bool, "keep-distinguished": bool,
  text: string, "export-dir": string, only: string, except: string, delay: string,
  "score-below": string, "score-above": string, "older-than": string, "newer-than": string,
};

function readOptions(argv) {
  const { values: v } = parseArgs({ args: argv, options: FLAGS, allowNegative: true });
  if (v.help) return null;
  const pickOne = (a, b) => {
    if (v[a] !== undefined && v[b] !== undefined) throw new Error(`Use --${a} or --${b}, not both.`);
    return v[a] !== undefined ? a : b;
  };
  const number = (name, min = -Infinity) => {
    if (v[name] === undefined) return null;
    const n = Number(v[name]);
    if (!v[name].trim() || !Number.isFinite(n) || n < min) throw new Error(`--${name} needs a valid number.`);
    return n;
  };
  const subsFlag = pickOne("only", "except");
  const scoreFlag = pickOne("score-below", "score-above");
  const daysFlag = pickOne("older-than", "newer-than");
  const subs = parseSubs(v[subsFlag] ?? "");
  // An empty list would silently mean "everything".
  if (v[subsFlag] !== undefined && !subs.length) throw new Error(`--${subsFlag} needs at least one subreddit.`);
  const o = {
    yes: v.yes ?? false,
    export: v.export ?? true,
    exportDir: v["export-dir"] ?? ".",
    overwrite: v.overwrite ?? true,
    deleteComments: v.comments ?? true,
    deletePosts: v.posts ?? true,
    deleteAnyway: v["delete-anyway"] ?? false,
    thorough: v.thorough ?? false,
    text: (v.text ?? "").trim(),
    minDelay: (number("delay", 1) ?? 2) * 1000,
    filters: {
      subsMode: subsFlag,
      subs,
      scoreMode: scoreFlag === "score-above" ? "above" : "below",
      score: number(scoreFlag),
      daysMode: daysFlag === "newer-than" ? "newer" : "older",
      days: number(daysFlag, 0),
      keepGilded: v["keep-gilded"] ?? false,
      keepSaved: v["keep-saved"] ?? false,
      keepDistinguished: v["keep-distinguished"] ?? false,
    },
  };
  if (!o.export && !o.overwrite && !o.deleteComments && !o.deletePosts) throw new Error("Nothing to do.");
  return o;
}

function readSession() {
  let value = process.env.SUDDIT_SESSION;
  if (!value && process.platform === "darwin") {
    try {
      value = execFileSync("security", ["find-generic-password", "-s", "suddit", "-w"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // Not in the keychain: reported below.
    }
  }
  value = (value ?? "").trim().replace(/^reddit_session=/, "");
  if (!value) throw new Error("No session cookie found. See README.md for how to store it.");
  if (/[^\x21-\x7e]|[;,"\\]/.test(value)) throw new Error("The stored session cookie does not look like a cookie value.");
  return value;
}

// Redirects are never followed, so the cookie only ever goes to old.reddit.com.
function sessionFetch(session) {
  return async (path, init) => {
    const res = await fetch(ORIGIN + path, {
      method: init.method,
      body: init.body,
      redirect: "manual",
      signal: AbortSignal.timeout(60000),
      headers: { cookie: "reddit_session=" + session, "user-agent": USER_AGENT },
    });
    if (new URL(res.headers.get("location") ?? "/", ORIGIN).pathname.startsWith("/login")) {
      throw new FatalError("Reddit wants a login: the session cookie is wrong or has expired.");
    }
    return res;
  };
}

function stoppableSleep() {
  let stopped = false;
  let wake = () => {};
  process.once("SIGINT", stop).once("SIGTERM", stop);
  function stop() {
    stopped = true;
    wake();
  }
  return async (ms) => {
    if (!stopped) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
    if (stopped) throw new StoppedError("Stopped.");
  };
}

function terminalUi(exportDir) {
  const log = (text) => console.log(`${new Date().toISOString().slice(0, 19)}Z  ${text}`);
  let last = 0;
  return {
    log,
    // At most one line every 30 s, so logs stay readable under cron or Docker.
    progress(text) {
      if (Date.now() - last < 30000) return;
      last = Date.now();
      log(text);
    },
    // Throws if the file can't be written, which ends the run before any change.
    download(items) {
      const file = join(exportDir, `suddit-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`);
      writeFileSync(file, toCsv(items), { flag: "wx", mode: 0o600 });
      log(`Saved ${items.length} item(s) to ${file}`);
    },
  };
}

async function main() {
  const o = readOptions(process.argv.slice(2));
  if (!o) return console.log(HELP);
  const ui = terminalUi(o.exportDir);
  const reddit = new Reddit({ fetch: sessionFetch(readSession()), sleep: stoppableSleep(), log: ui.log, minDelay: o.minDelay });
  const seen = new Set();
  await reddit.login();
  ui.log(`Logged in as u/${reddit.user}`);
  const items = await scan(reddit, o, seen, ui);
  if (!o.yes) {
    for (const { data: d } of items) {
      console.log(`${d.name}  r/${d.subreddit}  ${(d.title ?? d.body ?? "").replace(/\s+/g, " ").slice(0, 80)}`);
    }
    return ui.log(`${items.length} item(s) match. Nothing changed. Add --yes to go ahead.`);
  }
  ui.log(`${items.length} item(s) match`);
  const stats = { edited: 0, deleted: 0, failed: 0 };
  try {
    await run(reddit, items, o, seen, stats, ui);
  } finally {
    ui.log(`${stats.edited} overwritten, ${stats.deleted} deleted, ${stats.failed} failed`);
  }
  if (stats.failed) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
