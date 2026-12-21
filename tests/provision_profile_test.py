import unittest,tempfile,runpy,json,zipfile
from pathlib import Path
m=runpy.run_path(str(Path(__file__).resolve().parents[1]/'scripts/provision_profile.py'))
class ProvisionTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.base=Path(self.tmp.name);self.root=self.base/'new';self.xpi=self.base/'test.xpi'
  with zipfile.ZipFile(self.xpi,'w') as z:z.writestr('manifest.json',json.dumps({'name':'PaperBridge','applications':{'zotero':{'id':'paperbridge@local.research'}}}))
  self.session={'token':'b'*64,'userId':'7'};self.info={'schemaVersion':1,'userId':'7','storageNamespace':'unit-test','groups':[{'groupId':'123','write':True}]};self.calls=0
 def fetch(self):self.calls+=1;return self.info
 def run_provision(self,endpoint='http://127.0.0.1:28475/',groups=None):return m['provision'](self.root,endpoint,self.session,groups,self.xpi,self.fetch)
 def test_refuses_nonempty_root_before_network(self):
  self.root.mkdir();(self.root/'original').write_text('preserve')
  with self.assertRaisesRegex(ValueError,'empty'):self.run_provision()
  self.assertEqual(self.calls,0);self.assertEqual((self.root/'original').read_text(),'preserve')
 def test_mismatched_identity_writes_nothing(self):
  self.info['userId']='8'
  with self.assertRaisesRegex(ValueError,'account'):self.run_provision()
  self.assertFalse(self.root.exists())
 def test_unauthorized_group_writes_nothing(self):
  with self.assertRaisesRegex(ValueError,'group'):self.run_provision(groups=['999'])
  self.assertFalse(self.root.exists())
 def test_remote_endpoint_never_receives_session(self):
  with self.assertRaisesRegex(ValueError,'endpoint'):self.run_provision('https://example.invalid/')
  self.assertEqual(self.calls,0)
 def test_creates_bound_private_profile_without_overriding_personal_sync(self):
  p=self.run_provision();config=json.loads((p/'group-cloud-sync.json').read_text());marker=json.loads((self.root/'data/.zgcs-isolated.json').read_text())
  self.assertEqual(marker['profileDir'],str(p));self.assertEqual(marker['profileId'],config['profileId']);self.assertEqual(config['expectedUserId'],'7');self.assertEqual(config['groupIds'],['123']);self.assertEqual((p/'group-cloud-sync.json').stat().st_mode&0o777,0o600)
  prefs=(p/'user.js').read_text();self.assertIn('sync.storage.groups.enabled", false',prefs);self.assertNotIn('sync.storage.enabled',prefs)
  with self.assertRaisesRegex(ValueError,'empty'):self.run_provision()
 def test_unknown_service_schema_writes_nothing(self):
  self.info['schemaVersion']=2
  with self.assertRaisesRegex(ValueError,'invalid_service_info'):self.run_provision()
  self.assertFalse(self.root.exists())
 def test_wrong_addon_rejected_before_creation(self):
  with zipfile.ZipFile(self.xpi,'w') as z:z.writestr('manifest.json',json.dumps({'name':'Other'}))
  with self.assertRaisesRegex(ValueError,'wrong_addon'):self.run_provision()
  self.assertFalse(self.root.exists())
 def test_group_selection_is_explicit_and_validated_before_configuring(self):
  self.info['groups'].append({'groupId':'456','write':False})
  with self.assertRaisesRegex(ValueError,'choose_groups'):self.run_provision()
  for bad in [['123','123'],['0'],[' 123'],['123/'],[123]]:
   with self.assertRaisesRegex(ValueError,'invalid_group'):self.run_provision(groups=bad)
  self.assertFalse(self.root.exists())
  p=self.run_provision(groups=['456']);config=json.loads((p/'group-cloud-sync.json').read_text())
  self.assertFalse(config['autoUpload']);self.assertEqual(config['groupIds'],['456'])
 def test_manual_upload_preserves_service_size_limit(self):
  self.info['maxBytes']=12345
  p=m['provision'](self.root,'http://127.0.0.1:28475/',self.session,['123'],self.xpi,self.fetch,manual_upload=True)
  config=json.loads((p/'group-cloud-sync.json').read_text())
  self.assertFalse(config['autoUpload']);self.assertEqual(config['maxBytes'],12345)
 def test_session_input_rejects_shared_permissions_and_aliases(self):
  file=self.base/'private.json';file.write_text(json.dumps(self.session));file.chmod(0o644)
  with self.assertRaisesRegex(ValueError,'unsafe_session'):m['read_session'](file)
  file.chmod(0o600);self.assertEqual(m['read_session'](file),self.session)
  alias=self.base/'link';alias.symlink_to(file)
  with self.assertRaisesRegex(ValueError,'unsafe_session'):m['read_session'](alias)
 def test_invalid_loopback_notation_and_symlink_root_leave_no_profile(self):
  for endpoint in ['http://127.0.0.1:99999','http://127.0.0.1/#','http://127.0.0.1:/','http://@127.0.0.1/']:
   with self.assertRaisesRegex(ValueError,'endpoint'):self.run_provision(endpoint)
  original=self.base/'empty';original.mkdir();self.root.symlink_to(original)
  with self.assertRaisesRegex(ValueError,'private_root'):self.run_provision()
  self.assertEqual(self.calls,0);self.assertEqual(list(original.iterdir()),[])
if __name__=='__main__':unittest.main()
