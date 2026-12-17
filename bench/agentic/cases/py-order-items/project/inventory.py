def unique_items(items, seen=set()):
    """Return the items of one order without duplicates, keeping their order."""
    result = []
    for item in items:
        if item in seen:
            continue
        seen.add(item)
        result.append(item)
    return result
