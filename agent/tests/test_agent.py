import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("gpu_monitor_agent", ROOT / "agent" / "agent.py")
agent = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(agent)

CASES = json.loads((ROOT / "test" / "fixtures" / "watch" / "cases.json").read_text())


class WatchParityTest(unittest.TestCase):
    def test_fixtures_match_python_evaluator(self):
        for case in CASES:
            enriched = [
                {"t": sample["t"], "count": agent.available_count(sample["gpus"], case["watch"], case["rule"])}
                for sample in case["samples"]
            ]
            result = agent.evaluate_window(
                enriched, case["watch"], case["rule"], case["now"], case["interval_ms"]
            )
            expected = case["expected"]
            self.assertEqual(result["qualified"], expected["qualified"], case["name"])
            self.assertEqual(result["windowFull"], expected["windowFull"], case["name"])
            self.assertEqual(result["samples"], expected["samples"], case["name"])
            self.assertAlmostEqual(result["ratio"], expected["ratio"], places=6, msg=case["name"])

    def test_future_samples_are_ignored(self):
        case = next(item for item in CASES if item["name"] == "future-ignored")
        result = agent.evaluate_window(
            [{"t": sample["t"], "count": 1} for sample in case["samples"]],
            case["watch"],
            case["rule"],
            case["now"],
            case["interval_ms"],
        )
        self.assertEqual(result["samples"], 151)


class ParsingTest(unittest.TestCase):
    def test_parse_gpus(self):
        gpus = agent.parse_gpus(
            ["0, NVIDIA GeForce RTX 4090, GPU-a, 3, 1024, 40960, 31, 20.5, 450.0, 210, Default, 535.1"]
        )
        self.assertEqual(gpus[0]["index"], 0)
        self.assertEqual(gpus[0]["util"], 3)
        self.assertEqual(gpus[0]["memTotal"], 40960)

    def test_task_title(self):
        title = agent.task_title("python train.py --config cfg/a.yaml --seed 7")
        self.assertEqual(title["title"], "train.py · a")
        self.assertIn("seed 7", title["sub"])

    def test_clean_watch_rejects_bad_values(self):
        with self.assertRaises(ValueError):
            agent.clean_watch({"cards": 0}, None)
        with self.assertRaises(ValueError):
            agent.clean_watch({"min_free_gb": -1}, None)

    def test_available_count_uses_free_memory(self):
        gpus = [
            {"util": 0, "memUsed": 1024, "memTotal": 40960},
            {"util": 0, "memUsed": 40960, "memTotal": 40960},
        ]
        watch = {"cards": 1, "min_free_gb": 10}
        self.assertEqual(agent.available_count(gpus, watch, {"utilIdlePct": 10}), 1)


class StorageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="gpu-monitor-agent-test-")
        self.old_root = os.environ.get("GPU_MONITOR_AGENT_ROOT")
        os.environ["GPU_MONITOR_AGENT_ROOT"] = self.tmp
        self.config = agent.default_config()
        self.config["data_dir"] = os.path.join(self.tmp, "data")
        self.config["retain_ms"] = 60 * 1000
        self.config["max_bytes"] = 64 * 1024

    def tearDown(self):
        if self.old_root is None:
            os.environ.pop("GPU_MONITOR_AGENT_ROOT", None)
        else:
            os.environ["GPU_MONITOR_AGENT_ROOT"] = self.old_root
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _insert(self, conn, t):
        conn.execute(
            "INSERT INTO samples(t, interval_ms, util, mem, total, temp, task_mem) VALUES(?,?,?,?,?,?,?)",
            (t, 2000, "[0]", "[0]", "[40960]", "[30]", "[[]]"),
        )

    def test_trim_by_time(self):
        conn = agent.init_db(self.config)
        now = agent.now_ms()
        self._insert(conn, now - 120000)
        self._insert(conn, now)
        conn.commit()
        agent.trim(conn, self.config, now)
        rows = agent.read_rows(conn, after=0)
        self.assertEqual(len(rows), 1)
        conn.close()

    def test_trim_by_size(self):
        conn = agent.init_db(self.config)
        now = agent.now_ms()
        for index in range(200):
            self._insert(conn, now + index)
        conn.commit()
        agent.trim(conn, self.config, now, force=True)
        rows = agent.read_rows(conn, after=0, limit=1000)
        self.assertLess(len(rows), 200)
        conn.close()

    def test_state_roundtrip(self):
        conn = agent.init_db(self.config)
        agent.state_set(conn, "generation", 3)
        conn.commit()
        self.assertEqual(agent.state_get(conn, "generation"), 3)
        conn.close()

    def test_config_view_mirrors_without_secrets(self):
        self.config["label"] = "lab-a"
        self.config["watch"] = {"cards": 2, "min_free_gb": 24, "rule": dict(agent.DEFAULT_RULE)}
        agent.save_config(self.config)
        agent.save_secrets({"spt": "SPT_abcdefgh", "serverchanKey": "SCTabcde"})
        view = agent.config_view(agent.load_config())
        self.assertEqual(view["label"], "lab-a")
        self.assertEqual(view["watch"]["cards"], 2)
        self.assertEqual(view["watch"]["min_free_gb"], 24)
        self.assertNotIn("spt", json.dumps(view))
        self.assertEqual(agent.channels_view(), {"hasSpt": True, "hasServerchan": True})

    def test_purge_only_by_marker_owner(self):
        data = self.config["data_dir"]
        with mock.patch.dict(os.environ, {"USER": "alice"}):
            agent.ensure_data_dir(data, "lab-a")
            self.assertTrue(agent._safe_to_purge(data))
        with mock.patch.dict(os.environ, {"USER": "bob"}):
            self.assertFalse(agent._safe_to_purge(data))

    def test_disarm_bumps_generation_to_abort_an_inflight_push(self):
        agent.save_config(self.config)
        conn = agent.init_db(self.config)
        agent.state_set(conn, "generation", 4)
        agent.state_set(conn, "watch_state", "pushing")
        conn.commit()
        conn.close()
        with mock.patch("sys.stdout", io.StringIO()):
            agent.cmd_disarm(None)
        conn = agent.init_db(self.config)
        self.assertEqual(agent.state_get(conn, "generation"), 5)
        self.assertEqual(agent.state_get(conn, "watch_state"), "disarmed")
        conn.close()


class PushTest(unittest.TestCase):
    def test_render_message_has_target_and_cards(self):
        config = {"label": "zhichen-server", "watch": {}}
        watch = {"cards": 1, "min_free_gb": 20, "rule": {"utilIdlePct": 10, "windowSec": 300, "tolerance": 0.1}}
        gpus = [
            {"util": 0, "memUsed": 1024, "memTotal": 40960},
            {"util": 3, "memUsed": 2048, "memTotal": 40960},
        ]
        message = agent.render_message(config, watch, gpus, 1.0)
        self.assertIn("zhichen-server", message)
        self.assertIn("2 块 GPU 可用", message)
        self.assertIn("20 GB", message)

    def test_spt_sender_accepts_success(self):
        with mock.patch.object(agent, "http_json", return_value={"success": True}):
            agent.send_spt("SPT_12345678", "hello", "summary")

    def test_spt_sender_rejects_failure(self):
        with mock.patch.object(agent, "http_json", return_value={"success": False, "msg": "bad"}):
            with self.assertRaises(RuntimeError):
                agent.send_spt("SPT_12345678", "hello", "summary")

    def test_serverchan_sender_accepts_success(self):
        with mock.patch.object(agent, "http_json", return_value={"code": 0}):
            agent.send_serverchan("SCT123456", "title\nbody", "summary")


if __name__ == "__main__":
    unittest.main()
