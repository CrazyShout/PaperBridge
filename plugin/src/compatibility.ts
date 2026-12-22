import { GateError } from '../../shared/model.ts';

// Each tuple comes from an inspected distribution. The runtime evidence for
// each version is tracked separately in docs/supported-builds.md.
const BUILDS = [
  ['10.0.11', 'Darwin', '20261216160235'],
  ['10.0.11', 'WINNT', '20261216210303'],
] as const;
export function assertSupportedBuild(version: string, os: string, buildID: string): void {
  if (!BUILDS.some(([v, platform, build]) => version === v && os === platform && buildID === build)) {
    throw new GateError('unsupported_build');
  }
}
