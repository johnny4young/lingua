import sys


def parse_total(text: str) -> float:
    total = 0.0
    lines = text.strip().splitlines()
    for line in lines[1:]:
        parts = line.split(",")
        qty = int(parts[1])
        price = float(parts[2])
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
