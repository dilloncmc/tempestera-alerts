"""Tempestera Telegram alerts. Python 3.11+, standard library only."""
import argparse
import getpass
import json
import re
import time
from datetime import datetime
from http.client import HTTPException
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent
CONFIG = ROOT / "config.json"
WATCH = ROOT / "watchlist.txt"
STATE = ROOT / "state.json"
WORLD = "https://api.tibiadata.com/v5/world/Tempestera"


def save(path, data):
    temp = path.with_suffix(".json.tmp")
    temp.write_text(json.dumps(data, indent=2), encoding="utf8")
    temp.replace(path)


def request(url, payload=None):
    body = json.dumps(payload).encode() if payload is not None else None
    req = Request(url, body, {"Content-Type": "application/json",
                              "User-Agent": "TempesteraAlerts/1.0"})
    with urlopen(req, timeout=20) as response:
        return json.load(response)


def telegram(token, method, **payload):
    result = request(f"https://api.telegram.org/bot{token}/{method}", payload)
    if result.get("ok") is not True:
        raise ValueError("Telegram rejected the request")
    return result["result"]


def setup():
    token = getpass.getpass("BotFather token (hidden): ").strip()
    if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token):
        raise SystemExit("Invalid token format.")
    username = telegram(token, "getMe")["username"]
    input(f"Add @{username} to your group, send /start@{username} there, then press Enter.")
    groups = {}
    for update in telegram(token, "getUpdates"):
        chat = update.get("message", {}).get("chat", {})
        if chat.get("type") in ("group", "supergroup"):
            groups[str(chat["id"])] = chat["title"]
    for group, title in groups.items():
        print(group, title)
    group = input("Enter the intended group's negative numeric ID: ").strip()
    if not re.fullmatch(r"-[1-9][0-9]*", group):
        raise SystemExit("Invalid group ID.")
    chat = telegram(token, "getChat", chat_id=group)
    if chat["type"] not in ("group", "supergroup"):
        raise SystemExit("Choose a group.")
    if input(f"Save group {chat['title']} ({group})? [y/N] ").lower() == "y":
        save(CONFIG, {"token": token, "chat_id": group})
        print("Saved locally. Run python bot.py to begin.")


def snapshot(data):
    world = data["world"]
    if world["name"] != "Tempestera" or world["status"] != "online":
        raise ValueError("World unavailable")
    rows = world["online_players"]
    if not isinstance(rows, list) or len(rows) != world["players_online"]:
        raise ValueError("Incomplete list")
    players = {}
    for row in rows:
        name, level = row["name"].strip(), row["level"]
        if not name or type(level) is not int or level < 1 or name.casefold() in players:
            raise ValueError("Invalid player")
        players[name.casefold()] = (name, level)
    return datetime.fromisoformat(data["information"]["timestamp"]).timestamp(), players


def watchlist():
    lines = WATCH.read_text(encoding="utf-8-sig").splitlines()
    return {s.strip().casefold() for s in lines if s.strip() and not s.lstrip().startswith("#")}


def advance(state, timestamp, players, names):
    if timestamp <= state.get("timestamp", 0):
        return state
    previous = state.get("levels", {})
    levels = {}
    pending = [item for item in state.get("pending", []) if item[0] in names]
    for key in sorted(names):
        name, level = players.get(key, (key, None))
        levels[key] = level
        if key not in previous or level is None:
            continue
        if previous[key] is None:
            pending.append([key, f'"{name}" has just logged in!'])
        elif level > previous[key]:
            pending.append([key, f'"{name}" has just reached level {level}!'])
    return dict(timestamp=timestamp, levels=levels, pending=pending)


def flush(state, names, config):
    while state["pending"]:
        key, message = state["pending"][0]
        if key in names:
            telegram(config["token"], "sendMessage", chat_id=config["chat_id"], text=message)
        state["pending"].pop(0)
        save(STATE, state)
        if state["pending"]:
            time.sleep(3.2)


ERRORS = (OSError, HTTPException, ValueError, KeyError, TypeError, AttributeError)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--setup", action="store_true")
    mode.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if not WATCH.exists():
        WATCH.write_text("# One character name per line\n", encoding="utf8")
    if args.setup:
        return setup()
    if args.check:
        _, players = snapshot(request(WORLD))
        print(f"Tempestera: {len(players)} online. {len(watchlist() & players.keys())} watched online.")
        return
    if not CONFIG.exists():
        raise SystemExit("Run python bot.py --setup first.")
    config = json.loads(CONFIG.read_text(encoding="utf8"))
    state = json.loads(STATE.read_text(encoding="utf8")) if STATE.exists() else {}
    print("Monitoring Tempestera every 60 seconds. Press Ctrl+C to stop.")
    while True:
        try:
            names = watchlist()
            stamp, players = snapshot(request(WORLD))
            state = advance(state, stamp, players, names)
            save(STATE, state)
        except ERRORS as exc:
            print("Watchlist, state or TibiaData error. Retrying:", type(exc).__name__)
        else:
            try:
                flush(state, names, config)
            except ERRORS as exc:
                print("Delivery or state error. Retrying:", type(exc).__name__, getattr(exc, "code", ""))
        time.sleep(60)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except ERRORS as exc:
        raise SystemExit(f"Check setup and connectivity ({type(exc).__name__}, {getattr(exc, 'code', '')})") from None
