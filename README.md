# suddit

[![License: Lagom](https://img.shields.io/badge/license-lagom-9E2B25)](https://klppl.github.io/lagom-license/)

A tiny Python script that overwrites and deletes all your Reddit comments and submissions.

## Setup

1. Create a Reddit app at <https://old.reddit.com/prefs/apps>:
   - Type: **script**
   - Redirect URI: `http://localhost:8080` (required by the form but unused for script apps)
   - Note the client ID (under the app name) and client secret.
2. Copy the example config and fill it in:

   ```sh
   cp config.toml.example config.toml
   ```

   `dry_run = true` is set by default — leave it on for the first run.

## Run with uv

[uv](https://github.com/astral-sh/uv) reads the inline dependency metadata at the top of `suddit.py` and handles everything — no venv, no `pip install`:

```sh
uv run suddit.py
```

That's it. Once you're happy with the dry-run output, set `dry_run = false` in `config.toml` and run it again.

## Run with pip

```sh
pip install -r requirements.txt
python3 suddit.py
```

Requires Python 3.11+.
