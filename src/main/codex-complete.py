"""Codex notify hook. Never store the event payload or open the session log."""
import json
from pathlib import Path
import sys
from uuid import uuid4


def main():
    if len(sys.argv) != 3:
        return
    directory = Path(sys.argv[1])
    if not (directory / "listening").is_file():
        return
    try:
        event = json.loads(sys.argv[2])
        if isinstance(event, dict) and event.get("type") == "agent-turn-complete":
            (directory / (uuid4().hex + ".ready")).touch(exist_ok=False)
    except (ValueError, OSError):
        # A malformed event must not print arguments to the terminal.
        return


if __name__ == "__main__":
    main()
