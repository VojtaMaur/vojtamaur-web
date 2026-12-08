"""Tessellate uncropped images into compact booklet appendix pages.

Coordinates use points from the top left of the supplied image area. Each
tile reserves eight points below its image for a label and four for spacing.
Very narrow or panoramic images keep their full aspect ratio, so their short
side can be smaller than the normal readability threshold.
"""

from __future__ import annotations

import math


LABEL_HEIGHT = 8.0
ROW_GAP = 4.0
IMAGE_GAP = 3.0


def pack_tiles(aspects, width, height, target_height, *, label_width=0):
    """Tessellate variable rectangles with MaxRects best-short-side placement.

    Each image aims for the same area, with a minimum short side of half the
    target size where its full aspect ratio and the page bounds allow it.
    A page contains consecutive image IDs, while their positions fill holes.
    """
    values = (width, height, target_height, *aspects)
    if any(not math.isfinite(value) or value <= 0 for value in values):
        raise ValueError("Appendix geometry and image aspect ratios must be positive finite numbers.")
    if not math.isfinite(label_width) or not 0 <= label_width <= width:
        raise ValueError("Image label width must fit the appendix area.")
    overhead = LABEL_HEIGHT + ROW_GAP
    if height <= overhead:
        raise ValueError("Appendix area is too short for an image and its label.")
    if not aspects:
        return []

    pages = []
    page = []
    free = [(0.0, 0.0, width + IMAGE_GAP, height)]
    for index, ratio in enumerate(aspects):
        image_width = 0.85 * target_height * math.sqrt(ratio)
        image_height = image_width / ratio
        readability_scale = max(1.0, 0.5 * target_height / min(image_width, image_height))
        image_width *= readability_scale
        image_height *= readability_scale
        fit = min(1.0, width / image_width, (height - overhead) / image_height)
        image_width *= fit
        image_height *= fit
        box_width = max(image_width, label_width) + IMAGE_GAP
        box_height = image_height + overhead

        candidates = []
        for x, y, w, h in free:
            if box_width <= w + 1e-8 and box_height <= h + 1e-8:
                waste = (w - box_width, h - box_height)
                candidates.append((min(waste), max(waste), y, x))
        if not candidates:
            pages.append(page)
            page = []
            free = [(0.0, 0.0, width + IMAGE_GAP, height)]
            candidates = [(0.0, 0.0, 0.0, 0.0)]
        _, _, top, left = min(candidates)
        image_left = left + (box_width - IMAGE_GAP - image_width) / 2
        page.append((index, image_left, top, image_width, image_height))
        right, bottom = left + box_width, top + box_height

        # Split every intersected maximal space, including spaces that overlap
        # each other. Containment pruning keeps the remaining candidates small.
        split = []
        for x, y, w, h in free:
            if right <= x or left >= x + w or bottom <= y or top >= y + h:
                split.append((x, y, w, h))
                continue
            if left > x:
                split.append((x, y, left - x, h))
            if right < x + w:
                split.append((right, y, x + w - right, h))
            if top > y:
                split.append((x, y, w, top - y))
            if bottom < y + h:
                split.append((x, bottom, w, y + h - bottom))
        unique = list(dict.fromkeys(split))
        free = []
        for rectangle in unique:
            x, y, w, h = rectangle
            contained = any(
                other != rectangle and x >= other[0] - 1e-8 and y >= other[1] - 1e-8
                and x + w <= other[0] + other[2] + 1e-8
                and y + h <= other[1] + other[3] + 1e-8
                for other in unique
            )
            if not contained:
                free.append(rectangle)
    pages.append(page)
    return pages
