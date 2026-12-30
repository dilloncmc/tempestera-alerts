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
   computer. Ctrl+C stops it. GitHub stores the code only.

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
