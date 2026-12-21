"""WebDAV profile and credential boundary checks with no account or network."""
import sys
from pathlib import Path
import unittest
from copy import deepcopy
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from provision_onedrive import webdav_settings, settings, MAX_BYTES


class WebDAVSetup(unittest.TestCase):
    def setUp(self):
        self.spec = dict(groupId='123', namespace='dav-' + uuid4().hex, folder='PB-Test',
                         papers={'ABC12345': dict(sizeBytes=42, parentItemKey=None, sha256='a' * 64)})

    def test_no_alternate_credential_source(self):
        f = webdav_settings('12', self.spec)
        self.assertEqual(set(f['webDAV']), {'folder', 'owner', 'papers'})
        self.assertFalse(f['webDAV']['owner'])
        self.assertFalse(f['autoUpload'])
        self.assertFalse({'oneDrive', 'sessionToken', 'endpoint'}.intersection(f))
        self.assertTrue(webdav_settings('12', self.spec, True, True)['webDAV']['owner'])

    def test_refuse_unknown_fields_url_and_untrusted_location(self):
        for field in ('password', 'user', 'url', 'endpoint', 'provider'):
            with self.assertRaises(ValueError):
                webdav_settings('12', dict(self.spec, **{field: 'x'}))
        for folder in ('..', 'a/b', 'x\\y', '%2f', 'https://example.invalid', 'X#y', 'A' * 81):
            with self.assertRaises(ValueError):
                webdav_settings('12', dict(self.spec, folder=folder))

    def test_providers_are_disjoint(self):
        with self.assertRaises(ValueError):
            settings('12', self.spec)
        with self.assertRaises(ValueError):
            webdav_settings('12', dict(self.spec, namespace='od-fakefake'))

    def test_pin_validation(self):
        for change in (dict(sizeBytes=MAX_BYTES+1), dict(parentItemKey='bad'), dict(sha256='bad'), dict(url='x')):
            spec = deepcopy(self.spec)
            spec['papers']['ABC12345'].update(change)
            with self.assertRaises(ValueError):
                webdav_settings('12', spec)

    def test_only_one_group_and_numeric_zotero_account(self):
        for member in ('', '0', 'email', '123-45'):
            with self.assertRaises(ValueError):
                webdav_settings(member, self.spec)
        with self.assertRaises(ValueError):
            webdav_settings('1', dict(self.spec, groupId=['1', '2']))
