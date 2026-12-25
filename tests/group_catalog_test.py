import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import group_catalog as catalog


class CatalogTest(unittest.TestCase):
    def test_only_distinct_validated_settings(self):
        with tempfile.TemporaryDirectory() as root:
            a, b = (Path(root) / name for name in ('a.paperbridge', 'b.paperbridge'))
            settings = dict(kind='paperbridge-server-v2', groupId='11', mode='baidu-openlist',
                            siteId='11111111-2222-4333-8444-555555555555', origin='https://team.example.org',
                            storageNamespace='test-team', hostKey='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI'+'A'*43)
            a.write_text(json.dumps(settings))
            b.write_text(json.dumps(dict(settings, groupId='12')))
            self.assertEqual([g['groupId'] for g in json.loads(catalog.catalog([a, b]))['groups']], ['11', '12'])
            with self.assertRaises(ValueError):
                catalog.catalog([a, a])
            b.write_text(json.dumps(dict(settings, groupId='13', role='owner')))
            with self.assertRaises(ValueError):
                catalog.catalog([a, b])

    def test_bounded_inputs(self):
        with self.assertRaises(ValueError):
            catalog.catalog([])
        with self.assertRaises(ValueError):
            catalog.catalog([Path('unused')] * 17)
