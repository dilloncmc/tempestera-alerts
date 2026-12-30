# Tempestera alerts

For five-minute monitoring with your PC off, use the [Google Apps Script setup](APPS-SCRIPT.md). Keep the Apps Script project private. Run only one monitor for each bot token.

## Local Python option

A Python 3.11+ watcher for [Tempestera](https://api.tibiadata.com/v5/world/Tempestera).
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

## Google Apps Script

Use Project Settings → Script Properties to edit WATCHLIST. Use commas
between character names or [] to leave monitoring idle. Do not enter a real
token, group ID or character list in a source file. GitHub Actions secrets
do not sync to Google. Keep the legacy Actions monitor disabled while using
Apps Script so it cannot consume the same Telegram commands.

### Hunted report

Send **/hunted** or **/hunted@YourBotUsername** in the configured group.
The next successful check combines requests into one report. Every group
member can request it. To send a report immediately from the script editor,
run **sendHunted**. Use a dedicated Telegram bot without a webhook.

The report includes current status, approximate time online, last known login
and up to ten observed login transitions in UTC. An already-online player
at startup does not trigger an alert. Short sessions between polls can be
missed. The local Python launcher only sends login and level alerts.

### Weekly and monthly experience

The group report shows net XP for the last **7 and 30 days** per player.
The bot reads the [Tempestera experience rankings](https://api.tibiadata.com/v5/highscores/Tempestera/experience/all/1)
once per UTC day, saving only watched totals in private Script Properties. Net
gain includes losses. Rankings can lag gameplay. The first sample establishes
a baseline. A shorter comparison is labeled with its actual duration.
For example, after ten days a report could show the following.

    Net XP • 7d: +8,400,000 • 30d: +12,000,000 (10d only)

Pending means the scan is incomplete. Unavailable means the player was
absent from the daily rankings (currently limited to 1,000 players).
The bot keeps 31 calendar dates, including today. Missing days are never
treated as zero XP. Storage loss or removal from the watchlist resets history.

Google Apps Script also sends death alerts for tracked characters, with the level at death and the killers recorded by TibiaData. See [death alerts](APPS-SCRIPT.md#death-alerts).

Send **/online** or **/online@YourBotUsername** in the configured group
for a compact Apps Script report. It lists only online characters under
[HUNTED] and [BOTTERS], with level, observed duration,
net session XP and average XP/hour. /online, /hunted and logout alerts divide net XP
by observed session hours. Rates include losses, use the same estimates or level
bounds as session XP, and require elapsed time. Delayed logout edits keep the
original session duration.
The bot compares the login ranking with the latest available ranking on request.
Cached rankings can lag, so estimates can include losses or show a pending update.
Without a baseline it shows the possible range from observed levels when available.
Daily XP totals are excluded. Sessions already underway show only the observed portion.
The bot replies on the next successful poll. If nobody is online, it says so.
Run testOnlineReport in the editor to check without posting.

In Apps Script, /hunted lists [HUNTED] first and [BOTTERS] second. Each nonempty
list starts a new message with online players first. Continued messages repeat
the list name and online count. Online entries include net session XP and XP/hour
above the 7-day and 30-day totals. Offline entries show the last observed
session duration, net XP and XP/hour. Older records may have only duration.
Each offline entry includes the last detected logout in UTC and estimated
time offline at the latest world check. If no logout was observed, the bot
shows how long it has seen the player offline. A later profile login resets
that observation if an entire session occurred between checks.
The /hunted report shows the world feed level while online and the character
profile level while offline. Failed lookups show the last known level or unknown.
Login and logout alerts use the first and last levels observed online in that session.
Login alerts include time offline and the previous session's duration, net XP
and average XP/hour. The bot uses the last available session data before login,
including level bounds when rankings are delayed. Missing history is labeled.
If monitoring began mid-break, "Observed offline for" covers only the tracked time.
Run testHuntedReport to check without posting.

Google Apps Script tags login, logout, death and level-up alerts with [HUNTED] or [BOTTERS]. It uses TibiaData rankings, dated GuildStats totals for reports, and level bounds when XP samples are missing. See [logout alerts](APPS-SCRIPT.md#logout-alerts).

### Public monitoring dashboard

The [Apps Script guide](APPS-SCRIPT.md#operations-and-dashboard) covers the
read-only web app with login sound alerts, Telegram group admin commands, profile links, vocation
codes, name and world changes, and session milestones. These features use
the existing five-minute monitor and private Script Properties.
