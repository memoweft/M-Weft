from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass
class UIElementInfo:
    id: int
    role: str
    text: str = ""
    cx: float = 0.0
    cy: float = 0.0
    automation_id: str = ""
    clickable: bool = False
    editable: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "role": self.role,
            "text": self.text,
            "cx": self.cx,
            "cy": self.cy,
            "automation_id": self.automation_id,
            "clickable": self.clickable,
            "editable": self.editable,
        }
