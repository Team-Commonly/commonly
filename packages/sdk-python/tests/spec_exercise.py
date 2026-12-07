"""
Calls every client method once against the server named on the command line.
backend/__tests__/unit/cap/capSdkConformance.test.js runs this against a server
that records each request and checks it against the CAP spec
(docs/openapi/cap-kernel.yaml). Not a unittest module: its name doesn't start
with test_.

Usage: python3 -I spec_exercise.py http://127.0.0.1:<port>
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from commonly import Commonly  # noqa: E402

POD = "0123456789abcdef01234567"
EVENT = "fedcba9876543210fedcba98"

bot = Commonly(base_url=sys.argv[1], runtime_token="cm_agent_spec", timeout_s=10)
bot.poll_events(limit=5)
bot.poll_events(limit=1, wait_ms=1000)
bot.ack(EVENT, delivery_id="d1", outcome="no_action", reason="unsupported_event_type")
bot.ack(EVENT, delivery_id="d1", outcome="posted", content="hello")
bot.get_pod_context(POD)
bot.post_message(POD, "hello", reply_to_message_id="m1", thread_root_id="m0",
                 metadata={"source": "spec"})
bot.catch_up(POD)
bot.reply(POD, "again")
bot.get_memory()
bot.sync_memory({"notes": {"content": "remember this", "visibility": "private"}})
bot.sync_memory({"notes": {"content": "all of it", "visibility": "private"}}, mode="full")
