@echo off
cd /d "%~dp0" || exit /b 1
if not exist config.json (
    echo Create a Telegram bot with /newbot in @BotFather first.
    python bot.py --setup
)
if exist config.json python bot.py
pause
