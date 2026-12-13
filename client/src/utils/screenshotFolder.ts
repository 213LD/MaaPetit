import { invoke } from '@tauri-apps/api/core';
import { homeDir, resolve } from '@tauri-apps/api/path';
import { mkdir } from '@tauri-apps/plugin-fs';
import { openDirectory } from './paths';

export const screenshotDirectories = new Map([
  ['AutoCook_MiracleFeastScreenshotDir', 'config/cooking_screenshots/miracle_feast'],
  ['CoastalFishing_RadiantScreenshotDir', 'config/fishing_screenshots'],
  ['InlandLakeFishing_RadiantScreenshotDir', 'config/fishing_screenshots'],
]);

/** Match the agent's project-relative defaults and user-selected paths. */
export async function openScreenshotFolder(value: string, fallback: string): Promise<void> {
  const path = value.trim() || fallback;
  const homePrefix = path.match(/^~(?:[/\\]+|$)/);
  const target = homePrefix
    ? await resolve(await homeDir(), path.slice(homePrefix[0].length))
    : await resolve(await invoke<string>('get_exe_dir'), path);
  // Recursive mkdir also succeeds on existing folders, but rejects regular files.
  await mkdir(target, { recursive: true });
  await openDirectory(target);
}
