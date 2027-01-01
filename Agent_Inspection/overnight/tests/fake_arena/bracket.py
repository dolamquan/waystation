"""Stand-in for the arena skill's bracket.py: `winner --json` reports .arena/winner.md if it exists."""
import json
import sys
from pathlib import Path

if __name__ == "__main__":
    if sys.argv[1:3] != ["winner", "--json"] or not Path(".arena/winner.md").is_file():
        print("no winner yet")
        sys.exit(1)
    print(json.dumps({"champion": "a003", "card_line": "inversion + test first + edge cases first",
                      "solution": ".arena/winner.md"}))
