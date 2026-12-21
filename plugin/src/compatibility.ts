import { GateError } from '../../shared/model.ts';

// Each tuple comes from an inspected distribution. The runtime evidence for
// each version is tracked separately in docs/supported-builds.md.
const BUILDS = [
  ['10.0.6', 'Darwin', '20261007113827'],
  ['10.0.6', 'WINNT', '20261007153950'],
  ['10.0.8', 'WINNT', '20261106171835'],
  ['10.0.9', 'Darwin', '20261110213110'],
  ['10.0.11', 'Darwin', '20261216160235'],
  ['10.0.11', 'WINNT', '20261216210303'],
] as const;
export function assertSupportedBuild(version: string, os: string, buildID: string): void {
  if (!BUILDS.some(([v, platform, build]) => version === v && os === platform && buildID === build)) {
    throw new GateError('unsupported_build');
  }
}
