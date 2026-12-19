from dedupe import dedupe_items

assert dedupe_items(["z", "a", "z", "m", "a", "b"]) == ["z", "a", "m", "b"]
assert dedupe_items([10, 2, 10, 5, 2, 1]) == [10, 2, 5, 1]
assert dedupe_items([]) == []
assert dedupe_items(["only"]) == ["only"]
print("ok")
