import unittest
from unittest.mock import patch
import bot


class Alerts(unittest.TestCase):
    def setUp(self):
        self.names = {"test knight"}
        self.state = {}

    def poll(self, level=None, stamp=None):
        players = {"other": ("Other", 70)}
        if level:
            players["test knight"] = ("Test Knight", level)
        stamp = stamp or self.state.get("timestamp", 0) + 1
        self.state = bot.advance(self.state, stamp, players, self.names)
        return [msg for _, msg in self.state["pending"]]

    def test_quiet_start_and_level(self):
        self.assertEqual(self.poll(50), [])
        self.assertEqual(self.poll(50), [])
        self.assertEqual(self.poll(52), ['"Test Knight" has just reached level 52!'])

    def test_login_and_duplicate(self):
        self.poll()
        self.poll(50)
        self.assertEqual(self.poll(50), ['"Test Knight" has just logged in!'])

    def test_relogin_and_loss(self):
        self.poll(50)
        self.assertEqual(self.poll(49), [])
        self.assertEqual(self.poll(), [])
        self.assertEqual(self.poll(51), ['"Test Knight" has just logged in!'])

    def test_old_snapshot(self):
        self.poll(10, 5)
        self.poll(None, 4)
        self.assertEqual(self.poll(10), [])

    def test_invalid_feed(self):
        world = dict(name="Tempestera", status="online", players_online=2, online_players=[])
        with self.assertRaises(ValueError):
            bot.snapshot({"world": world})
        world.update(status="offline", players_online=0)
        with self.assertRaises(ValueError):
            bot.snapshot({"world": world})

    @patch("bot.save")
    @patch("bot.request")
    def test_retry(self, request, save):
        self.poll()
        self.poll(50)
        config = dict(token="fake", chat_id="-123")
        request.side_effect = [TimeoutError(), {"ok": True, "result": {}}]
        with self.assertRaises(TimeoutError):
            bot.flush(self.state, self.names, config)
        bot.flush(self.state, self.names, config)
        request.assert_called_with("https://api.telegram.org/botfake/sendMessage",
                                   dict(chat_id="-123", text='"Test Knight" has just logged in!'))
        self.assertEqual(self.state["pending"], [])
        save.assert_called_once()

    def test_new_name_and_removal(self):
        self.names.clear()
        self.poll()
        self.names.add("test knight")
        self.assertEqual(self.poll(42), [])
        self.poll(43)
        self.names.clear()
        self.assertEqual(self.poll(43), [])

    @patch("bot.CONFIG")
    @patch("bot.save")
    @patch("builtins.input", side_effect=["", "-123", "y"])
    @patch("bot.getpass.getpass", return_value="123:fake")
    @patch("bot.telegram")
    def test_setup(self, api, password, prompt, save, config):
        group = dict(type="supergroup", title="Test", id=-123)
        api.side_effect = [dict(username="ExampleBot"), [{"message": {"chat": group}}], group]
        bot.setup()
        save.assert_called_once_with(config, {"token": "123:fake", "chat_id": "-123"})

class Hosted(unittest.TestCase):
    @patch("bot.telegram")
    @patch("bot.snapshot")
    @patch("bot.request")
    @patch("experience.read_page", return_value=(1, {"test knight": 500}))
    def test_encrypted_cache_across_runs(self, page, request, snapshot, telegram):
        import importlib.util
        import os
        import tempfile
        from pathlib import Path
        import runner
        telegram.return_value = []
        if not importlib.util.find_spec("cryptography"):
            self.skipTest("Hosted runner requires cryptography")
        with tempfile.TemporaryDirectory() as folder:
            cache = Path(folder) / "monitor.enc"
            env = dict(TELEGRAM_BOT_TOKEN="123:demo", TELEGRAM_CHAT_ID="-123",
                       WATCHLIST="Test Knight,Second", GITHUB_OUTPUT=str(Path(folder) / "output"))
            with patch.dict(os.environ, env), patch.object(runner, "CACHE", cache), patch("bot.save"):
                for stamp, level in enumerate([None, 50, 50, 51], 1):
                    online = {"test knight": ("Test Knight", level)} if level else {}
                    snapshot.return_value = stamp, online
                    runner.run()
                    self.assertNotIn(b"knight", cache.read_bytes().lower())
                self.assertEqual([call.kwargs["text"] for call in telegram.call_args_list if call.args[1] == "sendMessage"],
                                 ['"Test Knight" has just logged in!',
                                  '"Test Knight" has just reached level 51!'])

