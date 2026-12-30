"""Daily Tempestera highscore samples for rolling net XP comparisons."""
from datetime import date, datetime, timedelta, timezone
import time

import bot

BASE = "https://api.tibiadata.com/v4/highscores/Tempestera/experience/all/"


def read_page(page):
    data = bot.request(BASE + str(page))["highscores"]
    info = data["highscore_page"]
    total = info["total_pages"]
    if (data["world"] != "Tempestera" or data["category"] != "experience"
            or data["vocation"] != "all" or info["current_page"] != page
            or type(total) is not int or not page <= total <= 100):
        raise ValueError("Invalid highscore page")
    values = {}
    for row in data["highscore_list"]:
        value = row["value"]
        if row["world"] != "Tempestera" or type(value) is not int or value < 0:
            raise ValueError("Invalid highscore entry")
        values[row["name"].strip().casefold()] = value
    if not values:
        raise ValueError("Empty highscore page")
    return total, values


def collect(old, state, names, stamp):
    today = datetime.fromtimestamp(stamp, timezone.utc).date()
    day = today.isoformat()
    cutoff = (today - timedelta(days=30)).isoformat()
    samples = {k: {d: xp for d, xp in old.get("xp", {}).get(k, {}).items()
                   if cutoff <= d <= day} for k in names}
    state["xp"] = samples
    missing = {k for k in names if day not in samples[k]}
    scan = old.get("xp_scan", {})
    if scan.get("day") != day or names - old.get("xp", {}).keys():
        scan = {"day": day, "pages": [1]}
    state["xp_scan"] = scan
    todo = list(scan["pages"])
    if not missing or not todo or stamp < scan.get("retry", 0):
        return
    # Bound time spent on highscores. Continue on the next scheduled check.
    deadline = time.monotonic() + 25
    failed = []
    while todo and missing and time.monotonic() < deadline:
        page = todo.pop(0)
        try:
            total, values = read_page(page)
        except bot.ERRORS:
            failed.append(page)
            break
        if page == 1:
            todo = list(range(2, total + 1))
        for key in missing.intersection(values):
            samples[key][day] = values[key]
            missing.remove(key)
        if todo and missing:
            time.sleep(0.4)
    state["xp_scan"] = {"day": day, "pages": (todo + failed) if missing else [],
                        "retry": stamp + 1800 if failed else 0}


def summary(state, key, stamp):
    day = datetime.fromtimestamp(stamp, timezone.utc).date()
    samples = state.get("xp", {}).get(key, {})
    latest = samples.get(day.isoformat())
    if latest is None:
        status = "pending" if state.get("xp_scan", {}).get("pages") else "unavailable"
        return f"XP 7d / 30d: {status}"
    parts = []
    for window in (7, 30):
        start = (day - timedelta(days=window)).isoformat()
        baseline = min(d for d in samples if d >= start)
        span = (day - date.fromisoformat(baseline)).days
        if not span:
            value = "collecting"
        else:
            value = f"{latest - samples[baseline]:+,}"
            if span < window:
                value += f" ({span}d only)"
        parts.append(f"{window}d: {value}")
    return "Net XP • " + " • ".join(parts)
