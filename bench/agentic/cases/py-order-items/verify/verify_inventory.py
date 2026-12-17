from inventory import unique_items

assert unique_items(["a", "b", "a"]) == ["a", "b"]
assert unique_items(["b", "c"]) == ["b", "c"]
assert unique_items(["c", "c", "d"]) == ["c", "d"]
assert unique_items([]) == []
print("ok")
