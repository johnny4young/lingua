import csv
import io
import sys


def _parse_number(raw: str) -> str:
    return raw.strip().replace("\u2212", "-").replace(",", "")


def parse_total(text: str) -> float:
    total = 0.0
    rows = [
        line
        for line in text.splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]
    if not rows:
        return 0.0
    reader = csv.DictReader(io.StringIO("\n".join(rows)))
    for row in reader:
        qty = int(_parse_number(row["quantity"]))
        price = float(_parse_number(row["unit_price"]))
        total += qty * price
    return total


def main() -> None:
    if len(sys.argv) > 1:
        with open(sys.argv[1], "r", encoding="utf-8") as handle:
            text = handle.read()
    else:
        text = sys.stdin.read()
    print(f"TOTAL {parse_total(text):.2f}")


if __name__ == "__main__":
    main()
