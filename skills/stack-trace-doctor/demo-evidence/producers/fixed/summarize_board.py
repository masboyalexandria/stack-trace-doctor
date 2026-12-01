"""summarize_board.py — total TVL and top protocol from the token-radar export.

Reads board.json and prints the aggregate TVL across all tracked protocols.
Written against the export field names used by the radar API docs:
each row carries 'name' and 'tvl'.
"""
import json

BOARD_PATH = "/home/hatch/workspace/makefun-token-radar/out/board.json"


def row_tvl(row):
    return row["tvl_usd"]


def summarize(board):
    rows = board["rows"]
    total = sum(row_tvl(r) for r in rows)
    top = max(rows, key=row_tvl)
    return {"count": len(rows), "total_tvl": total, "top": top["name"]}


def main():
    with open(BOARD_PATH) as f:
        board = json.load(f)
    summary = summarize(board)
    print(f"Protocols: {summary['count']}")
    print(f"Total TVL: ${summary['total_tvl']:,.0f}")
    print(f"Top: {summary['top']}")


if __name__ == "__main__":
    main()
