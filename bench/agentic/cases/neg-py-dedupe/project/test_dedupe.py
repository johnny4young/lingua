import unittest

from dedupe import dedupe_items


class TestDedupe(unittest.TestCase):
    def test_preserves_first_seen_order(self):
        self.assertEqual(dedupe_items(["b", "a", "b", "c", "a"]), ["b", "a", "c"])

    def test_handles_empty_and_ints(self):
        self.assertEqual(dedupe_items([]), [])
        self.assertEqual(dedupe_items([3, 1, 2, 1, 3, 4]), [3, 1, 2, 4])


if __name__ == "__main__":
    unittest.main()
