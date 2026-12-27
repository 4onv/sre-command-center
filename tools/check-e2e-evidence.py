"""Fail closed on a no-op restart or missing/stale Prometheus evidence."""
import argparse
import datetime
import json
import math
import sys
import time
import urllib.parse
import urllib.request


def started_at(container):
    timestamp = datetime.datetime.fromisoformat(container["started_at"].replace("Z", "+00:00"))
    if timestamp.tzinfo is None:
        raise ValueError("container timestamp has no timezone")
    return timestamp


def verify_restart(before, after):
    if not before["id"] or before["id"] != after["id"]:
        raise ValueError("payments container identity changed")
    if before["running"] is not True or after["running"] is not True:
        raise ValueError("payments container not running")
    old_count, new_count = before["restart_count"], after["restart_count"]
    if type(old_count) is not int or type(new_count) is not int or new_count <= old_count:
        raise ValueError("payments restart count did not advance")
    if started_at(after) <= started_at(before):
        raise ValueError("payments start time did not advance")
    return f"Payments restart verified: count {old_count} to {new_count}, started {after['started_at']}"


def sample(payload):
    if payload["status"] != "success" or payload["data"]["resultType"] != "vector":
        raise ValueError("Prometheus did not return a successful instant vector")
    result = payload["data"]["result"]
    if len(result) != 1 or result[0]["metric"].get("service") != "payments":
        raise ValueError("expected exactly one payments series")
    value = float(result[0]["value"][1])
    if not math.isfinite(value):
        raise ValueError("non-finite payments sample")
    return value


def verify_burn_rate(burn, timestamp, request_rate, up, since, now):
    value = sample(burn)
    sampled_at = sample(timestamp)
    rate = sample(request_rate)
    if value < 0 or rate <= 0 or sample(up) != 1:
        raise ValueError("payments needs nonnegative burn, positive request rate and an up scrape")
    # The vector's API timestamp is the query time, not the recording
    # rule's stored timestamp. Require timestamp(rule) itself to be fresh.
    if not since <= sampled_at <= now or now - sampled_at > 30:
        raise ValueError("payments recording-rule sample is stale")
    return f"Payments burn rate: {value:.6g}x; request rate: {rate:.6g}/s; recorded {datetime.datetime.fromtimestamp(sampled_at, datetime.timezone.utc).isoformat()}"


def query(base, expression, now):
    url = base.rstrip("/") + "/api/v1/query?" + urllib.parse.urlencode({"query": expression, "time": now})
    with urllib.request.urlopen(url, timeout=5) as response:
        return json.load(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    restart = sub.add_parser("restart")
    restart.add_argument("baseline")
    burn = sub.add_parser("burn")
    burn.add_argument("--url", default="http://localhost:9090")
    burn.add_argument("--since", type=float, required=True)
    args = parser.parse_args()
    try:
        if args.command == "restart":
            with open(args.baseline, encoding="utf-8") as f:
                result = verify_restart(json.load(f), json.load(sys.stdin))
        else:
            now = time.time()
            metric = 'aegis:burn_rate:5m{service="payments"}'
            result = verify_burn_rate(
                query(args.url, metric, now),
                query(args.url, f"timestamp({metric})", now),
                query(args.url, 'aegis:http_requests:rate5m{service="payments"}', now),
                query(args.url, 'up{job="aegis-services",service="payments"}', now),
                args.since, now,
            )
        print(result)
    except (ValueError, KeyError, TypeError, IndexError, OSError) as err:
        print(f"Evidence not verified: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
