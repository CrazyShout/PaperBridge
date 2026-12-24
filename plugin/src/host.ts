export type Host = {
  Zotero: any;
  Services: any;
  IOUtils: any;
  PathUtils: any;
  ChromeUtils: any;
  Components: any;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  rootURI: string;
  pluginVersion?: string;
  justInstalled?: boolean;
};
export type DriveConfig = {
  clientId: string;
  cliFolder?: string;
  tenant: string;
  // Direct mode is opt-in. Each entry pins an approved Zotero PDF.
  papers: Record<string, { sha256: string; sizeBytes: number; parentItemKey: string | null }>;
};
export type WebDAVConfig = {
  folder: string;
  owner: boolean;
  papers: DriveConfig['papers'];
};
export type RelayConfig = { host:string; sshUser?:string; sshPort:number; hostKey:string; localPort:number; remotePort:number };
export type Config = {
  daily?: true;
  inviteId?: string;
  relay?: RelayConfig;
  schemaVersion: 1;
  profileId: string;
  dataDir: string;
  storageNamespace: string;
  groupIds: string[];
  endpoint?: string;
  sessionToken?: string;
  oneDrive?: DriveConfig;
  webDAV?: WebDAVConfig;
  maxBytes: number;
  standardHashes: Record<string, string>;
  expectedUserId: string;
  autoUpload?: boolean;
};
