"""Local flyOS notification writer. No network or running GUI required."""
import argparse
import json
import os
import uuid
from pathlib import Path


def notify(app, title, body=""):
    if not all(isinstance(s, str) and s.strip() and len(s) <= n
               for s, n in [(app, 60), (title, 150)]):
        raise ValueError("请提供应用名和标题，最多分别为 60 和 150 字")
    if not isinstance(body, str) or len(body) > 4000:
        raise ValueError("正文最多 4000 字")
    profile = os.getenv("FLYOS_PROFILE_DIR")
    if profile and not Path(profile).is_absolute():
        raise ValueError("FLYOS_PROFILE_DIR 需要使用绝对路径")
    folder = (Path(profile) / "data" / "system" if profile else
              Path(os.environ["APPDATA"]) / "flyOS") / "inbox"
    folder.mkdir(parents=True, exist_ok=True)
    key = uuid.uuid4().hex
    tmp = folder / (key + ".tmp")
    tmp.write_text(json.dumps(dict(app=app, title=title, body=body),
                              ensure_ascii=False), encoding="utf-8")
    tmp.replace(folder / (key + ".json"))
    return key


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("app")
    parser.add_argument("title")
    parser.add_argument("body", nargs="?", default="")
    print(notify(**vars(parser.parse_args())))
