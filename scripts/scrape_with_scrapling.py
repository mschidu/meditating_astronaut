#!/usr/bin/env python3

import argparse
import json
import sys


def parse_args():
    parser = argparse.ArgumentParser(
        description="Fetch and extract webpage content with Scrapling."
    )
    parser.add_argument("--url", required=True, help="URL to fetch")
    parser.add_argument(
        "--css-selector",
        dest="css_selector",
        help="Optional CSS selector to extract matching elements",
    )
    parser.add_argument(
        "--format",
        choices=["text", "html"],
        default="text",
        help="Output format for matched elements or page content",
    )
    return parser.parse_args()


def main():
    args = parse_args()

    try:
        from scrapling.fetchers import Fetcher
    except ImportError as exc:
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": (
                        "Scrapling fetcher import failed. Install Scrapling with the "
                        f"required extras or missing dependency. Details: {exc}"
                    ),
                }
            )
        )
        return 1

    try:
        page = Fetcher.get(args.url)

        if args.css_selector:
            matches = page.css(args.css_selector)
            if args.format == "html":
                content = [element.html_content for element in matches]
            else:
                content = [element.get_all_text() for element in matches]
        else:
            content = page.html_content if args.format == "html" else page.get_all_text()

        print(
            json.dumps(
                {
                    "ok": True,
                    "url": args.url,
                    "selector": args.css_selector,
                    "format": args.format,
                    "content": content,
                },
                ensure_ascii=True,
            )
        )
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
