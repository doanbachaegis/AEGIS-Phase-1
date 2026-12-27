#!/usr/bin/env python3
"""SOW 2, D3 pilot metrics, from the gateway's public agent table.

    python3 scripts/p2-d3-metrics.py https://<gateway>   # writes evidence/p2-d3/metrics.md

Counts only agents that enrolled through POST /v1/agents/enroll (source
"enrolled"), except "smoke-*" ids, which are the team's deploy checks; the team's own agents in registry.json are not pilot users.
An agent integration is a participant (one pilot API key, shown by its
anonymous key id) with at least one enrolled agent that has a decision written
on chain; agents enrolled with the operator key count one each. Time to first decision runs from enrollment to that first decision.
API-provider integrations are not visible here and are listed by hand in
evidence/p2-d3/providers.md.
"""
import json
import statistics
import sys
import urllib.request
from datetime import datetime
from pathlib import Path

gateway = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8787").rstrip("/")
with urllib.request.urlopen(f"{gateway}/v1/agents", timeout=30) as r:
    table = json.load(r)

ts = lambda s: datetime.fromisoformat(s.replace("Z", "+00:00"))
# "smoke-*" ids are the team's own deploy checks, never pilot users.
pilot = [a for a in table["agents"] if a.get("source") == "enrolled" and not a["agent_id"].startswith("smoke-")]
active = [a for a in pilot if a.get("decisions", 0) > 0]
integrations = {a.get("participant") or f"agent:{a['agent_id']}" for a in active}
participants = {a.get("participant") for a in pilot if a.get("participant")}
minutes = sorted(
    (ts(a["first_decision_at"]) - ts(a["enrolled_at"])).total_seconds() / 60
    for a in active
    if a.get("first_decision_at")
)

out = Path("evidence/p2-d3")
out.mkdir(parents=True, exist_ok=True)
lines = [
    "# SOW 2, Deliverable 3: pilot metrics",
    "",
    f"Gateway `{gateway}`, contract `{table['contract_id']}`.",
    f"Read {datetime.now().astimezone().isoformat(timespec='seconds')} from `GET /v1/agents` by `scripts/p2-d3-metrics.py`.",
    "",
    "| Metric | Value | Target |",
    "|---|---|---|",
    f"| Participants (pilot API keys with an enrolled agent) | {len(participants)} | |",
    f"| Agents enrolled | {len(pilot)} | |",
    f"| Agent integrations (participants with an on-chain decision) | {len(integrations)} | at least 5, with providers |",
    f"| Median time from enrollment to first decision | {f'{statistics.median(minutes):.1f} min' if minutes else 'n/a'} | reported |",
    f"| Decisions by pilot agents | {sum(a.get('decisions', 0) for a in pilot)} | |",
    "",
    "| agent_id | Participant | Address | Enrolled | First decision | Decisions |",
    "|---|---|---|---|---|---|",
]
for a in sorted(pilot, key=lambda a: a["enrolled_at"]):
    lines.append(
        f"| `{a['agent_id']}` | `{a.get('participant') or '-'}` | `{a['address'][:8]}...` | {a['enrolled_at'][:16]} | "
        f"{(a.get('first_decision_at') or '-')[:16]} | {a.get('decisions', 0)} |"
    )
text = "\n".join(lines) + "\n"
text.encode("ascii")  # client rule: ASCII only
(out / "metrics.md").write_text(text)
print(text)
