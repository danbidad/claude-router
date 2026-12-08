import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'
import {isolatedEnv, spawnCompatCli, stopCompatCli, withCliDeadline} from './cli-process'
import {cacheCredentialFile} from './credential-cache'
import {readFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {basename, dirname, join, resolve} from 'node:path'

const WINDOWS_AGY_CREDENTIAL_TARGET = 'gemini:antigravity'
const ACCESS_TOKEN_REFRESH_WINDOW_MS = 5 * 60 * 1000
const CREDENTIAL_REFRESH_POLL_INTERVAL_MS = 50

export interface AgyCredentials {
    authToken: string
}

interface StoredAgyAuth {
    token?: {
        access_token?: unknown
        expiry?: unknown
    }
}

export interface AgyCredentialReadOptions {
    platform?: NodeJS.Platform
    readCredentialFile?: (path: string) => Promise<string>
    readWindowsCredential?: (target: string) => Promise<string>
}

export interface AgyCredentialLoaderOptions extends AgyCredentialReadOptions {
    authPath?: string
    now?: () => number
    refresh?: (authPath?: string) => Promise<void>
}

export interface AgyCredentialRefreshOptions extends AgyCredentialReadOptions {
    now?: () => number
    pollIntervalMs?: number
}

export function defaultAgyAuthPath(): string {
    return join(
        homedir(),
        '.gemini',
        'antigravity-cli',
        'antigravity-oauth-token',
    )
}

const credentialScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class AgyCredential {
    [StructLayout(LayoutKind.Sequential)]
    private struct Credential {
        public uint Flags, Type;
        public IntPtr TargetName, Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint BlobSize;
        public IntPtr Blob;
        public uint Persist, AttributeCount;
        public IntPtr Attributes, TargetAlias, UserName;
    }

    [DllImport("Advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);

    [DllImport("Advapi32.dll", ExactSpelling = true)]
    private static extern void CredFree(IntPtr credential);

    public static string Read() {
        IntPtr ptr;
        if (!CredReadW("gemini:antigravity", 1, 0, out ptr))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var credential = (Credential)Marshal.PtrToStructure(ptr, typeof(Credential));
            if (credential.BlobSize == 0 || credential.Blob == IntPtr.Zero)
                throw new InvalidOperationException("Empty Antigravity credential");
            var bytes = new byte[checked((int)credential.BlobSize)];
            Marshal.Copy(credential.Blob, bytes, 0, bytes.Length);
            return Convert.ToBase64String(bytes);
        } finally {
            CredFree(ptr);
        }
    }
}
"@
[AgyCredential]::Read()
`

async function readWindowsAgyCredential(): Promise<string> {
    try {
        const {stdout} = await promisify(execFile)('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-EncodedCommand',
            Buffer.from(credentialScript, 'utf16le').toString('base64'),
        ], {timeout: 10_000, windowsHide: true, maxBuffer: 64_000})
        return new TextDecoder('utf-8', {fatal: true}).decode(Buffer.from(stdout.trim(), 'base64'))
    } catch {
        throw new Error('Agy credential gemini:antigravity is unavailable in Windows Credential Manager')
    }
}

function parseAgyAuth(serialized: string): StoredAgyAuth {
    return JSON.parse(serialized) as StoredAgyAuth
}

function credentialsFromAuth(auth: StoredAgyAuth, source: string): AgyCredentials {
    const authToken = auth.token?.access_token

    if (typeof authToken !== 'string' || !authToken) {
        throw new Error(`Agy access token is missing from ${source}`)
    }

    return {authToken}
}

function shouldRefresh(auth: StoredAgyAuth, now: number): boolean {
    if (typeof auth.token?.expiry !== 'string') return false
    const expiry = Date.parse(auth.token.expiry)
    return Number.isFinite(expiry) && expiry <= now + ACCESS_TOKEN_REFRESH_WINDOW_MS
}

async function readAgyAuth(
    authPath: string | undefined,
    options: AgyCredentialReadOptions,
): Promise<{auth: StoredAgyAuth; source: string}> {
    const resolvedAuthPath = authPath ?? defaultAgyAuthPath()
    const reader = options.readCredentialFile ?? ((path: string) => readFile(path, 'utf8'))
    try {
        return {auth: parseAgyAuth(await reader(resolvedAuthPath)), source: resolvedAuthPath}
    } catch (error) {
        if ((options.platform ?? process.platform) !== 'win32' || authPath !== undefined ||
            (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const readWindowsCredential = options.readWindowsCredential ?? readWindowsAgyCredential
    return {
        auth: parseAgyAuth(await readWindowsCredential(WINDOWS_AGY_CREDENTIAL_TARGET)),
        source: 'Windows Credential Manager credential ' + WINDOWS_AGY_CREDENTIAL_TARGET,
    }
}

export async function loadAgyCredentials(
    authPath?: string,
    options: AgyCredentialReadOptions = {},
): Promise<AgyCredentials> {
    const {auth, source} = await readAgyAuth(authPath, options)
    return credentialsFromAuth(auth, source)
}

function agyHomeForAuthPath(authPath: string): string {
    const resolvedAuthPath = resolve(authPath)
    const cliDirectory = dirname(resolvedAuthPath)
    const geminiDirectory = dirname(cliDirectory)
    if (
        basename(resolvedAuthPath) !== 'antigravity-oauth-token' ||
        basename(cliDirectory) !== 'antigravity-cli' ||
        basename(geminiDirectory) !== '.gemini'
    ) {
        throw new Error(
            'AGY_AUTH_FILE must point to .gemini/antigravity-cli/' +
            'antigravity-oauth-token for CLI refresh',
        )
    }
    return dirname(geminiDirectory)
}

export async function refreshAgyCredentials(
    authPath?: string,
    options: AgyCredentialRefreshOptions = {},
): Promise<void> {
    const home = agyHomeForAuthPath(authPath ?? defaultAgyAuthPath())
    const env = isolatedEnv({
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        XDG_DATA_HOME: join(home, '.local', 'share'),
        XDG_CACHE_HOME: join(home, '.cache'),
        XDG_STATE_HOME: join(home, '.local', 'state'),
    }, ['AGY_AUTH_TOKEN', 'AGY_AUTH_FILE', 'AGY_API_KEY', 'GEMINI_API_KEY',
        'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_OAUTH_ACCESS_TOKEN'])
    const now = options.now ?? Date.now
    const interval = options.pollIntervalMs ?? CREDENTIAL_REFRESH_POLL_INTERVAL_MS
    const {child, exited} = await spawnCompatCli('agy', ['models'], {env, stdio: 'ignore'})
    try {
        await withCliDeadline(60_000, 'Agy CLI token refresh timed out after 60000ms', async signal => {
            while (!signal.aborted) {
                const exitCode = await Promise.race([exited, delay(interval, undefined, {signal})])
                const refreshed = await readAgyAuth(authPath, options).then(({auth}) =>
                    Boolean(auth.token?.access_token) && !shouldRefresh(auth, now()), () => false)
                if (refreshed) return
                if (exitCode !== undefined) {
                    throw new Error(exitCode === 0 ? 'Agy CLI completed without refreshing the access token'
                        : 'Agy CLI token refresh failed with exit code ' + exitCode)
                }
            }
        })
    } finally {
        await stopCompatCli(child, exited)
    }
}

export function createAgyCredentialLoader(
    options: AgyCredentialLoaderOptions = {},
): () => Promise<AgyCredentials> {
    const authPath = options.authPath
    const readOptions = authPath && !options.readCredentialFile
        ? {...options, readCredentialFile: cacheCredentialFile(authPath, text => text)}
        : options
    const now = options.now ?? Date.now
    const refresh = options.refresh ?? (path => refreshAgyCredentials(path, readOptions))
    let pending: Promise<AgyCredentials> | undefined

    async function load() {
        let stored = await readAgyAuth(authPath, readOptions)
        if (shouldRefresh(stored.auth, now())) {
            let refreshError: unknown
            try {
                await refresh(authPath)
            } catch (error) {
                refreshError = error
            }
            stored = await readAgyAuth(authPath, readOptions)
            if (shouldRefresh(stored.auth, now())) {
                if (refreshError) throw refreshError
                throw new Error('Agy CLI completed without refreshing the access token')
            }
        }
        return credentialsFromAuth(stored.auth, stored.source)
    }

    // Share the initial read as well as the refresh so another request cannot
    // read a partially rewritten credential file while the CLI is refreshing.
    return () => pending ??= load().finally(() => { pending = undefined })
}

export const loadCurrentAgyCredentials = createAgyCredentialLoader()

