# Running Tempestera on Google Apps Script

This optional runtime needs no AWS resources, hosted database, GitHub
runner, PC or public webhook. Keep the Google project private. Anyone with
editor access can read its properties, including your token and watchlist.

1. Create a standalone project at https://script.google.com and paste
   Tempestera.gs into the editor. Save it. No web app deployment is needed.
2. Under Project Settings → Script properties, enter TELEGRAM_BOT_TOKEN,
   TELEGRAM_CHAT_ID (negative group ID) and WATCHLIST (comma-separated or
   one name per line, up to 100 characters tracked). Use [] for an empty list. Do not put values in code.
3. Use a dedicated Telegram bot with group posting permission and no webhook.
   Stop other pollers for that token, including the old Actions monitor.
   History starts fresh and the first snapshot is silent.
4. Run checkTempestera once and authorize the script. Check Executions for
   errors. Run install once for five-minute checks. Remove the checkTempestera
   trigger under Triggers to pause. Do not run multiple projects.
5. Send /hunted@YourBotUsername in the group. Any group member can request
   the full report. To send one immediately, run sendHunted in the editor.
   Both options send real messages when configured.

The script stores two generations of state in Script Properties. Base64 is
encoding, not encryption. Restrict project access. Old values can persist
in unused property chunks. To clear all history, stop the trigger and
remove all A and B numbered keys, Acount, Bcount and active. Leave the
three configuration values intact.

The bot scans one XP page per check, so 20 pages take about 100 minutes.
XP is net change over 7 and 30 UTC days. Missing ranks and partial history
are labeled. Login history contains ten observed transitions, and uptime
is estimated. A missed response after Telegram accepts a message can
cause a duplicate. Failed feed checks leave previous sessions intact.

At five-minute intervals, 288 checks use about 576 routine fetches per day,
plus rankings, report lookups, retries and sends. Consumer accounts allow
20,000 URL fetches and 90 minutes of trigger runtime per day. Slow APIs or
frequent reports can exhaust runtime first. If this happens, reduce report
frequency or increase the trigger interval. Quotas can change.
https://developers.google.com/apps-script/guides/services/quotas

Run node --test test-apps-script.cjs to test with mocked services locally.

Run testMonitor in Apps Script to test simulated transitions and temporary
storage, then check live TibiaData and Telegram access. It sends no messages.
On the Triggers page, verify there is one time-based checkTempestera trigger.
Check Executions for a completed time-driven run before retiring an old host.

### Private lists

