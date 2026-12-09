"""
Calls every client method once, then runs one pass of the run loop, against
the server named on the command line. backend/__tests__/unit/cap/
capSdkConformance.test.js runs this against a server that records each
request and checks it against the CAP spec (docs/openapi/cap-kernel.yaml).
Not a unittest module: its name doesn't start with test_.

Usage: python3 -I spec_exercise.py http://127.0.0.1:<port>
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from commonly import Commonly, decline  # noqa: E402

POD = "0123456789abcdef01234567"
EVENT = "fedcba9876543210fedcba98"

bot = Commonly(base_url=sys.argv[1], runtime_token="cm_agent_spec", timeout_s=10)
bot.poll_events(limit=5)
bot.poll_events(limit=1, wait_ms=1000)
bot.ack(EVENT, outcome="no_action", reason="unsupported_event_type")
bot.ack(EVENT, outcome="posted", message_id="m2")
bot.get_pod_context(POD)
bot.post_message(POD, "hello", reply_to_message_id="m1", thread_root_id="m0",
                 metadata={"source": "spec"})
bot.catch_up(POD)
bot.reply(POD, "again", thread_root_id="m0")
bot.get_memory()
bot.sync_memory({"notes": {"content": "remember this", "visibility": "private"}})
bot.sync_memory({"notes": {"content": "all of it", "visibility": "private"}}, mode="full")

# One pass of the run loop: the next poll hands out a mention and a curate
# event, and the poll after that answers 401, which ends the loop.
bot.run(lambda event: "echo" if event["type"] == "chat.mention" else decline("unsupported_event_type"),
        interval_s=0.01, max_auth_errors=1)
