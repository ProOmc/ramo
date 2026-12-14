#!/usr/bin/env python3
"""Ramo x_read adapter around the proven x_thread retrieval engine.

The public X (Twitter) post/thread retrieval logic is NOT reimplemented here.
It lives in x_thread.py, vendored verbatim from Muse/the owner’s proven
`x_thread.py` (itself a Python port of nyanshiba/harness-bonsai x-thread, MIT).

Ramo keeps its own tool interface and structured JSON contract; only the
retrieval engine is shared. Input: X/Twitter status URL, fxtwitter/vxtwitter
mirror URL, publish.twitter.com oembed URL, or bare numeric post ID. Output:
one JSON object. `text` is x_thread.render(...) and is not truncated. Raw HTML
never leaves x_thread.py. No auth, login, API key, browser, inference, GPU,
bulk collection, oEmbed fallback, or per-turn cap. One shared link is one
x_thread.build(...) call. Start post unavailable is clean `unavailable`, not
an exception and not a retry loop. Invalid input returns instead of throwing.

Photos are surfaced as image URLs; videos and GIFs are not supported and are
reported as gaps. `x_thread.py` remains usable standalone; this file is the
Ramo `x_read` wrapper. Web-tools.cjs and the desktop handler are unchanged:
`python x_read.py <url-or-id>`, 60s timeout, no per-turn cap.
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any, Dict, Iterable, List, Optional

# Import the vendored proven engine from this directory (also staged beside
# this file in app/work and release/Ramo/resources/app/work).
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import x_thread  # noqa: E402

UNAVAILABLE_ERROR = "Post unavailable through this route. The post may be private, deleted, or the syndication endpoint may have changed."
SCHEMA_VERSION = 1

# Aliases for Ramo's existing consumers/tests; the implementation is x_thread's.
extract_post_id = None  # replaced below without reimplementing matching
note_key = x_thread.note_key
note_full_text = x_thread.note_full_text
note_full_text_from_html = x_thread.note_full_text
parsed_is_note = lambda post: bool(post.get("is_note") or post.get("note_tweet") or post.get("note_completed"))  # noqa: E731
post_text = x_thread.post_text
expand_links = x_thread.expand_links
expand_tco_links = lambda text, entities: x_thread.expand_links(text, x_thread.links_of(entities))  # noqa: E731
links_of = x_thread.links_of
id_cmp_key = x_thread.id_cmp_key
id_cmp = lambda a, b: (len(str(a)) > len(str(b))) - (len(str(a)) < len(str(b))) or (str(a) > str(b)) - (str(a) < str(b))  # noqa: E731
format_thread_digest = x_thread.render
article_full_text = x_thread.article_full_text
article_code_blocks = x_thread.article_code_blocks


def extract_post_id(value: str) -> Optional[str]:
    target = x_thread.status_target(str(value or "").strip())
    return target[1] if target else None


def extract_author(value: str) -> str:
    target = x_thread.status_target(str(value or "").strip())
    return (target[0] or "") if target else ""


def _image(image: Dict[str, Any], source: str = "post") -> Dict[str, Any]:
    return {
        "url": image.get("url"),
        "alt": image.get("alt") or image.get("accessibility_text") or "",
        "width": image.get("width") or image.get("original_img_width"),
        "height": image.get("height") or image.get("original_img_height"),
        "source": image.get("source") or source,
        "type": "photo",
    }


def _dedupe_images(images: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    seen = set()
    for image in images:
        url = image.get("url")
        if not isinstance(url, str) or not url.startswith(("http://", "https://")) or url in seen:
            continue
        seen.add(url)
        out.append(image)
    return out


def _post_media(post: Dict[str, Any]) -> List[Dict[str, Any]]:
    media = list(post.get("media") or []) + list(post.get("media_files") or [])
    # `x_thread.to_json` uses media; raw `t.posts` uses media. Photos only.
    return [_image(item, post.get("_source", "post")) for item in media if isinstance(item, dict) and item.get("type", "photo") == "photo"]


def _image_urls(items: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    images: List[Dict[str, Any]] = []
    for post in items:
        images.extend(_post_media(post))
    return _dedupe_images(images)


def _rendered_notes(rendered: str) -> List[str]:
    # Keep exactly the proven `[x-thread] notes:` gap notes for `warnings`,
    # without changing render() or duplicating its note construction.
    notes: List[str] = []
    in_notes = False
    for line in rendered.splitlines():
        if line == "[x-thread] notes:":
            in_notes = True
            continue
        if in_notes and line.startswith("- "):
            notes.append(line[2:])
    return notes


def _post_with_aliases(post: Dict[str, Any], raw: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    out = dict(post)
    if raw:
        # x_thread.to_json omits raw media unless --media created media_files.
        # Ramo surfaces image URLs, so merge the proven engine's raw fields.
        for key in ("media", "media_files", "links", "quotes", "is_note", "note_tweet", "article", "article_preview", "full_text"):
            if key in raw and key not in out:
                out[key] = raw[key]
        if raw.get("media"):
            out["media"] = raw["media"]
    pid = str(out.get("id") or out.get("id_str") or "")
    text = out.get("text") or ""
    out["id"] = pid
    out["id_str"] = pid
    out["full_text"] = out.get("full_text") or text
    out["fullText"] = out.get("fullText") or text
    out["in_reply_to_status_id_str"] = out.get("in_reply_to_status_id_str") or out.get("parent")
    out["author_name"] = out.get("author_name") or ""
    out["links"] = list(out.get("links") or [])
    media = list(out.get("media") or [])
    out["media"] = media
    out["images"] = _image_urls([out])
    out["photos"] = list(out["images"])
    return out


def _unavailable_result(start_id: str, error: str = UNAVAILABLE_ERROR) -> Dict[str, Any]:
    return {
        "status": "unavailable",
        "error": error,
        "post_id": start_id,
        "start_id": start_id,
        "root_id": None,
        "author": None,
        "author_name": "",
        "post_count": 0,
        "posts": [],
        "other_authors_on_path": [],
        "replies_by_others": [],
        "quoted_posts": [],
        "ancestors": [],
        "replies": [],
        "quoted": [],
        "images": [],
        "quoted_count": 0,
        "replies_count": 0,
        "excluded": 0,
        "degraded": True,
        "warnings": [error],
        "notes": [error],
        "gap_notes": [error],
        "start_matches_shared_url": False,
        "start_retrieved": False,
        "schema_version": SCHEMA_VERSION,
    }


def build_thread(start_id: str) -> Dict[str, Any]:
    """One shared link -> one x_thread.build -> Ramo structured JSON."""
    try:
        thread = x_thread.build(start_id)
    except LookupError:
        return _unavailable_result(start_id)
    except Exception:
        # x_read is best-effort and never turn-killing; preserve clean unavailable.
        return _unavailable_result(start_id)

    rendered = x_thread.render(thread)
    base = x_thread.to_json(thread)
    diagnostics = dict(base.get("diagnostics") or {})

    raw_posts = list(thread.posts)
    raw_ancestors = list(thread.ancestors)
    raw_replies = list(thread.replies)
    raw_quoted = list(thread.quoted)
    raw_by_id = {p.get("id"): p for p in raw_posts + raw_ancestors + raw_replies}
    posts = [_post_with_aliases(p, raw_by_id.get(p.get("id"))) for p in base.get("posts", [])]
    ancestors = [_post_with_aliases(p, raw_by_id.get(p.get("id"))) for p in base.get("ancestors", [])]
    replies = [_post_with_aliases(p, raw_by_id.get(p.get("id"))) for p in base.get("replies", [])]
    raw_quoted_by_id = {q.get("id"): q for q in raw_quoted}
    quoted = []
    for q in base.get("quoted", []):
        raw_q = raw_quoted_by_id.get(q.get("id"))
        item = dict(q)
        if raw_q:
            for key in ("media", "media_files", "links"):
                if key in raw_q and key not in item:
                    item[key] = raw_q[key]
            if raw_q.get("media"):
                item["media"] = raw_q["media"]
        quoted.append(item)
    emitted = posts + ancestors + replies

    start_retrieved = any(p.get("id") == start_id for p in emitted)
    start_matches_shared_url = bool(base.get("start_id") == start_id and start_retrieved)
    notes = _rendered_notes(rendered)
    excluded = int(base.get("excluded") or 0)

    images = _image_urls(emitted + quoted)
    raw_images = _image_urls(raw_posts + raw_ancestors + raw_replies + raw_quoted)
    images = _dedupe_images(images + raw_images)
    replies_status = "best-effort"
    quoted_status = "followed-until-no-new-quote"
    degraded = bool(notes or excluded or not start_retrieved or not diagnostics.get("start_page_ok", True))

    return {
        "status": "ok",
        "post_id": start_id,
        "start_id": base.get("start_id", start_id),
        "root_id": base.get("root_id"),
        "author": base.get("author"),
        "author_name": "",
        "post_count": len(posts),
        "posts": posts,
        # Ramo existing names.
        "other_authors_on_path": ancestors,
        "replies_by_others": replies,
        "quoted_posts": quoted,
        # x_thread proven names, as aliases.
        "ancestors": ancestors,
        "replies": replies,
        "quoted": quoted,
        "excluded": excluded,
        "images": images,
        "quoted_count": len(quoted),
        "replies_count": len(replies),
        "degraded": degraded,
        "warnings": notes,
        "notes": notes,
        "gap_notes": notes,
        "replies_status": replies_status,
        "quoted_status": quoted_status,
        "start_matches_shared_url": start_matches_shared_url,
        "start_retrieved": start_retrieved,
        "diagnostics": diagnostics,
        "schema_version": SCHEMA_VERSION,
        "text": rendered,
    }


def _without_raw(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _without_raw(child) for key, child in value.items() if key != "raw"}
    if isinstance(value, list):
        return [_without_raw(child) for child in value]
    return value


def main() -> None:
    if len(sys.argv) < 2:
        print(json.dumps({"status": "error", "error": "Usage: x_read.py <url_or_id>"}))
        return
    source = sys.argv[1]
    target = x_thread.status_target(source.strip())
    if not target:
        print(json.dumps({"status": "error", "error": "Invalid input. Provide an X/Twitter status URL, fxtwitter/vxtwitter mirror URL, publish.twitter.com oembed URL, or bare numeric post ID."}))
        return
    _author_hint, start_id = target
    try:
        result = build_thread(start_id)
    except Exception:
        # build_thread already degrades; this outer guard keeps x_read non-throwing.
        result = _unavailable_result(start_id)
    print(json.dumps(_without_raw(result), ensure_ascii=True))


if __name__ == "__main__":
    main()
