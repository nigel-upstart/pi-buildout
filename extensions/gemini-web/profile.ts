import { mkdir, lstat, rename, unlink, writeFile } from "node:fs/promises";
import { lstatSync, readFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export const GEMINI_APP = "https://gemini.google.com/app";
export const APP_ORIGIN = new URL(GEMINI_APP).origin;
export const PROVIDER_ID = "gemini-web";
export const SETUP_HINT = "Run `node cli.ts login` from the Gemini Web extension directory.";
const MAX_CATALOG_BYTES = 32_768;

export class GeminiWebError extends Error {}

export type Mode = {
  id: string;
  label: string;
};

export type Profile = {
  home: string;
  browserData: string;
  catalog: string;
};

export function configuredProfile(): Profile {
  const override = process.env.PI_GEMINI_WEB_HOME;
  if (override !== undefined && !isAbsolute(override)) {
    throw new GeminiWebError("PI_GEMINI_WEB_HOME must be an absolute path to a private directory outside the repo.");
  }
  const home = resolve(override ?? join(homedir(), ".pi", "gemini-web"));
  return { home, browserData: join(home, "browser-profile"), catalog: join(home, "models.json") };
}

function isPrivateDirectory(info: Stats): boolean {
  return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
}

export async function ensureProfile(profile: Profile): Promise<void> {
  for (const dir of [profile.home, profile.browserData]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!isPrivateDirectory(await lstat(dir))) {
      throw new GeminiWebError(
        "Gemini Web requires a dedicated, non-symlinked profile directory owned by you with mode 0700.",
      );
    }
  }
}

export function validMode(value: unknown): value is Mode {
  if (typeof value !== "object" || value === null) return false;
  const { id, label } = value as Partial<Mode>;
  return (
    typeof id === "string" &&
    /^[a-z0-9][a-z0-9-]{0,79}$/u.test(id) &&
    typeof label === "string" &&
    label.length > 0 &&
    label.length <= 120 &&
    !/\p{C}/u.test(label)
  );
}

export function loadCatalog(profile: Profile): Mode[] {
  try {
    if (!isPrivateDirectory(lstatSync(profile.home)) || !isPrivateDirectory(lstatSync(profile.browserData))) return [];
    const info = lstatSync(profile.catalog);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > MAX_CATALOG_BYTES)
      return [];
    const data: unknown = JSON.parse(readFileSync(profile.catalog, "utf8"));
    if (!Array.isArray(data) || !data.every(validMode)) return [];
    return new Set(data.map((entry) => entry.id)).size === data.length ? data : [];
  } catch {
    return [];
  }
}

export async function saveCatalog(profile: Profile, modes: readonly Mode[]): Promise<void> {
  const temporary = join(profile.home, `.models-${randomUUID()}.json`);
  const data = `${JSON.stringify(modes, null, 2)}\n`;
  if (Buffer.byteLength(data) > MAX_CATALOG_BYTES)
    throw new GeminiWebError("Gemini Web returned too many model entries.");
  try {
    await writeFile(temporary, data, { flag: "wx", mode: 0o600 });
    await rename(temporary, profile.catalog);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}