Set DASHBOARD_URL to the public web app URL (https://script.google.com/macros/s/DEPLOYMENT_ID/exec) for /dashboard.

Use WATCHLIST for general tracking and BOTTERS and TRASHTALKER for additional manual lists.
Both properties accept commas or newlines. Matching ignores case and merges
duplicates. Both lists get identical login and level alerts. Only the player
name appears in the alert. Membership is chosen manually. Keep the lists in
Script Properties and out of Git. Run testTrackedLogins to simulate logins
for all configured names without sending any Telegram messages.

### Automatic guild tracking

Set GUILD_NAME in Script Properties to a guild on Tempestera. Every five-minute
check merges all current members (including offline members) into tracking.
Do not copy the guild roster into WATCHLIST. Both manual lists take precedence
when someone leaves. Clear GUILD_NAME to stop automatic guild tracking.

The first observation of a new member is silent. A member who leaves and has
no manual entry drops out of alerts and reports, including queued alerts and
saved session and XP history. Changes take effect when TibiaData returns an
updated roster. On incomplete, empty, older or failed responses the last
valid roster stays in effect. If no roster has been saved, the check waits
for valid data. GUILD_CACHE is maintained by the script. Leave it untouched.
The combined limit is 100 unique players. Run verifyGuildSync to check counts
and compare the saved monitor with the roster without sending a message.

### Guild notifications

The first valid roster is saved silently. Each subsequent confirmed change
queues one Telegram message per joining or departing member, even when that
character is also tracked manually. Reordering and capitalization alone
do not trigger alerts. The bot compares names, so a rename can appear as a
departure and a join. Changes between polls may be missed. Run testGuildAlerts
after the first check to verify the saved baseline and simulated alerts
without posting to Telegram.

### Death alerts

Google checks the TibiaData v5 character histories for everyone on the
manual lists and synced guild roster, including offline characters.

    [HUNTED] "Sample" died at level 72. Killed by Knight, dragon.

The death record supplies the level, killers and summons. Assists are excluded.
If killer names are missing, the bot uses the recorded reason or indicates
that the killer is unknown. A death timestamp is processed once per character.
Earlier deaths are silent when tracking starts. A delayed record can arrive
on a later check. Removing a character from all lists resets their history.

Each five-minute run checks up to 48 profiles and rotates through larger lists.
The bot also uses those results for last-login times. At 39 players that is
11,232 profile requests per day, before world, guild, XP and Telegram calls.
The execution log shows successful character checks without listing names.
Run testDeathAlerts to exercise message formatting without sending a report.

### Logout alerts

An observed online-to-offline change sends one message with the duration
between checks and estimated net XP (losses included). If monitoring began
mid-session, the duration covers only the observed portion. Short sessions
or relogins between polls can go undetected.

    [HUNTED] "Sample" has just logged out! (Level 82)
    Online: ~1h 30m
    Net session XP: +250,000 (estimate)
    XP/hour: +166,667 (estimate)

TibiaData publishes XP in cached rankings, not at the precise login or
logout time. The bot looks for the same character at both ends. If the
last ranking is delayed, it can edit the original message as fresher data
arrives. It stops checking after two hours or at the next detected login.
If rankings are missing, the first and last observed levels give a possible
net XP range. An unchanged level allows gains or losses within that level.
Without both levels the amount is unavailable. Run testLogoutAlerts for a
non-sending format and ranking check.

## Player alert tags and XP sources

Login, logout, death and level-up alerts start with [HUNTED] for WATCHLIST
and synced guild members. Logout XP edits retain the original tag.
TRASHTALKER takes priority over BOTTERS, then HUNTED. Manual entries stay tracked after leaving Vex. Overlaps generate one alert.

Send **/online** or **/online@YourBotUsername** in the configured group
for a compact Apps Script report. It lists only online characters under
[HUNTED], [BOTTERS] and [TRASHTALKER], with level, observed duration,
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

In Apps Script, /hunted lists [HUNTED], [BOTTERS] and [TRASHTALKER] in order. Each nonempty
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

The Apps Script /hunted report compares cumulative XP from TibiaData or
[GuildStats](https://guildstats.eu/info). It chooses the longest available
pair within each window, preferring TibiaData on ties. GuildStats figures
carry their end date. Daily data cannot establish an individual session's
XP. No source is combined with a different source at the opposite endpoint.

The bot checks one public GuildStats profile per run in a daily cycle
starting at 23 UTC. It validates the character, world, level and update
time. Challenges and rate limits pause requests for 24 hours. Run
auditXpSources to check remaining profiles and log aggregate counts
without sending messages. With no usable XP pair the report uses
[Tibia level thresholds](https://www.tibia.com/library/?subtopic=experiencetable)
to bound net changes. Short histories are labeled while samples accumulate.

## Operations and dashboard

The public dashboard uses a pinned read-only version. Only deploy the
output of `node build-dashboard.cjs` to the public web app. Keep the full
monitor in the editor for scheduled runs. The dashboard checks saved data
every minute while visible. The monitor still polls TibiaData every five minutes.

The header has one Mute alerts / Unmute alerts button. Each newly observed
login plays the embedded MP3 once at full player volume. Click or tap the
page after opening it to enable audio. There is no video
player. The first snapshot stays silent. Mute cancels queued alerts and is
remembered when browser storage permits. Browsers may require interaction
for audio and may suspend background tabs.

### Telegram commands

Use the group chat configured in Script Properties. Commands can include
@YourBotUsername. Changes take effect at the next successful monitor check.

| Command | Access | Result |
| --- | --- | --- |
| /addhunted Name | Group admins | Add or move a verified character to WATCHLIST |
| /addtrashtalker Name | Group admins | Add or move a verified character to TRASHTALKER |
| /addbotter Name | Group admins | Add or move a verified character to BOTTERS |
| /remove Name | Group admins | Remove both manual entries. Guild sync still applies |
| /dashboard | Group | Open the public web panel using the DASHBOARD_URL script property |
| /player Name | Group | Detailed tracked character report |
| /longsessions | Group | Current sessions lasting at least six hours |
| /status | Group | Snapshot time and counts |
| /guild Name | Group | Online members of the configured guild |
| /toponline | Group | Ten longest active sessions |
| /topxp | Group | Ten largest published seven-day XP changes with full history |
| /deaths | Group | Last ten recorded deaths since this update |

Management checks Telegram's current owner and administrator list. Send
commands from your own account. Forwarded, anonymous and bot messages
cannot change the lists. Failed administrator lookup denies changes.
Limit command bursts to eight changes and six different reports per poll.

### Tracking

The bot links names to Tibia and GS to GuildStats in Telegram. Vocations
include EK, RP, ED, MS, EM and base vocations. Long-session alerts fire at
6, 8, 12 and 16 observed hours. After a gap only the latest crossed
threshold is sent. A long session alone does not establish automation.

The existing rotating character batch checks for world and name changes.
A rename requires former_names evidence. The old query must resolve to
the new profile or the new guild roster must supply the replacement.
Missing profiles alone never trigger a rename. Verified manual renames
carry history forward. A transfer needs former-world confirmation or a
repeat observation for retained players. Departing guild members get one
final lookup when capacity permits. Manual entries remain on the lists,
and online monitoring is limited to Tempestera. Run testOperations to
check dashboard data, administrator lookup and link generation privately.
