#!/usr/bin/env python3
# /// script
# requires-python = ">=3.11"
# dependencies = ["praw>=7.7"]
# ///
"""Overwrite and delete all your Reddit comments and submissions."""

from __future__ import annotations

import sys
import tomllib
from pathlib import Path

import praw
from prawcore.exceptions import PrawcoreException

LOREM = (
    "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod "
    "tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim "
    "veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea "
    "commodo consequat."
)


def load_config(path: Path) -> dict:
    with path.open("rb") as f:
        return tomllib.load(f)


def purge_comments(me, dry_run: bool) -> int:
    total = 0
    while True:
        batch = list(me.comments.new(limit=None))
        if not batch:
            break
        for c in batch:
            print(f"  [{c.id}] r/{c.subreddit}: {c.body[:60]!r}")
            if not dry_run:
                try:
                    c.edit(LOREM)
                    c.delete()
                except PrawcoreException as e:
                    print(f"    error: {e}")
            total += 1
        if dry_run:
            break
    return total


def purge_submissions(me, dry_run: bool) -> int:
    total = 0
    while True:
        batch = list(me.submissions.new(limit=None))
        if not batch:
            break
        for s in batch:
            print(f"  [{s.id}] r/{s.subreddit}: {s.title[:60]!r}")
            if not dry_run:
                try:
                    s.delete()
                except PrawcoreException as e:
                    print(f"    error: {e}")
            total += 1
        if dry_run:
            break
    return total


def main() -> int:
    config_path = Path("config.toml")
    if not config_path.exists():
        print("config.toml not found — copy config.toml.example to config.toml and fill it in.")
        return 1

    cfg = load_config(config_path)
    dry_run = bool(cfg.get("dry_run", False))

    reddit = praw.Reddit(
        client_id=cfg["client_id"],
        client_secret=cfg["client_secret"],
        username=cfg["username"],
        password=cfg["password"],
        user_agent=f"suddit by /u/{cfg['username']}",
    )

    me = reddit.user.me()
    if me is None:
        print("Authentication failed.")
        return 1

    print(f"Authenticated as /u/{me}")
    if dry_run:
        print("DRY RUN — nothing will be modified.")

    print("Comments:")
    n_comments = purge_comments(me, dry_run)
    print(f"  {n_comments} comment(s) {'would be' if dry_run else ''} processed.")

    print("Submissions:")
    n_subs = purge_submissions(me, dry_run)
    print(f"  {n_subs} submission(s) {'would be' if dry_run else ''} processed.")

    return 0


if __name__ == "__main__":
    sys.exit(main())
