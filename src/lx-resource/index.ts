import { createLxSourceConfigs, loadLxSourceConfigs } from './config';
import { LxSourceManager } from './manager';

export * from './config';
export * from './manager';
export * from './runtime';
export * from './scheduler';
export * from './types';

export function createLxSourceManager(globalUrls?: readonly string[]): LxSourceManager {
  return new LxSourceManager({
    configs: globalUrls !== undefined ? createLxSourceConfigs(globalUrls) : loadLxSourceConfigs()
  });
}
