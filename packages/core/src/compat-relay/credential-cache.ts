import {readFile, stat} from 'node:fs/promises';

export function cacheCredentialFile<T>(path: string, parse: (text: string) => T) {
  let cached: {stamp: string; value: T} | undefined;
  return async () => {
    const {mtimeMs, ctimeMs, size} = await stat(path);
    const stamp = [mtimeMs, ctimeMs, size].join(':');
    if (cached?.stamp === stamp) return cached.value;
    const value = parse(await readFile(path, 'utf8'));
    cached = {stamp, value};
    return value;
  };
}

