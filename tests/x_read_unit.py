"""Offline checks for the vendored x_thread engine and Ramo adapter; no network/GPU."""
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src' / 'web'))
import x_read  # noqa: E402


class XReadTests(unittest.TestCase):
    def test_syndication_identity_full_text_images_and_separate_quote(self):
        data = {
            'id_str': '100', 'text': 'hello &amp; goodbye https://t.co/abc', 'created_at': 'today',
            'user': {'screen_name': 'author', 'name': 'Author'},
            'note_tweet': {'id': 'note'}, 'in_reply_to_status_id_str': None,
            'entities': {'urls': [], 'media': [{'url': 'https://t.co/abc', 'expanded_url': 'https://example.com'}]},
            'mediaDetails': [{'type': 'photo', 'media_url_https': 'https://pbs.twimg.com/media/a.jpg', 'url': 'https://t.co/abc', 'original_info': {'width': 100, 'height': 50}}],
            'quoted_tweet': {'id_str': '200', 'text': 'other words', 'user': {'screen_name': 'other'}},
        }
        post = x_read.x_thread.to_tweet(data)
        self.assertEqual(post['id'], '100')
        self.assertEqual(post['text'], 'hello &amp; goodbye https://t.co/abc')
        self.assertEqual(post['author'], 'author')
        self.assertTrue(post['is_note'])
        self.assertEqual(post['quotes'][0]['author'], 'other')
        self.assertNotEqual(post['quotes'][0]['text'], post['text'])
        self.assertEqual(post['links'], [{'tco': 'https://t.co/abc', 'url': 'https://example.com'}])
        shaped = x_read._post_with_aliases(post)
        self.assertEqual(shaped['id_str'], '100')
        self.assertEqual(shaped['full_text'], shaped['text'])
        self.assertEqual(shaped['images'][0]['url'], 'https://pbs.twimg.com/media/a.jpg')
        self.assertEqual(shaped['images'][0]['width'], 100)
        self.assertEqual(shaped['images'][0]['height'], 50)
        self.assertEqual(shaped['images'][0]['type'], 'photo')

    def test_article_preserves_headings_code_and_atomic_body(self):
        content = {'blocks': [
            {'type': 'header-two', 'text': 'Heading'},
            {'type': 'unstyled', 'text': 'Body'},
            {'type': 'atomic', 'text': ''},
            {'type': 'ordered-list-item', 'text': 'First'},
        ]}
        document = {'content_state': content}
        source = json.dumps(document, separators=(',', ':')) + '<div class="x-article-code group x"><pre>const x = 1;\nconsole.log(x);</pre></div>'
        body = x_read.article_full_text(source, 'Title', None)
        self.assertIn('# Title', body)
        self.assertIn('## Heading', body)
        self.assertIn('Body', body)
        self.assertIn('```\nconst x = 1;\nconsole.log(x);\n```', body)
        self.assertIn('First', body)
        self.assertNotIn('t.co', body)

    def test_article_requires_content_state_and_valid_preview(self):
        self.assertIsNone(x_read.article_full_text('<html></html>', 'Title', None))
        content = {'blocks': [{'type': 'unstyled', 'text': 'Actual body'}]}
        source = json.dumps({'content_state': content}, separators=(',', ':'))
        self.assertIsNone(x_read.article_full_text(source, 'Title', 'Different preview'))
        self.assertIn('Actual body', x_read.article_full_text(source, 'Title', None))

    def test_note_full_text_is_not_truncated(self):
        full = 'Opening ' + ('x' * 500) + ' ending'
        html_source = '<script>' + json.dumps({'text': full}, separators=(',', ':')) + '</script>'
        self.assertEqual(x_read.note_full_text(html_source, 'Opening ' + 'x' * 20 + '…'), full)

    def test_render_identity_quotes_path_replies_and_gap_notes(self):
        t = x_read.x_thread.Thread('10')
        t.posts = [{'id': '10', 'author': 'root', 'created_at': 'today', 'text': 'author', 'links': [], 'media': [], 'quotes': [], 'parent': None, 'is_note': False, 'is_article': False, 'article_title': None, 'article_preview': None, 'full_text': None, 'favorite_count': 0}]
        t.ancestors = [{'id': '1', 'author': 'other', 'created_at': 'before', 'text': 'path', 'links': [], 'media': [], 'quotes': [], 'parent': None, 'is_note': False, 'is_article': False, 'article_title': None, 'article_preview': None, 'full_text': None, 'favorite_count': 0}]
        t.replies = [{'id': '11', 'author': 'fan', 'created_at': 'later', 'text': 'reaction', 'links': [], 'media': [], 'quotes': [], 'parent': '10', 'is_note': False, 'is_article': False, 'article_title': None, 'article_preview': None, 'full_text': None, 'favorite_count': 0}]
        t.quoted = [{'id': '2', 'author': 'other', 'text': 'quoted', 'links': [], 'media': [], 'quote_of': '10', 'favorite_count': 0}]
        t.start_page_ok = False
        t.uncompleted_longform = 1
        digest = x_read.format_thread_digest(t)
        self.assertIn('root=10 / start=10', digest)
        self.assertIn('1 posts', digest)
        self.assertIn('quoted by the thread', digest)
        self.assertIn('start path between the start post and the root', digest)
        self.assertIn('replies by others', digest)
        self.assertIn('[x-thread] notes:', digest)
        self.assertIn("start post's page could not be fetched", digest)
        self.assertIn('1 long-form post(s)', digest)
        notes = x_read._rendered_notes(digest)
        self.assertTrue(any('long-form' in note for note in notes))
        self.assertTrue(any('count is a floor' in note for note in notes))

    def test_unavailable_shape_is_clean_and_keeps_shared_start_id(self):
        result = x_read._unavailable_result('1234567890123456789')
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(result['post_id'], '1234567890123456789')
        self.assertEqual(result['start_id'], '1234567890123456789')
        self.assertEqual(result['post_count'], 0)
        self.assertEqual(result['root_id'], None)
        self.assertEqual(result['author'], None)
        self.assertEqual(result['images'], [])
        self.assertEqual(result['quoted_count'], 0)
        self.assertEqual(result['replies_count'], 0)
        self.assertFalse(result['start_matches_shared_url'])
        self.assertFalse(result['start_retrieved'])
        self.assertTrue(result['degraded'])
        self.assertNotIn('raw', result)


if __name__ == '__main__':
    unittest.main()
