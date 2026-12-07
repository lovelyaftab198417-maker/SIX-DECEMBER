"""Review and optionally translate opposite orthographic references in one frame."""

import io

from PIL import Image, ImageChops, ImageOps


OPPOSITE_PAIRS = (("front", "back"), ("right", "left"), ("top", "bottom"))


def read_rgba(raw):
    with Image.open(io.BytesIO(raw)) as image:
        return image.convert("RGBA")


def translated(image, dx, dy):
    canvas = Image.new(image.mode, image.size)
    canvas.paste(image, (dx, dy))
    return canvas


def silhouette(image, size):
    return image.getchannel("A").resize(size, Image.Resampling.NEAREST).point(
        lambda pixel: 255 if pixel >= 128 else 0
    )


def overlap(anchor, candidate):
    intersection = ImageChops.darker(anchor, candidate).histogram()[255]
    union = ImageChops.lighter(anchor, candidate).histogram()[255]
    return intersection / union if union else 0.0


def best_translation(anchor, candidate):
    """Find a small in-plane translation in mirrored camera coordinates."""
    width, height = anchor.size
    thumb = anchor.copy()
    thumb.thumbnail((128, 128), Image.Resampling.NEAREST)
    size = thumb.size
    preview = candidate.resize(size, Image.Resampling.NEAREST)
    step_x, step_y = width / size[0], height / size[1]
    limit_x, limit_y = max(1, round(size[0] * .055)), max(1, round(size[1] * .055))
    best = (overlap(thumb, preview), 0, 0)
    for y in range(-limit_y, limit_y + 1):
        for x in range(-limit_x, limit_x + 1):
            score = overlap(thumb, translated(preview, x, y))
            if score > best[0]:
                best = (score, x, y)
    x0, y0 = round(best[1] * step_x), round(best[2] * step_y)
    best = (overlap(anchor, candidate), 0, 0)
    count = candidate.histogram()[255]
    for y in range(y0 - round(step_y), y0 + round(step_y) + 1):
        for x in range(x0 - round(step_x), x0 + round(step_x) + 1):
            if abs(x) > width * .06 or abs(y) > height * .06:
                continue
            moved = translated(candidate, x, y)
            if moved.histogram()[255] < count:
                continue
            score = overlap(anchor, moved)
            if score > best[0]:
                best = (score, x, y)
    return best


def review_opposite_views(views, align=False):
    """Mirror for comparison only. Apply accepted translations to the original RGBA."""
    output = views.copy()
    reports = []
    for fixed, moving in OPPOSITE_PAIRS:
        if fixed not in views or moving not in views:
            continue
        anchor_image = read_rgba(views[fixed])
        moving_image = read_rgba(views[moving])
        anchor = silhouette(anchor_image, anchor_image.size)
        moving_mask = silhouette(moving_image, anchor.size)
        comparison_flip = ImageOps.flip if fixed == "top" else ImageOps.mirror
        candidate = comparison_flip(moving_mask)
        before = overlap(anchor, candidate)
        after = before
        shift = (0, 0)
        if align and before < .97:
            score, x, y = best_translation(anchor, candidate)
            if score >= .78 and score - before >= .025:
                dx = round(x * moving_image.width / anchor_image.width) * (1 if fixed == "top" else -1)
                dy = round(y * moving_image.height / anchor_image.height) * (-1 if fixed == "top" else 1)
                moved = translated(moving_image, dx, dy)
                full = silhouette(moving_image, moving_image.size)
                full_moved = silhouette(moved, moved.size)
                actual = overlap(anchor, comparison_flip(silhouette(moved, anchor.size)))
                if full_moved.histogram()[255] == full.histogram()[255] and actual - before >= .025:
                    buffer = io.BytesIO()
                    moved.save(buffer, format="PNG")
                    output[moving] = buffer.getvalue()
                    after = actual
                    shift = (dx, dy)
        reports.append({"anchor": fixed, "other": moving, "pixel_shift": list(shift),
                        "silhouette_iou_before": round(before, 5), "silhouette_iou_after": round(after, 5)})
    return output, reports
