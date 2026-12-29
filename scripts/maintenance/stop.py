"""Optional, advisory Codex Stop hook. No writes and no continuation."""

import json
import subprocess
import sys

from common import context, valid_id
from registry import registry


def notice(event):
    if event.get("hook_event_name") != "Stop" or event.get("stop_hook_active") is not False:
        return {}
    session_id = valid_id(event.get("session_id"))
    main, tree = context(event["cwd"])
    with registry(main) as (_, data):
        pending = [
            task["id"] for task in data["tasks"].values()
            if task["session"] == session_id and task["worktree"] == str(tree)
            and task["state"] == "completed"
            and any(item["state"] != "reclaimed" for item in task["resources"].values())
        ]
    if pending:
        names = ", ".join(pending[:5])
        suffix = f" (+{len(pending) - 5})" if len(pending) > 5 else ""
        return {"systemMessage": f"KingTurf task closeout pending: {names}{suffix}. Review maintenance:closeout."}
    return {}


if __name__ == "__main__":
    try:
        result = notice(json.loads(sys.stdin.buffer.read(1024 * 1024 + 1)))
    except (ValueError, KeyError, TypeError, AttributeError, OSError, subprocess.SubprocessError):
        result = {}
    print(json.dumps(result))
