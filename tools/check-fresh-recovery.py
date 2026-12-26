"""Check that this drill, not a previous incident, was resolved.

Usage: curl -fs "$gateway/incidents" | python3 tools/check-fresh-recovery.py BEFORE.json
"""
import json
import sys


def recovered_incident(before, after):
    previous = {(i.get("id"), i.get("openedTs")) for i in before["incidents"]}
    return next(
        (
            i["id"]
            for i in after["incidents"]
            if (i.get("id"), i.get("openedTs")) not in previous
            and i.get("service") == "payments"
            and i.get("reason") == "harmful_fault"
            and i.get("state") == "resolved"
            and i.get("resolvedTs")
        ),
        None,
    )


if __name__ == "__main__":
    with open(sys.argv[1], encoding="utf-8") as baseline_file:
        baseline = json.load(baseline_file)
    incident = recovered_incident(baseline, json.load(sys.stdin))
    if incident:
        print(f"New payments fault resolved: {incident}")
    sys.exit(0 if incident else 1)
