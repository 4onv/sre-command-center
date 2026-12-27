import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location("evidence", pathlib.Path(__file__).with_name("check-e2e-evidence.py"))
evidence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evidence)


def vector(value, service="payments"):
    return {"status": "success", "data": {"resultType": "vector", "result": [
        {"metric": {"service": service}, "value": [200, str(value)]}
    ]}}


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.before = {"id": "same", "restart_count": 0, "started_at": "2026-12-26T10:00:00Z", "running": True}
        self.after = dict(self.before, restart_count=1, started_at="2026-12-26T10:00:01Z")

    def test_actual_restart(self):
        self.assertIn("0 to 1", evidence.verify_restart(self.before, self.after))

    def test_noop_or_wrong_restart(self):
        for changes in ({}, {"running": False}, {"restart_count": 0}, {"id": "new"}, {"started_at": self.before["started_at"]}):
            candidate = self.before if not changes else dict(self.after, **changes)
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                evidence.verify_restart(self.before, candidate)

    def test_fresh_zero_and_nonzero_burn(self):
        for value in (0, 2.5):
            self.assertIn("Payments burn rate", evidence.verify_burn_rate(
                vector(value), vector(195), vector(3), vector(1), 180, 200))

    def test_missing_empty_invalid_or_wrong_service(self):
        empty = vector(0)
        empty["data"]["result"] = []
        for bad in (empty, vector("NaN"), vector("+Inf"), vector(-1), vector(0, "orders")):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                evidence.verify_burn_rate(bad, vector(195), vector(3), vector(1), 180, 200)

    def test_stale_recording_sample_even_with_current_query_timestamp(self):
        for stale in (169, 175, 201):
            with self.subTest(stale=stale), self.assertRaises(ValueError):
                evidence.verify_burn_rate(vector(0), vector(stale), vector(3), vector(1), 180, 200)

    def test_no_traffic_or_scrape_down(self):
        for rate, up in ((0, 1), (3, 0)):
            with self.subTest(rate=rate, up=up), self.assertRaises(ValueError):
                evidence.verify_burn_rate(vector(0), vector(195), vector(rate), vector(up), 180, 200)


if __name__ == "__main__":
    unittest.main()
