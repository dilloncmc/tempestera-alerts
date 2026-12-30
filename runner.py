"""One check per GitHub-hosted job. Never log private input or alert text."""
import base64
import hashlib
import json
import os
import re
from pathlib import Path

import bot
import hunted
import experience

CACHE = Path("monitor.enc")


def cipher_for(token, group):
    from cryptography.fernet import Fernet
    key = hashlib.sha256(f"tempestera-v1:{group}:{token}".encode()).digest()
    return Fernet(base64.urlsafe_b64encode(key))


def run():
    token, group, raw = (os.getenv(k, "").strip() for k in
                         ("TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "WATCHLIST"))
    labels = {s.strip().casefold(): s.strip() for s in re.split(r"[,\r\n]", raw) if s.strip()}
    names = set(labels)
    if not (token and group and names):
        print("Monitoring paused. Set TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID and WATCHLIST.")
        if os.getenv("GITHUB_EVENT_NAME") == "workflow_dispatch":
            cipher_for("demo", "-1")
            bot.snapshot(bot.request(bot.WORLD))
            print("Live Tempestera check passed. No messages sent.")
        return
    if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token) or not re.fullmatch(r"-[1-9][0-9]*", group):
        raise SystemExit("Check the bot token and numeric group ID.")
    from cryptography.fernet import InvalidToken
    cipher = cipher_for(token, group)
    old = {}
    if CACHE.exists():
        try:
            old = json.loads(cipher.decrypt(CACHE.read_bytes()))
        except InvalidToken:
            print("Cache key changed or data invalid. Starting silently.")
    stamp, players = bot.snapshot(bot.request(bot.WORLD))
    if stamp < old.get("timestamp", 0):
        return
    state = bot.advance({**old, "timestamp": 0}, stamp, players, names)
    hunted.record(old, state, stamp, names)
    experience.collect(old, state, names, stamp)
    try:
        # bot.flush checkpoints to state.json on this ephemeral runner only.
        bot.flush(state, names, {"token": token, "chat_id": group})
        hunted.handle(token, group, state, labels, stamp, os.getenv("SEND_REPORT") == "true")
    finally:
        if any(old.get(k) != v for k, v in state.items() if k != "timestamp"):
            CACHE.write_bytes(cipher.encrypt(json.dumps(state).encode()))
            with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf8") as out:
                print("changed=yes", file=out)
    print("Tempestera check complete.")


if __name__ == "__main__":
    try:
        run()
    except bot.ERRORS as exc:
        raise SystemExit(f"Check failed ({type(exc).__name__}, {getattr(exc, 'code', '')}).") from None
