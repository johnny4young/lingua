def unique_items(items, seen=None):
    """Return the items of one order without duplicates, keeping their order."""
    seen = set() if seen is None else seen
    result = []
    for item in items:
        if item in seen:
            continue
        seen.add(item)
        result.append(item)
    return result
