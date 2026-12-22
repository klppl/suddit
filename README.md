# suddit

[![License: Lagom](https://img.shields.io/badge/license-lagom-9E2B25)](https://klppl.github.io/lagom-license/)

Bulk delete your Reddit history: export, overwrite and delete all your Reddit comments and posts, without an API key. An alternative to PowerDeleteSuite, with filters for subreddit, score and age.

Three versions:

- **`suddit.user.js`**: runs in your browser and uses your logged-in session. No API key needed. Use this one if you can't create a Reddit app.
- **`suddit.js`**: headless command for the terminal, cron or Docker. Uses your session cookie. No API key or browser needed, only Node 22+.
- **`suddit.py`**: the original Python script. Needs an existing Reddit "script" app.

## Browser version

1. Log in on <https://old.reddit.com>.
2. Install `suddit.user.js` in a userscript manager such as Violentmonkey or Tampermonkey, or paste the whole file into the browser console on old.reddit.com.
3. Click **suddit** in the bottom right corner, choose what to do, and click **Scan**. Nothing changes until you click the second button and confirm.

It can save a CSV copy, overwrite (with your text or random sentences) and delete. Filter by subreddit, score and age, and keep gilded, saved or mod-distinguished items. The features follow [PowerDeleteSuite](https://github.com/j0be/PowerDeleteSuite), but the code is new and loads nothing remote.

Good to know:

- Deleting is permanent. Try it first with a narrow filter, such as one subreddit.
- Reddit allows roughly 100 requests per 10 minutes, and overwrite + delete takes two per item, so expect about 5 items per minute. The script follows Reddit's rate limit headers and retries by itself.
- Keep the tab visible in its own window. Browsers slow down background tabs.
- Reddit lists only about 1000 items per sort order. If you have fewer than that, one list per type is enough and the scan takes seconds. Otherwise the script goes through all sort orders and rescans after deleting, but very old items can still be out of reach. If items seem to be missing, use the thorough scan (`--thorough`).
- Automated deletion may get an account flagged. Some PowerDeleteSuite users have reported bans.

Run the tests with `node --test`.

## Headless version

`suddit.js` needs `suddit.user.js` next to it, since they share the same logic.

1. Log in on <https://old.reddit.com>, open the developer tools, and copy the value of the `reddit_session` cookie (Application or Storage > Cookies).
2. Store it. On macOS, with the value on the clipboard:

   ```sh
   security add-generic-password -U -a "$USER" -s suddit -w "$(pbpaste)"
   ```

   Elsewhere, set the `SUDDIT_SESSION` environment variable.
3. See what matches. This changes nothing:

   ```sh
   node suddit.js --only somesubreddit
   ```

4. Add `--yes` to save a CSV copy, overwrite and delete:

   ```sh
   node suddit.js --only somesubreddit --yes
   ```

`node suddit.js --help` lists all filters. For example, `--older-than 30 --yes` on a schedule keeps only the last month.

The cookie gives full access to your account, so treat it like a password. Logging out of Reddit in that browser may end the session. The notes on speed, limits and bans above apply here too.

## Python version

### Setup

1. Create a Reddit app at <https://old.reddit.com/prefs/apps>:
   - Type: **script**
   - Redirect URI: `http://localhost:8080` (required by the form but unused for script apps)
   - Note the client ID (under the app name) and client secret.
2. Copy the example config and fill it in:

   ```sh
   cp config.toml.example config.toml
   ```

   `dry_run = true` is set by default — leave it on for the first run.

### Run with uv

[uv](https://github.com/astral-sh/uv) reads the inline dependency metadata at the top of `suddit.py` and handles everything — no venv, no `pip install`:

```sh
uv run suddit.py
```

That's it. Once you're happy with the dry-run output, set `dry_run = false` in `config.toml` and run it again.

### Run with pip

```sh
pip install -r requirements.txt
python3 suddit.py
```

Requires Python 3.11+.
