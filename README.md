# Tempestera alerts

A Python 3.11+ watcher for [Tempestera](https://api.tibiadata.com/v4/world/Tempestera).
Uses only the standard library. No Tibia credentials or game client access.

1. Create a dedicated Telegram bot via [BotFather](https://t.me/BotFather) with /newbot.
2. In this folder run **python bot.py --setup**. Enter the token at the hidden
   prompt. Add the bot to the group with permission to post, then send the
   command printed by setup in the group. Confirm the group by ID and title.
   If no ID appears, send the command again and repeat setup. Use a fresh bot
   without a webhook or another process reading its updates.
3. Open **watchlist.txt** in this folder. Add one exact character name per line.
   Capitalization is ignored. Lines starting with # are comments.
4. Run **python bot.py --check** to verify the live feed without messaging.
5. Run **python bot.py** and keep one copy running on an awake, connected
   computer. Ctrl+C stops it. For cloud hosting see below.

The first observation of each name is silent. Each minute the bot rereads
the file and compares the latest valid world list with its saved snapshot.

- Offline to online → "Player" has just logged in!
- Online in both snapshots with increased level → "Player" has just reached level 101!

No logout, startup, or unrelated player messages. You choose the names.
The API does not determine who uses automation. Cached data, outages and
polling can delay alerts or miss short sessions. Restarts resume from saved
state, so changes during downtime can appear late. Failed deliveries retry
on the next successful check. If Telegram accepted a message but the response
was lost, a retry can duplicate it.

Keep config.json (plaintext token and group ID), watchlist.txt and state.json
private. Git ignores them. Stop the bot and remove state.json before switching
groups to discard pending messages and start fresh. Never upload the entire
working folder. Run **python -m unittest** for offline tests.
On Windows, double-click **Start.cmd** to run setup on first launch and
start monitoring. Use the same shortcut to start it again after a reboot.

## GitHub-hosted monitoring

Leave your PC off. In **Settings → Secrets and variables → Actions**, use
**New repository secret** for each of the following. Never commit these values
or enter them in workflow inputs, issues or run logs.

| Repository secret | Value |
| --- | --- |
| TELEGRAM_BOT_TOKEN | Token from @BotFather |
| TELEGRAM_CHAT_ID | Negative numeric ID of your Telegram group |
| WATCHLIST | Character names separated by commas or newlines |

You can use the local setup command above to identify the group ID. Stop the
local copy when using Actions to avoid duplicate alerts. Update the WATCHLIST
secret to change names. Keep write access limited to trusted collaborators.

Open **Actions → Tempestera alerts → Run workflow** on main. Without all
three secrets, manual runs test the live feed and scheduled checks stay
paused. With all secrets present, runs can send real alerts. The first
snapshot is silent. GitHub schedules checks every five minutes and may delay
or drop runs. Inactive public repos can have schedules disabled after 60 days.
See [GitHub scheduling notes](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule).

Only encrypted state is cached. Runner jobs use the system Python cryptography
package on Ubuntu 24.04. Cache eviction, a new token or a changed group starts
a fresh baseline and discards queued messages. Missed checks, cache failures
or interrupted runs may delay, miss or repeat an alert.

### Hunted report

In the configured Telegram group, send **/hunted** or **/hunted@YourBotUsername**.
Any member can request the full list. Only use a group where everyone should
see it. The next hosted check combines requests into one report and ignores
commands older than an hour. Use a dedicated bot without a webhook or another
getUpdates consumer. Local Start.cmd only sends login and level alerts.

Alternatively select **Actions → Tempestera alerts → Run workflow**, check
**Send the hunted login report** and run on main. Both paths send to the
same group. The shared workflow serializes checks and reports.

Reports include online status on Tempestera, observed time online, latest
known login, and up to ten observed offline-to-online transitions per name
in UTC. Already online at startup counts as first seen, not as a new login.
Short gaps can go undetected. The encrypted cache holds this history, so
eviction, credential changes or removing a name can erase it.

Reports request character data by name from TibiaData. If a record is
unavailable, the bot falls back to an observed login or shows unknown.
It stops extra lookups after three failures or about a minute, and still
lists every tracked name. Activity and reports are never printed to run logs.

### Weekly and monthly experience

Both hosted reports show net XP for the last **7 and 30 days** per player.
The bot reads the [Tempestera experience rankings](https://api.tibiadata.com/v4/highscores/Tempestera/experience/all/1)
once per UTC day, saving only watched totals in the encrypted cache. Net
gain includes losses. Rankings can lag gameplay. The first sample establishes
a baseline. A shorter comparison is labeled with its actual duration.
For example, after ten days a report could show the following.

    Net XP • 7d: +8,400,000 • 30d: +12,000,000 (10d only)

Pending means the scan is incomplete. Unavailable means the player was
absent from the daily rankings (currently limited to 1,000 players).
The bot keeps 31 calendar dates, including today. Missing days are never
treated as zero XP. Cache loss or removal from the watchlist resets history.
