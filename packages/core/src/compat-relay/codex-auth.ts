import {randomUUID} from 'node:crypto'
import {isolatedEnv, spawnCompatCli, stopCompatCli, withCliDeadline} from './cli-process'
import {cacheCredentialFile} from './credential-cache'
import {readFile} from 'node:fs/promises'
import {readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename, dirname, join, resolve} from 'node:path'

const ACCESS_TOKEN_REFRESH_WINDOW_MS = 5 * 60 * 1000
const LAST_REFRESH_FALLBACK_MS = 8 * 24 * 60 * 60 * 1000

export interface CodexCredentials {
    authToken: string
    accountId: string
}

interface StoredCodexAuth {
    last_refresh?: unknown
    tokens?: {
        access_token?: unknown
        account_id?: unknown
        refresh_token?: unknown
    }
}

export interface CodexCredentialLoaderOptions {
    authPath?: string
    now?: () => number
    refresh?: (authPath: string) => Promise<void>
}

export function defaultCodexAuthPath(): string {
    const codexHome = process.env.CODEX_HOME?.trim()
    const home = process.env.CCR_INTERNAL_HOME_DIR?.trim() || homedir()
    return join(codexHome || join(home, '.codex'), 'auth.json')
}

export function loadCodexInstallationId(authPath = defaultCodexAuthPath()): string {
    try {
        const id = readFileSync(join(dirname(authPath), 'installation_id'), 'utf8').trim()
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
            return id
        }
    } catch {
        // Installation telemetry is optional for clients without a local CLI install.
    }
    return randomUUID()
}

async function readCodexAuth(authPath: string): Promise<StoredCodexAuth> {
    return JSON.parse(await readFile(authPath, 'utf8')) as StoredCodexAuth
}

function credentialsFromAuth(auth: StoredCodexAuth, authPath: string): CodexCredentials {
    const authToken = auth.tokens?.access_token
    const accountId = auth.tokens?.account_id

    if (typeof authToken !== 'string' || !authToken) {
        throw new Error(`Codex access token is missing from ${authPath}`)
    }
    if (typeof accountId !== 'string' || !accountId) {
        throw new Error(`Codex account ID is missing from ${authPath}`)
    }

    return {authToken, accountId}
}

function accessTokenExpiration(accessToken: unknown): number | null {
    if (typeof accessToken !== 'string') return null
    const payload = accessToken.split('.')[1]
    if (!payload) return null

    try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
            exp?: unknown
        }
        return typeof claims.exp === 'number' && Number.isFinite(claims.exp)
            ? claims.exp * 1000
            : null
    } catch {
        return null
    }
}

function shouldRefresh(auth: StoredCodexAuth, now: number): boolean {
    if (!auth.tokens?.access_token && typeof auth.tokens?.refresh_token === 'string' && auth.tokens.refresh_token) {
        return true
    }
    const expiration = accessTokenExpiration(auth.tokens?.access_token)
    if (expiration !== null) return expiration <= now + ACCESS_TOKEN_REFRESH_WINDOW_MS

    if (typeof auth.last_refresh !== 'string') return false
    const lastRefresh = Date.parse(auth.last_refresh)
    return Number.isFinite(lastRefresh) && lastRefresh <= now - LAST_REFRESH_FALLBACK_MS
}

export async function loadCodexCredentials(
    authPath = defaultCodexAuthPath(),
): Promise<CodexCredentials> {
    return credentialsFromAuth(await readCodexAuth(authPath), authPath)
}

export async function refreshCodexCredentials(authPath: string): Promise<void> {
    const resolvedAuthPath = resolve(authPath)
    if (basename(resolvedAuthPath).toLowerCase() !== 'auth.json') {
        throw new Error('CODEX_AUTH_FILE must point to an auth.json file for CLI refresh')
    }

    const env = isolatedEnv({CODEX_HOME: dirname(resolvedAuthPath)}, ['CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_API_KEY'])
    const {child, exited} = await spawnCompatCli('codex', [
        'mcp', 'list', '--json', '--config', "cli_auth_credentials_store='file'",
    ], {env, stdio: 'ignore'})
    try {
        const exitCode = await withCliDeadline(60_000, 'Codex CLI token refresh timed out after 60000ms', () => exited)
        if (exitCode !== 0) throw new Error('Codex CLI token refresh failed with exit code ' + exitCode)
    } finally {
        await stopCompatCli(child, exited)
    }
}

export function createCodexCredentialLoader(
    options: CodexCredentialLoaderOptions = {},
): () => Promise<CodexCredentials> {
    const authPath = options.authPath ?? defaultCodexAuthPath()
    const read = cacheCredentialFile(authPath, text => JSON.parse(text) as StoredCodexAuth)
    const now = options.now ?? Date.now
    const refresh = options.refresh ?? refreshCodexCredentials
    let pending: Promise<CodexCredentials> | undefined

    async function load() {
        let auth = await read()
        if (shouldRefresh(auth, now())) {
            await refresh(authPath)
            auth = await read()
            if (shouldRefresh(auth, now())) {
                throw new Error('Codex CLI completed without refreshing the access token')
            }
        }

        return credentialsFromAuth(auth, authPath)
    }
    return () => pending ??= load().finally(() => { pending = undefined })
}

let current: {path: string; load: () => Promise<CodexCredentials>} | undefined

export function loadCurrentCodexCredentials(): Promise<CodexCredentials> {
    const path = defaultCodexAuthPath()
    if (current?.path !== path) current = {path, load: createCodexCredentialLoader({authPath: path})}
    return current.load()
}

