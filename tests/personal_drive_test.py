"""No Microsoft credentials, network requests or rclone installation needed."""
from argparse import Namespace
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import authorize_personal_drive as auth


def reply(names):
    return dict(State='driveid_final', Option=dict(Name='config_driveid', Examples=[
        dict(Help=name + ' (personal)', Value='disk' + str(i)) for i, name in enumerate(names)]))


class PersonalDrive(unittest.TestCase):
    def test_not_the_first_drive(self):
        data = reply(['Other', 'Second', 'Third', 'OneDrive', 'More'])
        self.assertEqual(auth.choose_personal(data), 'disk3')
        self.assertEqual(auth.choose_personal(reply(['onedrive'])), 'disk0')

    def test_missing_or_ambiguous_personal_drive(self):
        for data in (reply(['Other']), reply(['OneDrive', 'OneDrive']), {'Error': 'bad'}, {}):
            with self.assertRaises(ValueError):
                auth.choose_personal(data)

    def test_reject_drive_id_that_looks_like_a_flag(self):
        data = reply(['OneDrive'])
        data['Option']['Examples'][0]['Value'] = '--bad'
        with self.assertRaises(ValueError):
            auth.choose_personal(data)

    def test_continuation_confirms_once_without_renewing_grant(self):
        results = [dict(State='driveid_final_end', Option=dict(Name='config_drive_ok')), dict(State='')]
        with patch.object(auth, 'invoke', side_effect=[json.dumps(r) for r in results]) as invoke:
            auth.finish_personal('exe', 'test.conf', reply(['Other', 'OneDrive']))
        self.assertEqual(invoke.call_args_list[0].args[2][-1], 'disk1')
        self.assertEqual(invoke.call_args_list[1].args[2][-1], 'true')
        self.assertEqual(invoke.call_count, 2)

    def test_no_automatic_drive_retry_after_access_failure(self):
        with patch.object(auth, 'invoke', return_value=json.dumps({'Error': 'denied'})) as invoke:
            with self.assertRaisesRegex(ValueError, 'drive_confirmation_failed'):
                auth.finish_personal('exe', 'test.conf', reply(['OneDrive']))
        self.assertEqual(invoke.call_count, 1)

    def test_changed_folder_blocks_renewal_and_preserves_working_configuration(self):
        with tempfile.TemporaryDirectory() as raw:
            p = Path(raw)
            cfg = p / 'pb.conf'
            cfg.write_text('existing')
            fields = dict(storageNamespace='od-check', oneDrive={'cliFolder': 'drive#old'})
            args = Namespace(root=p, binary=None, authorize=True, check=False, renew=True)

            def invoke(_exe, temp, cmd, **_):
                if cmd[:2] == ['config', 'create']:
                    self.assertIn('--non-interactive', cmd)
                    self.assertIn('Files.ReadWrite offline_access', cmd)
                    temp.write_text('new')
                    return json.dumps(reply(['OneDrive']))
                if cmd[0] == 'about':
                    return '{"free": 1024}'
                self.assertEqual(cmd[0], 'lsjson')
                return json.dumps([dict(IsDir=True, Name='PaperBridge-od-check',
                                        Path='PaperBridge-od-check', ID='drive#other')])

            with contextlib.ExitStack() as st:
                st.enter_context(patch.object(auth, 'locate', return_value=(p, fields, 'exe', cfg)))
                st.enter_context(patch.object(auth, 'invoke', invoke))
                st.enter_context(patch.object(auth, 'finish_personal'))
                fake = st.enter_context(patch.object(auth.socket, 'socket'))
                fake.return_value.__enter__.return_value.connect_ex.return_value = 1
                st.enter_context(contextlib.redirect_stdout(io.StringIO()))
                with self.assertRaisesRegex(ValueError, 'wrong_account'):
                    auth.apply(args)
            self.assertEqual(cfg.read_text(), 'existing')
            self.assertEqual(list(p.iterdir()), [cfg])

    def test_untrusted_folder_entry_rejected(self):
        entry = dict(Name='matching', Path='matching', ID='drive#..', IsDir=True)
        with patch.object(auth, 'invoke', return_value=json.dumps([entry])):
            with self.assertRaisesRegex(ValueError, 'unexpected_folder'):
                auth.folder_id('exe', 'test.conf', 'matching')