class Hunted(unittest.TestCase):
    @patch("bot.telegram")
    def test_group_and_target(self, api):
        import hunted
        import time
        def update(i, group, text):
            return dict(update_id=i, message=dict(chat=dict(id=group), text=text, date=time.time()))
        api.side_effect = [[update(1, -2, "/hunted"), update(2, -1, "/hunted@other")],
                           {"username": "Demo"}, [update(3, -1, "/hunted@demo")],
                           {"username": "Demo"}, []]
        self.assertEqual(hunted.commands("token", "-1", 0), (False, 3))
        self.assertEqual(hunted.commands("token", "-1", 3), (True, 4))
        self.assertEqual(hunted.commands("token", "-1", 4), (False, 4))
        self.assertEqual(api.call_args.kwargs["offset"], 4)

    def test_history(self):
        import hunted
        state = {}
        for stamp in range(1, 27):
            old = state
            state = {"levels": {"knight": 10 if stamp % 2 else None}}
            hunted.record(old, state, stamp, {"knight"})
            if stamp == 1:
                self.assertEqual(state["history"]["knight"], [])
        self.assertEqual(state["history"]["knight"], list(range(7, 26, 2)))
        self.assertEqual(state["since"], {})

    @patch("hunted.time.sleep")
    @patch("hunted.last_login", return_value=None)
    def test_report_pages(self, lookup, sleep):
        import hunted
        labels = {str(i): f"Knight {i}" for i in range(40)}
        state = dict(levels={"0": 10}, since={"0": 60}, history={k: list(range(10)) for k in labels})
        pages = list(hunted.reports(state, labels, 3720))
        self.assertGreater(len(pages), 1)
        self.assertTrue(all(len(page) <= 3500 for page in pages))
        self.assertIn("observed ~1h 1m", pages[0])
        self.assertEqual("".join(pages).count("offline"), 39)
        self.assertIn("Last login (observed)", pages[0])

    @patch("hunted.commands", return_value=(False, 2))
    @patch("hunted.time.sleep")
    @patch("hunted.last_login", return_value=3600)
    @patch("bot.telegram")
    def test_manual(self, send, lookup, sleep, commands):
        import hunted
        state = dict(offset=0, levels={}, since={}, history={})
        hunted.handle("token", "-1", state, {"k": "Knight"}, 7200, True)
        self.assertIn("Last login (TibiaData): 1970-01-01 01:00", send.call_args.kwargs["text"])
        self.assertEqual(state["offset"], 2)

class Experience(unittest.TestCase):
    @patch("experience.time.sleep")
    @patch("experience.read_page")
    def test_daily_pages_and_rollover(self, read, sleep):
        import experience as xp
        old = {}
        for day in range(32):
            stamp = day * 86400
            read.side_effect = [(2, {"other": 10}), (2, {"knight": 100000000000 + day * 1200})]
            state = {}
            xp.collect(old, state, {"knight", "absent"}, stamp)
            again = {}
            xp.collect(state, again, {"knight", "absent"}, stamp + 300)
            self.assertEqual(state, again)
            old = state
        self.assertEqual(read.call_count, 64)
        self.assertEqual(len(state["xp"]["knight"]), 31)
        self.assertEqual(xp.summary(state, "knight", stamp), "Net XP • 7d: +8,400 • 30d: +36,000")
        self.assertIn("unavailable", xp.summary(state, "absent", stamp))

    @patch("experience.read_page")
    def test_partial_and_failed_request(self, read):
        import experience as xp
        read.side_effect = [(1, {"k": 5000}), TimeoutError(), (1, {"k": 4000})]
        first, failed, later = {}, {}, {}
        xp.collect({}, first, {"k"}, 0)
        self.assertIn("collecting", xp.summary(first, "k", 0))
        xp.collect(first, failed, {"k"}, 86400)
        self.assertIn("pending", xp.summary(failed, "k", 86400))
        xp.collect(failed, later, {"k"}, 90000)
        self.assertIn("-1,000 (1d only)", xp.summary(later, "k", 90000))

    @patch("hunted.last_login", return_value=None)
    @patch("hunted.time.sleep")
    def test_report_includes_xp(self, sleep, lookup):
        import hunted
        state = dict(levels={}, history={}, since={}, xp={"k": {"1970-01-01": 100,
                                                               "1970-01-08": 100}})
        report = next(hunted.reports(state, {"k": "Knight"}, 604800))
        self.assertIn("7d: +0", report)
        self.assertIn("30d: +0 (7d only)", report)
