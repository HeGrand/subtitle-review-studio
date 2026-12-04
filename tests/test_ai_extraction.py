import io
import json
import unittest
from unittest.mock import patch

from app import ai_config
from app.core import UserError


class ExtractionValidationTests(unittest.TestCase):
    def setUp(self):
        self.source = [{'line': 7, 'text': 'EDWARD: No,  that’s not what I—'}]

    def reply(self, text, line=7):
        return json.dumps({'lines': [{'line': line, 'text': text, 'speaker': 'EDWARD'}]})

    def test_typography_is_matched_and_original_characters_are_restored(self):
        with patch.object(ai_config, 'chat', return_value=self.reply("No, that's not what I--")) as chat:
            result = ai_config.extract_lines(self.source, 'en')
        self.assertEqual(result[0]['text'], 'No,  that’s not what I—')
        self.assertEqual(chat.call_count, 1)

    def test_fullwidth_symbols_and_whitespace_keep_source(self):
        source = [{'line': 9, 'text': 'MIA：Go\u00a0now！'}]
        result = ai_config.parse_extracted_lines(self.reply('Go now!', 9), source, 'en')
        self.assertEqual(result[0]['text'], 'Go\u00a0now！')

    def test_explanation_and_text_blocks_are_accepted(self):
        content = [{'type': 'text', 'text': '提取结果如下\n```json\n' + self.reply('No,  that’s not what I—') + '\n```'}]
        self.assertEqual(ai_config.parse_extracted_lines(content, self.source, 'en')[0]['line'], 7)

    def test_merged_layout_lines_are_restored_with_their_source_numbers(self):
        source = [{'line': 12, 'text': 'AVA: My aunt says my parents'},
                  {'line': 14, 'text': 'died in an ordinary accident.'},
                  {'line': 15, 'text': '我的姨妈说。'}]
        result = ai_config.parse_extracted_lines(self.reply('My aunt says my parents died in an ordinary accident.', 12), source, 'en')
        self.assertEqual([(row['line'], row['text']) for row in result],
                         [(12, 'My aunt says my parents'), (14, 'died in an ordinary accident.')])

    def test_quote_must_start_at_reported_line_and_cannot_skip_words(self):
        source = [{'line': 7, 'text': 'Wait. Listen.'}, {'line': 8, 'text': 'Go now!'}]
        for text in ('Go now!', 'Wait. Go now!'):
            with self.subTest(text=text):
                with self.assertRaisesRegex(ValueError, '原文第 7 行'):
                    ai_config.parse_extracted_lines(self.reply(text), source, 'en')

    def test_failed_quote_retries_with_diagnostic_and_succeeds(self):
        replies = [self.reply('No, that is not what I meant.'), self.reply('No,  that’s not what I—')]
        with patch.object(ai_config, 'chat', side_effect=replies) as chat:
            result = ai_config.extract_lines(self.source, 'en')
            self.assertEqual(chat.call_count, 2)
            self.assertIn('原文第 7 行', chat.call_args.args[0][-1]['content'])
        self.assertEqual(result[0]['text'], 'No,  that’s not what I—')

    def test_rewrites_fail_after_one_retry(self):
        with patch.object(ai_config, 'chat', return_value=self.reply('No, that is not what I meant.')) as chat:
            with self.assertRaisesRegex(UserError, '已自动重试.*原文第 7 行'):
                ai_config.extract_lines(self.source, 'en')
            self.assertEqual(chat.call_count, 2)

    def test_word_boundaries_and_changed_punctuation_are_not_guessed(self):
        for proposed, original in [('therapist', 'the rapist'), ('Go now.', 'Go now!'), ('twenty', '20')]:
            with self.subTest(proposed=proposed):
                self.assertIsNone(ai_config.source_quote(proposed, original))

    def test_bad_shapes_and_merged_lines_report_specific_errors(self):
        cases = [('null', 'JSON'), ('{"lines":null}', '台词列表'), ('{"lines":[null]}', '缺少'),
                 (self.reply('No,  that’s not what I—', 100), '行号无效'),
                 (self.reply('No,  that’s not what I— Go now!'), '合并了多行')]
        for content, reason in cases:
            with self.subTest(content=content):
                with self.assertRaisesRegex(ValueError, reason):
                    ai_config.parse_extracted_lines(content, self.source, 'en')

    def test_thinking_override_only_targets_supported_official_deepseek_models(self):
        cases = [('https://api.deepseek.com/v1', 'deepseek-flash', True),
                 ('https://api.deepseek.com', 'deepseek-v4-pro', True),
                 ('https://example.test/v1', 'deepseek-flash', False),
                 ('https://api.deepseek.com/v1', 'deepseek-reasoner', False)]
        for url, model, expected in cases:
            with self.subTest(url=url, model=model):
                response = io.BytesIO(json.dumps({'choices': [{'message': {'content': 'OK'}, 'finish_reason': 'stop'}]}).encode())
                with patch.object(ai_config, 'load', return_value={'base_url': url, 'model': model}), \
                        patch.object(ai_config.urllib.request, 'urlopen', return_value=response) as request:
                    self.assertEqual(ai_config.chat([{'role': 'user', 'content': 'test'}]), 'OK')
                    body = json.loads(request.call_args.args[0].data)
                self.assertEqual('thinking' in body, expected)
                if expected:
                    self.assertEqual(body['thinking'], {'type': 'disabled'})

    def test_truncated_api_output_reports_limit_before_parsing(self):
        response = io.BytesIO(json.dumps({'choices': [{'message': {'content': ''}, 'finish_reason': 'length'}]}).encode())
        with patch.object(ai_config, 'load', return_value={'base_url': 'https://example.test/v1', 'model': 'test'}), \
                patch.object(ai_config.urllib.request, 'urlopen', return_value=response):
            with self.assertRaisesRegex(UserError, '长度限制'):
                ai_config.chat([{'role': 'user', 'content': 'test'}])
