"""Telegram group command and observed login history for hosted checks."""
from datetime import datetime, timezone
import time
from urllib.parse import quote
from urllib.request import urlopen
import json

import bot
import experience


def record(old, state, stamp, names):
    history = {}
    since = {}
    for key in names:
        times = list(old.get("history", {}).get(key, []))
        if state["levels"].get(key) is not None:
            since[key] = old.get("since", {}).get(key, stamp)
            if key in old.get("levels", {}) and old["levels"][key] is None:
                times.append(stamp)
        history[key] = times[-10:]
    state.update(history=history, since=since, offset=old.get("offset", 0))


def commands(token, group, offset):
    updates = bot.telegram(token, "getUpdates", offset=offset, timeout=1,
                           allowed_updates=["message"])
    requested = False
    username = None
    for item in updates:
        offset = max(offset, item["update_id"] + 1)
        msg = item.get("message", {})
        if str(msg.get("chat", {}).get("id")) != group or msg.get("from", {}).get("is_bot"):
            continue
        if time.time() - msg.get("date", 0) > 3600:
            continue
        command, _, target = msg.get("text", "").strip().casefold().partition("@")
        if command != "/hunted":
            continue
        if target:
            if username is None:
                username = bot.telegram(token, "getMe")["username"].casefold()
            if target != username:
                continue
        requested = True
    return requested, offset


def last_login(name):
    try:
        url = "https://api.tibiadata.com/v5/character/" + quote(name, safe="")
        with urlopen(url, timeout=4) as response:
            char = json.load(response)["character"]["character"]
        if char["world"] == "Tempestera" and char["name"].casefold() == name.casefold():
            date = datetime.fromisoformat(char["last_login"])
            if date.tzinfo:
                return date.timestamp()
    except bot.ERRORS:
        pass
    return None


def utc(stamp):
    return datetime.fromtimestamp(stamp, timezone.utc).strftime("%Y-%m-%d %H:%M")


def reports(state, labels, stamp):
    header = "Tempestera • Hunted • UTC • " + utc(stamp)
    page = header
    deadline = time.monotonic() + 60
    failures = 0
    for key, name in sorted(labels.items()):
        online = state["levels"].get(key) is not None
        times = state["history"].get(key, [])
        since = state["since"].get(key)
        latest = None
        if failures < 3 and time.monotonic() < deadline:
            latest = last_login(name)
            failures += int(latest is None)
            time.sleep(0.25)
        line = f"\n\n{name} — " + ("online" if online else "offline")
        if online and since is not None:
            mins = max(0, int((stamp - since) // 60))
            line += f" (observed ~{mins // 60}h {mins % 60}m, since {utc(since)})"
        line += "\n" + experience.summary(state, key, stamp)
        if latest:
            line += "\nLast login (TibiaData): " + utc(latest)
        elif times:
            line += "\nLast login (observed): " + utc(times[-1])
        else:
            line += "\nLast login: unknown"
        line += "\nObserved logins: " + (", ".join(map(utc, reversed(times))) or "none yet")
        if len(page) + len(line) > 3500:
            yield page
            page = header
        page += line
    yield page


def handle(token, group, state, labels, stamp, manual):
    requested, offset = commands(token, group, state["offset"])
    if requested or manual:
        for index, text in enumerate(reports(state, labels, stamp)):
            if index:
                time.sleep(3.2)
            bot.telegram(token, "sendMessage", chat_id=group, text=text)
    state["offset"] = offset
