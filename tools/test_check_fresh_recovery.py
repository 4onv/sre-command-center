import runpy
import unittest
from pathlib import Path

recovered_incident = runpy.run_path(str(Path(__file__).with_name("check-fresh-recovery.py")))["recovered_incident"]


class CheckFreshRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.startup = {"id": "inc-1", "service": "payments", "reason": "service_down_transient",
                        "state": "resolved", "openedTs": "initial", "resolvedTs": "done"}
        self.old = {"id": "inc-2", "service": "payments", "reason": "harmful_fault",
                    "state": "resolved", "openedTs": "old", "resolvedTs": "done"}
        self.current = {"id": "inc-3", "service": "payments", "reason": "harmful_fault",
                        "state": "remediating", "openedTs": "new"}
        self.before = {"incidents": [self.startup, self.old]}

    def test_old_resolved_does_not_satisfy_current_remediating_fault(self):
        self.assertIsNone(recovered_incident(self.before, {"incidents": [self.startup, self.old, self.current]}))

    def test_new_resolved_payment_fault_satisfies(self):
        resolved = self.current | {"state": "resolved", "resolvedTs": "now"}
        self.assertEqual(recovered_incident(self.before, {"incidents": [self.startup, resolved]}), "inc-3")

    def test_other_service_does_not_satisfy(self):
        resolved = self.current | {"service": "orders", "state": "resolved", "resolvedTs": "now"}
        self.assertIsNone(recovered_incident(self.before, {"incidents": [resolved]}))

    def test_incident_id_reused_after_state_restart_is_fresh(self):
        resolved = self.current | {"id": "inc-2", "state": "resolved", "resolvedTs": "now"}
        self.assertEqual(recovered_incident(self.before, {"incidents": [resolved]}), "inc-2")


if __name__ == "__main__":
    unittest.main()
