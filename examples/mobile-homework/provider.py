"""模拟学习通的嵌套采样。只使用内存中的示例，不读取账号或访问网络。"""
import json


def mobile_summary(widgets, now):
    # 手机只需要数量和剩余小时，不传课程、作业名、跳转链接和同步消息。
    rows = widgets["board"]["rows"]
    hours = sorted(
        max(0, (row["due"] - now) // 3600)
        for row in rows if row["group"] == "未交" and row.get("due")
    )
    return {"pendingCount": widgets["pending"]["value"], "dueInHours": hours}


def sample():
    now = 1_800_000_000  # 固定示例时间，单位为秒
    rows = [
        {"course": "数学", "title": "习题", "group": "未交", "due": now + 36 * 3600},
        {"course": "英语", "title": "阅读", "group": "已完成", "due": now + 3600},
        {"course": "物理", "title": "实验", "group": "未交", "due": now + 5 * 3600},
        {"course": "语文", "title": "作文", "group": "未交", "due": None},
    ]
    widgets = {
        "board": {"rows": rows, "message": "仅供桌面显示的模拟同步消息"},
        "pending": {"value": sum(row["group"] == "未交" for row in rows), "unit": "项"},
    }
    return {"widgets": widgets, **mobile_summary(widgets, now)}


if __name__ == "__main__":
    print(json.dumps(sample()))
