import { GateError } from '../../shared/model.ts';
import type { Host } from './host.ts';

// Never search the Zotero account realm. The two optional direct storage
// providers have distinct realms and the username is a local binding ID.
const origin = 'chrome://paperbridge';
type Realm = 'PaperBridge OneDrive v1' | 'PaperBridge Nutstore WebDAV v1';

export async function providerLogin(h: Host, realm: Realm, binding: string) {
  try {
    const logins = h.Services.logins;
    const rows = typeof logins.searchLoginsAsync === 'function'
      ? await logins.searchLoginsAsync({origin, httpRealm:realm})
      : logins.findLogins(origin, null, realm);
    const found = rows.filter((entry:any) => entry.username === binding &&
      entry.origin === origin && entry.httpRealm === realm);
    if (found.length > 1) throw new Error();
    return found[0];
  } catch { throw new GateError('drive_vault'); }
}

export async function saveProviderLogin(h: Host, realm: Realm, binding: string, value: object,
    live: () => void) {
  const previous = await providerLogin(h, realm, binding);
  live();
  try {
    const { classes, interfaces } = h.Components;
    const entry = classes['@mozilla.org/login-manager/loginInfo;1'].createInstance(interfaces.nsILoginInfo);
    entry.init(origin, null, realm, binding, JSON.stringify(value), '', '');
    const logins = h.Services.logins;
    if (!previous) await logins.addLoginAsync(entry);
    else if (typeof logins.modifyLoginAsync === 'function') await logins.modifyLoginAsync(previous, entry);
    else logins.modifyLogin(previous, entry);
  } catch { throw new GateError('drive_vault'); }
  live();
}
