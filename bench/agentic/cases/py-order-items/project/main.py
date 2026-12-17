from inventory import unique_items

orders = {
    "A-100": ["keyboard", "mouse", "keyboard", "cable"],
    "A-101": ["monitor", "cable", "mouse", "stand"],
}

for order_id, items in orders.items():
    packed = unique_items(items)
    print(f"{order_id}: {len(packed)} items -> {', '.join(packed)}")
