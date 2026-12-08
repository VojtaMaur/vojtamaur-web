"""Preserve booklet image numbers across additions and filtered editions."""

from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile
import time


def image_numbers(path, candidates):
    """Assign persistent numbers to canonical paths in the supplied order.

    Removed paths stay reserved. The adjacent lock serializes independent
    exporters so concurrent editions cannot assign the same ID twice.
    """
    path = Path(path)
    candidates = list(candidates)
    if any(not isinstance(key, str) or not key.strip() for key in candidates):
        raise ValueError("Image index candidates must be nonempty strings.")
    lock_path = path.with_name(path.name + ".lock")
    deadline = time.monotonic() + 5.0
    while True:
        try:
            lock = lock_path.open("x", encoding="utf-8")
            break
        except FileExistsError as exc:
            if time.monotonic() >= deadline:
                raise ValueError(f"Image index is locked: {lock_path}. Retry when the other export finishes.") from exc
            time.sleep(0.05)

    temporary_path = None
    try:
        lock.close()
        try:
            document = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {"version": 1, "images": {}}
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise ValueError(f"Invalid image index JSON: {path}") from exc
        if not isinstance(document, dict) or type(document.get("version")) is not int or document["version"] != 1:
            raise ValueError(f"Unsupported image index version: {path}")
        numbers = document.get("images")
        if not isinstance(numbers, dict) or any(
            not isinstance(key, str) or not key.strip() or type(value) is not int or value < 1
            for key, value in numbers.items()
        ):
            raise ValueError(f"Invalid image index entries: {path}")
        if len(set(numbers.values())) != len(numbers):
            raise ValueError(f"Duplicate image numbers in index: {path}")

        next_number = max(numbers.values(), default=0) + 1
        added = False
        for key in candidates:
            if key not in numbers:
                numbers[key] = next_number
                next_number += 1
                added = True
        if added:
            document["images"] = numbers
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                             prefix=path.name + ".", suffix=".tmp", delete=False,
                                             newline="\n") as temporary:
                temporary_path = Path(temporary.name)
                json.dump(document, temporary, ensure_ascii=False, indent=2)
                temporary.write("\n")
                temporary.flush()
                os.fsync(temporary.fileno())
            os.replace(temporary_path, path)
        return {key: numbers[key] for key in candidates}
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)
        lock_path.unlink(missing_ok=True)
